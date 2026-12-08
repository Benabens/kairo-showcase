"""Talentsoft (Cegid) — sites carrière `<client>.talent-soft.com` ou sur le domaine de
l'employeur (`www.emploi.cea.fr`, `jobs.groupe-psa.com`).

Pas d'API : la liste et la fiche sont des pages HTML, lues telles que le site les sert.

- liste `GET https://<host>/offre-de-emploi/liste-offres.aspx[?changefacet=1&facet_Contract=<n>
  [&page=N]]&LCID=<langue>`, dix offres par page ; le titre de la page annonce le total ;
- fiche `GET https://<host>/offre-de-emploi/emploi-<titre en clair>_<numéro>.aspx` : une suite
  de champs étiquetés (`<h3>libellé</h3>` puis un bloc `id="fld…"`).

Paramètre du registre : `host`. Les pages sont demandées en français (`LCID=1036`) : les
libellés lus (contrats, champs) sont ceux-là.

Le site range lui-même ses offres par CONTRAT (facette de la liste) : on ne lit que les
contrats étudiants, reconnus par leur libellé ENTIER (« Stage », « Alternance »,
« Apprentissage », « Contrat prof. », « VIE », « Contrat VIE »), jamais les CDI ni les thèses.
Une liste qui annonce des offres et n'en montre aucune est une erreur, pas un board vide.
Aucun nom de personne n'est repris : un champ dont le libellé désigne une personne (contact,
recruteur, tuteur…) est laissé de côté.

La date de parution n'est donnée que par certains clients (Framatome ; ni le CEA ni
Stellantis), et dans la langue de l'OFFRE : « 13/10/2026 », « 18.06.2026 », « 9/29/2026 ».
Elle n'est reprise que si jour et mois se départagent ; sinon elle reste vide, jamais inventée.

Le lieu d'une fiche : la ville (à défaut le site : chaque client nomme ses champs), puis la
zone géographique du site, que la fiche donne de la plus large à la plus précise (« Europe,
France, Ile-de-France, Yvelines (78) ») et qu'on retourne. La ville reste en tête, le pays
s'y lit.
"""

from __future__ import annotations

import html
import math
import re
from datetime import date
from typing import Any, NamedTuple
from urllib.parse import parse_qs, urlsplit

from ..base import RawOpportunity
from .core import BoardTarget, Stub, offer, plain_text
from .http import PoliteHttp

PROVIDER = "talentsoft"
_LIST = "/offre-de-emploi/liste-offres.aspx"
_LCID = 1036  # le français
_PAGE = 10
_MAX_PAGES = 150
_FACET_RE = re.compile(r'facet_Contract=(\d+)"[^>]*>\s*([^<(]+?)\s*\((\d+)\)\s*</a>')
# Contrats qu'un étudiant peut prendre, par leur libellé entier : « Fonctionnaire stagiaire »,
# « Contrat projet », « Assurance vie », une thèse ou un post-doctorat n'en sont pas.
_STUDENT_CONTRACT_RE = re.compile(
    r"(?i)stages?|alternances?|apprentissages?|contrats? d['’]apprentissage|"
    r"contrats? de professionnalisation|contrats? prof?\.?|(?:contrats? )?v\.?i\.?e\.?"
)
_TOTAL_RE = re.compile(r"\((\d+)\s+offres?,\s*page\s+\d+\)")
_CARD_RE = re.compile(r'<div class="ts-offer-card Layer".*?</ul>', re.S)
_CARD_LINK_RE = re.compile(
    r'class="ts-offer-card__title-link[^"]*"\s+href="([^"]+_(\d+)\.aspx)"[^>]*>(.*?)</a>', re.S
)
_ITEM_RE = re.compile(r"<li[^>]*>(.*?)</li>", re.S)
# Une fiche : `<h3>libellé</h3>` puis le champ, jusqu'au titre suivant.
_FIELD_RE = re.compile(r"<h3>\s*(.*?)\s*</h3>(.*?)(?=<h[23][ >]|\Z)", re.S)
_FIELD_ID_RE = re.compile(r'id="(fld\w+)"')
_LINE_BREAK_RE = re.compile(r"(?i)<br\s*/?>|</p>|</li>|</div>")
# Libellés qu'un client donne à un champ qui désigne une personne : jamais repris.
_PERSON_LABEL_RE = re.compile(
    r"(?i)contact|recruteu|chargée? de recrutement|interlocut|manager|"
    r"responsable hi[ée]rarchique|tuteur|tutrice|encadrant|ma[iî]tre de stage|demandeur|"
    r"courriel|e-?mail|\bmail\b|t[ée]l[ée]phone|\bt[ée]l\b"
)
# Les deux formes d'adresse d'une offre (français, anglais) ; la troisième est celle des flux.
_OFFER_PATH_RE = re.compile(r"(?i)^/(?:offre-de-emploi/emploi|job/job)-[^/]*_(\d+)\.aspx$")
_FEED_PATH = "/pages/offre/detailoffre.aspx"
_PUBLISHED_RE = re.compile(
    r'ts-offer-page__maj-date"[^>]*>\s*<h3>\s*(.*?)\s*</h3>\s*([^<]+?)\s*<', re.S
)
_SHOWN_DATE_RE = re.compile(r"(\d{1,2})[./](\d{1,2})[./](\d{4})")
# Libellés des langues qui écrivent le jour d'abord (français, allemand).
_DAY_FIRST_LABEL_RE = re.compile(r"(?i)parution|veröffentlichung")
_TITLE = "fldjobdescription_jobtitle"
_CONTRACT = "fldjobdescription_contract"
_CITY = "fldlocation_joblocation"
_AREA = "fldlocation_location_geographicalareacollection"
# Champ libre du bloc « lieu » qui tient lieu de ville quand le site n'a pas de champ « Ville »
# (« Site » chez Framatome) ; « Site internet » ou « Lieu de formation » n'en sont pas.
_PLACE_LABEL_RE = re.compile(r"(?i)(?:ville|site|lieu)(?: de travail| du poste)?")


class _Field(NamedTuple):
    """Un champ d'une fiche : son libellé, son texte, et le HTML dont il vient."""

    label: str
    text: str
    raw: str


def _get(http: PoliteHttp, target: BoardTarget, path: str, **params: Any) -> str:
    response = http.get(f"https://{target.params['host']}{path}", params={**params, "LCID": _LCID})
    response.raise_for_status()
    return response.text


def _student_contracts(page: str) -> list[tuple[str, str]]:
    """Les contrats étudiants de la facette « Contrat » d'une page de liste : (numéro, libellé)."""
    found: dict[str, str] = {}
    for number, label, _count in _FACET_RE.findall(page):
        label = plain_text(label)
        if _STUDENT_CONTRACT_RE.fullmatch(label):
            found.setdefault(number, label)
    return list(found.items())


def _cards(page: str, contract: str) -> list[Stub]:
    stubs = []
    for card in _CARD_RE.findall(page):
        link = _CARD_LINK_RE.search(card)
        if not link:
            continue
        # Les lignes de la carte : référence, contrat, département, ville.
        items = [plain_text(item) for item in _ITEM_RE.findall(card)]
        places = [item for item in items[2:] if item][::-1]
        stubs.append(
            Stub(
                id=link.group(2),
                title=plain_text(link.group(3)),
                location=", ".join(places),
                url=html.unescape(link.group(1)),
                student=True,
                raw={"employment_type": contract},
            )
        )
    return stubs


def listing(http: PoliteHttp, target: BoardTarget) -> list[Stub]:
    host = target.params["host"]
    contracts = _student_contracts(_get(http, target, _LIST))
    if not contracts:
        raise ValueError("talentsoft : la liste ne montre plus de contrat étudiant")
    stubs: dict[str, Stub] = {}
    for number, label in contracts:
        for page in range(1, _MAX_PAGES + 1):
            params = {"changefacet": 1, "facet_Contract": number}
            if page > 1:
                params["page"] = page
            text = _get(http, target, _LIST, **params)
            total = _TOTAL_RE.search(text)
            announced = int(total.group(1)) if total else None
            found = _cards(text, label)
            # Des offres annoncées (ou une première page sans total) et aucune carte : la page
            # a changé de forme, ou c'est une page d'erreur servie en 200.
            if not found and (announced or (announced is None and page == 1)):
                raise ValueError(f"talentsoft : la liste « {label} » ne montre aucune offre")
            new = 0
            for stub in found:
                if stub.id not in stubs:
                    stub.url = f"https://{host}{stub.url}"
                    stubs[stub.id] = stub
                    new += 1
            pages = math.ceil(announced / _PAGE) if announced is not None else page + 1
            if not new or page >= pages:
                break
    return list(stubs.values())


def _fields(page: str) -> dict[str, _Field]:
    """Les champs d'une fiche, dans l'ordre de la page, par identifiant."""
    fields: dict[str, _Field] = {}
    for label, block in _FIELD_RE.findall(page):
        field = _FIELD_ID_RE.search(block)
        label, text = plain_text(label), plain_text(block)
        if field and text and not _PERSON_LABEL_RE.search(label):
            fields.setdefault(field.group(1), _Field(label, text, block))
    return fields


def _first_item(field: _Field | None) -> str:
    """La première valeur d'un champ qui peut en porter plusieurs (une par ligne de la page)."""
    if field is None:
        return ""
    return next((item for item in map(plain_text, _LINE_BREAK_RE.split(field.raw)) if item), "")


def _place(fields: dict[str, _Field]) -> str:
    """Le lieu d'une fiche : ville ou site, puis la zone du site retournée (précise → large)."""
    city = fields.get(_CITY) or next(
        (
            field
            for name, field in fields.items()
            if name.startswith("fldlocation_")
            and name != _AREA
            and _PLACE_LABEL_RE.fullmatch(field.label)
        ),
        None,
    )
    zones = [zone.strip() for zone in _first_item(fields.get(_AREA)).split(",")]
    return ", ".join(part for part in (_first_item(city), *reversed(zones)) if part)


def _published(page: str) -> str | None:
    """La date de parution d'une fiche (ISO), si elle la donne et qu'elle se lit sans doute :
    par la langue du libellé ou le point (jour d'abord), sinon par un nombre au-dessus de 12."""
    block = _PUBLISHED_RE.search(page)
    shown = _SHOWN_DATE_RE.fullmatch(block.group(2).strip()) if block else None
    if not block or not shown:
        return None
    first, second, year = (int(part) for part in shown.groups())
    if "." in block.group(2) or _DAY_FIRST_LABEL_RE.search(block.group(1)) or first > 12:
        day, month = first, second
    elif second > 12:
        day, month = second, first
    else:
        return None
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def detail(http: PoliteHttp, target: BoardTarget, stub: Stub) -> RawOpportunity:
    page = _get(http, target, urlsplit(stub.url).path)
    fields = _fields(page)
    if not fields:
        raise ValueError("talentsoft : la fiche de l'offre ne porte plus ses champs")
    title, contract = fields.get(_TITLE), fields.get(_CONTRACT)
    lines = [f"{field.label} : {field.text}" for name, field in fields.items() if name != _TITLE]
    return offer(
        target,
        title=title.text if title else stub.title,
        location=_place(fields) or stub.location,
        url=stub.url,
        description="\n".join(lines),
        posted_at=_published(page),
        employment_type=contract.text if contract else str(stub.raw.get("employment_type") or ""),
    )


def posting_id(url: str) -> str | None:
    parts = urlsplit(url)
    match = _OFFER_PATH_RE.match(parts.path)
    if match:
        return match.group(1)
    if parts.path.lower() == _FEED_PATH:
        query = {name.lower(): values for name, values in parse_qs(parts.query).items()}
        number = (query.get("idoffre") or [""])[0]
        return number if number.isdigit() else None
    return None


def detect(url: str, html_page: str) -> dict[str, Any] | None:
    """Un site Talentsoft se reconnaît à son domaine, ou aux cartes d'offres de sa liste."""
    host = (urlsplit(url).hostname or "").lower()
    if not host:
        return None
    if host.endswith(".talent-soft.com") or "ts-offer-card" in html_page:
        return {"slug": host, "params": {"host": host}}
    return None
