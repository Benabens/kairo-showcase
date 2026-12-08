/** Offres retirées (migration 125) et « en process » par entreprise (126) — modules purs :
 * ce que la fiche et l'Inbox en disent. Test réel du 17/10. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const H = await import("../offer-health");
const P = await import("../company-process");
const { NO_APPLY } = await import("../types");

describe("offre retirée : lecture et mots", () => {
  it("une ligne de la base devient une expiration, ou rien", () => {
    const row = { expired_at: "2026-10-17T06:12:00+00:00", expired_reason: "not_found_page", expired_evidence: "page Ashby vide (« Page not found » à l'écran)" };
    assert.deepEqual(H.parseExpiry(row), { at: "2026-10-17T06:12:00+00:00", reason: "not_found_page", evidence: "page Ashby vide (« Page not found » à l'écran)" });
    assert.equal(H.parseExpiry({ expired_at: null, expired_reason: null }), null);
    // Une raison inconnue de l'app reste une offre retirée, dite sans détail.
    assert.equal(H.parseExpiry({ expired_at: "2026-10-17T06:12:00Z", expired_reason: "autre" })?.reason, null);
  });

  it("la fiche dit quand et pourquoi, dans les mots de la personne", () => {
    const e = { at: "2026-10-17T06:12:00+00:00", reason: "absent_from_board" as const, evidence: "absente de la liste du board (Greenhouse) au scan du 17/10" };
    assert.equal(H.expiryHeadline(e), "Annonce retirée le 17 oct.");
    assert.equal(H.expiryWhy(e), "Elle n'est plus listée sur la page carrière de l'employeur.");
    assert.equal(H.expiryWhy({ ...e, reason: "aggregator_age" }), "Reprise LinkedIn ou Indeed trop ancienne, sans annonce de l'employeur : présumée retirée.");
    assert.equal(H.expiryWhy({ ...e, reason: null }), "L'annonce ne répond plus.");
  });
});

describe("en process par entreprise : alias explicites seulement", () => {
  const qrt = { id: "p1", company: "QRT", since: "2026-10-12", note: "OA envoyé", keys: ["qrt", "qube research technologies"] };
  const list = P.parseCompanyProcesses([qrt, { id: "p2", company: "Squarepoint Capital", since: "2026-10-01", note: null, keys: ["squarepoint capital"] }, { id: 3 }]);

  it("lit les lignes de la base et écarte ce qui n'a pas la forme", () => {
    assert.equal(list.length, 2);
    assert.deepEqual(P.parseCompanyProcesses(null), []);
  });

  it("une offre de l'entreprise, écrite comme son annonce l'écrit, ou par un alias du Réseau", () => {
    assert.equal(P.processOf("Qube Research & Technologies", list)?.id, "p1");
    assert.equal(P.processOf("  squarepoint  CAPITAL ", list)?.id, "p2");
    assert.equal(P.processOf("QRT", list)?.id, "p1");
    // Jamais par ressemblance.
    assert.equal(P.processOf("Qube", list), null);
    assert.equal(P.processOf("Squarepoint", list), null);
    assert.equal(P.processOf(null, list), null);
  });

  it("la liste du Pipeline, et la date du jour à l'heure de la personne", () => {
    assert.equal(P.processSummary(qrt), "QRT · depuis le 12 oct. · OA envoyé");
    // 00:30 le 18 octobre à l'heure locale : c'est le 18, même si UTC dit encore le 17.
    assert.equal(P.localToday(new Date(2026, 9, 18, 0, 30)), "2026-10-18");
  });

  it("la ligne de la fiche et la question avant le copilote", () => {
    assert.equal(P.processLine(qrt), "En process chez QRT depuis le 12 oct. · OA envoyé");
    assert.equal(P.processLine({ ...qrt, note: null }), "En process chez QRT depuis le 12 oct.");
    assert.equal(P.confirmQuestion(qrt), "Tu es déjà en process chez QRT (depuis le 12 oct.). Préparer quand même une nouvelle candidature ?");
  });
});

describe("reprise d'agrégateur âgée d'une entreprise cible : à vérifier", () => {
  const TODAY = Date.parse("2026-10-18T12:00:00Z"); // le jour où la passe de nuit l'a fermée
  const gs = {
    source: "indeed",
    url: "https://www.indeed.com/viewjob?jk=gs",
    postedAt: "2026-08-15",
    scrapedAt: "2026-08-16T06:00:00+00:00",
  };

  it("au-delà de 60 jours (la date la plus récente), une reprise LinkedIn ou Indeed est à vérifier", () => {
    assert.deepEqual(H.agedCopy(gs, TODAY), { platform: "Indeed", days: 63 });
    assert.deepEqual(H.agedCopy({ ...gs, source: "jobspy:linkedin", url: "https://ch.linkedin.com/jobs/view/1" }, TODAY), {
      platform: "LinkedIn",
      days: 63,
    });
    // Republiée : la date de l'annonce fait foi.
    assert.equal(H.agedCopy({ ...gs, postedAt: "2026-10-01" }, TODAY), null);
    // Une page carrière n'est jamais « à vérifier » pour son âge : la passe de nuit la lit.
    assert.equal(H.agedCopy({ ...gs, source: "ats:greenhouse:janestreet", url: "https://job-boards.greenhouse.io/janestreet/jobs/1" }, TODAY), null);
  });

  it("la fiche le dit, avec l'entreprise et l'âge", () => {
    assert.equal(
      H.agedCopyNotice("Goldman Sachs", { platform: "Indeed", days: 63 }),
      "Reprise Indeed d'il y a 63 jours, sans annonce de Goldman Sachs dans Kairo. Vérifie sur l'annonce qu'elle est encore ouverte avant de préparer ta candidature.",
    );
  });
});
