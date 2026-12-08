"""Workday — sites `<client>.wdN.myworkdayjobs.com/<site>`.

API publique du site carrière (celle que la page appelle) :

- liste `POST /wday/cxs/<client>/<site>/jobs` `{appliedFacets, limit, offset, searchText}`,
  20 annonces par page au plus ; `total` n'est rendu que sur la première page (0 ensuite) et
  plafonne à 2 000. Une liste qui rend moins que ce total est relue une fois (pages décalées
  par une publication en cours de lecture : 206 annonces lues pour 215 le 12/10/2026) ;
- détail `GET /wday/cxs/<client>/<site><externalPath>`.

Paramètres du registre : `host`, `tenant`, `site`.

Un site Workday compte souvent des milliers d'annonces. Plutôt que tout lire, on demande
au site CE QU'IL range lui-même chez les étudiants : les valeurs de facette dont le libellé
le dit (« Intern (Fixed Term) », « New College Graduate », « Univ Employment »…). Ces
annonces passent sans filtre de titres — un poste « Software QA Engineer » de la facette
« New College Graduate » est bien un premier emploi. Site sans facette de ce genre :
recherche plein texte des mots étudiants, puis filtre de titres.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlsplit

from ..base import RawOpportunity
from .core import STUDENT_TERMS, BoardTarget, Stub, classify, iso_date, offer
from .http import PoliteHttp

PROVIDER = "workday"
_PAGE = 20
_MAX_PAGES = 150
_TOTAL_CAP = 2000
_READINGS = 2  # une lecture, et une relecture si la liste est incomplète
_HOST_RE = re.compile(r"([\w-]+)\.(wd\d+)\.myworkdayjobs\.com", re.IGNORECASE)
_SITE_RE = re.compile(
    r"([\w-]+\.wd\d+\.myworkdayjobs\.com)/(?:[a-z]{2}-[A-Z]{2}/)?([A-Za-z0-9_-]+)", re.IGNORECASE
)
_LOCALE_RE = re.compile(r"^[a-z]{2}-[A-Z]{2}$")
# Libellé d'une valeur de facette que le site range chez les étudiants. Mots entiers :
# « Internal Audit » et « International Sales » ne sont pas des stages.
_STUDENT_FACET_RE = re.compile(
    r"(?i)\binterns?\b|\binternships?\b|\bgraduates?\b|\bstudents?\b|\buniv(?:ersity)?\b|"
    r"\bcampus\b|\bapprentice(?:s|ship)?\b|\btrainees?\b|\bearly careers?\b|\bco-?op\b|"
    r"\bnew college\b|\bstagiaires?\b|\balternan(?:t|ts|ce)\b"
)
# Une facette de LIEU n'est jamais étudiante (« University Park », « Campus Paris »).
_PLACE_FACET_RE = re.compile(r"(?i)location|country|city|site|region|office")
_VAGUE_FACET_RE = re.compile(r"(?i)\buniv|\bcampus|\bstudent|\bearly career")


def _api(target: BoardTarget) -> str:
    params = target.params
    return f"https://{params['host']}/wday/cxs/{params['tenant']}/{params['site']}"


def _public(target: BoardTarget) -> str:
    return f"https://{target.params['host']}/{target.params['site']}"


def _page(
    http: PoliteHttp, target: BoardTarget, *, facets: dict[str, list[str]], text: str, offset: int
) -> dict[str, Any]:
    return http.json(
        f"{_api(target)}/jobs",
        body={"appliedFacets": facets, "limit": _PAGE, "offset": offset, "searchText": text},
    )


def _stub(target: BoardTarget, posting: dict[str, Any], **flags: Any) -> Stub | None:
    path = str(posting.get("externalPath") or "")
    title = str(posting.get("title") or "").strip()
    if not path or not title:
        return None
    return Stub(
        id=posting_id(path) or path,
        title=title,
        location=str(posting.get("locationsText") or "").strip(),
        url=f"{_public(target)}{path}",
        student=flags.get("student"),
        raw={"employment_type": flags.get("employment_type", "")},
    )


def _all_pages(
    http: PoliteHttp,
    target: BoardTarget,
    first: dict[str, Any] | None = None,
    *,
    facets: dict[str, list[str]] | None = None,
    text: str = "",
) -> list[dict[str, Any]]:
    """Toutes les pages d'une liste. Une annonce publiée ou retirée pendant la lecture décale
    les pages (une annonce passe deux fois, une autre jamais) : si la liste rend moins
    d'annonces que le total annoncé, elle est relue UNE fois et les deux lectures s'ajoutent."""
    found: dict[str, dict[str, Any]] = {}
    for reading in range(_READINGS):
        total: int | None = None
        offset = 0
        for _ in range(_MAX_PAGES):
            if first is not None and offset == 0 and reading == 0:
                data = first
            else:
                data = _page(http, target, facets=facets or {}, text=text, offset=offset)
            batch = data.get("jobPostings") or []
            if total is None:
                total = int(data.get("total") or 0)
            for posting in batch:
                found.setdefault(str(posting.get("externalPath") or len(found)), posting)
            offset += _PAGE
            # `total` plafonne à 2 000 : au plafond, seule une page vide dit la fin.
            if not batch or (total < _TOTAL_CAP and offset >= total):
                break
        if total is None or total >= _TOTAL_CAP or len(found) >= total:
            break
    return list(found.values())


def _student_facets(first: dict[str, Any]) -> list[tuple[str, str, str]]:
    """Valeurs de facette que le site range chez les étudiants : (paramètre, id, libellé)."""
    found = []
    for facet in first.get("facets") or []:
        if _PLACE_FACET_RE.search(str(facet.get("facetParameter") or "")):
            continue
        for value in facet.get("values") or []:
            label = str(value.get("descriptor") or "")
            if value.get("id") and _STUDENT_FACET_RE.search(label):
                found.append((str(facet.get("facetParameter") or ""), str(value["id"]), label))
    # Du plus précis au plus vague : une annonce rangée sous « Intern » ET sous « Univ
    # Employment » garde le libellé qui dit son type.
    def vagueness(facet: tuple[str, str, str]) -> int:
        if classify("", facet[2]) == "internship":
            return 0
        return 2 if _VAGUE_FACET_RE.search(facet[2]) else 1

    return sorted((f for f in found if f[0]), key=vagueness)


def listing(http: PoliteHttp, target: BoardTarget) -> list[Stub]:
    first = _page(http, target, facets={}, text="", offset=0)
    stubs: dict[str, Stub] = {}

    def keep(postings: list[dict[str, Any]], **flags: Any) -> None:
        for posting in postings:
            stub = _stub(target, posting, **flags)
            if stub is not None:
                stubs.setdefault(stub.id, stub)

    if target.all_titles:
        keep(_all_pages(http, target, first))
        return list(stubs.values())
    facets = _student_facets(first)
    if facets:
        for parameter, value_id, label in facets:
            keep(
                _all_pages(http, target, facets={parameter: [value_id]}),
                student=True,
                employment_type=label,
            )
    else:
        for term in target.params.get("search_terms") or STUDENT_TERMS:
            keep(_all_pages(http, target, text=str(term)))
    return list(stubs.values())


def detail(http: PoliteHttp, target: BoardTarget, stub: Stub) -> RawOpportunity:
    # Le chemin de l'annonce, sans la langue ni les paramètres qu'une adresse collée porte.
    path = "/job/" + urlsplit(stub.url).path.split("/job/", 1)[-1].strip("/")
    info = http.json(f"{_api(target)}{path}").get("jobPostingInfo") or {}
    others = [str(loc).strip() for loc in (info.get("additionalLocations") or [])]
    return offer(
        target,
        title=str(info.get("title") or stub.title),
        location=str(info.get("location") or stub.location),
        url=stub.url,
        description=info.get("jobDescription"),
        posted_at=iso_date(info.get("startDate")),
        deadline=iso_date(info.get("endDate")),
        employment_type=str(stub.raw.get("employment_type") or ""),
        workplace_type=str(info.get("remoteType") or ""),
        other_locations=others,
    )


def posting_id(url: str) -> str | None:
    """Numéro de réquisition : ce qui suit le dernier `_` du chemin (`…_JR2027260-1`)."""
    if "://" in url:  # une adresse complète : seulement sur un hôte Workday
        parts = urlsplit(url)
        if not (parts.hostname or "").lower().endswith(".myworkdayjobs.com"):
            return None
        path = parts.path
    else:  # le chemin seul, tel que la liste du site le donne
        path = url.split("?", 1)[0]
    last = path.rstrip("/").rsplit("/", 1)[-1]
    return last.rsplit("_", 1)[1] if "/job/" in f"{path}/" and "_" in last else None


def detect(url: str, html: str) -> dict[str, Any] | None:
    match = _SITE_RE.search(url) or _SITE_RE.search(html)
    if not match:
        return None
    host, site = match.group(1).lower(), match.group(2)
    if _LOCALE_RE.match(site) or site.lower() in ("wday", "job"):
        return None
    tenant = _HOST_RE.match(host).group(1)
    return {
        "slug": f"{tenant}/{site}",
        "params": {"host": host, "tenant": tenant, "site": site},
    }
