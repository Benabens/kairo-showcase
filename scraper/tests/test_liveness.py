"""Une annonce répond-elle encore ? (`liveness.check_offer`) — rejoué sur des réponses
ENREGISTRÉES le 17/10/2026 (tests/fixtures/liveness/), aucun test ne touche le réseau.

Les cas réels du test du 17/10 : Flow Traders (Greenhouse, annonce retirée de l'API, la
page redirige vers `?error=true`), Pinely (Ashby : l'API liste encore les annonces mais la
page est vide — « Page not found » à l'écran, l'entreprise est passée à Workable).
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx

from liveness import check_offer, read_page
from sources.boards.core import BoardTarget
from tests.boards_fixtures import replay

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "liveness"


def fixture(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


def route(url_prefix: str, status: int, *, body: str = "", headers: dict | None = None):
    def answer(request: httpx.Request) -> httpx.Response | None:
        if not str(request.url).startswith(url_prefix):
            return None
        kind = "application/json" if body.lstrip().startswith(("{", "[")) else "text/html"
        return httpx.Response(
            status, text=body, headers={"content-type": kind, **(headers or {})}
        )

    return answer


FLOW_TRADERS = "https://job-boards.greenhouse.io/flowtraders/jobs/8260920"


def test_greenhouse_l_api_ne_connait_plus_l_annonce():
    http, seen = replay(
        route(
            "https://boards-api.greenhouse.io/v1/boards/flowtraders/jobs/8260920",
            404,
            body=fixture("greenhouse_job_gone.json"),
        )
    )
    verdict = check_offer(http, FLOW_TRADERS, source="ats:greenhouse:flowtraders")
    assert verdict.state == "expired"
    assert verdict.reason == "api_gone"
    assert "Greenhouse" in verdict.evidence
    # L'API de la plateforme, pas la page : une requête, sur l'hôte de l'API.
    assert [r.url.host for r in seen] == ["boards-api.greenhouse.io"]


PINELY = "https://jobs.ashbyhq.com/pinely/e9b2de29-0d37-4bf1-8bed-36fa650ab8df"
LINEAR = "https://jobs.ashbyhq.com/linear/d3bc1ced-3ce4-4086-a050-555055dbb1ff"


def test_ashby_une_page_vide_est_une_annonce_retiree_meme_en_200():
    """Pinely : l'API Ashby liste encore l'annonce, mais la page n'a ni titre ni og:title —
    le navigateur affiche « Page not found ». Le code HTTP (200) ne dit rien : le contenu si."""
    board = json.loads(fixture("ashby_pinely_board.json"))
    assert PINELY in {job["jobUrl"] for job in board["jobs"]}  # l'API, elle, la garde
    http, _ = replay(route(PINELY, 200, body=fixture("ashby_job_empty.html")))
    verdict = check_offer(http, PINELY, source="ats:ashby:pinely")
    assert (verdict.state, verdict.reason) == ("expired", "not_found_page")
    assert "Ashby" in verdict.evidence


def test_ashby_une_annonce_vivante_porte_son_titre():
    http, _ = replay(route(LINEAR, 200, body=fixture("ashby_job_live.html")))
    assert check_offer(http, LINEAR, source="ats:ashby:linear").state == "open"


def test_une_redirection_vers_une_page_d_erreur():
    """Flow Traders, relevé du 17/10 : la page de l'annonce répond 302 vers le board
    `?error=true` (la liste des offres, qui répond 200)."""
    board = "https://job-boards.greenhouse.io/flowtraders"
    http, _ = replay(
        route(FLOW_TRADERS, 302, headers={"location": f"{board}?error=true"}),
        route(board, 200, body="<html><title>Jobs at Flow Traders</title></html>"),
    )
    verdict = read_page(FLOW_TRADERS, http.get(FLOW_TRADERS))
    assert (verdict.state, verdict.reason) == ("expired", "error_redirect")
    assert "error=true" in verdict.evidence


def test_une_page_404():
    url = "https://careers.example.org/jobs/00000000-0000-4000-8000-000000000000"
    http, _ = replay(route(url, 404, body=fixture("lever_page_404.html")))
    verdict = check_offer(http, url)
    assert (verdict.state, verdict.reason, verdict.evidence) == ("expired", "http_gone", "HTTP 404")


def test_lever_l_api_ne_connait_plus_l_annonce():
    url = "https://jobs.lever.co/palantir/00000000-0000-4000-8000-000000000000"
    http, seen = replay(
        route(
            "https://api.lever.co/v0/postings/palantir/00000000-0000-4000-8000-000000000000",
            404,
            body=fixture("lever_posting_gone.json"),
        )
    )
    verdict = check_offer(http, url, source="ats:lever:palantir")
    assert (verdict.state, verdict.reason) == ("expired", "api_gone")
    assert "Lever" in verdict.evidence
    assert [r.url.host for r in seen] == ["api.lever.co"]


NVIDIA = BoardTarget(
    provider="workday",
    name="NVIDIA",
    slug="nvidia/NVIDIAExternalCareerSite",
    params={
        "host": "nvidia.wd5.myworkdayjobs.com",
        "tenant": "nvidia",
        "site": "NVIDIAExternalCareerSite",
    },
)


def test_un_connecteur_du_registre_dit_par_son_detail_que_l_annonce_est_retiree():
    """Workday (NVIDIA), relevé du 17/10 : l'API du site répond 404 « not found » pour une
    annonce retirée. Le connecteur sait déjà la lire : on lui demande son détail."""
    url = (
        "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/"
        "US-CA-Santa-Clara/Fake-Intern_JR0000001"
    )
    http, seen = replay(
        route(
            "https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/",
            404,
            body=fixture("workday_job_gone.json"),
        )
    )
    verdict = check_offer(http, url, source=NVIDIA.source, target=NVIDIA)
    assert (verdict.state, verdict.reason) == ("expired", "api_gone")
    assert "/wday/cxs/" in seen[0].url.path


def test_linkedin_et_indeed_ne_sont_jamais_lus():
    http, seen = replay()
    for url, source in (
        ("https://www.linkedin.com/jobs/view/4467341721", "linkedin"),
        ("https://www.indeed.com/viewjob?jk=fac2a5e2ac5dcdfb", "indeed"),
        ("https://ch.indeed.com/viewjob?jk=1", None),
    ):
        assert check_offer(http, url, source=source).state == "unknown"
    assert seen == []


def test_robots_txt_ferme_ne_dit_jamais_retiree():
    url = "https://careers.example.org/jobs/42"
    http, seen = replay(route(url, 404), robots="User-agent: *\nDisallow: /jobs/\n")
    verdict = check_offer(http, url)
    assert verdict.state == "unknown"
    assert "robots.txt" in verdict.evidence
    assert seen == []


def test_le_contenu_d_une_page_qui_repond_200():
    """Forme minimale (aucune page réelle de ce type relevée le 17/10) : la page répond 200
    et dit elle-même que l'annonce n'existe plus — dans son titre ou en tête de texte."""
    url = "https://careers.example.org/jobs/42"
    for page in (
        "<html><head><title>Page not found | Example</title></head><body></body></html>",
        "<html><body><nav>Careers</nav><h1>This job is no longer available</h1></body></html>",
        "<html><body><h1>Cette offre n’est plus disponible</h1></body></html>",
    ):
        http, _ = replay(route(url, 200, body=page))
        verdict = check_offer(http, url)
        assert (verdict.state, verdict.reason) == ("expired", "not_found_page"), page
    # Les mêmes mots loin dans le texte d'une annonce vivante ne comptent pas.
    live = "<html><head><title>Quant Intern</title></head><body><h1>Quant Intern</h1>"
    live += "<p>" + "Build models. " * 400 + "Our old office is no longer available.</p>"
    http, _ = replay(route(url, 200, body=live + "</body></html>"))
    assert check_offer(http, url).state == "open"


def test_une_panne_du_site_ne_dit_rien():
    url = "https://careers.example.org/jobs/42"
    http, _ = replay(route(url, 503))
    verdict = check_offer(http, url)
    assert verdict.state == "unknown"
    assert "503" in verdict.evidence or "injoignable" in verdict.evidence


WORKDAY_URL = (
    "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/"
    "US-CA-Santa-Clara/Fake-Intern_JR0000001"
)


def test_une_adresse_workday_sans_board_du_registre_se_lit_quand_meme_par_son_api():
    """Une offre ajoutée par un compte (pas de cible au registre) : la plateforme se reconnaît
    à l'adresse, son API répond — jamais la coquille JavaScript de la page."""
    http, seen = replay(
        route(
            "https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/",
            404,
            body=fixture("workday_job_gone.json"),
        )
    )
    verdict = check_offer(http, WORKDAY_URL, source="manual")
    assert (verdict.state, verdict.reason) == ("expired", "api_gone")
    assert all("/wday/cxs/" in r.url.path for r in seen)


def test_une_api_qui_ne_rend_plus_rien_pour_l_annonce():
    """« Liste vide » : l'API répond 200 sans titre ni texte pour l'annonce."""
    http, _ = replay(
        route(
            "https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/",
            200,
            body='{"jobPostingInfo": {}}',
        )
    )
    verdict = check_offer(http, WORKDAY_URL, source=NVIDIA.source, target=NVIDIA)
    assert (verdict.state, verdict.reason) == ("expired", "api_gone")


def test_workday_dit_explicitement_que_l_annonce_n_existe_plus():
    http, _ = replay(
        route(
            "https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/",
            422,
            body=fixture("workday_job_doesnt_exist.json"),
        )
    )
    verdict = check_offer(http, WORKDAY_URL, source=NVIDIA.source, target=NVIDIA)
    assert (verdict.state, verdict.reason) == ("expired", "api_gone")


def test_workday_api_fermee_relit_la_page_publique_enregistree():
    page = "<html><body><h1>This job doesn't exist</h1></body></html>"
    http, seen = replay(
        route(
            "https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/",
            403,
        ),
        route(WORKDAY_URL, 200, body=page),
    )
    verdict = check_offer(http, WORKDAY_URL, source=NVIDIA.source, target=NVIDIA)
    assert (verdict.state, verdict.reason) == ("expired", "not_found_page")
    assert len(seen) == 2


def test_une_reponse_illisible_d_un_connecteur_ne_dit_rien():
    http, _ = replay(
        route(
            "https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/",
            200,
            body="[1, 2]",
        )
    )
    verdict = check_offer(http, WORKDAY_URL, source=NVIDIA.source, target=NVIDIA)
    assert verdict.state == "unknown"


CITADEL = BoardTarget(provider="citadel", name="Citadel Securities",
                      slug="www.citadelsecurities.com",
                      params={"host": "www.citadelsecurities.com"}, tos_restricted=True)


def test_une_annonce_dont_la_page_sert_un_defi_n_est_jamais_lue_ni_dite_retiree():
    """Citadel (règle du 21/10) : le connecteur ne lit que le sitemap, la page de l'annonce sert
    un défi Cloudflare. La passe des offres mortes ne la demande pas et ne conclut rien — c'est
    la liste du board (le sitemap, complet) qui dit qu'une annonce est partie."""
    url = "https://www.citadelsecurities.com/careers/details/quantitative-trading-intern-europe/"
    http, seen = replay(lambda request: httpx.Response(403, text="cf-chl Just a moment..."))
    verdict = check_offer(http, url, source=CITADEL.source, target=CITADEL)
    assert verdict.state == "unknown"
    assert seen == []
    # Sans board du registre (offre ajoutée par un compte), la plateforme se reconnaît à
    # l'adresse : même verdict, aucune requête.
    assert check_offer(http, url).state == "unknown"
    assert seen == []
