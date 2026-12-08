"""Une annonce répond-elle encore ? — verdict d'UNE offre du catalogue.

Test réel du 17/10/2026 : des offres mortes restaient en tête de l'Inbox à 86-88 (Pinely,
Flow Traders, IMC) et se préparaient à vide. On interroge donc l'annonce elle-même,
au plus près de la plateforme :

- Greenhouse, Lever : l'API publique de l'annonce (404 = retirée) ;
- connecteur « page carrière » du registre (Workday, Eightfold…) : son propre `detail()`,
  dont un 404 dit la même chose ;
- autre adresse : la page, lue comme un humain la verrait — code HTTP, redirection vers une
  page d'erreur, et contenu (« Page not found », « job no longer available »…). Ashby sert
  le titre de l'annonce dans la page : une page sans titre est une annonce retirée, même en
  200 (Pinely : l'API liste encore ses annonces, la page affiche « Page not found »).

Mêmes règles que la collecte (`PoliteHttp`) : 1 requête/s par hôte, robots.txt, identité
KairoBot ; un défi anti-robot, un robots.txt fermé ou une panne ne donnent JAMAIS « retirée »
— le verdict reste « inconnu ». LinkedIn et Indeed ne sont jamais lus : une reprise
d'agrégateur se juge par sa copie directe ou par son âge (`offers_health.py`), pas ici.
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

from sources.boards import CONNECTORS
from sources.boards.core import BoardTarget, Stub
from sources.boards.http import Blocked, PoliteHttp

_GREENHOUSE_RE = re.compile(
    r"https://(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io/([\w-]+)/jobs/(\d+)", re.IGNORECASE
)
_LEVER_RE = re.compile(
    r"https://jobs\.(eu\.)?lever\.co/([\w.-]+)/([0-9a-f]{8}-[0-9a-f-]{27})", re.IGNORECASE
)
# Jamais lus par un robot (règle du dépôt) : la copie directe ou l'âge en décident.
_AGGREGATOR_HOST_RE = re.compile(
    r"(?i)(?:^|\.)(?:linkedin\.com|indeed\.[a-z.]+|glassdoor\.[a-z.]+|ziprecruiter\.[a-z.]+)$"
)
AGGREGATOR_SOURCES = frozenset({"linkedin", "indeed", "glassdoor", "zip_recruiter", "google"})
# Où mène une annonce retirée : `?error=true` (Greenhouse), une page 404 / « not found ».
_ERROR_PAGE_RE = re.compile(
    r"(?i)[?&]error=true\b|/(?:404|not-?found|page-not-found|error)(?:[/?.]|$)"
)
_TITLE_RE = re.compile(r"(?is)<title[^>]*>(.*?)</title>")
_OG_TITLE_RE = re.compile(r"""(?i)<meta[^>]+property=["']og:title["']""")
_INVISIBLE_RE = re.compile(r"(?is)<(script|style|noscript|template)\b[^>]*>.*?</\1>")
_TAG_RE = re.compile(r"<[^>]+>")
_SPACE_RE = re.compile(r"\s+")
# Ce qu'une page dit d'une annonce retirée. Cherché dans le titre et en TÊTE de texte
# seulement : les mêmes mots au fil d'une annonce vivante ne comptent pas.
_GONE_RE = re.compile(
    r"(?i)\b(?:page not found|job not found|posting not found|"
    r"(?:job|position|role|posting|vacancy|opening) (?:does not|doesn't) exist|"
    r"(?:job|position|role|posting|vacancy|opening) (?:is |has been )?(?:no longer|closed|filled)|"
    r"no longer (?:available|accepting applications|open)|position has been filled|"
    r"(?:job|posting) has expired|page introuvable|offre introuvable|"
    r"n'est plus (?:disponible|en ligne|ouverte)|offre (?:a )?expirée?|poste (?:a été )?pourvu|"
    r"seite nicht gefunden|nicht mehr verfügbar|stelle (?:ist )?(?:bereits )?besetzt)"
)
_HEAD_CHARS = 1500


@dataclass(frozen=True, slots=True)
class Verdict:
    """`state` : `open`, `expired` ou `unknown`. `reason` : code de la raison (colonne
    `opportunity.expired_reason`) ; `evidence` : ce qui a été vu, en une phrase courte,
    montrée dans la fiche."""

    state: str
    reason: str | None = None
    evidence: str = ""


def is_aggregator(url: str | None, source: str | None = None) -> bool:
    """Reprise d'un agrégateur (LinkedIn, Indeed…) : jamais lue par Kairo."""
    if (source or "").split(":", 1)[0] in AGGREGATOR_SOURCES:
        return True
    return bool(_AGGREGATOR_HOST_RE.search(urlsplit(url or "").hostname or ""))


def check_offer(
    http: PoliteHttp,
    url: str,
    *,
    source: str | None = None,
    target: BoardTarget | None = None,
) -> Verdict:
    """Verdict d'une annonce. `target` : le board du registre d'où elle vient, quand son
    connecteur sait la relire (`detail`)."""
    if is_aggregator(url, source):
        return Verdict("unknown", evidence="agrégateur : jamais lu par Kairo")
    try:
        return _check(http, url, target or _target_of(url))
    except Blocked as exc:
        return Verdict("unknown", evidence=str(exc)[:200])
    except (RuntimeError, httpx.HTTPError) as exc:
        return Verdict("unknown", evidence=f"injoignable — {str(exc)[:160]}")
    except Exception as exc:  # noqa: BLE001 — une réponse illisible ne dit rien, et n'arrête pas la passe
        return Verdict("unknown", evidence=f"réponse illisible — {type(exc).__name__}")


def _target_of(url: str) -> BoardTarget | None:
    """Une adresse d'une plateforme de connecteur sans board au registre (offre ajoutée par un
    compte) : la plateforme se reconnaît à l'adresse seule (`detect`), pour lire son API."""
    for provider, connector in CONNECTORS.items():
        if not connector.posting_id(url):
            continue
        found = connector.detect(url, "")
        if found:
            return BoardTarget(provider=provider, name="", slug=found["slug"],
                               params=found.get("params") or {})
    return None


def _check(http: PoliteHttp, url: str, target: BoardTarget | None) -> Verdict:
    match = _GREENHOUSE_RE.match(url)
    if match:
        slug, posting = match.groups()
        api = f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs/{posting}"
        return _api_verdict(http.get(api), "Greenhouse")
    match = _LEVER_RE.match(url)
    if match:
        eu, slug, posting = match.groups()
        api = f"https://api.{'eu.' if eu else ''}lever.co/v0/postings/{slug}/{posting}"
        return _api_verdict(http.get(api), "Lever")
    connector = CONNECTORS.get(target.provider) if target is not None else None
    if connector is not None and not getattr(connector, "READS_POSTINGS", True):
        # Page d'annonce derrière un défi (Citadel) : jamais demandée ; la liste du board, qui
        # est complète, dit seule qu'une annonce est partie (`offers_health` boards).
        return Verdict("unknown", evidence="page jamais lue (défi) : jugée par la liste du board")
    if connector is not None and target is not None:
        posting = connector.posting_id(url) or url
        site = target.name or "de l'employeur"
        try:
            found = connector.detail(http, target, Stub(id=posting, title="", location="", url=url))
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            if status in (404, 410):
                return Verdict("expired", "api_gone", f"le site {site} ne connaît plus l'annonce")
            body = exc.response.text[:2000]
            if target.provider == "workday" and re.search(
                r"(?i)(?:job[_ ]posting[_ ]not[_ ]found|"
                r"job posting does(?:n['’]t| not) exist)",
                body,
            ):
                return Verdict("expired", "api_gone", f"le site {site} ne connaît plus l'annonce")
            if target.provider == "workday" and status in (401, 403):
                # Certains tenants ferment leur API CXS mais servent encore la page publique,
                # qui porte le message explicite de retrait. Un défi sur cette page restera
                # `unknown` via `PoliteHttp` / `read_page`.
                return read_page(url, http.get(url))
            return Verdict("unknown", evidence=f"HTTP {status}")
        # « Liste vide » : l'API répond, mais plus rien pour cette annonce (ni titre ni texte).
        if not found.title.strip() and not (found.description or "").strip():
            evidence = f"le site {site} ne rend plus rien pour l'annonce"
            return Verdict("expired", "api_gone", evidence)
        return Verdict("open")
    return read_page(url, http.get(url))


def _api_verdict(response: httpx.Response, platform: str) -> Verdict:
    status = response.status_code
    if status in (404, 410):
        return Verdict("expired", "api_gone", f"l'API {platform} ne connaît plus l'annonce")
    if status == 200:
        return Verdict("open")
    return Verdict("unknown", evidence=f"API {platform} : HTTP {status}")


def read_page(url: str, response: httpx.Response) -> Verdict:
    """La page d'une annonce, lue comme un humain la verrait : code, redirection, contenu."""
    status = response.status_code
    if status in (404, 410):
        return Verdict("expired", "http_gone", f"HTTP {status}")
    final = urlsplit(str(response.url))
    if str(response.url) != url and _ERROR_PAGE_RE.search(f"{final.path}?{final.query}"):
        shown = f"{final.netloc}{final.path}" + (f"?{final.query}" if final.query else "")
        return Verdict("expired", "error_redirect", f"redirigée vers une page d'erreur ({shown})")
    if status != 200:
        return Verdict("unknown", evidence=f"HTTP {status}")
    text = response.text if "html" in response.headers.get("content-type", "") else ""
    if (final.hostname or "").lower() == "jobs.ashbyhq.com" and _ashby_empty(text):
        return Verdict(
            "expired", "not_found_page", "page Ashby vide (« Page not found » à l'écran)"
        )
    said = _GONE_RE.search(_page_head(text))
    if said:
        return Verdict("expired", "not_found_page", f"la page dit « {said.group(0)} »")
    return Verdict("open")


def _page_head(page: str) -> str:
    """Le titre et le début du texte visible, apostrophes typographiques ramenées à « ' »."""
    title = _TITLE_RE.search(page)
    body = _SPACE_RE.sub(" ", html.unescape(_TAG_RE.sub(" ", _INVISIBLE_RE.sub(" ", page))))
    head = f"{title.group(1) if title else ''} {body[:_HEAD_CHARS]}"
    return head.replace("’", "'")


def _ashby_empty(page: str) -> bool:
    """Ashby écrit le titre de l'annonce dans la page servie (`<title>Poste @ Société</title>`,
    og:title). Une annonce retirée — ou un board fermé — rend la coquille seule :
    `<title>Jobs</title>`, sans og:title ; le navigateur y affiche « Page not found »."""
    title = _TITLE_RE.search(page)
    return bool(title) and title.group(1).strip() == "Jobs" and not _OG_TITLE_RE.search(page)
