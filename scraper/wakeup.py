"""Réveil des workers sur événement (migration 230) au lieu de sonder leur file en boucle.

Le plan gratuit de Supabase a sauté le 28/11 (egress 5,55 Go / 5 Go) : les workers lisaient
leur file toutes les 2 à 20 s (~20 000 GET llm_job, ~17 000 GET copilot_run — copilote retiré
le 02/12/2026 —, ~4 300 apply_job_claim par jour, autant de lignes de journal). Désormais :

- un job qui entre en file le dit sur le canal `kairo_jobs` (trigger `kairo_job_notify`) ; le
  worker l'écoute sur UNE connexion Postgres (pooler en mode session, `KAIRO_LISTEN_DB_URL`,
  sinon `SUPABASE_DB_URL`) et se réveille dans la seconde ;
- sans notification, il ne regarde sa file qu'une fois toutes les `FILET_S` secondes (filet :
  une lecture d'un id au plus) ; la connexion d'écoute fait un `select 1` au même rythme ;
- la connexion tombe (réseau, veille du Mac, redémarrage du pooler) : le worker revient à son
  ancien rythme de sondage le temps de la reprise, qui se fait avec une attente exponentielle
  plafonnée (gigue comprise, jamais une tempête) ; reprise = un regard sur la file (ce qui est
  arrivé pendant la coupure) ;
- le service est coupé pour quota (HTTP 402, projet « restricted ») : UNE ligne au journal et
  30 minutes de sommeil, au lieu de réessayer en boucle (`QuotaGate`).

Sans URL d'écoute, rien ne change : l'ancien sondage. La charge utile d'une notification ne
porte ni compte ni contenu ({t, k, b, due}).
"""

from __future__ import annotations

import contextlib
import json
import os
import random
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

import local_secrets

CHANNEL = "kairo_jobs"
URL_ENVS = ("KAIRO_LISTEN_DB_URL", "SUPABASE_DB_URL")
FILET_ENV = "KAIRO_WAKE_FILET_S"
# Filet : sans notification, un regard sur la file toutes les 5 minutes (et un `select 1` sur la
# connexion d'écoute au même rythme, qui la garde ouverte et vérifie qu'elle répond).
FILET_S = 300.0
# Coupure pour quota (402) : un sommeil long, une ligne de journal.
QUOTA_SLEEP_S = 30 * 60.0
# Reprise de la connexion d'écoute : 1, 2, 4… secondes, 5 minutes au plus, ± 20 %.
BACKOFF_FIRST_S = 1.0
BACKOFF_MAX_S = 300.0
# Une panne qui dure se rappelle au journal toutes les N tentatives, jamais une ligne par essai.
REMINDER_EVERY = 20
# Deux passes réveillées par notification sont espacées d'au moins ceci : un job qui se remet
# lui-même en file ne fait pas tourner le worker à vide.
MIN_GAP_S = 0.5
# Pas d'attente sur la connexion d'écoute : l'arrêt et la veille sont vus dans la seconde.
TICK_S = 1.0
# Sans les déclencheurs de la 230 (base pas encore migrée, ou après son retour arrière), une écoute
# ne recevrait rien : le worker garde son ancien rythme et l'écoute réessaie toutes les 30 min.
TRIGGER = "llm_job_notify_insert"
NO_TRIGGER_RETRY_S = 30 * 60.0
# Écart entre l'horloge murale et l'horloge monotone au-delà duquel le Mac a dormi : la
# connexion est sans doute morte, on la refait tout de suite au lieu d'attendre les keepalives.
SLEEP_JUMP_S = 30.0


def filet_s() -> float:
    try:
        value = float(os.environ.get(FILET_ENV) or FILET_S)
    except ValueError:
        return FILET_S
    return max(30.0, value)


def listen_url() -> str | None:
    for attempt in range(2):
        for name in URL_ENVS:
            value = (os.environ.get(name) or "").strip()
            if value:
                return value
        if attempt == 0:
            local_secrets.load()  # LaunchAgent du Mac : Bitwarden, dans le processus
    return None


# --------------------------------------------------------------------------- #
# Coupure pour quota
# --------------------------------------------------------------------------- #
_QUOTA_MARKS = (
    "payment required",
    "exceed_egress_quota",
    "exceed_db_size_quota",
    "exceed_storage_size_quota",
    "exceed_realtime",
    "restricted due to",
    "service for this project is restricted",
)


def _status(exc: BaseException) -> int | None:
    code = getattr(exc, "code", None)
    if isinstance(code, int):
        return code
    if isinstance(code, str) and code.isdigit():
        return int(code)
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None)
    return status if isinstance(status, int) else None


def is_quota_error(exc: BaseException | None) -> bool:
    """Le service est coupé pour quota : HTTP 402 (PostgREST, Storage, Auth) ou le message de
    projet restreint (pooler Postgres). Remonte la chaîne des causes."""
    seen: set[int] = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if _status(exc) == 402:
            return True
        text = f"{exc} {getattr(exc, 'details', '') or ''}".lower()
        if any(mark in text for mark in _QUOTA_MARKS):
            return True
        exc = exc.__cause__ or exc.__context__
    return False


class QuotaGate:
    """Une coupure pour quota se dit UNE fois (« en sommeil 30 min »), son retour une fois."""

    def __init__(
        self, label: str, log: Callable[[str], None] = print, sleep_s: float | None = None
    ) -> None:
        self.label = label
        self.log = log
        self.sleep_s = QUOTA_SLEEP_S if sleep_s is None else sleep_s
        self.asleep = False

    def check(self, exc: BaseException) -> float | None:
        """Le repos à prendre si `exc` est une coupure pour quota, sinon None."""
        if not is_quota_error(exc):
            return None
        if not self.asleep:
            self.asleep = True
            self.log(
                f"  ⏸ {self.label} : service Supabase coupé (quota, 402) — en sommeil, "
                f"un essai toutes les {self.sleep_s / 60:.0f} min"
            )
        return self.sleep_s

    def ok(self) -> None:
        if self.asleep:
            self.asleep = False
            self.log(f"  · {self.label} : service Supabase rétabli")


# --------------------------------------------------------------------------- #
# Écoute
# --------------------------------------------------------------------------- #
@dataclass(frozen=True)
class Note:
    """Une notification du canal : table, genre de travail, backend, échéance (epoch s)."""

    table: str
    kind: str = ""
    backend: str = ""
    due: float | None = None

    @classmethod
    def parse(cls, payload: str) -> Note | None:
        try:
            data = json.loads(payload)
        except (TypeError, ValueError):
            return None
        if not isinstance(data, dict) or not data.get("t"):
            return None
        due = data.get("due")
        return cls(
            table=str(data["t"]),
            kind=str(data.get("k") or ""),
            backend=str(data.get("b") or ""),
            due=float(due) if isinstance(due, int | float) else None,
        )


# Ce que rend `Waker.wait` quand la connexion vient d'être (re)faite ou qu'une échéance tombe :
# un regard sur la file, sans notification précise.
KICK = Note(table="")


class NoNotify(Exception):
    """L'écoute ne recevrait rien : déclencheurs absents ou pooler en mode transaction."""


def check_url(url: str) -> None:
    """Le pooler en mode transaction (port 6543) ne garde pas un LISTEN : refusé d'emblée."""
    if ":6543/" in url or url.rstrip("/").endswith(":6543"):
        raise NoNotify("pooler en mode transaction (6543) : il faut le mode session (5432)")


def _connect(url: str, label: str):
    import psycopg  # noqa: PLC0415 — seuls les workers qui écoutent en ont besoin

    return psycopg.connect(
        url,
        autocommit=True,
        connect_timeout=10,
        # Une connexion morte (Wi-Fi coupé, veille) se voit en ~1 min au lieu de plusieurs.
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=3,
        application_name=f"kairo-{label}"[:63],
        prepare_threshold=None,
    )


class Waker:
    """Le fil qui écoute `kairo_jobs` pour un worker. `accept(note)` : cette notification le
    concerne-t-elle ? `wait(délai)` rend les notifications acceptées depuis le dernier appel
    (une liste vide : délai écoulé, arrêt, ou écoute perdue)."""

    def __init__(
        self,
        url: str,
        *,
        accept: Callable[[Note], bool],
        label: str,
        log: Callable[[str], None] = print,
        connect: Callable[[str, str], object] | None = None,
        ping_s: float | None = None,
        tick_s: float = TICK_S,
        backoff_first_s: float = BACKOFF_FIRST_S,
        backoff_max_s: float = BACKOFF_MAX_S,
        quota_sleep_s: float | None = None,
        min_gap_s: float = MIN_GAP_S,
        no_notify_retry_s: float = NO_TRIGGER_RETRY_S,
    ) -> None:
        self.url = url
        self.accept = accept
        self.label = label
        self.log = log
        self._connect = connect or _connect
        self.ping_s = ping_s if ping_s is not None else filet_s()
        self.tick_s = tick_s
        self.backoff_first_s = backoff_first_s
        self.backoff_max_s = backoff_max_s
        self.gate = QuotaGate(f"écoute {label}", log, quota_sleep_s)
        self.min_gap_s = min_gap_s
        self.listening = False
        self.connections = 0  # connexions ouvertes depuis le départ (mesure, tests)
        self.pings = 0
        self._notes: list[Note] = []
        self._due: float | None = None
        self._seen: dict[tuple[str, str], float] = {}
        self._lock = threading.Lock()
        self._event = threading.Event()
        self._halt = threading.Event()
        self._conn = None
        self._thread: threading.Thread | None = None
        self._last_wake = 0.0
        self.no_notify_retry_s = no_notify_retry_s
        self._no_notify_said = False

    @classmethod
    def from_env(
        cls, *, accept: Callable[[Note], bool], label: str, log: Callable[[str], None] = print
    ) -> Waker | None:
        """Le fil d'écoute démarré, ou None (aucune URL : l'ancien sondage, dit une fois)."""
        url = listen_url()
        if not url:
            log(
                f"  · {label} : pas d'écoute des jobs ({URL_ENVS[0]} absente) — sondage à "
                "l'ancien rythme"
            )
            return None
        return cls(url, accept=accept, label=label, log=log).start()

    # -- côté worker ------------------------------------------------------------------------
    def start(self) -> Waker:
        self._thread = threading.Thread(target=self._run, name=f"listen-{self.label}", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._halt.set()
        self._event.set()
        conn = self._conn
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()
        if self._thread is not None:
            self._thread.join(timeout=5)

    def last_seen(self, table: str, kinds) -> float | None:
        """Dernière notification (horloge monotone) de `table` pour l'un de ces `kinds`, quel que
        soit le backend : sert au ménage des voies rapides (rien n'est entré → rien à effacer)."""
        with self._lock:
            times = [at for (t, k), at in self._seen.items() if t == table and k in kinds]
        return max(times) if times else None

    def kick(self) -> None:
        """Un regard sur la file au prochain `wait` (reconnexion, échéance)."""
        with self._lock:
            self._notes.append(KICK)
        self._event.set()

    def wait(self, timeout: float, stopped: Callable[[], bool] | None = None) -> list[Note]:
        """Attend une notification acceptée, une échéance `due`, le délai, l'arrêt (`stopped`)
        ou la perte de l'écoute. Rend les notifications (vide si aucune)."""
        start = time.monotonic()
        deadline = start + max(0.0, timeout)
        was_listening = self.listening
        while True:
            if stopped is not None and stopped():
                return []
            now = time.monotonic()
            with self._lock:
                due = self._due
            if due is not None and time.time() >= due:
                with self._lock:
                    self._due = None
                self.kick()
            if self._event.is_set() and now - self._last_wake >= self.min_gap_s:
                self._event.clear()
                with self._lock:
                    notes, self._notes = self._notes, []
                if notes:
                    self._last_wake = time.monotonic()
                    return notes
            if was_listening and not self.listening:
                return []  # écoute perdue : le worker revient à son rythme de sondage
            if now >= deadline:
                return []
            step = min(deadline - now, 1.0)
            if due is not None:
                step = min(step, max(0.0, due - time.time()))
            if self._event.is_set():
                # Réveil trop proche du précédent : on laisse passer l'écart minimal.
                time.sleep(max(0.01, min(step, self._last_wake + self.min_gap_s - now)))
                continue
            self._event.wait(max(step, 0.01))

    # -- fil d'écoute ------------------------------------------------------------------------
    def _take(self, payload: str) -> None:
        note = Note.parse(payload)
        if note is None:
            return
        with self._lock:
            self._seen[(note.table, note.kind)] = time.monotonic()
        if not self.accept(note):
            return
        with self._lock:
            if note.due is not None and note.due > time.time():
                # Le job attend une heure : réveil à cette heure-là, pas maintenant.
                self._due = note.due if self._due is None else min(self._due, note.due)
                return
            self._notes.append(note)
        self._event.set()

    def _backoff(self, failures: int) -> float:
        base = min(self.backoff_max_s, self.backoff_first_s * 2 ** max(0, failures - 1))
        return base * random.uniform(0.8, 1.2)  # noqa: S311 — gigue, pas de la crypto

    def _run(self) -> None:
        failures = 0
        while not self._halt.is_set():
            try:
                self._listen_once(failures)
                failures = 0
            except NoNotify as exc:
                self.listening = False
                self._close()
                if self._halt.is_set():
                    return
                if not self._no_notify_said:
                    self._no_notify_said = True
                    self.log(
                        f"  · pas d'écoute {self.label} ({exc}) : sondage à l'ancien rythme, "
                        f"nouvel essai toutes les {NO_TRIGGER_RETRY_S / 60:.0f} min"
                    )
                self._halt.wait(self.no_notify_retry_s)
                continue
            except Exception as exc:  # noqa: BLE001 — la boucle d'écoute survit à tout
                self.listening = False
                self._close()
                if self._halt.is_set():
                    return
                failures += 1
                rest = self.gate.check(exc)
                if rest is None:
                    rest = self._backoff(failures)
                    if failures == 1:
                        self.log(
                            f"  ⚠ écoute {self.label} perdue ({type(exc).__name__}) : "
                            f"sondage à l'ancien rythme, reprise dans {rest:.0f} s"
                        )
                    elif failures % REMINDER_EVERY == 0:
                        self.log(
                            f"  ⚠ écoute {self.label} toujours perdue après {failures} essais "
                            f"({type(exc).__name__})"
                        )
                self._halt.wait(rest)
        self._close()

    def _close(self) -> None:
        conn, self._conn = self._conn, None
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()

    def _listen_once(self, failures: int) -> None:
        check_url(self.url)
        conn = self._connect(self.url, self.label)
        self._conn = conn
        self.connections += 1
        found = conn.execute(f"select 1 from pg_trigger where tgname = '{TRIGGER}'").fetchone()
        if found is None:
            raise NoNotify("déclencheurs de la migration 230 absents")
        conn.execute(f"LISTEN {CHANNEL}")
        self.gate.ok()
        if failures:
            self.log(f"  · écoute {self.label} rétablie après {failures} essai(s)")
        self.listening = True
        # Ce qui est entré en file avant l'écoute (démarrage, coupure) : un regard sur la file.
        self.kick()
        last_ping = time.monotonic()
        wall, mono = time.time(), time.monotonic()
        while not self._halt.is_set():
            for notify in conn.notifies(timeout=self.tick_s):
                self._take(notify.payload)
            now_wall, now_mono = time.time(), time.monotonic()
            if (now_wall - wall) - (now_mono - mono) > SLEEP_JUMP_S:
                raise ConnectionResetError("veille de la machine : connexion refaite")
            wall, mono = now_wall, now_mono
            if now_mono - last_ping >= self.ping_s:
                conn.execute("select 1")
                self.pings += 1
                last_ping = now_mono
