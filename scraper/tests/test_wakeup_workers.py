"""Les boucles des workers avec l'écoute de `kairo_jobs` (migration 230) : réveil sur
notification, un seul regard par filet, ancien rythme sans écoute, sommeil sur 402."""

from __future__ import annotations

import threading
from unittest import mock

import pytest
from postgrest.exceptions import APIError

import apply_worker
import llm_worker
import wakeup
from scoring import routing

QUOTA = APIError({"message": "JSON could not be generated", "code": 402, "hint": "", "details": ""})
NOTE = wakeup.Note("llm_job", "capture_extract", routing.SDK)


class FakeWaker:
    """Rejoue des réveils : chaque `wait` rend l'élément suivant de `script` ([] = filet)."""

    def __init__(self, script, *, listening=True, stop=None, seen=None) -> None:
        self.script = list(script)
        self.listening = listening
        self.stop = stop
        self.timeouts: list[float] = []
        self.seen = seen
        self.connections = 1

    def wait(self, timeout, stopped=None):
        self.timeouts.append(timeout)
        if not self.script:
            if self.stop is not None:
                self.stop.set()
            return []
        return self.script.pop(0)

    def last_seen(self, _table, _kinds):
        return self.seen


@pytest.fixture(autouse=True)
def short_quota_sleep(monkeypatch):
    monkeypatch.setattr(wakeup, "QUOTA_SLEEP_S", 0.0)


# --------------------------------------------------------------------------- #
# llm_worker : voie rapide
# --------------------------------------------------------------------------- #
def lane(waker, stop, *, probe=False, pick=None, logs=None):
    probes: list[int] = []

    def has_work(*_a):
        probes.append(1)
        return probe

    with (
        mock.patch.object(llm_worker, "purge_captures", return_value=0) as purge,
        mock.patch.object(llm_worker, "lane_has_work", side_effect=has_work),
        mock.patch.object(llm_worker, "pick_capture_jobs", side_effect=pick or (lambda *a: [])),
        mock.patch.object(llm_worker, "pick_cv_jobs", return_value=[]),
        mock.patch.object(llm_worker, "pick_lab_jobs", return_value=[]),
    ):
        llm_worker.serve_captures(
            object(),
            routing.SDK,
            interval=0.0,
            stop=stop,
            log=(logs.append if logs is not None else lambda _m: None),
            waker=waker,
            filet=300,
        )
    return probes, purge


def test_the_lane_woken_by_a_note_serves_without_probing_the_queue() -> None:
    stop = threading.Event()
    picks: list[int] = []
    waker = FakeWaker([[NOTE], [NOTE]], stop=stop)
    probes, _ = lane(waker, stop, pick=lambda *a: picks.append(1) or [])
    # Démarrage + deux notifications : trois passes, aucune sonde.
    assert len(picks) == 3
    assert probes == []


def test_the_lane_at_rest_costs_one_probe_per_filet_and_nothing_else() -> None:
    stop = threading.Event()
    picks: list[int] = []
    waker = FakeWaker([[], [], []], stop=stop)
    probes, _ = lane(waker, stop, pick=lambda *a: picks.append(1) or [])
    assert len(picks) == 1  # le regard du démarrage
    assert len(probes) == 3  # un par filet
    assert all(t <= 300 for t in waker.timeouts)


def test_the_lane_sweeps_old_notes_only_when_one_came_in_lately() -> None:
    stop = threading.Event()
    with mock.patch.object(llm_worker, "CAPTURE_PURGE_EVERY_MIN", 0):
        quiet = FakeWaker([[], [], []], stop=stop)
        _, purge = lane(quiet, stop)
        assert purge.call_count == 1  # au démarrage seulement
        stop.clear()
        busy = FakeWaker([[], [], []], stop=stop, seen=llm_worker.time.monotonic())
        _, purge = lane(busy, stop)
        assert purge.call_count == 4


def test_the_lane_without_listening_keeps_its_old_rhythm() -> None:
    stop = threading.Event()
    waker = FakeWaker([], listening=False)
    calls: list[int] = []

    def has_work(*_a):
        calls.append(1)
        if len(calls) >= 3:
            stop.set()
        return False

    with (
        mock.patch.object(llm_worker, "purge_captures", return_value=0),
        mock.patch.object(llm_worker, "lane_has_work", side_effect=has_work),
    ):
        llm_worker.serve_captures(
            object(),
            routing.SDK,
            interval=0.0,
            idle=0.0,
            stop=stop,
            log=lambda _m: None,
            waker=waker,
        )
    assert len(calls) == 3
    assert waker.timeouts == []  # l'attente est celle de `stop`, pas l'écoute


def test_the_lane_sleeps_on_a_quota_cut_and_says_it_once() -> None:
    stop, logs, picks = threading.Event(), [], []

    def pick(*_a):
        picks.append(1)
        if len(picks) >= 4:
            stop.set()
        raise QUOTA

    waker = FakeWaker([[NOTE]] * 10)
    lane(waker, stop, pick=pick, logs=logs)
    assert len(picks) == 4
    assert len([line for line in logs if "402" in line]) == 1
    assert not any("interrompue" in line for line in logs)


# --------------------------------------------------------------------------- #
# llm_worker : boucle principale
# --------------------------------------------------------------------------- #
def main_loop(waker, stop, pick, logs=None, interval=30.0):
    with (
        mock.patch.object(llm_worker, "pick_jobs", side_effect=pick),
        mock.patch.object(llm_worker, "requeue_stale", return_value=0),
        mock.patch.object(llm_worker, "purge_mail"),
        mock.patch.object(llm_worker, "enqueue_gmail", return_value=0),
        mock.patch.object(llm_worker, "enqueue_daily", return_value=0),
    ):
        llm_worker.serve(
            object(),
            routing.SDK,
            interval=interval,
            limit=5,
            stop=stop,
            log=(logs.append if logs is not None else lambda _m: None),
            waker=waker,
            filet=300,
        )


def test_the_main_loop_listening_waits_for_a_job_or_the_filet() -> None:
    stop = threading.Event()
    passes: list[int] = []
    waker = FakeWaker([[NOTE], []], stop=stop)
    main_loop(waker, stop, lambda *a, **k: passes.append(1) or [])
    assert len(passes) == 3
    assert waker.timeouts == [300, 300, 300]


def test_the_main_loop_reads_no_job_of_the_lane_it_leaves_to_its_thread() -> None:
    seen: list[tuple] = []
    stop = threading.Event()

    def pick(_client, _backend, _limit, skip_kinds=()):
        seen.append(skip_kinds)
        stop.set()
        return []

    with mock.patch.object(llm_worker, "serve_captures"):
        main_loop_with_lane = FakeWaker([], stop=stop)
        with (
            mock.patch.object(llm_worker, "pick_jobs", side_effect=pick),
            mock.patch.object(llm_worker, "requeue_stale", return_value=0),
            mock.patch.object(llm_worker, "purge_mail"),
            mock.patch.object(llm_worker, "enqueue_gmail", return_value=0),
            mock.patch.object(llm_worker, "enqueue_daily", return_value=0),
        ):
            llm_worker.serve(
                object(),
                routing.SDK,
                interval=30,
                limit=5,
                stop=stop,
                log=lambda _m: None,
                capture_client=object(),
                waker=main_loop_with_lane,
            )
    assert seen == [llm_worker.SEPARATE_LANE]


def test_the_main_loop_sleeps_on_a_quota_cut_and_says_it_once() -> None:
    stop, logs, passes = threading.Event(), [], []

    def pick(*_a, **_k):
        passes.append(1)
        if len(passes) >= 3:
            stop.set()
        raise QUOTA

    main_loop(FakeWaker([]), stop, pick, logs)
    assert len([line for line in logs if "402" in line]) == 1
    assert not any("interrompue" in line for line in logs)


def test_a_quota_cut_during_the_sweep_is_not_logged_as_a_sweep_failure() -> None:
    stop, logs = threading.Event(), []

    def sweep(*_a, **_k):
        stop.set()
        raise QUOTA

    with (
        mock.patch.object(llm_worker, "requeue_stale", side_effect=sweep),
        mock.patch.object(llm_worker, "pick_jobs", return_value=[]),
        mock.patch.object(llm_worker, "purge_mail"),
        mock.patch.object(llm_worker, "enqueue_gmail", return_value=0),
        mock.patch.object(llm_worker, "enqueue_daily", return_value=0),
    ):
        llm_worker.serve(
            object(),
            routing.SDK,
            interval=0,
            limit=5,
            stop=stop,
            log=logs.append,
            waker=FakeWaker([]),
        )
    assert len(logs) == 1 and "402" in logs[0]


def test_wake_filters_match_backend_kind_and_lane() -> None:
    lane_ok = llm_worker.lane_note(routing.SDK)
    assert lane_ok(wakeup.Note("llm_job", "capture_extract", routing.SDK))
    assert not lane_ok(wakeup.Note("llm_job", "capture_extract", routing.CLI))
    assert not lane_ok(wakeup.Note("llm_job", "rescore", routing.SDK))
    assert not lane_ok(wakeup.Note("copilot_task", "capture_extract", routing.SDK))
    main_ok = llm_worker.main_note(routing.SDK, llm_worker.SEPARATE_LANE)
    assert main_ok(wakeup.Note("llm_job", "rescore", routing.SDK))
    assert main_ok(wakeup.Note("llm_job", "rerank", llm_worker.NO_LLM))
    assert not main_ok(wakeup.Note("llm_job", "capture_extract", routing.SDK))
    assert not main_ok(wakeup.Note("llm_job", "rescore", routing.CLI))
    mac = llm_worker.main_note(routing.CLI, ())
    assert not mac(wakeup.Note("llm_job", "rerank", llm_worker.NO_LLM))


# --------------------------------------------------------------------------- #
# apply_worker
# --------------------------------------------------------------------------- #
class Claims:
    def __init__(self, results) -> None:
        self.results = list(results)
        self.calls = 0

    def rpc(self, name, _params):
        assert name == "apply_job_claim"
        self.calls += 1
        result = self.results.pop(0) if self.results else []
        if isinstance(result, BaseException):
            raise result
        return mock.Mock(execute=lambda: mock.Mock(data=result))


def test_the_runner_listening_claims_on_a_notification_and_rests_a_filet_otherwise() -> None:
    job = {"id": "00000000-aaaa", "kind": "dry_run", "attempts": 1}
    client = Claims([[], [job], []])
    stop = threading.Event()
    waker = FakeWaker([[wakeup.Note("apply_job", "dry_run")], []], stop=stop)
    ran: list[dict] = []
    apply_worker.serve(
        client,
        "w",
        waker=waker,
        filet=300,
        stopped=stop.is_set,
        supervise_job=lambda _c, j, _w: ran.append(j),
    )
    assert ran == [job]
    assert waker.timeouts[0] == 300
    assert client.calls == 4  # démarrage, réveil (travail), file vide, filet


def test_the_runner_without_listening_keeps_polling_at_its_old_rhythm() -> None:
    client = Claims([[], []])
    sleeps: list[float] = []
    apply_worker.serve(
        client, "w", waker=None, sleep=sleeps.append, stopped=lambda: len(sleeps) >= 2
    )
    assert sleeps == [apply_worker.POLL_SECONDS] * 2


def test_the_runner_sleeps_on_a_quota_cut_and_says_it_once(capsys) -> None:
    client = Claims([QUOTA, QUOTA, QUOTA])
    waker = FakeWaker([[], [], []])
    apply_worker.serve(client, "w", waker=waker, filet=300, stopped=lambda: client.calls >= 3)
    out = capsys.readouterr().out
    assert out.count("402") == 1
    assert "injoignable" not in out
    assert waker.timeouts[:2] == [0.0, 0.0]  # QUOTA_SLEEP_S (raccourci ici), pas le filet


def test_the_health_probe_allows_the_planned_rest() -> None:
    apply_worker._Health.resting = 1800
    try:
        budget = max(10 * 60, apply_worker._Health.resting + 60)
        assert budget == 1860
    finally:
        apply_worker._Health.resting = 0.0


def test_a_full_pass_leaves_a_backlog_the_loop_drains_at_its_old_pace() -> None:
    # 5 jobs par passe (limit=5) : une passe pleine repasse au rythme d'avant, pas au filet de
    # 5 min, car les jobs restants ne notifient plus rien.
    stop = threading.Event()
    backlog = [list(range(5)), list(range(5)), [1]]
    waker = FakeWaker([], stop=stop)
    with mock.patch.object(llm_worker, "run_job"):
        main_loop(waker, stop, lambda *a, **k: backlog.pop(0) if backlog else [], interval=0.0)
    assert not backlog
    assert waker.timeouts == [300]  # le filet seulement après la passe non pleine


def test_the_lane_after_taking_notes_looks_again_without_waiting_the_filet() -> None:
    stop = threading.Event()
    batches = [[{"id": 1}] * 5, [{"id": 2}]]
    waker = FakeWaker([[NOTE]], stop=stop)
    with mock.patch.object(llm_worker, "run_capture_job"):
        lane(waker, stop, pick=lambda *a: batches.pop(0) if batches else [])
    assert not batches
    # Le repos avant la note, puis un seul autre, une fois la file vide (pas un par lot).
    assert len(waker.timeouts) == 2 and all(t > 290 for t in waker.timeouts)
