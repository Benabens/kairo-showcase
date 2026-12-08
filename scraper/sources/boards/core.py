"""Ce que tous les connecteurs « page carrière » ont en commun.

Un connecteur est un module qui sait lire UNE plateforme de recrutement (Eightfold,
Workday…). Il expose quatre fonctions, et rien d'autre :

    listing(http, target) -> list[Stub]        les annonces ouvertes, sans leur texte
    detail(http, target, stub) -> RawOpportunity   une annonce complète
    detect(url, html) -> {"slug", "params"} | None  reconnaître la plateforme d'une page
    posting_id(url) -> str | None              l'identifiant d'une annonce dans son URL

Tout le reste — débit, robots.txt, filtre de titres, erreurs, journal — est tenu ici
(`collect`) et dans `http.PoliteHttp` : écrire un connecteur, c'est décrire une API.
"""

from __future__ import annotations

import html
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Protocol

from ..base import RawOpportunity
from .http import PoliteHttp

_BLOCK_TAG_RE = re.compile(r"(?i)</?(?:br|p|div|li|ul|ol|h[1-6])\b[^>]*>")
_TAG_RE = re.compile(r"<[^>]+>")
_SPACE_RE = re.compile(r"\s+")

# Stage ou alternance, d'après le titre (et le type de contrat quand la source le donne).
_INTERN_RE = re.compile(
    r"(?i)(?:\bintern(?:ship)?s?\b|\bstagiaire\b|^\W*stage\b|\bstage (?:de|en|chez|h/f|f/h)\b|"
    r"\bworking student\b|\bwerkstudent\b|"
    r"\bco[ -]?op\b|\bapprenti(?:ce|ceship|ssage)?\b|\balternan(?:t|ce)\b|\boff[- ]cycle\b|"
    r"\bsummer (?:analyst|associate)\b|\bindustrial placement\b|\bplacement (?:year|student)\b|"
    r"\bthesis\b)"
)
# Poste de début de carrière : compté « étudiant » par l'audit, classé emploi.
_GRADUATE_RE = re.compile(
    r"(?i)(?:\bgraduates?\b|\bnew[- ]grad(?:uate)?s?\b|\bcampus\b|\bearly careers?\b|"
    r"\btrainee(?:ship)?\b|\bjeune diplôm[ée]e?s?\b|\bstudents?\b|"
    r"\buniversity (?:hire|grad\w*)\b|\bentry[- ]level\b|\b20\d\d (?:analyst|associate)\b|"
    r"\b(?:analyst|associate|graduate|rotational|development) program(?:me)?\b)"
)
# Volontariat international en entreprise : en capitales seulement (« assurance vie »…).
_VIE_RE = re.compile(r"\bV\.?I\.?E\b")
# Programme court ou événement (pas un contrat) : semaine découverte, bourse, concours…
_PROGRAM_RE = re.compile(
    r"(?i)(?:\bspring (?:week|insights?)\b|\binsight (?:week|day|program\w*|event)\b|"
    r"\bdiscover(?:y)? (?:day|week|program\w*)\b|\bfellowship\b|\bscholarship\b|\bsummit\b|"
    r"\bdatathon\b|\bhackathon\b|\bopen day\b|\btrading (?:challenge|invitational|competition)\b|"
    r"\bbootcamp\b|\bworkshop\b)"
)
# Mots cherchés côté serveur sur un board trop grand pour être lu en entier ; le filtre de
# titres trie ensuite (une recherche plein texte rend aussi « International Tax »).
STUDENT_TERMS = ("intern", "graduate", "student", "apprentice", "trainee", "new grad")
# Ceux qui recrutent les étudiants ne sont pas des étudiants.
_NOT_STUDENT_RE = re.compile(
    r"(?i)\brecruit(?:er|ers|ing|ment)\b|\btalent (?:acquisition|community|partner)\b|"
    r"\bearly careers? (?:partner|lead|manager|specialist)\b|\bcampus (?:lead|manager|specialist)\b"
)


@dataclass(frozen=True, slots=True)
class BoardTarget:
    """Une entreprise et la clé de sa page carrière chez une plateforme.

    `slug` identifie le board chez le fournisseur et entre dans la source des offres
    (`ats:<fournisseur>:<slug>`) : il ne change jamais une fois des offres collectées.
    `params` porte ce que la plateforme demande en plus (hôte, domaine, site…).
    `all_titles` : board réservé aux étudiants — tout est collecté, sans filtre de titres.
    `owner_only` : source réservée au propriétaire (ses conditions interdisent la reprise) —
    ses offres ne sont jamais montrées à un autre compte ; c'est la base qui le tient (106).
    `season` : page relue aussi dans la journée (`run.py --only season`), pour qu'un stage
    qui s'ouvre soit vu le jour même.
    `tos_restricted` : source que seules ses conditions d'utilisation interdisent (règle produit
    du 21/10, docs/SOURCES.md § 15) — lue une fois par jour au plus, jamais en passe saison ;
    réservée au propriétaire tant que `KAIRO_TOS_RESTRICTED_PUBLIC` ne l'ouvre pas.
    """

    provider: str
    name: str
    slug: str
    region: str = "global"
    params: Mapping[str, Any] = field(default_factory=dict, hash=False, compare=False)
    all_titles: bool = False
    owner_only: bool = False
    season: bool = False
    tos_restricted: bool = False

    @property
    def source(self) -> str:
        return f"ats:{self.provider}:{self.slug}"


@dataclass(slots=True)
class Stub:
    """Une annonce telle que la LISTE la donne. `title` vide = connue par son seul
    identifiant (sitemap) : le détail dira ce qu'elle est. `student` = ce que la SOURCE
    dit elle-même (facette « Intern », disponibilité « New Grad ») : True passe le filtre
    de titres, None laisse le titre décider."""

    id: str
    title: str
    location: str
    url: str
    posted_at: str | None = None
    student: bool | None = None
    raw: dict[str, Any] = field(default_factory=dict)


class Connector(Protocol):
    PROVIDER: str

    def listing(self, http: PoliteHttp, target: BoardTarget) -> list[Stub]: ...

    def detail(self, http: PoliteHttp, target: BoardTarget, stub: Stub) -> RawOpportunity: ...

    def detect(self, url: str, html: str) -> dict[str, Any] | None: ...

    def posting_id(self, url: str) -> str | None: ...


def collect(
    connector: Connector,
    http: PoliteHttp,
    target: BoardTarget,
    *,
    wanted: Callable[[str], bool],
    errors: list[str],
    limit: int = 1000,
    known: frozenset[str] | set[str] = frozenset(),
    counts: dict[str, Any] | None = None,
    listed: list[str] | None = None,
    dropped: list[str] | None = None,
    max_reads: int | None = None,
) -> list[RawOpportunity]:
    """Liste puis détail des annonces voulues d'un board.

    Le filtre de titres passe AVANT le détail (une requête par annonce) ; une annonce sans
    titre dans la liste est lue, puis filtrée sur son vrai titre ; une annonce que la source
    range elle-même chez les étudiants passe sans filtre. Un détail qui échoue est
    noté dans `errors` et n'arrête pas le board ; une liste qui échoue lève : c'est à
    l'appelant de décider (le collecteur le note et passe au board suivant).

    `known` : adresses d'annonces déjà au catalogue, ou déjà lues et écartées (mémoire,
    migration 171) — leur détail n'est pas redemandé.
    `counts` reçoit ce que la liste a rendu (`listed`) et ce qui était connu (`known`) ;
    `listed`, les adresses de toutes les annonces de la liste (avant tout filtre) ;
    `dropped`, celles dont le détail a été lu puis écarté sur son vrai titre (à retenir) ;
    `max_reads` : au plus tant de détails lus par passe (une liste sans titres se lit en
    plusieurs jours, la mémoire faisant avancer)."""
    offers: list[RawOpportunity] = []
    stubs = connector.listing(http, target)
    if listed is not None:
        listed.extend(stub.url for stub in stubs)
    skipped = 0
    reads = 0
    for stub in stubs:
        if len(offers) >= limit:
            break
        if stub.url in known:
            skipped += 1
            continue
        if not stub.student and stub.title and not wanted(stub.title):
            continue
        if max_reads is not None and reads >= max_reads:
            break
        reads += 1
        try:
            offer = connector.detail(http, target, stub)
        except Exception as exc:  # noqa: BLE001 — une annonce ne bloque jamais les autres
            errors.append(f"{target.source}:{stub.id} — {type(exc).__name__}: {exc}")
            continue
        if stub.student or stub.title or wanted(offer.title):
            offers.append(offer)
        elif dropped is not None:
            dropped.append(stub.url)
    if counts is not None:
        counts.update(listed=len(stubs), known=skipped)
    return offers


# --------------------------------------------------------------------------- #
# Lecture d'une annonce : texte, dates, type
# --------------------------------------------------------------------------- #
def plain_text(value: Any) -> str:
    """HTML ou texte brut -> texte compact, stable pour le CSV et le LLM."""
    raw = str(value or "")
    raw = _BLOCK_TAG_RE.sub("\n", raw)
    raw = _TAG_RE.sub(" ", raw)
    return _SPACE_RE.sub(" ", html.unescape(raw)).strip()


def iso_date(value: Any) -> str | None:
    """Date ISO d'une chaîne datée ou d'un horodatage en millisecondes."""
    raw = str(value or "").strip()
    if not raw:
        return None
    if raw.isdigit():
        try:
            return datetime.fromtimestamp(int(raw) / 1000, tz=UTC).date().isoformat()
        except (OverflowError, OSError, ValueError):
            return None
    match = re.match(r"\d{4}-\d{2}-\d{2}", raw)
    return match.group(0) if match else None


def epoch_date(seconds: Any) -> str | None:
    """Date ISO (UTC) d'un horodatage en SECONDES ; None si absent ou illisible."""
    try:
        return datetime.fromtimestamp(int(seconds), tz=UTC).date().isoformat() if seconds else None
    except (OverflowError, OSError, TypeError, ValueError):
        return None


def _intern(title: str, employment_type: str) -> bool:
    """Stage ou alternance, d'après le titre ou le type de contrat, lus chacun pour lui-même :
    « Stage » en type de contrat en est un quel que soit le titre."""
    return bool(_INTERN_RE.search(title) or _INTERN_RE.search(employment_type))


def classify(title: str, employment_type: str = "") -> str:
    """`internship`, `program` ou `job`, d'après le titre et le type de contrat."""
    if _intern(title, employment_type):
        return "internship"
    return "program" if _PROGRAM_RE.search(title) else "job"


def is_student(title: str, employment_type: str = "") -> bool:
    """Offre destinée à un étudiant ou à un jeune diplômé (stage, alternance, programme,
    premier poste) — la définition que l'audit de couverture compte."""
    text = f"{title} {employment_type}"
    if _NOT_STUDENT_RE.search(title):
        return False
    return bool(
        _intern(title, employment_type)
        or _GRADUATE_RE.search(text)
        or _VIE_RE.search(title)
        or _PROGRAM_RE.search(title)
    )


def is_remote(location: str, workplace_type: str = "") -> bool:
    text = f"{location} {workplace_type}".casefold()
    return "remote" in text or "télétravail" in text


def offer(
    target: BoardTarget,
    *,
    title: str,
    location: str,
    url: str,
    description: str | None,
    posted_at: str | None = None,
    deadline: str | None = None,
    employment_type: str = "",
    workplace_type: str = "",
    other_locations: list[str] | None = None,
) -> RawOpportunity:
    """Une annonce d'un connecteur, mise à la forme commune des sources."""
    from dedupe import variant_note  # import tardif : `dedupe` vit à la racine du scraper

    text = plain_text(description) or None
    extra = [loc for loc in (other_locations or []) if loc and loc != location]
    if extra:
        text = variant_note(text, extra)
    place = location.strip() or "Non précisé"
    return RawOpportunity(
        title=title.strip(),
        company=target.name or target.slug,
        location=place,
        remote=is_remote(place, workplace_type),
        url=url,
        description=text,
        salary_min=None,
        salary_max=None,
        currency=None,
        source=target.source,
        posted_at=posted_at,
        kind=classify(title, employment_type),
        deadline=deadline,
    )
