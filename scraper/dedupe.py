"""Hachage de dédoublonnage — partagé entre run.py (Étape 1) et ingest.py (Étape 3).

Le hash (titre + société + lieu normalisés) identifie une offre indépendamment
de sa source et de son URL : c'est la clé d'upsert `dedupe_hash` en base.

Deux sources écrivent rarement la même annonce avec les mêmes chaînes (« Amazon » /
« Amazon.com », « Berlin, BE, DE » / « Berlin, Berlin, Germany ») : le hash les garde en
deux lignes. `cluster_key` les rapproche — société canonique, titre, ville, espace — et
`elect` choisit laquelle reste visible. Rien n'est supprimé : les autres lignes pointent
vers elle (`opportunity.duplicate_of`) et gardent leur URL.
"""

from __future__ import annotations

import hashlib
import re
import unicodedata

from scoring.geo import city_key, city_keys, countries_of


def norm(s: str) -> str:
    """Normalise pour le hash : minuscules, sans ponctuation, espaces compactés."""
    s = s.lower().strip()
    s = re.sub(r"[^\w\s]", " ", s, flags=re.UNICODE)
    return re.sub(r"\s+", " ", s).strip()


def content_hash(title: str, company: str, location: str) -> str:
    key = f"{norm(title)}|{norm(company)}|{norm(location)}"
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def posting_hash(source: str, posting_id: str, title: str, company: str, location: str) -> str:
    """Clé d'une annonce identifiée PAR SON IDENTIFIANT chez un ATS (`add_postings.py`).

    `content_hash` range sous une seule offre deux annonces de même titre et même lieu
    (stage et poste « Software Engineer — London » de Jane Street) et laisse l'URL
    alterner. Ici l'identifiant de l'annonce entre dans la clé : une annonce = une ligne."""
    key = f"{norm(title)}|{norm(company)}|{norm(location)}|{source}#{posting_id}"
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def direct_posting(source: str | None, url: str | None) -> tuple[str, str] | None:
    """(fournisseur, identifiant) d'une annonce de page carrière : une source
    `ats:<fournisseur>:<board>` dont l'adresse porte l'identifiant, lu par le connecteur de CE
    fournisseur. None pour tout le reste (reprise LinkedIn / Indeed, événement, adresse sans
    identifiant). Un ATS liste chaque poste une fois : deux identifiants sont deux postes."""
    parts = str(source or "").split(":")
    if len(parts) < 3 or parts[0] != "ats":
        return None
    from sources.boards import posting_id_of  # import tardif : sources importe dedupe

    posting = posting_id_of(url, parts[1])
    return (parts[1], posting) if posting else None


def offer_hash(title: str, company: str, location: str, source: str, url: str | None) -> str:
    """L'empreinte d'upsert d'une offre (`opportunity.dedupe_hash`).

    Une annonce d'une page carrière (`ats:*`) dont l'adresse porte son identifiant est
    identifiée PAR LUI (`posting_hash`) : deux annonces distinctes de même titre, même société
    et même lieu sont deux offres — un ATS liste chaque poste une fois. Sans identifiant, et
    pour toute autre source (reprise LinkedIn / Indeed, événement), l'empreinte reste celle du
    contenu : la même offre vue deux fois n'en fait qu'une.

    Une offre directe et sa reprise n'ont donc plus la même empreinte : c'est la clé de
    doublons (`cluster_key`, plus bas) qui les rapproche, et garde la ligne ouverte."""
    posting = direct_posting(source, url)
    if posting:
        return posting_hash(source, posting[1], title, company, location)
    return content_hash(title, company, location)


# Libellés « sans lieu » (télétravail / en ligne) → une seule clé, quel que soit le mot.
_REMOTE_WORDS = frozenset(
    {"remote", "online", "worldwide", "anywhere", "virtual", "teletravail", "télétravail"}
)


def location_key(location: str | None) -> str:
    """Ville normalisée (1er segment avant la virgule), ou « remote ».

    Assez grossier pour rapprocher « Paris, France » de « Paris, Île-de-France »
    (même annonce, libellé différent) ; assez fin pour ne JAMAIS confondre
    « Zurich » et « Mountain View » — deux postes distincts."""
    n = norm((location or "").split(",")[0])
    if not n:
        return ""
    return "remote" if any(w in _REMOTE_WORDS for w in n.split()) else n


def fuzzy_key(title: str, company: str, location: str | None) -> tuple[str, str, str]:
    """Clé de regroupement flou : titre + société + VILLE normalisés.

    Le lieu fait partie de la clé (correction audit) : l'ancienne clé
    titre+société fusionnait « SWE Intern @ Google, Zurich » avec « … Mountain
    View » et SUPPRIMAIT l'un des deux. Seules les variantes d'un même lieu
    (URL différente, « Paris » vs « Paris, France ») se regroupent encore."""
    return (norm(title), norm(company), location_key(location))


# Marqueur de la trace des variantes fusionnées, apposée à la description de
# l'occurrence gardée. Régénéré à chaque passe (on retire l'ancien avant de
# réécrire) → pas de croissance, idempotent.
VARIANT_MARK = " ⟲ "


def strip_variant_note(desc: str | None) -> str:
    """Retire une note de variantes déjà présente (pour la régénérer proprement)."""
    base = desc or ""
    i = base.find(VARIANT_MARK)
    return (base[:i] if i != -1 else base).strip()


def variant_note(base: str | None, locations: list[str]) -> str:
    """Description enrichie d'une trace « Aussi : lieu1, lieu2 » (idempotente)."""
    clean = strip_variant_note(base)
    if not locations:
        return clean
    note = f"Aussi : {', '.join(locations)}"
    return f"{clean}{VARIANT_MARK}{note}" if clean else note


# --------------------------------------------------------------------------- #
# Doublons entre sources : la même annonce sous des chaînes différentes
# --------------------------------------------------------------------------- #
# Formes juridiques et mots génériques en FIN de nom (« Palantir Technologies », « Intel
# Corporation ») : ils ne distinguent pas deux entreprises.
_COMPANY_TAIL = frozenset(
    {
        "inc",
        "llc",
        "ltd",
        "limited",
        "gmbh",
        "ag",
        "sa",
        "sas",
        "sarl",
        "bv",
        "nv",
        "plc",
        "corp",
        "corporation",
        "co",
        "company",
        "group",
        "groupe",
        "holding",
        "holdings",
        "technologies",
        "technology",
        "srl",
        "spa",
        "se",
        "kg",
        "oy",
        "ab",
        "pte",
        "pty",
        "lp",
        "llp",
    }
)
# Noms sous lesquels une même entreprise publie — liste EXPLICITE, jamais de ressemblance.
# Ajouter une ligne quand deux sources nomment différemment le même employeur.
_COMPANY_ALIASES: dict[str, str] = {
    "amazon web services": "amazon",
    "aws": "amazon",
    "amazon science": "amazon",
    "nvidia ai": "nvidia",
    "mistral ai": "mistral",
    "meta platforms": "meta",
    "imc financial markets": "imc",
    "imc trading": "imc",
    "susquehanna international": "susquehanna",
    "jpmorgan chase": "jpmorgan",
    "jpmorganchase": "jpmorgan",
    "jp morgan": "jpmorgan",
    "j p morgan": "jpmorgan",
    "bmo financial": "bmo",
    "td securities": "td",
    "quadreal property": "quadreal",
    "talos global": "talos",
    "forvis mazars en france": "forvis mazars",
}
_NO_COMPANY = frozenset({"inconnu", "unknown", "confidential", "confidentiel", "n a", "na"})
_PARENS_RE = re.compile(r"\([^)]*\)")
_DOMAIN_RE = re.compile(r"\.(?:com|io|ai|co|net|org|fr|de)\b")
# Mentions de genre des titres (« H/F », « m/w/d », « all genders ») : absentes d'une source
# à l'autre.
_GENDER_RE = re.compile(r"\(?\b(?:[hfmwdxn](?:/[hfmwdxn]){1,2}|all genders?)\b\)?", re.IGNORECASE)


def _unaccent(text: str) -> str:
    """Sans accents, mais les autres écritures (« 上海 ») restent telles quelles."""
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def company_key(company: str | None) -> str:
    """Nom canonique d'un employeur : sans accents, sans forme juridique, alias listés."""
    name = _DOMAIN_RE.sub("", _PARENS_RE.sub(" ", _unaccent(company or "").lower()))
    tokens = norm(name).split()
    while len(tokens) > 1 and tokens[-1] in _COMPANY_TAIL:
        tokens.pop()
    key = " ".join(tokens)
    if key in _NO_COMPANY:
        return ""
    return _COMPANY_ALIASES.get(key, key)


def title_key(title: str | None) -> str:
    """Titre comparable d'une source à l'autre : sans accents ni mention de genre. L'année,
    la saison et l'équipe restent : elles distinguent deux annonces."""
    return norm(_GENDER_RE.sub(" ", _unaccent(title or "")))


def cluster_key(title: str | None, company: str | None, location: str | None, space: str) -> str:
    """Clé d'une annonce à travers les sources ; vide = pas assez pour comparer."""
    company_part, title_part = company_key(company), title_key(title)
    if not company_part or not title_part:
        return ""
    return f"{company_part}|{title_part}|{city_key(location)}|{space}"


def cluster_keys(cluster: str | None, location: str | None) -> tuple[str, ...]:
    """Les clés sous lesquelles une ligne retrouve ses copies : la sienne, et — quand son
    libellé liste plusieurs lieux — la même pour chacune de ses autres villes. Une page
    carrière écrit « London, Paris, Tokyo » sur UNE ligne ; un agrégateur en fait trois."""
    if not cluster:
        return ()
    cities = city_keys(location)
    if len(cities) < 2:
        return (cluster,)
    head, _, space = cluster.rpartition("|")
    stem = head.rpartition("|")[0]
    return tuple(dict.fromkeys([cluster, *(f"{stem}|{city}|{space}" for city in cities)]))


# Espaces entre lesquels une copie d'agrégateur peut avoir été mal rangée : la recherche
# « internship » de LinkedIn rend aussi des postes salariés, et l'inverse.
_FILED_SPACES = ("internship", "job")


def from_aggregator(source: str | None) -> bool:
    """Une copie d'agrégateur (LinkedIn, Indeed, JSearch…) : ni une page carrière (`ats:`), ni
    une source maison (`custom:`)."""
    return not str(source or "").startswith(("ats:", "custom:"))


def _aggregated(row: dict) -> bool:
    return from_aggregator(row.get("source"))


def _space(row: dict) -> str:
    """L'espace d'une ligne, dernier champ de sa clé (`cluster_key`)."""
    return str(row.get("cluster_key") or "").rpartition("|")[2]


def _in_other_spaces(keys: tuple[str, ...]) -> tuple[str, ...]:
    """Les mêmes clés, rangées dans les autres espaces où une copie peut avoir été mise."""
    out: list[str] = []
    for key in keys:
        stem, _, space = key.rpartition("|")
        out += [f"{stem}|{other}" for other in _FILED_SPACES if other != space]
    return tuple(out)


def gather(rows: list[dict]) -> list[list[dict]]:
    """Les lignes du catalogue regroupées par annonce (`cluster_key`, `location`) : même clé,
    ou la clé d'une des villes d'une annonce à plusieurs lieux. Une copie d'agrégateur rejoint
    aussi l'annonce de même société, titre et ville rangée dans un autre espace : c'est la page
    carrière qui dit si c'est un stage ou un emploi (`elect`). Une ligne sans clé n'est dans
    aucun groupe."""
    root: dict[str, str] = {}

    def find(key: str) -> str:
        while root[key] != key:
            root[key] = root[root[key]]
            key = root[key]
        return key

    keyed: list[tuple[str, dict]] = []
    for row in rows:
        keys = cluster_keys(row.get("cluster_key"), row.get("location"))
        if not keys:
            continue
        if _aggregated(row):
            keys += _in_other_spaces(keys)
        for key in keys:
            root.setdefault(key, key)
            root[find(key)] = find(keys[0])
        keyed.append((keys[0], row))
    groups: dict[str, list[dict]] = {}
    for key, row in keyed:
        groups.setdefault(find(key), []).append(row)
    return list(groups.values())


def _keep_order(member: dict) -> tuple:
    """La ligne gardée : une ligne ouverte à tous les comptes d'abord (`owner_only` faux —
    le drapeau de la base fait foi, jamais le nom de la source : sinon un autre compte ne
    verrait plus l'annonce), puis celle qui a son texte, puis la plus ancienne (elle ne
    change pas quand une nouvelle copie arrive), l'identifiant en départage."""
    return (
        bool(member.get("owner_only")),
        not member.get("has_description"),
        str(member.get("scraped_at") or ""),
        str(member["id"]),
    )


def _elect_one_place(members: list[dict]) -> dict[str, str | None]:
    kept = min(members, key=_keep_order)
    source = str(kept.get("source") or "")
    verdict: dict[str, str | None] = {}
    for member in members:
        # Jamais cachée : la ligne gardée, et une AUTRE annonce de la même page carrières
        # (un ATS liste chaque poste une fois : deux lignes = deux postes).
        same_board = source.startswith("ats:") and member.get("source") == source
        verdict[str(member["id"])] = None if member is kept or same_board else str(kept["id"])
    return verdict


def _same_key(members: list[dict]) -> dict[str, str | None]:
    """L'élection entre lignes d'une même clé : deux lignes dont le pays se lit et diffère
    (« Cambridge, UK » / « Cambridge, MA ») ne sont pas la même annonce ; une ligne sans pays
    lisible rejoint le groupe le plus nombreux."""
    by_country: dict[str, list[dict]] = {}
    unplaced: list[dict] = []
    for member in members:
        countries = countries_of(str(member.get("location") or ""))
        (by_country.setdefault(countries[0], []) if countries else unplaced).append(member)
    if not by_country:
        return _elect_one_place(unplaced) if unplaced else {}
    largest = min(by_country, key=lambda c: (-len(by_country[c]), c))
    by_country[largest] += unplaced
    verdict: dict[str, str | None] = {}
    for group in by_country.values():
        verdict.update(_elect_one_place(group))
    return verdict


def _lists(hub: dict, member: dict) -> bool:
    """L'annonce à plusieurs lieux `hub` nomme-t-elle tous les lieux de `member` (villes, et
    pays quand ils se lisent : « Cambridge, MA » n'est pas le Cambridge d'une liste anglaise) ?"""
    hub_place, place = str(hub.get("location") or ""), str(member.get("location") or "")
    cities = set(city_keys(place))
    return (
        bool(cities)
        and cities <= set(city_keys(hub_place))
        and set(countries_of(place)) <= set(countries_of(hub_place))
    )


def elect(members: list[dict]) -> dict[str, str | None]:
    """Pour les lignes d'une même annonce (`gather`) : {id: None si elle reste visible, sinon
    l'id de la ligne gardée}. Lignes : `id`, `source`, `owner_only`, `has_description`,
    `scraped_at`, `location`, `cluster_key`.

    Un fait du catalogue, le même pour tous les comptes : ce qu'un compte suit à son kanban
    n'y entre pas (`rerank.plan_readings` s'en charge, compte par compte).

    Une annonce à plusieurs lieux reste, et une ligne ne passe derrière elle que si elle en
    nomme tous les lieux — jamais une ligne ouverte à tous derrière une annonce réservée, ni
    une autre annonce de la même page carrières. Le reste s'élit clé par clé (`_same_key`) ;
    une copie d'agrégateur dont la clé ne diffère de celle d'une page carrière que par
    l'espace s'élit avec elle. Deux pages carrières ne se rejoignent jamais d'un espace à
    l'autre, ni deux copies sans page carrière.
    """
    verdict: dict[str, str | None] = {}
    rest = list(members)
    while True:
        hubs = [m for m in rest if len(city_keys(str(m.get("location") or ""))) > 1]
        if not hubs:
            break
        hub = min(hubs, key=_keep_order)
        verdict[str(hub["id"])] = None
        source = str(hub.get("source") or "")
        left: list[dict] = []
        for member in rest:
            if member is hub:
                continue
            same_board = source.startswith("ats:") and member.get("source") == source
            exposed = bool(hub.get("owner_only")) and not member.get("owner_only")
            # D'un espace à l'autre, seule une copie passe derrière une page carrière : deux
            # pages carrières, ou deux copies, réunies par ailleurs restent deux annonces.
            crossing = _aggregated(member) and not _aggregated(hub)
            other = _space(member) != _space(hub) and not crossing
            if _lists(hub, member) and not same_board and not exposed and not other:
                verdict[str(member["id"])] = str(hub["id"])
            else:
                left.append(member)
        rest = left
    by_key: dict[str, list[dict]] = {}
    official = {str(m.get("cluster_key") or "") for m in rest if not _aggregated(m)}
    for member in rest:
        key = str(member.get("cluster_key") or "")
        if _aggregated(member) and key not in official:
            # Une copie rangée dans un autre espace que la page carrière de la même annonce :
            # elle s'élit avec elle (la page carrière dit ce qu'est l'annonce).
            key = next((k for k in _in_other_spaces((key,)) if k in official), key)
        by_key.setdefault(key, []).append(member)
    for group in by_key.values():
        verdict.update(_same_key(group))
    return verdict
