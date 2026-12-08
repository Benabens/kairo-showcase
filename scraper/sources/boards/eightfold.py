"""Eightfold — pages carrières `*.eightfold.ai` et domaines maison (campusjobs.mlp.com).

Deux générations d'API publiques, la même adresse d'annonce :

- **v2** `GET /api/apply/v2/jobs?domain=…&start=N` puis `/api/apply/v2/jobs/<id>` (Millennium) ;
- **PCSX** `GET /api/pcsx/search?domain=…&start=N` puis `/api/pcsx/position_details`
  (Microsoft, Morgan Stanley) : un site PCSX refuse la v2 par un 403 « Not authorized for
  PCSX », on bascule alors.

Paramètres du registre : `host` (l'hôte du site : c'est lui qui choisit le microsite, un
site campus ne rend que ses offres) et `domain` (le domaine du client chez Eightfold).
Optionnels : `microsite`, `api` (`v2` ou `pcsx`, sinon détecté), `query` (une recherche
imposée), `search_terms`.

Un site de 500 annonces au plus est lu en entier. Au-delà (Morgan Stanley, Microsoft), on
y cherche les mots étudiants, sauf s'il est réservé aux étudiants (`all_titles`).

La liste rend 10 annonces par page quel que soit `num`, et son ordre BOUGE entre deux
pages : le 12/10/2026, les cinq pages de Millennium donnaient 44 annonces distinctes et
une en double, sur 45. Le sitemap du site, lui, les nomme toutes : il complète la liste.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import parse_qs, urlsplit

from ..base import RawOpportunity
from .core import STUDENT_TERMS, BoardTarget, Stub, epoch_date, offer
from .http import PoliteHttp

PROVIDER = "eightfold"
_PAGE = 10
_MAX_PAGES = 150
_FULL_LISTING_MAX = 500
_JOB_PATH_RE = re.compile(r"/careers/job/(\d+)")
_DOMAIN_RE = re.compile(r"[?&;]domain=([a-z0-9.-]+\.[a-z]{2,})", re.IGNORECASE)


def _base(target: BoardTarget) -> str:
    return f"https://{target.params['host']}"


def _query(target: BoardTarget, **extra: Any) -> dict[str, Any]:
    params: dict[str, Any] = {"domain": target.params["domain"], **extra}
    if target.params.get("microsite"):
        params["microsite"] = target.params["microsite"]
    return params


def _url(target: BoardTarget, posting: str) -> str:
    return f"{_base(target)}/careers/job/{posting}"


def _stub(target: BoardTarget, position: dict[str, Any]) -> Stub:
    posting = str(position["id"])
    locations = position.get("locations") or []
    return Stub(
        id=posting,
        title=str(position.get("name") or "").strip(),
        location=str(position.get("location") or (locations[0] if locations else "")).strip(),
        url=_url(target, posting),
        posted_at=epoch_date(
            position.get("t_create") or position.get("postedTs") or position.get("creationTs")
        ),
        raw=position,
    )


def _pages(
    http: PoliteHttp,
    target: BoardTarget,
    *,
    query: str = "",
    api: str = "",
    full_max: int | None = None,
) -> tuple[dict[str, dict], int | None, str]:
    """Les pages d'une liste : annonces par identifiant, total annoncé, API utilisée.

    `full_max` : si le total annoncé le dépasse, on s'arrête après la première page (le
    site est trop grand pour être lu en entier — l'appelant cherchera par mots)."""
    found: dict[str, dict] = {}
    count: int | None = None
    start = 0
    for _ in range(_MAX_PAGES):
        if api != "pcsx":
            searched = {"query": query} if query else {}
            response = http.get(
                f"{_base(target)}/api/apply/v2/jobs",
                params=_query(target, num=_PAGE, start=start, **searched),
            )
            if response.status_code == 403 and "PCSX" in response.text and not api:
                api = "pcsx"
                continue
            response.raise_for_status()
            data = response.json()
            api = "v2"
        else:
            data = http.json(
                f"{_base(target)}/api/pcsx/search",
                params=_query(target, query=query, location="", start=start),
            ).get("data") or {}
        batch = data.get("positions") or []
        if data.get("count") is not None:
            count = int(data["count"])
        for position in batch:
            found.setdefault(str(position["id"]), position)
        start += len(batch)
        if not batch or (count is not None and start >= count):
            break
        if full_max is not None and count is not None and count > full_max:
            break
    return found, count, api


def _search(
    http: PoliteHttp, target: BoardTarget, *, query: str, api: str
) -> tuple[dict[str, dict], int | None, str]:
    """Une recherche, relue UNE fois si elle rend moins que le total annoncé : une annonce
    publiée pendant la lecture décale les pages (l'une passe deux fois, une autre jamais), et
    une recherche n'a pas de sitemap pour la compléter."""
    found, count, api = _pages(http, target, query=query, api=api)
    if count is not None and len(found) < count:
        again, count, api = _pages(http, target, query=query, api=api)
        found = {**again, **found}
    return found, count, api


def _sitemap_ids(http: PoliteHttp, target: BoardTarget) -> list[str]:
    response = http.get(f"{_base(target)}/careers/sitemap.xml", params=_query(target))
    if response.status_code != 200:
        return []
    return list(dict.fromkeys(_JOB_PATH_RE.findall(response.text)))


def listing(http: PoliteHttp, target: BoardTarget) -> list[Stub]:
    params = target.params
    api = str(params.get("api") or "")
    pinned = str(params.get("query") or "")
    found, count, api = _pages(
        http, target, query=pinned, api=api,
        full_max=None if target.all_titles or pinned else _FULL_LISTING_MAX,
    )
    searched = bool(pinned)
    if not searched and not target.all_titles and (count or 0) > _FULL_LISTING_MAX:
        # Trop grand pour être lu en entier : on y cherche les mots étudiants.
        searched, found = True, {}
        for term in params.get("search_terms") or STUDENT_TERMS:
            hits, _, api = _search(http, target, query=str(term), api=api)
            for posting, position in hits.items():
                found.setdefault(posting, position)
    stubs = [_stub(target, position) for position in found.values()]
    # La liste est-elle complète ? Sinon le sitemap nomme les annonces qu'elle a sautées
    # (sans titre : le détail le donnera). Une recherche n'a pas de sitemap.
    if not searched and count is not None and len(found) < count:
        for posting in _sitemap_ids(http, target):
            if posting not in found:
                found[posting] = {"id": posting}
                stubs.append(Stub(id=posting, title="", location="", url=_url(target, posting)))
    for stub in stubs:
        stub.raw = {**stub.raw, "_api": api}
    return stubs


def detail(http: PoliteHttp, target: BoardTarget, stub: Stub) -> RawOpportunity:
    api = str(stub.raw.get("_api") or target.params.get("api") or "")
    data: dict[str, Any] = {}
    if api != "pcsx":
        response = http.get(f"{_base(target)}/api/apply/v2/jobs/{stub.id}", params=_query(target))
        # Annonce connue par sa seule adresse (ajout à la main) : l'API du site ne l'est pas.
        if response.status_code == 403 and "PCSX" in response.text and not api:
            api = "pcsx"
        else:
            response.raise_for_status()
            data = response.json()
    if api == "pcsx":
        data = http.json(
            f"{_base(target)}/api/pcsx/position_details",
            params=_query(target, position_id=stub.id, hl="en"),
        ).get("data") or {}
    description = data.get("job_description") or data.get("jobDescription")
    workplace = str(data.get("work_location_option") or data.get("workLocationOption") or "")
    locations = [str(loc).strip() for loc in (data.get("locations") or []) if str(loc).strip()]
    location = str(data.get("location") or (locations[0] if locations else stub.location))
    return offer(
        target,
        title=str(data.get("name") or stub.title),
        location=location,
        url=stub.url,
        description=description,
        posted_at=epoch_date(
            data.get("t_create") or data.get("postedTs") or data.get("creationTs")
        ) or stub.posted_at,
        workplace_type=workplace,
        other_locations=locations,
    )


def posting_id(url: str) -> str | None:
    parts = urlsplit(url)
    match = _JOB_PATH_RE.search(parts.path)
    if match:
        return match.group(1)
    pid = parse_qs(parts.query).get("pid", [""])[0]
    return pid if pid.isdigit() and parts.path.rstrip("/").endswith("/careers") else None


def detect(url: str, html: str) -> dict[str, Any] | None:
    """Un site Eightfold se reconnaît à son hôte `*.eightfold.ai` ou, sur un domaine maison,
    aux liens `eightfold.ai` de sa page. Le `domain` du client est dans l'URL ou la page."""
    parts = urlsplit(url)
    host = parts.netloc.lower()
    if not host.endswith(".eightfold.ai") and "eightfold.ai" not in html:
        return None
    domain = _DOMAIN_RE.search(f"?{parts.query}") or _DOMAIN_RE.search(html)
    if not domain:
        return None
    return {"slug": host, "params": {"host": host, "domain": domain.group(1).lower()}}
