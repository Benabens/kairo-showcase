"""Jibe — les sites carrière d'iCIMS (`careers.sig.com` chez Susquehanna).

API publique du site (celle que sa page appelle) :
`GET /api/jobs?page=N&limit=…[&categories=<nom>]`. Chaque annonce arrive avec son texte :
pas de requête de détail.

Paramètre du registre : `host`.

Le site range lui-même ses annonces en catégories (« Interns + Co-ops », « New Graduates »,
« Student Discovery Program », « Experienced Professionals » chez Susquehanna). On ne lit que
celles dont le nom dit « étudiant » : ces annonces passent sans filtre de titres. Site sans
catégorie de ce genre : tout est listé, le filtre de titres trie.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlsplit

from ..base import RawOpportunity
from .core import BoardTarget, Stub, iso_date, offer
from .http import PoliteHttp

PROVIDER = "jibe"
_PAGE = 100
_MAX_PAGES = 50
_JOB_RE = re.compile(r"^/jobs/([\w-]+)$")
_STUDENT_CATEGORY_RE = re.compile(
    r"(?i)\binterns?\b|\binternships?\b|\bco-?ops?\b|\bgraduates?\b|\bstudents?\b|\bcampus\b|"
    r"\buniversity\b|\bapprentice(?:s|ship)?\b|\btrainees?\b|\bearly careers?\b"
)


def _api(target: BoardTarget) -> str:
    return f"https://{target.params['host']}/api/jobs"


def _pages(
    http: PoliteHttp,
    target: BoardTarget,
    first: dict[str, Any] | None = None,
    *,
    category: str | None = None,
) -> list[dict[str, Any]]:
    jobs: list[dict[str, Any]] = []
    for page in range(1, _MAX_PAGES + 1):
        if first is not None and page == 1:
            data = first
        else:
            params: dict[str, Any] = {"page": page, "limit": _PAGE}
            if category is not None:
                params["categories"] = category
            data = http.json(_api(target), params=params)
        batch = [job.get("data") or {} for job in data.get("jobs") or []]
        jobs.extend(batch)
        if not batch or len(jobs) >= int(data.get("totalCount") or 0):
            break
    return jobs


def _stub(target: BoardTarget, job: dict[str, Any], *, category: str | None) -> Stub | None:
    slug = str(job.get("slug") or job.get("req_id") or "").strip()
    title = str(job.get("title") or "").strip()
    if not slug or not title:
        return None
    return Stub(
        id=slug,
        title=title,
        location=str(job.get("full_location") or job.get("city") or "").strip(),
        url=f"https://{target.params['host']}/jobs/{slug}",
        posted_at=iso_date(job.get("posted_date")),
        student=True if category else None,
        raw={
            "description": "\n".join(
                str(part) for part in (job.get("description"), job.get("qualifications")) if part
            ),
            "employment_type": category or "",
        },
    )


def listing(http: PoliteHttp, target: BoardTarget) -> list[Stub]:
    first = http.json(_api(target), params={"page": 1, "limit": _PAGE})
    names = [
        str(category.get("category") or "")
        for category in ((first.get("filter") or {}).get("categories") or {}).get("all") or []
    ]
    student = [name for name in names if _STUDENT_CATEGORY_RE.search(name)]
    stubs: dict[str, Stub] = {}
    if target.all_titles or not student:
        searches: list[tuple[str | None, list[dict[str, Any]]]] = [
            (None, _pages(http, target, first))
        ]
    else:
        searches = [(name, _pages(http, target, category=name)) for name in student]
    for category, jobs in searches:
        for job in jobs:
            stub = _stub(target, job, category=category)
            if stub is not None:
                stubs.setdefault(stub.id, stub)
    return list(stubs.values())


def detail(http: PoliteHttp, target: BoardTarget, stub: Stub) -> RawOpportunity:
    return offer(
        target,
        title=stub.title,
        location=stub.location,
        url=stub.url,
        description=stub.raw.get("description"),
        posted_at=stub.posted_at,
        employment_type=str(stub.raw.get("employment_type") or ""),
    )


def posting_id(url: str) -> str | None:
    match = _JOB_RE.match(urlsplit(url).path.rstrip("/"))
    return match.group(1) if match else None


def detect(url: str, html: str) -> dict[str, Any] | None:
    """Un site Jibe se reconnaît à l'attribut `data-jibe-…` de sa page."""
    host = (urlsplit(url).hostname or "").lower()
    if not host or "data-jibe-" not in html:
        return None
    return {"slug": host, "params": {"host": host}}
