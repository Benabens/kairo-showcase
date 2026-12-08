"""Oracle Recruiting Cloud — sites `<client>.fa.<région>.oraclecloud.com/hcmUI/CandidateExperience`.

API publique du site carrière :

- liste `GET /hcmRestApi/resources/latest/recruitingCEJobRequisitions?finder=findReqs;…`
  (jusqu'à 200 annonces par page) ;
- détail `GET …/recruitingCEJobRequisitionDetails?finder=ById;Id="<id>",siteNumber=<site>`,
  qui donne la date de fin de publication : c'est la date limite de candidature.

Paramètres du registre : `host`, `site` (numéro du site, ex. `CX_1001`). Optionnels, pour
un site de plusieurs milliers d'annonces :

- `student_facets` : filtres dont TOUT le contenu est étudiant (ex. la catégorie « Seasonal
  Employee » de JPMorgan : `selectedCategoriesFacet=300000086144116`) ;
- `facets` : filtres qui resserrent sans trancher (ex. la famille « Program Analysts &
  Associate ») : le filtre de titres trie ensuite.

Sans aucun des deux : recherche des mots étudiants, puis filtre de titres. La recherche
d'Oracle est large (« intern » rend 3 700 annonces chez JPMorgan) : préférer les facettes.

Le détail porte le nom et l'adresse d'un contact : jamais lus.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote, urlsplit

from ..base import RawOpportunity
from .core import STUDENT_TERMS, BoardTarget, Stub, iso_date, offer
from .http import PoliteHttp

PROVIDER = "oracle"
_PAGE = 200
_MAX_PAGES = 30
_REST = "/hcmRestApi/resources/latest"
_SITE_RE = re.compile(
    r"([\w-]+\.fa\.(?:[\w-]+\.)?oraclecloud\.com)/hcmUI/CandidateExperience/[\w-]+/sites/([\w-]+)",
    re.IGNORECASE,
)
_JOB_RE = re.compile(r"/sites/[\w-]+/job/(\w+)")


def _public(target: BoardTarget, posting: str) -> str:
    params = target.params
    return (
        f"https://{params['host']}/hcmUI/CandidateExperience/en/sites/{params['site']}/job/{posting}"
    )


def _requisitions(http: PoliteHttp, target: BoardTarget, criterion: str) -> list[dict[str, Any]]:
    """Toutes les pages d'une recherche (`criterion` = fragment du finder, ex. un filtre)."""
    found: list[dict[str, Any]] = []
    offset = 0
    for _ in range(_MAX_PAGES):
        finder = (
            f"findReqs;siteNumber={target.params['site']},limit={_PAGE},offset={offset},"
            f"{criterion},sortBy=POSTING_DATES_DESC"
        )
        data = http.json(
            f"https://{target.params['host']}{_REST}/recruitingCEJobRequisitions"
            "?onlyData=true&expand=requisitionList.secondaryLocations"
            f"&finder={quote(finder, safe=';=,')}"
        )
        search = (data.get("items") or [{}])[0]
        batch = search.get("requisitionList") or []
        found.extend(batch)
        offset += len(batch)
        if not batch or offset >= int(search.get("TotalJobsCount") or 0):
            break
    return found


def _stub(target: BoardTarget, requisition: dict[str, Any], *, student: bool | None) -> Stub:
    posting = str(requisition["Id"])
    return Stub(
        id=posting,
        title=str(requisition.get("Title") or "").strip(),
        location=str(requisition.get("PrimaryLocation") or "").strip(),
        url=_public(target, posting),
        posted_at=iso_date(requisition.get("PostedDate")),
        student=student,
        raw={"employment_type": str(requisition.get("JobFamily") or "")},
    )


def listing(http: PoliteHttp, target: BoardTarget) -> list[Stub]:
    params = target.params
    searches: list[tuple[str, bool | None]] = [
        *((str(facet), True) for facet in params.get("student_facets") or []),
        *((str(facet), None) for facet in params.get("facets") or []),
    ]
    if target.all_titles:
        searches = [("keyword=", None)]
    elif not searches:
        searches = [
            (f'keyword="{term}"', None) for term in params.get("search_terms") or STUDENT_TERMS
        ]
    stubs: dict[str, Stub] = {}
    for criterion, student in searches:
        for requisition in _requisitions(http, target, criterion):
            if requisition.get("Id"):
                stub = _stub(target, requisition, student=student)
                stubs.setdefault(stub.id, stub)
    return list(stubs.values())


def detail(http: PoliteHttp, target: BoardTarget, stub: Stub) -> RawOpportunity:
    finder = quote(f'ById;Id="{stub.id}",siteNumber={target.params["site"]}', safe=";=,")
    data = http.json(
        f"https://{target.params['host']}{_REST}/recruitingCEJobRequisitionDetails"
        f"?expand=secondaryLocations&onlyData=true&finder={finder}"
    )
    item = (data.get("items") or [{}])[0]
    sections = (
        item.get("ExternalDescriptionStr"),
        item.get("ExternalResponsibilitiesStr"),
        item.get("ExternalQualificationsStr"),
    )
    others = [str(loc.get("Name") or "").strip() for loc in item.get("secondaryLocations") or []]
    return offer(
        target,
        title=str(item.get("Title") or stub.title),
        location=str(item.get("PrimaryLocation") or stub.location),
        url=stub.url,
        description="\n".join(str(section) for section in sections if section),
        posted_at=iso_date(item.get("ExternalPostedStartDate")) or stub.posted_at,
        deadline=iso_date(item.get("ExternalPostedEndDate")),
        employment_type=str(item.get("RequisitionType") or ""),
        workplace_type=str(item.get("WorkplaceType") or ""),
        other_locations=others,
    )


def posting_id(url: str) -> str | None:
    match = _JOB_RE.search(urlsplit(url).path)
    return match.group(1) if match else None


def detect(url: str, html: str) -> dict[str, Any] | None:
    match = _SITE_RE.search(url) or _SITE_RE.search(html)
    if not match:
        return None
    host, site = match.group(1).lower(), match.group(2)
    return {"slug": f"{host.split('.', 1)[0]}/{site}", "params": {"host": host, "site": site}}
