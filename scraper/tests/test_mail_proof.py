"""La preuve qu'un expéditeur écrit pour l'employeur (`mail/proof.py`) — retour utilisateur du
28/10/2026 : les refus de pinterest.com restaient « domaine inconnu ».

Les messages enregistrés (`fixtures/mail/domain_proof.json`) sont les en-têtes de la boîte du propriétaire
relevés en prod le 28/10 (domaine de l'expéditeur, objet ; son nom retiré, aucun corps), plus les
refus de la règle. Chacun dit la preuve attendue, et pourquoi quand ce n'est pas évident.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from mail import found, platforms, proof, read, redecide
from mail.attach import Candidate, Employer, attach, proof_for, related
from mail.message import Message
from mail.text import key_of

CASES = json.loads((Path(__file__).parent / "fixtures/mail/domain_proof.json").read_text())
MISSED = json.loads(
    (Path(__file__).parent / "fixtures/mail/missed_applications_0611.json").read_text()
)
AT = datetime(2026, 10, 28, 9, 0, tzinfo=UTC)


def msg(sender: str, subject: str = "") -> Message:
    return Message(
        channel="gmail",
        message_id="<x@mail>",
        received_at=AT,
        sender=sender,
        display_name="",
        subject=subject,
        text="",
        links=(),
        authenticated=True,
    )


def card(company: str, url: str | None = None, known=(), keys=None, app="a-1") -> Candidate:
    """Une candidature telle que `sync.candidates_of` la remplit (index du dépôt compris)."""
    keys = tuple(keys or (key_of(company),))
    repo = proof.index()
    return Candidate(
        application_id=app,
        status="applied",
        company=company,
        title="Intern",
        url=url,
        keys=keys,
        domains=tuple(known),
        official=tuple(sorted(repo.official_of(keys))),
    )


@pytest.mark.parametrize("case", CASES, ids=[f"{c['sender']}→{c['expected']}" for c in CASES])
def test_les_messages_enregistres_ont_la_preuve_attendue(case):
    m = msg(case["sender"], case["subject"])
    if case.get("found"):
        got = found.proof_kind(m, [], Employer((key_of(case["company"]),), (), ()))
    else:
        c = card(case["company"], case.get("url"), case.get("known", ()))
        got = proof_for(m.sender_domain, m.sender_local, c)
    assert got == case["expected"], case.get("why")


def test_un_refus_de_pinterest_se_rattache_et_se_prouve():
    """Le cas de la plainte : quatre refus de pinterest.com, annonces sur pinterestcareers.com."""
    pin = card("Pinterest", "https://www.pinterestcareers.com/jobs/?gh_jid=8214757")
    got = attach(msg("no-reply@pinterest.com", "Your application at Pinterest"), [pin])
    assert (got.application_id, got.trusted, got.proof) == ("a-1", True, "name")


@pytest.mark.parametrize(
    ("host", "names", "expected"),
    [
        ("pinterest.com", ("pinterest",), "name"),
        ("mail.pinterest.com", ("pinterest",), "name"),
        ("talent.mavensecurities.com", ("maven securities",), "name"),
        ("maven-securities.com", ("maven securities",), "name"),
        ("mit.edu", ("mit",), "name"),
        # Jamais : une extension que n'importe qui enregistre (un code pays aussi : il passe par
        # `mail_domains`, vérifié), une inclusion, un début, un suffixe mal lu.
        ("gresearch.co.uk", ("g research",), None),
        ("mistral.ai", ("mistral",), None),
        ("janestreet.io", ("jane street",), None),
        ("janestreet.ch", ("jane street",), None),
        ("pinterest.careers", ("pinterest",), None),
        ("pinterest.app", ("pinterest",), None),
        ("pinteresthq.com", ("pinterest",), None),
        ("hudson-trading.com", ("hudson river trading",), None),
        ("citadel.com", ("citadel securities",), None),
        ("acme.co.ch", ("co",), None),
        ("jane.com", ("jane street",), None),
        # Jamais un service grand public ni un service partagé, même au nom de l'employeur.
        ("gmail.com", ("gmail",), None),
        ("google.com", ("google",), None),
        ("github.com", ("github",), None),
        ("notifications.atlassian.net", ("atlassian",), None),
        ("email.apple.com", ("apple",), None),
        ("paypal.com", ("paypal",), None),
        ("stripe.com", ("stripe",), None),
    ],
)
def test_la_regle_du_nom(host, names, expected):
    assert proof.of(host, names=names) == expected


def test_l_ordre_des_preuves():
    """Plateforme, annonce, connu, officiel, nom : la première qui vaut est gardée."""
    assert proof.of("us.greenhouse-mail.io", names=("greenhouse",)) == "platform"
    assert proof.of("linkedin.com", "jobs-noreply") == "platform"
    assert proof.of("linkedin.com", "messages-noreply") is None
    url = "https://careers.janestreet.com/1"
    both = {"names": ("jane street",), "official": ("janestreet.com",)}
    assert proof.of("janestreet.com", posting=url, known=("janestreet.com",), **both) == "posting"
    assert proof.of("janestreet.com", known=("mail.janestreet.com",), **both) == "known"
    assert proof.of("janestreet.com", **both) == "official"
    assert proof.of("janestreet.com", names=("jane street",)) == "name"
    # Un domaine connu ou officiel ne prouve jamais un service partagé ni une plateforme.
    assert proof.of("github.com", known=("github.com",), official=("github.com",)) is None
    assert proof.of("calendly.com", known=("calendly.com",)) is None


def test_un_domaine_officiel_accepte_tous_ses_sous_domaines():
    assert proof.of("mail.chicagotrading.com", official=("chicagotrading.com",)) == "official"
    assert (
        proof.of("alerts.jobs.chicagotrading.com", official=("chicagotrading.com",)) == "official"
    )


def test_l_index_du_depot():
    repo = proof.index()
    assert repo.official_of(["imc trading"]) == {"imc.com"}
    assert repo.official_of(["amazon web services"]) == {"amazon.jobs"}
    assert repo.official_of(["drw"]) == {"drw.com", "drwholdings.com"}
    assert repo.official_of(["morgan stanley"]) == {"morganstanley.com"}  # pas tal.net (Oleeo)
    assert repo.official_of(["framatome"]) == {"framatome.com"}  # pas talent-soft.com
    assert repo.official_of(["google"]) == set()  # google.com : service grand public
    assert repo.official_of(["microsoft"]) == set()  # microsoft.com : service partagé
    assert repo.official_of(["apple"]) == {"email.apple.com"}  # exact ; apple.com reste partagé
    assert platforms.is_recruiting("jobalerts.thalesgroup.com")
    assert not platforms.is_recruiting("email.apple.com")
    assert "imc" in repo.names_of(["imc trading"])
    # Aucun domaine officiel n'est une plateforme, un service grand public ou partagé.
    every = {d for ds in repo.official.values() for d in ds}
    assert every and not {
        d
        for d in every
        if platforms.is_platform(d) or d in platforms.NOT_EMPLOYER | platforms.SHARED_SENDERS
    }


def test_une_trouvee_ne_se_prouve_jamais_par_le_seul_nom_qu_elle_cite():
    """Revue de sécurité du 28/10 : `acmerobotics.com` qui écrit « Thank you for applying to Acme
    Robotics » choisit le domaine ET le nom — sans carte chez Acme Robotics, rien n'est prouvé ;
    avec une carte (la personne y a postulé), le domaine qui porte son nom prouve."""
    m = msg("talent@acmerobotics.com", "Your application to Acme Robotics")
    assert found.proof_kind(m, [], related([], "Acme Robotics")) is None
    mine = [card("Acme Robotics")]
    assert found.proof_kind(m, [], related(mine, "Acme Robotics")) == "name"
    # Un domaine officiel du dépôt, lui, prouve même sans carte : nul ne l'enregistre à sa place.
    drw = msg("recruiting@drwholdings.com", "Thank you for applying to DRW")
    assert found.proof_kind(drw, [], related([], "DRW")) == "official"


def test_un_domaine_officiel_rattache_sans_que_le_nom_soit_ecrit():
    imc = card("IMC Trading")
    got = attach(msg("noreply@imc.com", "An update"), [imc])
    assert (got.application_id, got.trusted, got.proof) == ("a-1", True, "official")


def test_un_numero_jr_cite_prime_sur_un_intitule_proche():
    wrong = card(
        "NVIDIA",
        "https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/JR1000000",
        app="wrong",
    )
    right = card(
        "NVIDIA",
        "https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/JR2029184",
        app="right",
    )
    m = msg(
        "noreply@nvidia.com", "Application received — JR2029184 Software Engineering Intern - 2027"
    )
    got = attach(m, [wrong, right])
    assert got.application_id == "right"


def test_un_service_partage_rattache_sans_prouver():
    gh = card("GitHub")
    got = attach(msg("noreply@github.com", "Your application"), [gh])
    assert (got.application_id, got.trusted, got.proof) == ("a-1", False, None)


def test_un_outil_d_agenda_rattache_avec_le_nom_sans_prouver():
    jane = card("Jane Street")
    got = attach(msg("notifications@calendly.com", "Jane Street interview"), [jane])
    assert (got.application_id, got.trusted) == ("a-1", False)


# ---------------------------------------------------------------------------------------------
# Le rejeu : ce que le worker remet pour un message en attente
# ---------------------------------------------------------------------------------------------

REFUS = "we have decided not to move forward with your application"


def row(**over) -> dict:
    return {
        "id": "m-1",
        "user_id": "u-1",
        "received_at": AT.isoformat(),
        "reading": "rejection",
        "quote": REFUS,
        "sender_domain": "pinterest.com",
        "application_id": "a-1",
        "found_company": None,
        "why": "domain",
        **over,
    }


def no_offers(_company: str) -> list[dict]:
    return []


def test_le_rejeu_prouve_le_refus_de_pinterest():
    got = redecide.verdict(row(), [card("Pinterest")], no_offers)
    assert (got.proof, got.sure, got.why, got.found) == ("name", True, None, False)


def test_le_rejeu_ne_remet_rien_sans_preuve_ni_carte():
    hrt = card("Hudson River Trading")
    assert redecide.verdict(row(sender_domain="hudson-trading.com"), [hrt], no_offers) is None
    assert redecide.verdict(row(), [], no_offers) is None  # carte hors des candidatures


def test_le_rejeu_relit_la_citation_gardee():
    unclear = redecide.verdict(row(quote="Hello"), [card("Pinterest")], no_offers)
    assert (unclear.sure, unclear.why) == (False, "reading")
    # En attente pour la lecture : seulement si elle est sûre, et sa preuve est REFAITE.
    kept = row(
        why="reading",
        reading="ack",
        quote="Thanks for your application to Waymo",
        sender_domain="us.greenhouse-mail.io",
    )
    assert redecide.verdict(kept, [card("Waymo")], no_offers).proof == "platform"
    assert redecide.verdict({**kept, "quote": "Hello"}, [card("Waymo")], no_offers) is None
    unproven = {**kept, "sender_domain": "waymo-careers.example"}
    assert redecide.verdict(unproven, [card("Waymo")], no_offers) is None


def test_le_rejeu_ne_rejoue_pas_un_remerciement_apres_un_test():
    done = row(reading="assessment", quote="Thank you for completing the HackerRank assessment.")
    assert redecide.verdict(done, [card("Pinterest")], no_offers) is None
    invite = row(reading="assessment", quote="Please complete the HackerRank assessment.")
    assert redecide.verdict(invite, [card("Pinterest")], no_offers).sure is True


def test_le_rejeu_d_une_candidature_trouvee():
    drw = row(
        application_id=None,
        found_company="DRW",
        sender_domain="drwholdings.com",
        reading="ack",
        quote="Thank you for applying to DRW",
    )
    got = redecide.verdict(drw, [], no_offers)
    assert (got.proof, got.found) == ("official", True)
    taglit = row(
        application_id=None,
        found_company="Birthright Israel Excel",
        sender_domain="taglitbri.global",
    )
    assert redecide.verdict(taglit, [], no_offers) is None


@pytest.mark.parametrize(
    ("quote", "reading"),
    [
        ("Thanks for your application to Mistral AI.", "ack"),
        ("Thank you for submitting your application.", "ack"),
        ("We’ll review your application and get back to you.", "ack"),
        ("Our team is currently reviewing your application.", "ack"),
        ("We have decided to move forward with other applicants.", "rejection"),
    ],
)
def test_les_mots_d_un_accuse_et_d_un_refus(quote, reading):
    from mail import read

    assert read.supports(reading, quote)
    assert not read.supports("rejection" if reading == "ack" else "assessment", quote)


def test_domaines_explicites_point72_et_sous_domaine_apple():
    idx = proof.index()
    point72 = idx.official_of({key_of("Point72")})
    apple = idx.official_of({key_of("Apple")})
    assert proof.of("cubistsystematic.com", official=point72) == "official"
    assert proof.of("email.apple.com", official=apple) == "official"
    assert proof.of("apple.com", official=apple) is None


def test_reponses_enregistrees_anonymisees_du_0611():
    """En-têtes et citations gardés en prod, identifiants de poste généralisés ; aucun corps ni
    adresse personnelle. Chaque cas passe par la règle publique qui avait raté sa réponse."""
    rows = {row["case"]: row for row in MISSED}
    idx = proof.index()
    for case in ("point72", "apple"):
        row = rows[case]
        official = idx.official_of({key_of(row["company"])})
        assert proof.of(row["sender_domain"], official=official) == row["expected"]
    for case in ("da_vinci", "jump", "cloudflare", "amazon_de"):
        row = rows[case]
        assert read.supports(row["reading"], row["quote"])
    tracking = rows["amazon_tracking"]
    got = read.verify(
        {
            "reading": tracking["reading"],
            "quote": tracking["quote"],
            "when": None,
            "deadline": None,
            "duration": None,
            "link": None,
        },
        Message(
            channel="gmail",
            message_id="<recorded@example>",
            received_at=AT,
            sender=f"recruiting@{tracking['sender_domain']}",
            display_name="Recruiting",
            subject=tracking["subject"],
            text=tracking["quote"],
            links=(),
            authenticated=True,
        ),
    )
    assert got.reading == tracking["expected"]
    german = read.verify(
        {"reading": "ack", "quote": "Vielen Dank für Ihre Bewerbung."},
        Message(
            channel="gmail",
            message_id="<de@example>",
            received_at=AT,
            sender="jobs@mail.amazon.jobs",
            display_name="Amazon Jobs",
            subject="Zum Status Ihrer Bewerbung",
            text="Vielen Dank für Ihre Bewerbung.",
            links=(),
            authenticated=True,
        ),
    )
    assert german.reading == "other"
    jpmorgan = rows["jpmorgan"]
    assert found.candidate(msg(f"jobs@{jpmorgan['sender_domain']}", jpmorgan["subject"]))
    assert read.supports(jpmorgan["reading"], jpmorgan["quote"])


@pytest.mark.parametrize(
    "quote",
    [
        "Merci pour votre candidature.",
        "Vielen Dank für Ihre Bewerbung bei Nordlicht.",
        "Gracias por tu candidatura.",
        "Grazie per la tua candidatura.",
        "Bedankt voor je sollicitatie.",
        "Obrigado pela sua candidatura.",
    ],
)
def test_accuses_multilingues_cites_mot_pour_mot(quote):
    assert read.supports("ack", quote)
