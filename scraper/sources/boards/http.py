"""Client HTTP poli, commun à tous les connecteurs « page carrière ».

Trois règles, tenues ici pour qu'aucun connecteur n'ait à y penser :

- **débit** : au plus une requête par seconde et par hôte, et moins encore si le site le
  demande (`Crawl-delay` de son robots.txt) ;
- **identité** : `KairoBot/1.0 (+https://kairocareer.app)`, jamais un navigateur déguisé ;
- **robots.txt** : lu une fois par hôte, appliqué comme le veut la RFC 9309 (la règle la
  plus précise gagne, `Allow` l'emporte à égalité). Un chemin interdit n'est jamais demandé.

Un défi anti-robot (Cloudflare, CAPTCHA) lève `Blocked` : on ne réessaie pas, on ne change
pas d'identité. La source va alors dans « non couvert, pourquoi ».

Adresse donnée par un compte, ou board ajouté par un compte : `public_client()` — le même
client, dont chaque connexion sort par le relais de `apply/egress.py` (HTTPS seulement, nom
résolu par le relais, adresse publique vérifiée là où la connexion s'ouvre : ni redirection
ni changement d'adresse d'un nom ne mènent à un hôte interne).
"""

from __future__ import annotations

import contextlib
import ipaddress
import re
import time
from collections import Counter
from collections.abc import Callable, Iterator
from typing import Any
from urllib.parse import urlsplit

import httpx

USER_AGENT = "KairoBot/1.0 (+https://kairocareer.app)"
_ROBOTS_TOKEN = "kairobot"
_RETRYABLE = frozenset({429, 500, 502, 503, 504})
_MAX_REDIRECTS = 5
# Au-delà d'une minute entre deux requêtes, le site ne veut pas être collecté : on s'arrête.
_MAX_CRAWL_DELAY = 60.0
_CHALLENGE_RE = re.compile(
    r"(?i)cf-chl|just a moment|challenge-platform|captcha|quick check needed"
)
# Titre d'une page de défi servie en 200 (Oleeo / tal.net, Cloudflare).
_CHALLENGE_TITLE_RE = re.compile(
    r"(?is)<title>\s*"
    r"(?:quick check needed|just a moment(?:\.\.\.|…)?|attention required[^<]*)"
    r"\s*</title>"
)


def _challenge_page(text: str) -> bool:
    return bool(_CHALLENGE_TITLE_RE.search(text[:2000]))


class Blocked(RuntimeError):
    """La source ne se collecte pas : on s'arrête là. `kind` dit pourquoi —
    `robots` (robots.txt l'interdit), `unreachable` (robots.txt illisible), `challenge`
    (défi anti-robot), `not_public` (adresse qui n'est pas une page publique en https)."""

    def __init__(self, message: str, kind: str = "robots") -> None:
        super().__init__(message)
        self.kind = kind


class NotPublic(Blocked):
    """L'adresse n'est pas une page publique en https."""

    def __init__(self, message: str) -> None:
        super().__init__(message, "not_public")


def public_url(url: str, *, resolve: Callable[[str], list[str]] | None = None) -> None:
    """Lève `NotPublic` si l'adresse n'est pas une page publique en https : schéma, port,
    identifiants, adresse IP en clair, ou nom dont UNE adresse est interne.

    Contrôle d'entrée, pour refuser tôt et dire pourquoi. La garantie tient au relais de
    sortie (`public_client`), qui refait la résolution là où la connexion s'ouvre."""
    from apply import egress  # import tardif : `apply` vit à la racine du scraper

    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or not host or parts.username or parts.password:
        raise NotPublic(f"adresse non publique : {url[:80]}")
    try:
        if parts.port not in (None, 443):
            raise NotPublic(f"port refusé : {host}")
    except ValueError as exc:
        raise NotPublic(f"port illisible : {host}") from exc
    if host == "localhost" or "." not in host:
        raise NotPublic(f"hôte local : {host}")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise NotPublic(f"adresse IP en clair : {host}")
    try:
        addresses = (resolve or egress.resolve)(host)
    except OSError as exc:
        raise NotPublic(f"hôte introuvable : {host}") from exc
    if not addresses or not all(egress.public_address(address) for address in addresses):
        raise NotPublic(f"hôte interne : {host}")




def _robots_rules(text: str) -> tuple[list[tuple[str, bool]], float]:
    """Du groupe qui nous concerne (le nôtre, sinon `*`) : les règles `(chemin, permis)` et
    le délai demandé entre deux requêtes (`Crawl-delay`, en secondes ; 0 s'il n'y en a pas)."""
    groups: list[tuple[list[str], list[tuple[str, bool]], list[float]]] = []
    agents: list[str] = []
    rules: list[tuple[str, bool]] = []
    delays: list[float] = []
    in_rules = False
    for raw in text.lstrip("\ufeff").splitlines():
        line = raw.split("#", 1)[0].strip()
        if ":" not in line:
            continue
        key, value = (part.strip() for part in line.split(":", 1))
        key = key.lower()
        if key == "user-agent":
            if in_rules:
                groups.append((agents, rules, delays))
                agents, rules, delays, in_rules = [], [], [], False
            agents.append(value.lower())
        elif key in ("allow", "disallow"):
            in_rules = True
            if value:
                rules.append((value, key == "allow"))
        elif key == "crawl-delay":
            in_rules = True
            with contextlib.suppress(ValueError):
                delays.append(float(value))
    groups.append((agents, rules, delays))
    ours = [g for g in groups if _ROBOTS_TOKEN in g[0]]
    chosen = ours or [g for g in groups if "*" in g[0]]
    return (
        [rule for _, group_rules, _ in chosen for rule in group_rules],
        max((delay for _, _, group_delays in chosen for delay in group_delays), default=0.0),
    )


def _robots_allows(rules: list[tuple[str, bool]], path: str) -> bool:
    best_length, allowed = -1, True
    for pattern, allow in rules:
        regex = re.escape(pattern).replace(r"\*", ".*")
        if regex.endswith(r"\$"):
            regex = regex[:-2] + "$"
        if re.match(regex, path) and (
            len(pattern) > best_length or (len(pattern) == best_length and allow)
        ):
            best_length, allowed = len(pattern), allow
    return allowed


class PoliteHttp:
    """Un client par passe de collecte. `requests` compte les requêtes par hôte (coût)."""

    def __init__(
        self,
        *,
        transport: httpx.BaseTransport | None = None,
        min_interval: float = 1.0,
        timeout: float = 25.0,
        retries: int = 2,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        guard: Callable[[str], None] | None = None,
        proxy: str | None = None,
    ) -> None:
        """`guard` : appelé avec l'adresse de CHAQUE requête envoyée, redirections comprises ;
        il lève `Blocked` pour l'interdire (adresse donnée par un compte : jamais un hôte
        interne)."""

        def check(request: httpx.Request) -> None:
            if guard is not None:
                guard(str(request.url))

        self._client = httpx.Client(
            transport=transport,
            proxy=proxy,
            timeout=timeout,
            follow_redirects=False,  # suivies ici, saut par saut (`_request`)
            event_hooks={"request": [check]},
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/json,text/html;q=0.9,*/*;q=0.8",
            },
        )
        self._min_interval = min_interval
        self._retries = max(0, retries)
        self._clock = clock
        self._sleep = sleep
        self._last: dict[str, float] = {}
        self._delay: dict[str, float] = {}  # délai demandé par le robots.txt de l'hôte
        self._robots: dict[str, list[tuple[str, bool]] | None] = {}
        self.requests: Counter[str] = Counter()

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> PoliteHttp:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # -- interface ---------------------------------------------------------------------
    def get(self, url: str, *, params: dict[str, Any] | None = None) -> httpx.Response:
        # Les paramètres font partie de l'adresse que robots.txt juge.
        return self._request("GET", str(httpx.URL(url, params=params)) if params else url)

    def post(self, url: str, *, json: Any) -> httpx.Response:
        return self._request("POST", url, json=json)

    def json(
        self, url: str, *, params: dict[str, Any] | None = None, body: Any | None = None
    ) -> Any:
        """Réponse JSON d'un GET (ou d'un POST si `body` est donné) ; erreur HTTP = exception."""
        response = self.post(url, json=body) if body is not None else self.get(url, params=params)
        response.raise_for_status()
        return response.json()

    # -- mécanique ---------------------------------------------------------------------
    def _wait(self, host: str) -> None:
        last = self._last.get(host)
        if last is not None:
            interval = max(self._min_interval, self._delay.get(host, 0.0))
            remaining = interval - (self._clock() - last)
            if remaining > 0:
                self._sleep(remaining)
        self._last[host] = self._clock()

    def _send(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        host = urlsplit(url).netloc
        last_error: Exception | None = None
        for attempt in range(self._retries + 1):
            self._wait(host)
            self.requests[host] += 1
            try:
                response = self._client.request(method, url, **kwargs)
            except Blocked:
                raise
            except httpx.HTTPError as exc:
                last_error = exc
            else:
                if response.status_code not in _RETRYABLE or attempt == self._retries:
                    return response
                last_error = httpx.HTTPStatusError(
                    f"HTTP {response.status_code}", request=response.request, response=response
                )
            if attempt < self._retries:
                self._sleep(2.0 * (2**attempt))
        raise RuntimeError(f"{host} injoignable — {type(last_error).__name__}: {last_error}")

    def _rules(self, scheme: str, host: str) -> list[tuple[str, bool]] | None:
        """Règles de l'hôte ; None = robots.txt illisible côté serveur, donc tout interdit."""
        if host not in self._robots:
            try:
                response = self._send("GET", f"{scheme}://{host}/robots.txt")
            except Blocked:
                raise  # la garde de l'appelant a refusé l'hôte : ce n'est pas une panne
            except RuntimeError:
                self._robots[host] = None
            else:
                if response.status_code >= 500:
                    self._robots[host] = None
                elif response.status_code >= 400:
                    self._robots[host] = []
                else:
                    self._robots[host], self._delay[host] = _robots_rules(response.text)
        if self._delay.get(host, 0.0) > _MAX_CRAWL_DELAY:
            raise Blocked(
                f"{host} : robots.txt demande {self._delay[host]:.0f} s entre deux requêtes"
            )
        return self._robots[host]

    def _request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        """Une requête et ses redirections. Chaque saut est une requête comme une autre :
        robots.txt et débit de SON hôte, garde de l'appelant. Un saut redevient un GET."""
        for _ in range(_MAX_REDIRECTS + 1):
            parts = urlsplit(url)
            rules = self._rules(parts.scheme, parts.netloc)
            path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
            if rules is None:
                raise Blocked(
                    f"{parts.netloc} : robots.txt illisible, collecte suspendue", "unreachable"
                )
            if not _robots_allows(rules, path):
                raise Blocked(f"{parts.netloc} : robots.txt interdit {parts.path or '/'}")
            response = self._send(method, url, **kwargs)
            if response.status_code in (401, 403) and _CHALLENGE_RE.search(response.text[:4000]):
                raise Blocked(
                    f"{parts.netloc} : défi anti-robot (HTTP {response.status_code})", "challenge"
                )
            # Un défi servi en 200 à la place de la page (tal.net) : sans ce contrôle un board
            # paraît vide, sans erreur. Seul le titre d'une page de défi connue compte.
            is_page = "html" in response.headers.get("content-type", "")
            if response.status_code == 200 and is_page and _challenge_page(response.text):
                raise Blocked(f"{parts.netloc} : défi anti-robot (page de contrôle)", "challenge")
            if not response.is_redirect or "location" not in response.headers:
                return response
            url = str(response.url.join(response.headers["location"]))
            method, kwargs = "GET", {}
        raise RuntimeError(f"{urlsplit(url).netloc} : trop de redirections")


@contextlib.contextmanager
def public_client(**kwargs: Any) -> Iterator[PoliteHttp]:
    """Client poli pour une adresse ou un board venus d'un COMPTE : chaque connexion sort par
    le relais de `apply/egress.py` (HTTPS seulement, adresse publique vérifiée à l'ouverture),
    et l'adresse de chaque requête est contrôlée d'abord (`public_url`)."""
    from apply.egress import EgressProxy  # import tardif : `apply` vit à la racine du scraper

    with EgressProxy() as relay, PoliteHttp(guard=public_url, proxy=relay.url, **kwargs) as http:
        yield http
