/** Réseau › Chemins — brouillon de message (la personne relit et envoie : Kairo n'envoie rien). `npm test`. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const P = await import("../reseau/paths");
const D = await import("../reseau/path-draft");
type Contact = import("../reseau/types").Contact;
type Affiliation = import("../reseau/types").Affiliation;
type PathInput = import("../reseau/paths").PathInput;

const aff = (over: Partial<Affiliation> = {}): Affiliation => ({
  linkId: "l", orgId: "o-optiver", orgName: "Optiver", orgKind: "entreprise", relation: "current", role: null,
  startDate: null, endDate: null, isPrimary: false, evidence: null, ...over,
});
const contact = (over: Partial<Contact> = {}): Contact => ({
  id: "p1", slug: "paul", firstName: "Paul", lastName: "Martin", descriptor: null, name: "Paul Martin", nameKnown: true,
  title: null, location: null, tags: [], phone: null, email: null, linkedinUrl: null, birthday: null, birthdayHasYear: false,
  metAt: null, metOn: null, metContext: null, summary: null, lastContactAt: null, followUpEveryMonths: null,
  createdAt: "2026-01-01T00:00:00Z", affiliations: [], groupIds: [], ...over,
});
const input = (over: Partial<PathInput> = {}): PathInput => ({
  today: "2026-10-20", contacts: [], ties: {}, links: [], carnet: [], groups: [], self: [],
  aliases: [{ organizationId: "o-optiver", matchKey: "optiver" }, { organizationId: "o-epfl", matchKey: "epfl" }],
  target: { name: "Optiver", keys: ["optiver"] }, ...over,
});
const first = (over: Partial<PathInput>) => P.findPaths(input(over)).paths[0];

describe("brouillon de message", () => {
  it("à un ami chez l'entreprise, avant un entretien : tutoiement, la demande en une phrase", () => {
    const path = first({ contacts: [contact({ affiliations: [aff()] })], ties: { p1: { kind: "ami", label: null } } });
    const d = D.draftMessage(path, { company: "Optiver", offerTitle: "Trading Intern", stage: "entretien" });
    assert.equal(d.formal, false);
    assert.equal(d.to.name, "Paul Martin");
    assert.equal(
      d.text,
      "Salut Paul,\nJ'ai bientôt un entretien chez Optiver, pour le poste « Trading Intern ». Tu aurais un quart d'heure cette semaine pour me parler de l'équipe ?\nMerci !",
    );
  });

  it("par un intermédiaire : on écrit à la personne que tu connais, pour qu'elle fasse le lien", () => {
    const lea = contact({ id: "lea", firstName: "Léa", lastName: "D.", name: "Léa D." });
    const sab = contact({ id: "sab", firstName: "Sabrina", lastName: "M.", name: "Sabrina M.", affiliations: [aff()] });
    const path = first({
      contacts: [lea, sab],
      ties: { lea: { kind: "famille", label: "sœur" } },
      links: [{ id: "k", personA: "lea", personB: "sab", kind: "ami", how: null, evidence: null, source: "saisie" }],
    });
    const d = D.draftMessage(path, { company: "Optiver", offerTitle: null, stage: "candidature" });
    assert.equal(d.to.name, "Léa D.");
    assert.equal(d.text, "Salut Léa,\nJe postule chez Optiver. Sabrina travaille là-bas : est-ce que tu pourrais nous mettre en relation ?\nMerci !");
  });

  it("à quelqu'un de ton carnet LinkedIn : vouvoiement par défaut, le lien rappelé, une affinité si elle est prouvée", () => {
    const path = first({
      carnet: [{ id: "c1", source: "linkedin", name: "Marc Dupont", firstName: "Marc", company: "Optiver", companyKey: "optiver", position: "Trader", connectedOn: "2024-03-12", linkedinUrl: null, email: null, personId: null, dismissed: false, dismissedCompanyKeys: [] }],
    });
    const d = D.draftMessage(path, { company: "Optiver", offerTitle: null, stage: null });
    assert.equal(d.formal, true);
    assert.equal(
      d.text,
      "Bonjour Marc,\nNous sommes en contact sur LinkedIn. Je m'intéresse à Optiver : auriez-vous un quart d'heure pour me parler de votre expérience là-bas ?\nMerci d'avance,",
    );
    const tu = D.draftMessage(path, { company: "Optiver", offerTitle: null, stage: null, formal: false });
    assert.match(tu.text, /^Salut Marc,\nOn est en contact sur LinkedIn\./);
  });

  it("rappelle une rencontre et une affinité prouvée, sans rien ajouter", () => {
    const alice = contact({ firstName: "Alice", name: "Alice V.", metAt: "au forum EPFL", affiliations: [aff(), aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école", relation: "past" })] });
    const path = first({ contacts: [alice], self: [{ kind: "organization", organizationId: "o-epfl", relation: "current", source: "saisie" }] });
    const d = D.draftMessage(path, { company: "Optiver", offerTitle: null, stage: "entretien" });
    assert.equal(
      d.text,
      "Salut Alice,\nOn s'était parlé au forum EPFL, et on a l'EPFL en commun. J'ai bientôt un entretien chez Optiver. Tu aurais un quart d'heure cette semaine pour me parler de l'équipe ?\nMerci !",
    );
  });

  it("« connaît quelqu'un chez » : on demande la mise en relation, sans inventer qui", () => {
    const path = first({ contacts: [contact({ metAt: "au ski", affiliations: [aff({ relation: "knows_someone" })] })] });
    const d = D.draftMessage(path, { company: "Optiver", offerTitle: null, stage: "candidature" });
    assert.match(d.text, /Tu connais quelqu'un chez Optiver : est-ce que tu pourrais nous mettre en relation \?/);
  });

  it("n'écrit aucun chiffre que la recherche ne donne pas", () => {
    const path = first({ contacts: [contact({ lastContactAt: "2026-09-02", affiliations: [aff({ relation: "past", startDate: "2021-01-01", endDate: "2023-01-01" })] })] });
    const d = D.draftMessage(path, { company: "Optiver", offerTitle: null, stage: "candidature" });
    assert.doesNotMatch(d.text, /\d/);
  });
});

describe("brouillon : la situation dite telle qu'elle est", () => {
  it("une offre vue mais pas encore suivie : « je m'intéresse au poste », jamais « je postule »", () => {
    const path = first({ contacts: [contact({ affiliations: [aff()] })], ties: { p1: { kind: "ami", label: null } } });
    const d = D.draftMessage(path, { company: "Optiver", offerTitle: "Trading Intern", stage: null });
    assert.equal(
      d.text,
      "Salut Paul,\nJe m'intéresse au poste « Trading Intern » chez Optiver : tu aurais un quart d'heure pour me parler de ton expérience là-bas ?\nMerci !",
    );
  });
});

describe("brouillon : l'étape de la candidature", () => {
  it("entretien en cours → « entretien » ; envoyée → « candidature » ; Wishlist ou rien → simple intérêt", () => {
    assert.equal(D.draftStage("interview"), "entretien");
    assert.equal(D.draftStage("applied"), "candidature");
    assert.equal(D.draftStage("replied"), "candidature");
    assert.equal(D.draftStage("saved"), null);
    assert.equal(D.draftStage("rejected"), null);
    assert.equal(D.draftStage(null), null);
  });
});

describe("brouillon : corrections des revues (20/10)", () => {
  it("vouvoiement par défaut pour une connaissance, même quand tu l'as décrite en tes mots", () => {
    const path = first({ contacts: [contact({ affiliations: [aff()] })], ties: { p1: { kind: "connaissance", label: "voisin de palier" } } });
    assert.equal(D.draftMessage(path, { company: "Optiver", offerTitle: null, stage: null }).formal, true);
  });

  it("sans chemin, écrire à un ancien de ton école : un premier message, vouvoyé, qui dit ce que vous partagez", () => {
    const alice = contact({ firstName: "Alice", name: "Alice V.", affiliations: [aff(), aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école", relation: "past" })] });
    const r = P.findPaths(input({ contacts: [alice], self: [{ kind: "organization", organizationId: "o-epfl", relation: "current", source: "saisie" }] }));
    const d = D.coldDraft(r.others[0], { company: "Optiver", offerTitle: null, stage: "entretien" });
    assert.equal(d.formal, true);
    assert.equal(
      d.text,
      "Bonjour Alice,\nJe me permets de vous écrire : nous avons l'EPFL en commun. J'ai bientôt un entretien chez Optiver. Auriez-vous un quart d'heure cette semaine pour me parler de l'équipe ?\nMerci d'avance,",
    );
    const plain = D.coldDraft({ ...r.others[0], affinities: [] }, { company: "Optiver", offerTitle: null, stage: null, formal: false });
    assert.equal(plain.text, "Salut Alice,\nJe me permets de t'écrire. Je m'intéresse à Optiver : tu aurais un quart d'heure pour me parler de ton expérience là-bas ?\nMerci !");
  });

  it("par un intermédiaire, vers une école : « y étudie », pas « travaille là-bas »", () => {
    const lea = contact({ id: "lea", firstName: "Léa", name: "Léa D." });
    const sab = contact({ id: "sab", firstName: "Sabrina", name: "Sabrina M.", affiliations: [aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école" })] });
    const path = P.findPaths(
      input({
        target: { name: "EPFL", keys: ["epfl"] },
        contacts: [lea, sab],
        ties: { lea: { kind: "famille", label: "sœur" } },
        links: [{ id: "k", personA: "lea", personB: "sab", kind: "ami", how: null, evidence: null, source: "saisie" }],
      }),
    ).paths[0];
    assert.match(D.draftMessage(path, { company: "EPFL", offerTitle: null, stage: null }).text, /Sabrina y étudie : est-ce que tu pourrais/);
  });
});
