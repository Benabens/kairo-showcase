"""Client HTTP poli des connecteurs « page carrière » : débit, robots.txt, identité."""

from __future__ import annotations

import unittest

import httpx

from sources.boards.http import USER_AGENT, Blocked, NotPublic, PoliteHttp, public_url

ROBOTS_MLP = """User-agent: *
Disallow: /
Allow: /$
Allow: /careers
Allow: /api/apply
"""


class FakeTime:
    """Horloge et sommeil factices : le test ne dort pas, il compte."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.slept: list[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.now += seconds


def polite(handler, fake: FakeTime | None = None, **kwargs) -> PoliteHttp:
    fake = fake or FakeTime()
    return PoliteHttp(
        transport=httpx.MockTransport(handler), clock=fake.clock, sleep=fake.sleep, **kwargs
    )


class PoliteHttpTests(unittest.TestCase):
    def test_une_requete_par_seconde_et_par_hote(self) -> None:
        fake = FakeTime()
        http = polite(lambda request: httpx.Response(200, json={"ok": True}), fake)

        http.get("https://a.example/api/1")
        http.get("https://a.example/api/2")
        self.assertGreaterEqual(sum(fake.slept), 1.0)

        # Un autre hôte n'attend pas le premier : seul son robots.txt l'a précédé.
        before = sum(fake.slept)
        http.get("https://b.example/api/1")
        self.assertLess(sum(fake.slept) - before, 1.01)

    def test_le_delai_demande_par_le_site_est_respecte(self) -> None:
        """`Crawl-delay: 10` : dix secondes entre deux requêtes à cet hôte, pas une."""
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(200, text="User-agent: *\nCrawl-delay: 10\nAllow: /\n")
            return httpx.Response(200, text="page")

        fake = FakeTime()
        http = polite(handler, fake)
        http.get("https://slow.example/a")
        before = sum(fake.slept)
        http.get("https://slow.example/b")
        self.assertGreaterEqual(sum(fake.slept) - before, 10.0)

    def test_un_delai_plus_court_que_le_notre_ne_nous_accelere_pas(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(200, text="User-agent: *\nCrawl-delay: 0.1\n")
            return httpx.Response(200, text="page")

        fake = FakeTime()
        http = polite(handler, fake)
        http.get("https://fast.example/a")
        before = sum(fake.slept)
        http.get("https://fast.example/b")
        self.assertGreaterEqual(sum(fake.slept) - before, 1.0)

    def test_un_delai_deraisonnable_ferme_la_source(self) -> None:
        """Dix minutes entre deux requêtes : le site ne veut pas être collecté, on s'arrête."""
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(200, text="User-agent: *\nCrawl-delay: 600\n")
            return httpx.Response(200, text="page")

        with self.assertRaises(Blocked) as caught:
            polite(handler).get("https://glacial.example/a")
        self.assertEqual(caught.exception.kind, "robots")

    def test_se_presente_sous_un_nom_identifiable(self) -> None:
        seen: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request.headers["user-agent"])
            return httpx.Response(200, text="ok")

        polite(handler).get("https://a.example/x")
        self.assertEqual(set(seen), {USER_AGENT})
        self.assertIn("KairoBot/1.0", USER_AGENT)
        self.assertIn("https://kairocareer.app", USER_AGENT)

    def test_robots_la_regle_la_plus_precise_gagne(self) -> None:
        """`Disallow: /` puis `Allow: /careers` : /careers est permis (RFC 9309), /admin non."""
        fetched: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            fetched.append(request.url.path)
            if request.url.path == "/robots.txt":
                return httpx.Response(200, text=ROBOTS_MLP)
            return httpx.Response(200, text="page")

        http = polite(handler)
        self.assertEqual(http.get("https://campus.example/careers/job/1").text, "page")
        self.assertEqual(http.get("https://campus.example/api/apply/v2/jobs").text, "page")
        with self.assertRaises(Blocked):
            http.get("https://campus.example/admin")
        # La page interdite n'a jamais été demandée, et robots.txt une seule fois.
        self.assertNotIn("/admin", fetched)
        self.assertEqual(fetched.count("/robots.txt"), 1)

    def test_robots_avec_marque_d_ordre_d_octets(self) -> None:
        """Un robots.txt qui commence par un BOM garde sa première ligne `User-agent`."""
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(200, text="\ufeffUser-agent: *\nDisallow: /\n")
            return httpx.Response(200, text="page")

        with self.assertRaises(Blocked):
            polite(handler).get("https://a.example/jobs")

    def test_robots_seul_notre_nom_ou_l_etoile_nous_concerne(self) -> None:
        """Un groupe `bot`, `ai` ou vide n'est pas le nôtre ; `KairoBot` l'est, et prime."""
        def site(robots: str):
            def handler(request: httpx.Request) -> httpx.Response:
                if request.url.path == "/robots.txt":
                    return httpx.Response(200, text=robots)
                return httpx.Response(200, text="page")
            return handler

        others = "User-agent: bot\nDisallow: /\n\nUser-agent: ai\nDisallow: /\n"
        self.assertEqual(polite(site(others)).get("https://a.example/jobs").text, "page")
        ours = "User-agent: *\nAllow: /\n\nUser-agent: KairoBot\nDisallow: /jobs\n"
        with self.assertRaises(Blocked):
            polite(site(ours)).get("https://a.example/jobs")

    def test_robots_s_applique_aussi_aux_parametres_de_l_adresse(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(200, text="User-agent: *\nDisallow: /search?private=\n")
            return httpx.Response(200, text="page")

        http = polite(handler)
        self.assertEqual(http.get("https://a.example/search", params={"q": "x"}).text, "page")
        with self.assertRaises(Blocked):
            http.get("https://a.example/search", params={"private": "1"})

    def test_un_refus_dit_sa_nature(self) -> None:
        def closed(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(200, text="User-agent: *\nDisallow: /\n")
            return httpx.Response(200, text="page")

        def broken(request: httpx.Request) -> httpx.Response:
            return httpx.Response(503 if request.url.path == "/robots.txt" else 200, text="x")

        def challenge(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(404)
            return httpx.Response(403, text="<title>Just a moment...</title>")

        cases = ((closed, "robots"), (broken, "unreachable"), (challenge, "challenge"))
        for handler, kind in cases:
            with self.assertRaises(Blocked) as caught:
                polite(handler, retries=0).get("https://a.example/jobs")
            self.assertEqual(caught.exception.kind, kind)

    def test_un_defi_servi_en_200_est_un_defi(self) -> None:
        """tal.net (Morgan Stanley, 13/10/2026) répond 200 avec la page « Quick Check
        Needed » à la place de la liste : sans ce contrôle un board paraît vide, sans erreur."""
        from tests.boards_fixtures import load

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(404)
            return httpx.Response(
                200,
                text=load("talnet/quick_check_needed.html"),
                headers={"content-type": "text/html"},
            )

        with self.assertRaises(Blocked) as caught:
            polite(handler, retries=0).get("https://a.example/jobs")
        self.assertEqual(caught.exception.kind, "challenge")

    def test_une_page_qui_parle_de_captcha_n_est_pas_un_defi(self) -> None:
        """En 200, seul le TITRE d'une page de défi connue compte : une page carrière qui
        charge un script de captcha pour son formulaire reste une page carrière."""
        page = (
            "<html><head><title>Careers</title><script src='/recaptcha.js'></script></head>"
            "<body>Just a moment of your time: 12 open roles.</body></html>"
        )

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(404)
            return httpx.Response(200, text=page, headers={"content-type": "text/html"})

        self.assertIn("12 open roles", polite(handler).get("https://a.example/jobs").text)

    def test_robots_illisible_cote_serveur_vaut_interdiction(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(503 if request.url.path == "/robots.txt" else 200, text="x")

        with self.assertRaises(Blocked):
            polite(handler, retries=0).get("https://a.example/jobs")

    def test_robots_absent_tout_est_permis(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(404 if request.url.path == "/robots.txt" else 200, text="x")

        self.assertEqual(polite(handler).get("https://a.example/jobs").status_code, 200)

    def test_reessaie_une_erreur_passagere(self) -> None:
        calls = {"n": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(404)
            calls["n"] += 1
            return httpx.Response(503 if calls["n"] == 1 else 200, json={"n": calls["n"]})

        self.assertEqual(polite(handler).json("https://a.example/api"), {"n": 2})

    def test_un_defi_anti_robot_n_est_jamais_contourne(self) -> None:
        calls = {"n": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(404)
            calls["n"] += 1
            return httpx.Response(403, text="<title>Just a moment...</title> cf-chl-bypass")

        with self.assertRaises(Blocked):
            polite(handler).get("https://a.example/jobs")
        self.assertEqual(calls["n"], 1)  # pas de second essai, pas d'autre identité

    def test_garde_appliquee_a_chaque_requete_redirections_comprises(self) -> None:
        """Une adresse donnée par un compte : la garde voit AUSSI l'hôte d'une redirection."""
        asked: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            asked.append(request.url.host)
            if request.url.path == "/robots.txt":
                return httpx.Response(404)
            if request.url.host == "public.example":
                return httpx.Response(302, headers={"location": "https://intranet.example/admin"})
            return httpx.Response(200, text="secret")

        def guard(url: str) -> None:
            if "intranet" in url:
                raise Blocked("hôte interne")

        fake = FakeTime()
        http = PoliteHttp(
            transport=httpx.MockTransport(handler), clock=fake.clock, sleep=fake.sleep, guard=guard
        )
        with self.assertRaises(Blocked):
            http.get("https://public.example/careers")
        self.assertNotIn("intranet.example", asked)

    def test_le_refus_de_la_garde_garde_sa_nature(self) -> None:
        """Une adresse interne est « non publique », pas un robots.txt illisible."""
        def guard(url: str) -> None:
            raise NotPublic("hôte interne")

        fake = FakeTime()
        http = PoliteHttp(
            transport=httpx.MockTransport(lambda request: httpx.Response(200)),
            clock=fake.clock, sleep=fake.sleep, guard=guard,
        )
        with self.assertRaises(NotPublic):
            http.get("https://intranet.example/careers")

    def test_une_redirection_respecte_le_robots_et_le_debit_de_l_hote_d_arrivee(self) -> None:
        asked: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            asked.append(f"{request.url.host}{request.url.path}")
            if request.url.path == "/robots.txt":
                closed = request.url.host == "closed.example"
                return httpx.Response(200, text="User-agent: *\nDisallow: /\n" if closed else "")
            if request.url.host == "a.example" and request.url.path == "/to-closed":
                return httpx.Response(302, headers={"location": "https://closed.example/jobs"})
            if request.url.host == "a.example":
                return httpx.Response(301, headers={"location": "https://b.example/jobs"})
            return httpx.Response(200, text="arrivé")

        http = polite(handler)
        self.assertEqual(http.get("https://a.example/careers").text, "arrivé")
        self.assertEqual(http.requests["b.example"], 2)  # son robots.txt, puis la page
        with self.assertRaises(Blocked):
            http.get("https://a.example/to-closed")
        self.assertNotIn("closed.example/jobs", asked)

    def test_une_boucle_de_redirections_s_arrete(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/robots.txt":
                return httpx.Response(404)
            return httpx.Response(302, headers={"location": "https://a.example/again"})

        with self.assertRaises(RuntimeError):
            polite(handler).get("https://a.example/start")

    def test_compte_les_requetes_par_hote(self) -> None:
        http = polite(lambda request: httpx.Response(200, text="ok"))
        http.get("https://a.example/1")
        http.get("https://a.example/2")
        self.assertEqual(http.requests["a.example"], 3)  # robots.txt + 2 pages


class PublicUrlTests(unittest.TestCase):
    """Une adresse donnée par un compte : https, hôte public, rien d'autre."""

    PUBLIC = ["93.184.216.34"]

    def check(self, url: str, addresses: list[str] | None = None) -> None:
        answer = self.PUBLIC if addresses is None else addresses
        public_url(url, resolve=lambda _host: answer)

    def test_https_public(self) -> None:
        self.check("https://campusjobs.mlp.com/careers")

    def test_tout_le_reste_est_refuse(self) -> None:
        for url in (
            "http://campusjobs.mlp.com/careers",  # pas https
            "https://user:secret@campusjobs.mlp.com/",  # identifiants dans l'adresse
            "https://campusjobs.mlp.com:8443/careers",  # port exotique
            "https://127.0.0.1/careers",  # adresse IP en clair
            "https://[::1]/careers",
            "https://localhost/careers",
        ):
            with self.assertRaises(NotPublic, msg=url):
                self.check(url)

    def test_un_nom_qui_resout_vers_un_reseau_interne(self) -> None:
        for addresses in (["10.0.0.5"], ["169.254.169.254"], ["127.0.0.1"], [],
                          ["93.184.216.34", "192.168.1.4"],  # un nom à deux visages
                          ["::ffff:10.0.0.5"], ["64:ff9b::a00:5"]):  # IPv4 interne traduite
            with self.assertRaises(NotPublic, msg=str(addresses)):
                self.check("https://metadata.example/careers", addresses)

    def test_un_refus_est_un_blocage_d_une_nature_a_part(self) -> None:
        with self.assertRaises(Blocked) as caught:
            self.check("http://a.example/")
        self.assertEqual(caught.exception.kind, "not_public")


if __name__ == "__main__":
    unittest.main()
