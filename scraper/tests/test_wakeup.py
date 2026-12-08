"""Réveil des workers sur événement (scraper/wakeup.py, migration 230), sans base : une fausse
connexion Postgres rejoue notifications, coupures et coupures pour quota."""

from __future__ import annotations

import json
import queue
import threading
import time
from types import SimpleNamespace
from unittest import mock

import httpx
import pytest
from postgrest.exceptions import APIError

import wakeup


def payload(table="llm_job", kind="capture_extract", backend="sdk", due=None) -> str:
    return json.dumps({"t": table, "k": kind, "b": backend, "due": due})


class FakeConn:
    """Une connexion d'écoute : `push` dépose une notification, `fail` la fait tomber."""

    def __init__(self, triggers: bool = True) -> None:
        self.inbox: queue.Queue = queue.Queue()
        self.sql: list[str] = []
        self.closed = False
        self.triggers = triggers

    def execute(self, sql: str):
        if self.closed:
            raise ConnectionError("fermée")
        self.sql.append(sql)
        row = (1,) if self.triggers or "pg_trigger" not in sql else None
        return SimpleNamespace(fetchone=lambda: row)

    def notifies(self, timeout: float):
        end = time.monotonic() + timeout
        while (left := end - time.monotonic()) > 0:
            try:
                item = self.inbox.get(timeout=left)
            except queue.Empty:
                return
            if isinstance(item, BaseException):
                raise item
            yield SimpleNamespace(payload=item)

    def push(self, text: str) -> None:
        self.inbox.put(text)

    def fail(self, exc: BaseException) -> None:
        self.inbox.put(exc)

    def close(self) -> None:
        self.closed = True


class Connector:
    """Rend des FakeConn ; une exception de `errors` est levée à la place d'une connexion."""

    def __init__(self, errors: list[BaseException] | None = None, triggers: bool = True) -> None:
        self.errors = list(errors or [])
        self.conns: list[FakeConn] = []
        self.calls = 0
        self.triggers = triggers

    def __call__(self, _url: str, _label: str) -> FakeConn:
        self.calls += 1
        if self.errors:
            raise self.errors.pop(0)
        conn = FakeConn(triggers=self.triggers)
        self.conns.append(conn)
        return conn


def waker(connector, accept=lambda _n: True, logs=None, **kw) -> wakeup.Waker:
    kw.setdefault("tick_s", 0.05)
    kw.setdefault("backoff_first_s", 0.02)
    kw.setdefault("backoff_max_s", 0.05)
    kw.setdefault("min_gap_s", 0.0)
    w = wakeup.Waker(
        "postgresql://test",
        accept=accept,
        label="test",
        log=(logs.append if logs is not None else lambda _m: None),
        connect=connector,
        **kw,
    )
    return w.start()


def until(predicate, timeout: float = 2.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.01)
    return False


# --------------------------------------------------------------------------- #
# Notifications
# --------------------------------------------------------------------------- #
def test_a_payload_carries_table_kind_backend_and_due_nothing_else() -> None:
    note = wakeup.Note.parse(payload(due=1_900_000_000))
    assert note == wakeup.Note("llm_job", "capture_extract", "sdk", 1_900_000_000.0)
    assert wakeup.Note.parse("pas du json") is None
    assert wakeup.Note.parse(json.dumps({"k": "x"})) is None


def test_the_first_wait_after_connecting_looks_at_the_queue_once() -> None:
    conn = Connector()
    w = waker(conn)
    try:
        assert until(lambda: w.listening)
        assert conn.conns[0].sql[-1] == f"LISTEN {wakeup.CHANNEL}"
        assert "pg_trigger" in conn.conns[0].sql[0]  # la 230 est là avant d'écouter
        assert w.wait(1.0) == [wakeup.KICK]
        assert w.wait(0.1) == []
    finally:
        w.stop()


def test_a_job_for_this_worker_wakes_it_within_the_second() -> None:
    conn = Connector()
    w = waker(conn, accept=lambda n: n.backend == "sdk")
    try:
        assert until(lambda: w.listening)
        w.wait(1.0)  # le regard de la connexion
        start = time.monotonic()
        conn.conns[0].push(payload())
        notes = w.wait(5.0)
        assert notes == [wakeup.Note("llm_job", "capture_extract", "sdk")]
        assert time.monotonic() - start < 1.0
    finally:
        w.stop()


def test_a_job_for_another_worker_does_not_wake_it() -> None:
    conn = Connector()
    w = waker(conn, accept=lambda n: n.backend == "sdk")
    try:
        assert until(lambda: w.listening)
        w.wait(1.0)
        conn.conns[0].push(payload(backend="claude-cli"))
        assert w.wait(0.3) == []
        # …mais il est vu (ménage des voies rapides : une note est entrée en file).
        assert w.last_seen("llm_job", {"capture_extract"}) is not None
    finally:
        w.stop()


def test_a_job_due_later_wakes_the_worker_at_its_hour_not_before() -> None:
    conn = Connector()
    w = waker(conn)
    try:
        assert until(lambda: w.listening)
        w.wait(1.0)
        due = time.time() + 0.4
        conn.conns[0].push(payload(due=due))
        assert w.wait(0.2) == []
        notes = w.wait(2.0)
        assert notes == [wakeup.KICK]
        assert time.time() >= due - 0.05
    finally:
        w.stop()


def test_a_burst_of_notifications_is_one_wake() -> None:
    conn = Connector()
    w = waker(conn)
    try:
        assert until(lambda: w.listening)
        w.wait(1.0)
        for _ in range(5):
            conn.conns[0].push(payload())
        time.sleep(0.2)
        assert len(w.wait(1.0)) == 5
        assert w.wait(0.1) == []
    finally:
        w.stop()


def test_two_wakes_are_spaced_by_the_minimal_gap() -> None:
    conn = Connector()
    w = waker(conn, min_gap_s=0.3)
    try:
        assert until(lambda: w.listening)
        w.wait(1.0)
        conn.conns[0].push(payload())
        first = w.wait(1.0)
        at = time.monotonic()
        conn.conns[0].push(payload())
        second = w.wait(1.0)
        assert first and second
        assert time.monotonic() - at >= 0.25
    finally:
        w.stop()


def test_the_wait_ends_on_stop() -> None:
    conn = Connector()
    w = waker(conn)
    stop = threading.Event()
    try:
        assert until(lambda: w.listening)
        w.wait(1.0)
        threading.Timer(0.1, stop.set).start()
        start = time.monotonic()
        assert w.wait(10.0, stop.is_set) == []
        assert time.monotonic() - start < 1.5
    finally:
        w.stop()


def test_the_listening_connection_is_pinged_at_the_filet_rhythm() -> None:
    conn = Connector()
    w = waker(conn, ping_s=0.1)
    try:
        assert until(lambda: w.pings >= 2)
        assert conn.conns[0].sql.count("select 1") >= 2
    finally:
        w.stop()


# --------------------------------------------------------------------------- #
# Coupures
# --------------------------------------------------------------------------- #
def test_a_lost_connection_ends_the_wait_then_comes_back_and_looks_again() -> None:
    conn, logs = Connector(), []
    w = waker(conn, logs=logs)
    try:
        assert until(lambda: w.listening)
        w.wait(1.0)
        conn.conns[0].fail(ConnectionResetError("coupure"))
        # Écoute perdue : l'attente finit (le worker reprend son rythme), puis la reprise
        # rend un regard sur la file — ce qui est entré pendant la coupure.
        seen = w.wait(5.0)
        assert until(lambda: len(conn.conns) == 2 and w.listening)
        seen += w.wait(1.0)
        assert seen == [wakeup.KICK]
        assert any("écoute test perdue" in line for line in logs)
        assert any("rétablie" in line for line in logs)
    finally:
        w.stop()


def test_reconnection_backs_off_and_does_not_flood_the_journal() -> None:
    errors = [OSError("réseau")] * 45
    conn, logs = Connector(errors), []
    w = waker(conn, logs=logs, backoff_first_s=0.001, backoff_max_s=0.002)
    try:
        assert until(lambda: w.listening, timeout=5)
        # 45 échecs : la première ligne, deux rappels (20e, 40e), la reprise. Pas 45 lignes.
        assert len([line for line in logs if "perdue" in line]) == 3
        assert len([line for line in logs if "rétablie" in line]) == 1
    finally:
        w.stop()


def test_backoff_doubles_up_to_its_ceiling_with_jitter() -> None:
    w = wakeup.Waker("x", accept=lambda _n: True, label="t", backoff_first_s=1, backoff_max_s=300)
    for failures, base in ((1, 1), (2, 2), (5, 16), (9, 256), (10, 300), (30, 300)):
        assert 0.8 * base <= w._backoff(failures) <= 1.2 * base


def test_waking_from_sleep_remakes_the_connection_at_once() -> None:
    conn = Connector()
    offset = {"s": 0.0}
    real = time.time
    with mock.patch.object(wakeup.time, "time", lambda: real() + offset["s"]):
        w = waker(conn)
        try:
            assert until(lambda: w.listening)
            offset["s"] = 3600.0  # le Mac a dormi une heure
            assert until(lambda: len(conn.conns) == 2 and w.listening)
        finally:
            w.stop()


# --------------------------------------------------------------------------- #
# Coupure pour quota (402)
# --------------------------------------------------------------------------- #
RESTRICTED = (
    "Service for this project is restricted due to the following violations: "
    "exceed_egress_quota. Please visit the dashboard."
)


@pytest.mark.parametrize(
    "exc",
    [
        # PostgREST derrière Supabase : corps non conforme → code HTTP dans `code`.
        APIError(
            {"message": "JSON could not be generated", "code": 402, "hint": "", "details": ""}
        ),
        APIError({"message": RESTRICTED, "code": None, "hint": None, "details": None}),
        httpx.HTTPStatusError(
            "402", request=httpx.Request("GET", "https://x"), response=httpx.Response(402)
        ),
        ConnectionError(RESTRICTED),
    ],
)
def test_quota_cuts_are_recognised(exc) -> None:
    assert wakeup.is_quota_error(exc)


def test_a_quota_cut_is_found_down_the_chain_of_causes() -> None:
    try:
        try:
            raise APIError({"message": "x", "code": "402", "hint": "", "details": ""})
        except APIError as inner:
            raise RuntimeError("passe interrompue") from inner
    except RuntimeError as outer:
        assert wakeup.is_quota_error(outer)


@pytest.mark.parametrize(
    "exc",
    [
        ConnectionError("Network is unreachable"),
        RuntimeError("500"),
        APIError({"code": "PGRST202"}),
    ],
)
def test_other_failures_are_not_quota_cuts(exc) -> None:
    assert not wakeup.is_quota_error(exc)


def test_the_gate_says_a_quota_cut_once_and_its_end_once() -> None:
    logs: list[str] = []
    gate = wakeup.QuotaGate("worker", logs.append, sleep_s=1800)
    cut = ConnectionError(RESTRICTED)
    assert [gate.check(cut) for _ in range(4)] == [1800] * 4
    assert gate.check(ConnectionError("réseau")) is None
    gate.ok()
    gate.ok()
    assert len(logs) == 2
    assert "402" in logs[0] and "30 min" in logs[0]
    assert "rétabli" in logs[1]


def test_a_quota_cut_on_the_listening_connection_sleeps_long_and_logs_one_line() -> None:
    cut = ConnectionError(RESTRICTED)
    conn, logs = Connector([cut, cut, cut]), []
    w = waker(conn, logs=logs, quota_sleep_s=0.05, backoff_first_s=10, backoff_max_s=10)
    try:
        # Trois refus pour quota, puis la connexion : jamais le backoff de 10 s (sinon timeout).
        assert until(lambda: w.listening, timeout=3)
        assert len([line for line in logs if "402" in line]) == 1
        assert not any("perdue" in line for line in logs)
    finally:
        w.stop()


# --------------------------------------------------------------------------- #
# Réglages
# --------------------------------------------------------------------------- #
def test_without_url_there_is_no_listening_and_it_is_said_once(monkeypatch) -> None:
    for name in wakeup.URL_ENVS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("KAIRO_SECRETS_FROM_BWS", raising=False)
    logs: list[str] = []
    assert wakeup.Waker.from_env(accept=lambda _n: True, label="t", log=logs.append) is None
    assert len(logs) == 1 and "KAIRO_LISTEN_DB_URL" in logs[0]


def test_the_listen_url_prefers_its_own_variable(monkeypatch) -> None:
    monkeypatch.setenv("SUPABASE_DB_URL", "postgresql://backup")
    monkeypatch.delenv("KAIRO_LISTEN_DB_URL", raising=False)
    assert wakeup.listen_url() == "postgresql://backup"
    monkeypatch.setenv("KAIRO_LISTEN_DB_URL", "postgresql://listen")
    assert wakeup.listen_url() == "postgresql://listen"


def test_the_filet_is_five_minutes_and_never_below_thirty_seconds(monkeypatch) -> None:
    monkeypatch.delenv(wakeup.FILET_ENV, raising=False)
    assert wakeup.filet_s() == 300
    monkeypatch.setenv(wakeup.FILET_ENV, "2")
    assert wakeup.filet_s() == 30
    monkeypatch.setenv(wakeup.FILET_ENV, "abc")
    assert wakeup.filet_s() == 300


# --------------------------------------------------------------------------- #
# Base pas encore migrée (230) ou pooler en mode transaction : jamais d'écoute muette
# --------------------------------------------------------------------------- #
def test_without_the_230_triggers_it_never_listens_and_keeps_the_old_pace() -> None:
    logs: list[str] = []
    conn = Connector(triggers=False)
    w = waker(conn, logs=logs, no_notify_retry_s=0.05)
    try:
        assert until(lambda: conn.calls >= 3)  # réessaie (ici vite), sans jamais écouter
        assert not w.listening
        assert all(not any(q.startswith("LISTEN") for q in c.sql) for c in conn.conns)
        assert all(c.closed for c in conn.conns[:-1])
        said = [m for m in logs if "pas d'écoute" in m]
        assert len(said) == 1 and "230" in said[0]  # dit une fois, pas à chaque essai
        assert w.wait(0.05) == []  # le worker garde son rythme de sondage
    finally:
        w.stop()


def test_the_transaction_pooler_is_refused_before_connecting() -> None:
    with pytest.raises(wakeup.NoNotify):
        wakeup.check_url("postgresql://u:p@aws-0-eu-west-1.pooler.supabase.com:6543/postgres")
    wakeup.check_url("postgresql://u:p@aws-0-eu-west-1.pooler.supabase.com:5432/postgres")
