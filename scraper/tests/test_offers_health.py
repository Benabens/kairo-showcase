"""Passe de nuit des offres mortes (`offers_health.py`) — règles pures, puis la passe sur un
faux catalogue (tests/fakes.py) et des réponses enregistrées (aucun réseau).

Deux règles :
- board (sources directes) : une annonce ABSENTE de la liste entière de son board au scan
  est expirée ; liste partielle (connecteur) ou vide d'un coup : vérifiée une par une ;
  une annonce expirée pour absence qui revient dans la liste est rouverte ;
- tête (offres en tête de l'Inbox de chaque compte et file « À envoyer ») : chaque annonce
  est interrogée (`liveness.check_offer`) ; une reprise LinkedIn / Indeed n'est jamais lue :
  sa copie directe, sinon son âge, en décident — sauf pour une entreprise cible d'un compte
  dont Kairo ne lit aucune page carrière (migration 175) : son âge seul ne prouve rien, elle
  reste ouverte, « à vérifier » ; fermée pour ce seul motif, elle est rouverte.
"""

from __future__ import annotations

import json
from datetime import date

from offers_health import (
    Unread,
    aggregator_verdict,
    board_absence_verdict,
    board_plan,
    current_listings,
    run_boards,
    run_head,
)
from scoring import top_firms
from sources.ats import Listing
from sources.boards.core import BoardTarget
from tests.boards_fixtures import replay
from tests.fakes import FakeDb
from tests.test_liveness import LINEAR, PINELY, fixture, route

SCAN = date(2026, 10, 17)


def test_un_snapshot_d_un_ancien_scan_ne_prouve_aucune_absence(tmp_path):
    path = tmp_path / "opportunities_old.listing.json"
    path.write_text(json.dumps({"scanned_at": "2026-10-16T06:00:00Z", "boards": {
        "ats:ashby:blocktech": {"complete": True, "urls": ["https://example.test/1"]}
    }}))
    assert current_listings(path, today=SCAN) == {}


def offer(oid: str, url: str, *, expired: str | None = None) -> dict:
    return {
        "id": oid,
        "url": url,
        "expired_at": "2026-10-10T06:00:00+00:00" if expired else None,
        "expired_reason": expired,
    }


GH = "https://job-boards.greenhouse.io/flowtraders/jobs/"


def test_absente_d_une_liste_complete_elle_est_expiree():
    listing = Listing(True, (GH + "1", GH + "2"))
    plan = board_plan(
        "ats:greenhouse:flowtraders",
        listing,
        [offer("a", GH + "1"), offer("b", GH + "8260920")],
        scanned=SCAN,
    )
    assert [item["id"] for item in plan.expire] == ["b"]
    assert plan.expire[0]["reason"] == "absent_from_board"
    assert "17/10" in plan.expire[0]["evidence"]
    assert plan.verify == [] and plan.reopen == []


def test_la_meme_annonce_sous_une_autre_adresse_n_est_pas_absente():
    """Greenhouse a changé d'hôte (boards → job-boards) : l'identifiant d'annonce fait foi."""
    listing = Listing(True, (GH + "4975740101",))
    old = offer("a", "https://boards.greenhouse.io/flowtraders/jobs/4975740101")
    assert board_plan("ats:greenhouse:flowtraders", listing, [old], scanned=SCAN).expire == []


def test_une_liste_partielle_ou_videe_d_un_coup_se_verifie_une_par_une():
    rows = [offer(x, GH + x) for x in ("1", "2", "3")]
    partial = board_plan("ats:workday:x/Site", Listing(False, (GH + "1",)), rows, scanned=SCAN)
    assert (partial.expire, [r["id"] for r in partial.verify]) == ([], ["2", "3"])
    emptied = board_plan("ats:greenhouse:flowtraders", Listing(True, ()), rows, scanned=SCAN)
    assert (emptied.expire, len(emptied.verify)) == ([], 3)
    # Une liste vide pour un board qui n'avait presque rien : elle dit vrai.
    small = board_plan("ats:greenhouse:flowtraders", Listing(True, ()), rows[:2], scanned=SCAN)
    assert len(small.expire) == 2


def test_revenue_dans_la_liste_elle_est_rouverte():
    listing = Listing(True, (GH + "1", GH + "2"))
    rows = [
        offer("a", GH + "1", expired="absent_from_board"),
        # Retirée pour une autre raison : la liste ne la rouvre pas.
        offer("b", GH + "2", expired="api_gone"),
    ]
    plan = board_plan("ats:greenhouse:flowtraders", listing, rows, scanned=SCAN)
    assert plan.reopen == ["a"]
    assert plan.expire == [] and plan.verify == []


def head_row(**cols) -> dict:
    return {
        "id": "x",
        "url": "https://www.linkedin.com/jobs/view/1",
        "source": "linkedin",
        "posted_at": None,
        "scraped_at": "2026-07-23T06:10:00+00:00",
        "duplicate_of": None,
        **cols,
    }


def test_une_reprise_d_agregateur_suit_sa_copie_directe():
    row = head_row()
    gone = {"id": "d", "source": "ats:greenhouse:imc", "expired_at": "2026-10-16T06:00:00+00:00"}
    open_ = {"id": "d", "source": "ats:greenhouse:imc", "expired_at": None}
    assert aggregator_verdict(row, [gone], today=SCAN).reason == "copy_of_expired"
    assert aggregator_verdict(row, [open_], today=SCAN).state == "open"


def test_sans_copie_directe_l_age_decide():
    """QRT « 2026 - Internship, Quantitative Developer », reprise LinkedIn publiée le 10/07,
    vue pour la première fois le 23/07 : sa date la plus récente a 86 jours au 17/10 —
    présumée retirée."""
    old = head_row(posted_at="2026-07-10")
    verdict = aggregator_verdict(old, [], today=SCAN)
    assert (verdict.state, verdict.reason) == ("expired", "aggregator_age")
    assert "86 jours" in verdict.evidence and "LinkedIn" in verdict.evidence
    recent = head_row(posted_at="2026-09-20", source="indeed",
                      url="https://www.indeed.com/viewjob?jk=1")
    assert aggregator_verdict(recent, [], today=SCAN).state == "open"
    # Republiée : la date de l'annonce (plus récente que la première vue) fait foi.
    reposted = head_row(posted_at="2026-10-06", scraped_at="2026-07-23T06:10:00+00:00")
    assert aggregator_verdict(reposted, [], today=SCAN).state == "open"


def test_reprise_absente_du_board_complet_au_meme_titre_et_lieu_est_expiree():
    row = head_row(company="BlockTech", title="Software Engineer | Internship | Summer '27",
                   location="Amsterdam, North Holland, Netherlands")
    board = json.loads(fixture("blocktech_board.json"))
    verdict = board_absence_verdict(
        row,
        BoardTarget("ashby", "BlockTech", "blocktech"),
        board["jobs"],
        complete=True,
    )
    assert (verdict.state, verdict.reason) == ("expired", "absent_from_employer_board")
    assert "titre et lieu" in verdict.evidence


def test_amazon_absente_de_sa_recherche_complete_est_expiree():
    row = head_row(company="Amazon.com", title="Robotics Wireless & Network Engineer Intern, RIVR",
                   location="Zürich, ZH, CH")
    verdict = board_absence_verdict(
        row, BoardTarget("amazon", "Amazon", "amazon.jobs"),
        [{"title": "Software Development Engineer Intern", "location": "Zürich", "url": "https://www.amazon.jobs/en/jobs/1/x"}],
        complete=True,
    )
    assert (verdict.state, verdict.reason) == ("expired", "absent_from_employer_board")


def test_absence_d_un_board_partiel_ne_prouve_jamais_un_retrait():
    row = head_row(company="BlockTech", title="Software Engineer | Internship | Summer '27",
                   location="Amsterdam")
    verdict = board_absence_verdict(
        row, BoardTarget("ashby", "BlockTech", "blocktech"), [], complete=True, partial=True
    )
    assert verdict.state == "unknown"


JANE_STREET = BoardTarget("greenhouse", "Jane Street", "janestreet")
CATALOGUE = top_firms.load()


def unread(*targets: list[str], boards: tuple[BoardTarget, ...] = (JANE_STREET,)) -> Unread:
    """Les entreprises cibles (une liste de noms par entreprise) sans page carrière lue."""
    return Unread.of(CATALOGUE, [{"names": names} for names in targets], boards)


def test_une_entreprise_cible_sans_page_carriere_n_est_jamais_presumee_retiree():
    """Goldman Sachs « The Core Quantitative Strats, Off-Cycle », reprise Indeed publiée le
    15/08 : 63 jours au 17/10. Kairo ne lit pas le site de Goldman Sachs (ses conditions) :
    l'âge ne prouve rien, l'offre reste ouverte et se vérifie sur l'annonce."""
    gs = head_row(company="Goldman Sachs", source="indeed", posted_at="2026-08-15",
                  url="https://www.indeed.com/viewjob?jk=gs")
    verdict = aggregator_verdict(gs, [], today=SCAN, unread=unread(["Goldman Sachs"]))
    assert verdict.state == "unknown" and verdict.reason is None
    assert "63 jours" in verdict.evidence and "à vérifier" in verdict.evidence
    # Sans cible, la règle des 60 jours reste.
    assert aggregator_verdict(gs, [], today=SCAN).reason == "aggregator_age"
    assert aggregator_verdict(gs, [], today=SCAN, unread=unread(["Optiver"])).state == "expired"
    # Une copie directe retirée décide toujours : c'est une preuve, pas un âge.
    gone = {"id": "d", "source": "ats:oracle:gs", "expired_at": "2026-10-16T06:00:00+00:00"}
    verdict = aggregator_verdict(gs, [gone], today=SCAN, unread=unread(["Goldman Sachs"]))
    assert verdict.reason == "copy_of_expired"


def test_une_cible_dont_kairo_lit_la_page_carriere_garde_la_regle_de_l_age():
    js = head_row(company="Jane Street", posted_at="2026-07-10")
    verdict = aggregator_verdict(js, [], today=SCAN, unread=unread(["Jane Street"]))
    assert verdict.reason == "aggregator_age"


def test_une_cible_lue_en_partie_seulement_garde_ses_reprises():
    """Morgan Stanley : l'Eightfold (postes confirmés) est lu, pas ses programmes campus
    (tal.net) — une reprise sans annonce directe est probablement un programme campus."""
    ms = BoardTarget("eightfold", "Morgan Stanley", "morganstanley.eightfold.ai")
    targets = unread(["Morgan Stanley"], boards=(ms,))
    assert targets.covers("Morgan Stanley")
    old_copy = head_row(company="Morgan Stanley", posted_at="2026-07-10")
    assert aggregator_verdict(old_copy, [], today=SCAN, unread=targets).state == "unknown"


def test_les_noms_exacts_du_catalogue_et_du_reseau_comptent_jamais_la_ressemblance():
    targets = unread(["JPMorgan"], ["Ma QRT", "Qube Research & Technologies"], boards=())
    assert targets.covers("JPMorganChase")  # nom écrit au catalogue pour JPMorgan
    assert targets.covers("Qube Research & Technologies")  # alias du Réseau du compte
    assert not targets.covers("JPMorgan Asset Partners")
    # Une page carrière lue sous un des noms de l'entreprise : elle est lue.
    qrt = BoardTarget("greenhouse", "Qube Research & Technologies", "quberesearchandtechnologies")
    assert not unread(["Ma QRT", "Qube Research & Technologies"], boards=(qrt,)).covers("Ma QRT")


# --------------------------------------------------------------------------- #
# Les passes, sur un faux catalogue et des réponses enregistrées
# --------------------------------------------------------------------------- #


def recording_db(
    store: dict | None = None, head: list[dict] | None = None, targets: list[dict] | None = None
) -> FakeDb:
    db = FakeDb(store or {})
    db.calls = {"expire": [], "checked": [], "reopen": []}

    def expire(params):
        db.calls["expire"].extend(params["p_items"])
        return len(params["p_items"])

    def keep(name):
        def handler(params):
            db.calls[name].extend(params["p_ids"])
            return len(params["p_ids"])
        return handler

    db.rpcs = {
        "kairo_offer_health_head": lambda _p: head or [],
        "kairo_offer_expire": expire,
        "kairo_offer_checked": keep("checked"),
        "kairo_offer_reopen": keep("reopen"),
    }
    if targets is not None:  # sans elle : migration 175 absente (PGRST202)
        db.rpcs["kairo_target_names"] = lambda _p: targets
    return db


def test_la_passe_de_tete_ferme_pinely_et_la_vieille_reprise_qrt_sans_lire_linkedin():
    head = [
        {"id": "pinely", "url": PINELY, "source": "ats:ashby:pinely", "company": "Pinely",
         "title": "C++ Developer (Internship)", "posted_at": None,
         "scraped_at": "2026-10-13T06:00:00+00:00", "duplicate_of": None},
        {"id": "qrt", "url": "https://www.linkedin.com/jobs/view/42", "source": "linkedin",
         "company": "Qube Research & Technologies",
         "title": "2026 - Internship, Quantitative Developer", "posted_at": "2026-07-10",
         "scraped_at": "2026-07-23T06:00:00+00:00", "duplicate_of": None},
        {"id": "linear", "url": LINEAR, "source": "ats:ashby:linear", "company": "Linear",
         "title": "Senior / Staff Fullstack Engineer", "posted_at": None,
         "scraped_at": "2026-10-13T06:00:00+00:00", "duplicate_of": None},
    ]
    db = recording_db(head=head)
    http, seen = replay(
        route(PINELY, 200, body=fixture("ashby_job_empty.html")),
        route(LINEAR, 200, body=fixture("ashby_job_live.html")),
    )
    report = run_head(db, http, {}, today=SCAN)
    assert [(i["id"], i["reason"]) for i in db.calls["expire"]] == [
        ("pinely", "not_found_page"), ("qrt", "aggregator_age"),
    ]
    assert db.calls["checked"] == ["linear"]
    assert (report["expired"], report["open"]) == (2, 1)
    assert all(r.url.host == "jobs.ashbyhq.com" for r in seen)


def test_la_passe_de_tete_rouvre_les_cibles_fermees_pour_leur_seul_age():
    """Le cas du brief : l'offre Goldman Sachs Paris notée 84, fermée le 18/10 pour son âge,
    revient ; une autre fermée pour la même raison, hors cible, reste fermée ; une offre de
    Goldman Sachs fermée par une preuve (copie directe retirée) aussi."""
    store = {"opportunity": [
        {"id": "gs-paris", "company": "Goldman Sachs", "expired_reason": "aggregator_age",
         "expired_at": "2026-10-18T06:00:00+00:00", "added_by": None},
        {"id": "gs-proof", "company": "Goldman Sachs", "expired_reason": "copy_of_expired",
         "expired_at": "2026-10-18T06:00:00+00:00", "added_by": None},
        {"id": "old-other", "company": "Dataiku", "expired_reason": "aggregator_age",
         "expired_at": "2026-10-18T06:00:00+00:00", "added_by": None},
    ]}
    head = [{"id": "gs-london", "url": "https://www.indeed.com/viewjob?jk=2", "source": "indeed",
             "company": "Goldman Sachs", "title": "2027 | EMEA | London | Summer Analyst",
             "posted_at": "2026-08-15", "scraped_at": "2026-08-16T06:00:00+00:00",
             "duplicate_of": None}]
    db = recording_db(store, head=head, targets=[{"names": ["Goldman Sachs"]}])
    http, seen = replay()
    report = run_head(db, http, {}, today=SCAN)
    assert db.calls["reopen"] == ["gs-paris"]
    assert db.calls["expire"] == []
    assert db.calls["checked"] == ["gs-london"]  # restée ouverte, vérifiée (« inconnu »)
    assert (report["unknown"], report["rouvertes (entreprise cible)"]) == (1, 1)
    assert seen == []  # aucune requête : une reprise d'agrégateur n'est jamais lue


def test_sans_la_migration_175_la_passe_de_tete_ne_change_pas():
    head = [{"id": "gs-london", "url": "https://www.indeed.com/viewjob?jk=2", "source": "indeed",
             "company": "Goldman Sachs", "title": "Summer Analyst", "posted_at": "2026-08-15",
             "scraped_at": "2026-08-16T06:00:00+00:00", "duplicate_of": None}]
    db = recording_db(head=head)
    run_head(db, replay()[0], {}, today=SCAN)
    assert [i["reason"] for i in db.calls["expire"]] == ["aggregator_age"]
    assert db.calls["reopen"] == []


def test_la_passe_des_boards_expire_les_absentes_et_rouvre_les_revenues():
    source = "ats:greenhouse:flowtraders"
    store = {"opportunity": [
        {"id": "kept", "url": GH + "8047166", "source": source, "added_by": None,
         "expired_at": None, "expired_reason": None},
        {"id": "gone", "url": GH + "8260920", "source": source, "added_by": None,
         "expired_at": None, "expired_reason": None},
        {"id": "back", "url": GH + "8102618", "source": source, "added_by": None,
         "expired_at": "2026-10-10T06:00:00+00:00", "expired_reason": "absent_from_board"},
    ]}
    db = recording_db(store)
    doc = {"scanned_at": "2026-10-17T06:00:00",
           "boards": {source: {"complete": True, "urls": [GH + "8047166", GH + "8102618"]}}}
    http, seen = replay()
    report = run_boards(db, http, doc, {})
    assert [i["id"] for i in db.calls["expire"]] == ["gone"]
    assert db.calls["reopen"] == ["back"]
    assert report["rouvertes"] == 1
    assert seen == []  # une liste complète suffit : aucune requête


def test_le_journal_ne_nomme_jamais_une_offre_ajoutee_par_un_compte(capsys):
    """Le bilan de la passe part dans le résumé public de la CI : une offre privée n'y est
    désignée que par son identifiant."""
    head = [{"id": "5e1f0000-0000-4000-8000-000000000001", "url": PINELY, "source": "manual",
             "company": "Startup secrète", "title": "Stage confidentiel", "posted_at": None,
             "scraped_at": "2026-10-13T06:00:00+00:00", "duplicate_of": None,
             "added_by": "a11ce000-0000-4000-8000-0000000a11ce"}]
    db = recording_db(head=head)
    http, _ = replay(route(PINELY, 200, body=fixture("ashby_job_empty.html")))
    run_head(db, http, {}, today=SCAN)
    out = capsys.readouterr().out
    assert "offre privée 5e1f0000" in out
    assert "Startup secrète" not in out and "Stage confidentiel" not in out


def test_l_app_lit_le_meme_seuil_et_les_memes_agregateurs():
    """La fiche et l'Inbox disent « À vérifier » d'après la même règle
    (`app/src/lib/offer-health.ts`, copie tenue par ce témoin)."""
    import re
    from pathlib import Path

    import liveness
    from offers_health import AGGREGATOR_MAX_AGE_DAYS

    text = (Path(__file__).resolve().parents[2] / "app/src/lib/offer-health.ts").read_text()
    assert re.search(r"AGGREGATOR_MAX_AGE_DAYS = (\d+);", text).group(1) == str(
        AGGREGATOR_MAX_AGE_DAYS
    )
    block = text[text.index("export const AGGREGATOR_SOURCES") :]
    block = block[: block.index("};")]
    assert set(re.findall(r"^\s+(\w+): \"", block, re.M)) == set(liveness.AGGREGATOR_SOURCES)
