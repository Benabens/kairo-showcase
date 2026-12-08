"""Collecteur des pages carrières : il parcourt le registre entreprise → plateforme.

Cette source ne scrape pas les interfaces LinkedIn/Indeed. Elle interroge, pour chaque
board du registre (`registry.yaml` + table `source_registry`), l'API publique de sa
plateforme :

- Greenhouse, Lever, Ashby, SmartRecruiters — lus ici même, par leur API de job board ;
- Eightfold, Workday, Oracle Recruiting Cloud, sites maison — un connecteur par plateforme
  dans `sources/boards/`.

Tout passe par le client poli (1 requête/s par hôte, robots.txt, identité KairoBot), sauf
SmartRecruiters : le robots.txt de son API interdit les robots (`Disallow: /`, relevé du
12/10/2026) et le board déjà collecté (Ubisoft) reste lu comme avant — à trancher
(docs/SOURCES.md § 10). Aucun nouveau board SmartRecruiters n'est accepté.

Le filtrage des titres se fait avant le scoring afin de garder le volume et le coût LLM
sous contrôle ; un board réservé aux étudiants (`all_titles`) est collecté en entier.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from typing import Any

import httpx

from .base import RawOpportunity, Source
from .boards import CONNECTORS
from .boards.core import BoardTarget, classify, collect, is_student
from .boards.core import iso_date as _iso_date
from .boards.core import plain_text as _plain_text
from .boards.http import PoliteHttp

_RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})
# Lus par le client poli, comme les connecteurs. SmartRecruiters : voir l'en-tête.
_POLITE_PROVIDERS = frozenset({"greenhouse", "lever", "ashby"})
_SPACE_RE = re.compile(r"\s+")

__all__ = ["ATSBoardsSource", "BoardTarget", "Listing"]


@dataclass(frozen=True, slots=True)
class Listing:
    """Ce qu'un board a listé à ce scan, AVANT le filtre de titres : les adresses de ses
    annonces ouvertes. `complete` : la plateforme rend sa liste entière (Greenhouse, Lever,
    Ashby) — une annonce absente y est retirée ; un connecteur peut ne lire qu'une recherche
    ou s'arrêter à N pages : l'absence d'une annonce s'y vérifie une par une."""

    complete: bool
    urls: tuple[str, ...]


def _amount(value: Any) -> int | None:
    try:
        return int(float(value)) if value is not None else None
    except (TypeError, ValueError):
        return None


def _normalized(value: str) -> str:
    return _SPACE_RE.sub(" ", re.sub(r"[^\w]+", " ", value.casefold())).strip()


def _location_name(value: Any) -> str:
    if isinstance(value, dict):
        return str(value.get("fullLocation") or value.get("name") or "").strip()
    if isinstance(value, list):
        return ", ".join(str(part).strip() for part in value if str(part).strip())
    return str(value or "").strip()


def _reads_cap(target: BoardTarget) -> int | None:
    """`params.max_reads` du registre : au plus tant de détails lus par passe."""
    value = target.params.get("max_reads")
    return int(value) if value else None


class ATSBoardsSource(Source):
    """Agrège les boards ATS configurés, sans faire échouer le run global."""

    name = "ats"

    def __init__(
        self,
        config: dict[str, Any],
        *,
        targets: list[BoardTarget] | None = None,
        http: PoliteHttp | None = None,
        transport: httpx.BaseTransport | None = None,
        known_urls: set[str] | frozenset[str] = frozenset(),
        memory: bool = False,
    ) -> None:
        """`targets` : les boards à parcourir (le registre) ; défaut, la clé `ats.boards`
        de la configuration. `known_urls` : annonces déjà au catalogue, ou lues et écartées,
        dont le détail n'est pas redemandé (une requête par annonce chez les connecteurs).
        `memory` : la mémoire des annonces écartées (migration 171) est là ; sans elle, un
        board qui l'exige (`params.needs_memory`) n'est pas lu."""
        super().__init__()
        ats = config.get("ats") or {}
        self.enabled = bool(ats.get("enabled", True))
        self.timeout_seconds = float(ats.get("timeout_seconds", 20))
        self.retries = max(0, int(ats.get("retries", 2)))
        self.max_results_per_board = max(1, int(ats.get("max_results_per_board", 250)))
        self.title_terms = tuple(
            term for term in (_normalized(str(v)) for v in ats.get("include_title_terms", []))
            if term
        )
        self.targets = targets if targets is not None else [
            BoardTarget(
                provider=str(row.get("provider", "")).strip().lower(),
                name=str(row.get("name", "")).strip(),
                slug=str(row.get("slug", "")).strip(),
                region=str(row.get("region", "global")).strip().lower(),
            )
            for row in ats.get("boards", [])
            if row.get("enabled", True) and row.get("provider") and row.get("slug")
        ]
        self._http = http
        self._transport = transport
        self._known_urls = frozenset(known_urls)
        self._memory = memory
        # Par source : les annonces lues puis écartées à ce scan (l'ingestion les retient).
        self.dropped: dict[str, list[str]] = {}
        # Par source (`ats:<fournisseur>:<slug>`) : ce que le board a listé à ce scan. Un board
        # en panne n'y est pas — il ne dit rien des annonces qu'on lui connaît.
        self.listings: dict[str, Listing] = {}
        self._listed: list[str] = []

    def fetch(self) -> list[RawOpportunity]:
        if not self.enabled or not self.targets:
            return []

        out: list[RawOpportunity] = []
        boards: dict[str, dict[str, Any]] = {}
        headers = {
            "Accept": "application/json",
            "User-Agent": "KairoOpportunityCrawler/0.1 (+https://kairocareer.app)",
        }
        polite = self._http or PoliteHttp(timeout=self.timeout_seconds, retries=self.retries)
        with httpx.Client(
            headers=headers,
            timeout=self.timeout_seconds,
            follow_redirects=True,
            transport=self._transport,
        ) as client:
            for target in self.targets:
                started = time.monotonic()
                requests_before = sum(polite.requests.values())
                errors_before = len(self.errors)
                board: dict[str, Any] = {"kept": 0}
                try:
                    handler = getattr(self, f"_fetch_{target.provider}", None)
                    connector = CONNECTORS.get(target.provider)
                    self._listed = []
                    if handler is not None:
                        via = polite if target.provider in _POLITE_PROVIDERS else client
                        items = handler(via, target)[: self.max_results_per_board]
                        if via is polite:
                            board["requests"] = sum(polite.requests.values()) - requests_before
                        complete = target.provider in _POLITE_PROVIDERS
                    elif connector is not None:
                        if target.params.get("needs_memory") and not self._memory:
                            raise RuntimeError(
                                "mémoire des annonces lues absente (migration 171) : board "
                                "non lu, il relirait chaque jour toutes ses annonces"
                            )
                        dropped: list[str] = []
                        items = collect(
                            connector,
                            polite,
                            target,
                            wanted=lambda title, t=target: self._wanted(t, title),
                            errors=self.errors,
                            limit=self.max_results_per_board,
                            known=self._known_urls,
                            counts=board,
                            listed=self._listed,
                            dropped=dropped,
                            max_reads=_reads_cap(target),
                        )
                        if dropped:
                            self.dropped[target.source] = dropped
                        board["requests"] = sum(polite.requests.values()) - requests_before
                        # Une liste que le connecteur sait entière (un sitemap) dit qu'une
                        # annonce absente est partie ; une recherche paginée, non.
                        complete = bool(getattr(connector, "COMPLETE_LISTING", False))
                    else:
                        raise ValueError(f"fournisseur inconnu: {target.provider}")
                    out.extend(items)
                    board["kept"] = len(items)
                    if self._listed or complete:
                        self.listings[target.source] = Listing(
                            complete, tuple(dict.fromkeys(u for u in self._listed if u))
                        )
                except Exception as exc:  # noqa: BLE001 - une entreprise ne bloque jamais les autres
                    board["error"] = f"{type(exc).__name__}: {exc}"[:300]
                    self.errors.append(f"{target.source} — {type(exc).__name__}: {exc}")
                board["errors"] = len(self.errors) - errors_before
                board["seconds"] = round(time.monotonic() - started, 1)
                boards[target.source] = board
        if self._http is None:
            polite.close()
        self.stats["boards"] = boards
        return out

    def _wanted(self, target: BoardTarget, title: str) -> bool:
        """Une annonce est gardée si son board est réservé aux étudiants (`all_titles`, quel que
        soit le fournisseur) ou si son titre passe le filtre commun (`_matches`). Un board
        `students_only` (une liste sans titres, lue annonce par annonce : Meta) ne garde que
        les annonces étudiantes — le filtre commun y laisserait entrer tous ses postes."""
        if target.params.get("students_only"):
            return is_student(title)
        return target.all_titles or self._matches(title)

    def _matches(self, title: str) -> bool:
        """Titre gardé : celui d'un étudiant (stage, programme, premier poste), ou un des
        termes de la configuration."""
        if not self.title_terms or is_student(title):
            return True
        normalized = f" {_normalized(title)} "
        return any(f" {term} " in normalized for term in self.title_terms)

    @staticmethod
    def _kind(title: str, employment_type: str = "") -> str:
        """Le même classement que les connecteurs (`core.classify`) : stage, programme, emploi."""
        return classify(title, employment_type)

    @staticmethod
    def _remote(location: str, workplace_type: str = "") -> bool:
        text = f"{location} {workplace_type}".casefold()
        return "remote" in text or "télétravail" in text

    def _json(
        self,
        client: httpx.Client | PoliteHttp,
        url: str,
        params: dict[str, Any] | None = None,
    ) -> Any:
        if isinstance(client, PoliteHttp):  # il réessaie et espace lui-même
            return client.json(url, params=params)
        last_error: Exception | None = None
        for attempt in range(self.retries + 1):
            try:
                response = client.get(url, params=params)
                if response.status_code in _RETRYABLE_STATUS and attempt < self.retries:
                    time.sleep(0.5 * (2**attempt))
                    continue
                response.raise_for_status()
                return response.json()
            except (httpx.HTTPError, ValueError) as exc:
                last_error = exc
                if attempt < self.retries:
                    time.sleep(0.5 * (2**attempt))
        raise RuntimeError(str(last_error or "réponse API illisible"))

    def _fetch_greenhouse(
        self, client: httpx.Client, target: BoardTarget
    ) -> list[RawOpportunity]:
        data = self._json(
            client,
            f"https://boards-api.greenhouse.io/v1/boards/{target.slug}/jobs",
            {"content": "true"},
        )
        items: list[RawOpportunity] = []
        self._listed = [str(job.get("absolute_url") or "").strip() for job in data.get("jobs", [])]
        for job in data.get("jobs", []):
            title = str(job.get("title") or "").strip()
            if not title or not self._wanted(target, title):
                continue
            location = _location_name(job.get("location")) or "Non précisé"
            items.append(
                RawOpportunity(
                    title=title,
                    company=target.name or target.slug,
                    location=location,
                    remote=self._remote(location),
                    url=str(job.get("absolute_url") or "").strip(),
                    description=_plain_text(job.get("content")) or None,
                    salary_min=None,
                    salary_max=None,
                    currency=None,
                    source=f"ats:greenhouse:{target.slug}",
                    posted_at=None,
                    kind=self._kind(title),
                )
            )
        return items

    def _fetch_lever(self, client: httpx.Client, target: BoardTarget) -> list[RawOpportunity]:
        host = "api.eu.lever.co" if target.region == "eu" else "api.lever.co"
        data = self._json(client, f"https://{host}/v0/postings/{target.slug}", {"mode": "json"})
        items: list[RawOpportunity] = []
        self._listed = [str(job.get("hostedUrl") or "").strip() for job in data]
        for job in data:
            title = str(job.get("text") or "").strip()
            if not title or not self._wanted(target, title):
                continue
            categories = job.get("categories") or {}
            all_locations = job.get("allLocations") or []
            location = _location_name(all_locations) or _location_name(categories.get("location"))
            location = location or "Non précisé"
            workplace_type = str(job.get("workplaceType") or "")
            salary = job.get("salaryRange") or {}
            description = job.get("descriptionPlain") or job.get("description")
            items.append(
                RawOpportunity(
                    title=title,
                    company=target.name or target.slug,
                    location=location,
                    remote=self._remote(location, workplace_type),
                    url=str(job.get("hostedUrl") or job.get("applyUrl") or "").strip(),
                    description=_plain_text(description) or None,
                    salary_min=_amount(salary.get("min")),
                    salary_max=_amount(salary.get("max")),
                    currency=str(salary.get("currency") or "").strip() or None,
                    source=f"ats:lever:{target.slug}",
                    posted_at=_iso_date(job.get("createdAt")),
                    kind=self._kind(title, str(categories.get("commitment") or "")),
                )
            )
        return items

    def _fetch_ashby(self, client: httpx.Client, target: BoardTarget) -> list[RawOpportunity]:
        data = self._json(client, f"https://api.ashbyhq.com/posting-api/job-board/{target.slug}")
        items: list[RawOpportunity] = []
        self._listed = [
            str(job.get("jobUrl") or "").strip()
            for job in data.get("jobs", [])
            if job.get("isListed", True)
        ]
        for job in data.get("jobs", []):
            title = str(job.get("title") or "").strip()
            if not title or not job.get("isListed", True) or not self._wanted(target, title):
                continue
            location = _location_name(job.get("location")) or "Non précisé"
            workplace_type = str(job.get("workplaceType") or "")
            employment_type = str(job.get("employmentType") or "")
            items.append(
                RawOpportunity(
                    title=title,
                    company=target.name or target.slug,
                    location=location,
                    remote=self._remote(location, workplace_type),
                    url=str(job.get("jobUrl") or job.get("applyUrl") or "").strip(),
                    description=_plain_text(job.get("descriptionPlain")) or None,
                    salary_min=None,
                    salary_max=None,
                    currency=None,
                    source=f"ats:ashby:{target.slug}",
                    posted_at=_iso_date(job.get("publishedAt")),
                    kind=self._kind(title, employment_type),
                )
            )
        return items

    def _fetch_smartrecruiters(
        self, client: httpx.Client, target: BoardTarget
    ) -> list[RawOpportunity]:
        base = f"https://api.smartrecruiters.com/v1/companies/{target.slug}/postings"
        summaries: list[dict[str, Any]] = []
        offset = 0
        limit = 100
        while True:
            data = self._json(client, base, {"limit": limit, "offset": offset})
            batch = data.get("content", [])
            summaries.extend(job for job in batch if self._matches(str(job.get("name") or "")))
            offset += len(batch)
            if not batch or offset >= int(data.get("totalFound") or 0):
                break

        items: list[RawOpportunity] = []
        for summary in summaries[: self.max_results_per_board]:
            job_id = str(summary.get("id") or "").strip()
            if not job_id:
                continue
            try:
                job = self._json(client, f"{base}/{job_id}")
            except Exception as exc:  # noqa: BLE001 - un détail cassé ne bloque pas le board
                self.errors.append(
                    f"ats:smartrecruiters:{target.slug}:{job_id} — "
                    f"{type(exc).__name__}: {exc}"
                )
                continue
            title = str(job.get("name") or summary.get("name") or "").strip()
            location_data = job.get("location") or summary.get("location") or {}
            location = _location_name(location_data) or "Non précisé"
            sections = ((job.get("jobAd") or {}).get("sections") or {}).values()
            description = "\n".join(
                _plain_text(section.get("text"))
                for section in sections
                if isinstance(section, dict) and section.get("text")
            )
            employment = (job.get("typeOfEmployment") or {}).get("label") or ""
            remote = bool(location_data.get("remote")) or self._remote(location)
            items.append(
                RawOpportunity(
                    title=title,
                    company=target.name or (job.get("company") or {}).get("name") or target.slug,
                    location=location,
                    remote=remote,
                    url=str(job.get("postingUrl") or job.get("applyUrl") or "").strip(),
                    description=description or None,
                    salary_min=None,
                    salary_max=None,
                    currency=None,
                    source=f"ats:smartrecruiters:{target.slug}",
                    posted_at=_iso_date(job.get("releasedDate") or summary.get("releasedDate")),
                    kind=self._kind(title, str(employment)),
                )
            )
        return items
