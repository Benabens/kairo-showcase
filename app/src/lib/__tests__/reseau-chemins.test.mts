/** Réseau — chemins vers une entreprise (graphe prouvé, degrés, chaleur, affinités). `npm test`.
 * Vocabulaire : CONTEXT.md (Toi, ton parcours, lien, preuve, contact direct, carnet, chemin, affinité). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const P = await import("../reseau/paths");
type Contact = import("../reseau/types").Contact;
type Affiliation = import("../reseau/types").Affiliation;
type PathInput = import("../reseau/paths").PathInput;

const TODAY = "2026-10-20";

const aff = (over: Partial<Affiliation> = {}): Affiliation => ({
  linkId: "l-" + Math.random().toString(36).slice(2), orgId: "o-optiver", orgName: "Optiver", orgKind: "entreprise",
  relation: "current", role: null, startDate: null, endDate: null, isPrimary: false, evidence: null, ...over,
});

const contact = (over: Partial<Contact> = {}): Contact => ({
  id: "p1", slug: "paul", firstName: "Paul", lastName: "Martin", descriptor: null, name: "Paul Martin",
  nameKnown: true, title: null, location: null, tags: [], phone: null, email: null, linkedinUrl: null,
  birthday: null, birthdayHasYear: false, metAt: null, metOn: null, metContext: null, summary: null,
  lastContactAt: null, followUpEveryMonths: null, createdAt: "2026-01-01T00:00:00Z", affiliations: [],
  groupIds: [], ...over,
});

/** Optiver est une organisation du Réseau (alias : son nom) ; la cible est « Optiver ». */
const input = (over: Partial<PathInput> = {}): PathInput => ({
  today: TODAY,
  contacts: [],
  ties: {},
  links: [],
  carnet: [],
  groups: [],
  self: [],
  aliases: [
    { organizationId: "o-optiver", matchKey: "optiver" },
    { organizationId: "o-epfl", matchKey: "epfl" },
    { organizationId: "o-js", matchKey: "jane street" },
  ],
  target: { name: "Optiver", keys: ["optiver"] },
  ...over,
});

describe("chemins : 1er degré", () => {
  it("un contact rencontré qui travaille chez la cible est un chemin de 1er degré, expliqué en une phrase", () => {
    const paul = contact({ metAt: "au forum EPFL", affiliations: [aff({ role: "Trader" })] });
    const r = P.findPaths(input({ contacts: [paul] }));
    assert.equal(r.paths.length, 1);
    assert.equal(r.paths[0].degree, 1);
    assert.equal(r.paths[0].sentence, "Paul Martin (rencontré·e au forum EPFL) → travaille chez Optiver (Trader)");
  });
});

describe("chemins : contact direct sur preuve seulement", () => {
  it("un contact sans aucune preuve que tu le connais n'est pas un chemin : il est « sans chemin »", () => {
    const sabrina = contact({ id: "p2", firstName: "Sabrina", lastName: "M.", name: "Sabrina M.", affiliations: [aff()] });
    const r = P.findPaths(input({ contacts: [sabrina] }));
    assert.equal(r.paths.length, 0);
    assert.deepEqual(r.others.map((o) => o.person.name), ["Sabrina M."]);
  });

  it("« tu ne le connais pas directement » se respecte, même s'il y a une rencontre notée", () => {
    const paul = contact({ metAt: "au forum EPFL", affiliations: [aff()] });
    const r = P.findPaths(input({ contacts: [paul], ties: { p1: { kind: "de_nom", label: null } } }));
    assert.equal(r.paths.length, 0);
    assert.equal(r.others.length, 1);
  });

  it("un échange daté prouve que tu le connais", () => {
    const paul = contact({ lastContactAt: "2026-09-02", affiliations: [aff()] });
    const r = P.findPaths(input({ contacts: [paul] }));
    assert.equal(r.paths[0]?.sentence, "Paul Martin (dernier échange le 2 septembre) → travaille chez Optiver");
  });
});

type CarnetRow = import("../reseau/paths").CarnetRow;
const carnetRow = (over: Partial<CarnetRow> = {}): CarnetRow => ({
  id: "c1", source: "linkedin", name: "Marc Dupont", firstName: "Marc", company: "Optiver", companyKey: "optiver",
  position: "Trader", connectedOn: "2024-03-12", linkedinUrl: "https://www.linkedin.com/in/marcdupont", email: null,
  personId: null, dismissed: false, dismissedCompanyKeys: [], ...over,
});

/** QRT : l'organisation du Réseau s'appelle « QRT », le catalogue écrit « Qube Research & Technologies » ; un alias explicite les relie. */
const qrt = (over: Partial<PathInput> = {}) =>
  input({
    aliases: [
      { organizationId: "o-qrt", matchKey: "qrt" },
      { organizationId: "o-qrt", matchKey: "qube research technologies" },
      { organizationId: "o-js", matchKey: "jane street" },
      { organizationId: "o-epfl", matchKey: "epfl" },
    ],
    target: { name: "Qube Research & Technologies", keys: ["qube research technologies", "qrt"] },
    ...over,
  });
const atQrt = (over: Partial<Affiliation> = {}) => aff({ orgId: "o-qrt", orgName: "QRT", ...over });

describe("chemins : 2e et 3e degré", () => {
  const lea = contact({ id: "lea", firstName: "Léa", lastName: "D.", name: "Léa D." });
  const sabrina = contact({ id: "sab", firstName: "Sabrina", lastName: "M.", name: "Sabrina M.", affiliations: [atQrt()] });

  it("l'amie de ta sœur qui travaille chez QRT : 2e degré, lien fort, dit en une phrase", () => {
    const r = P.findPaths(
      qrt({
        contacts: [lea, sabrina],
        ties: { lea: { kind: "famille", label: "sœur" } },
        links: [{ id: "k1", personA: "lea", personB: "sab", kind: "ami", how: null, evidence: null, source: "saisie" }],
      }),
    );
    assert.equal(r.paths.length, 1);
    assert.equal(r.paths[0].degree, 2);
    assert.equal(r.paths[0].warmth, 3);
    assert.equal(r.paths[0].sentence, "Léa D. (sœur) → Sabrina M. (ami·e) → travaille chez QRT");
    assert.equal(r.others.length, 0);
  });

  it("« connaît quelqu'un chez » compte une personne de plus sur le chemin", () => {
    const paul = contact({ metAt: "au forum EPFL", affiliations: [aff({ relation: "knows_someone" })] });
    const r = P.findPaths(input({ contacts: [paul] }));
    assert.equal(r.paths[0].degree, 2);
    assert.equal(r.paths[0].sentence, "Paul Martin (rencontré·e au forum EPFL) → connaît quelqu'un chez Optiver");
  });

  it("un collègue d'une boîte où est aussi passé quelqu'un de chez Qube : chemin par l'organisation commune", () => {
    const marc = contact({ id: "marc", firstName: "Marc", lastName: "B.", name: "Marc B.", metAt: "à la conférence QuantMinds", affiliations: [aff({ orgId: "o-js", orgName: "Jane Street" })] });
    const quentin = contact({
      id: "q", firstName: "Quentin", lastName: "R.", name: "Quentin R.",
      affiliations: [aff({ orgId: "o-js", orgName: "Jane Street", relation: "past", startDate: "2022-01-01", endDate: "2024-06-01" }), atQrt()],
    });
    const r = P.findPaths(qrt({ contacts: [marc, quentin] }));
    assert.equal(r.paths.length, 1);
    assert.equal(r.paths[0].degree, 2);
    assert.equal(r.paths[0].warmth, 1);
    assert.equal(r.paths[0].sentence, "Marc B. (rencontré·e à la conférence QuantMinds) → Quentin R. (Jane Street, comme Marc) → travaille chez QRT");
  });

  it("une organisation commune ne relie pas deux personnes dont les dates disent qu'elles ne s'y sont pas croisées", () => {
    const marc = contact({ id: "marc", name: "Marc B.", firstName: "Marc", metAt: "au ski", affiliations: [aff({ orgId: "o-js", orgName: "Jane Street", relation: "past", startDate: "2015-01-01", endDate: "2017-01-01" })] });
    const quentin = contact({ id: "q", name: "Quentin R.", firstName: "Quentin", affiliations: [aff({ orgId: "o-js", orgName: "Jane Street", relation: "past", startDate: "2022-01-01", endDate: "2024-06-01" }), atQrt()] });
    const r = P.findPaths(qrt({ contacts: [marc, quentin] }));
    assert.equal(r.paths.length, 0);
    assert.equal(r.others[0].person.name, "Quentin R.");
  });

  it("au-delà de trois personnes, plus de chemin : la personne reste « sans chemin »", () => {
    const a = contact({ id: "a", name: "A", firstName: "A", metAt: "au ski" });
    const b = contact({ id: "b", name: "B", firstName: "B" });
    const c = contact({ id: "c", name: "C", firstName: "C" });
    const d = contact({ id: "d", name: "D", firstName: "D", affiliations: [aff()] });
    const link = (x: string, y: string) => ({ id: x + y, personA: x, personB: y, kind: "ami" as const, how: null, evidence: null, source: "saisie" as const });
    const r = P.findPaths(input({ contacts: [a, b, c, d], links: [link("a", "b"), link("b", "c"), link("c", "d")] }));
    assert.equal(r.paths.length, 0);
    assert.deepEqual(r.others.map((o) => o.person.name), ["D"]);
    const r3 = P.findPaths(input({ contacts: [a, b, d], links: [link("a", "b"), link("b", "d")] }));
    assert.equal(r3.paths[0].degree, 3);
  });
});

describe("chemins : jamais deviné", () => {
  it("deux contacts au même nom de famille ne sont reliés par rien", () => {
    const jean = contact({ id: "j", firstName: "Jean", lastName: "Cohen", name: "Jean Cohen", metAt: "au ski" });
    const anna = contact({ id: "an", firstName: "Anna", lastName: "Cohen", name: "Anna Cohen", affiliations: [aff()] });
    const r = P.findPaths(input({ contacts: [jean, anna] }));
    assert.equal(r.paths.length, 0);
  });

  it("une entreprise du carnet ne correspond qu'à clé exacte : « Optiver Amsterdam » n'est pas Optiver sans alias", () => {
    const r = P.findPaths(input({ carnet: [carnetRow({ company: "Optiver Amsterdam", companyKey: "optiver amsterdam" })] }));
    assert.equal(r.paths.length, 0);
    assert.equal(r.target.matched, true);
  });

  it("un groupe dont tu ne fais pas partie n'est pas une affinité", () => {
    const sab = contact({ id: "sab", name: "Sabrina M.", firstName: "Sabrina", affiliations: [aff()], groupIds: ["g1"] });
    const r = P.findPaths(input({ contacts: [sab], groups: [{ id: "g1", name: "Club alpin" }] }));
    assert.deepEqual(r.others[0].affinities, []);
  });

  it("une entreprise que rien ne relie au Réseau ni au carnet : la recherche le dit (aucune correspondance)", () => {
    const r = P.findPaths(input({ target: { name: "Hudson River Trading", keys: ["hudson river trading"] } }));
    assert.equal(r.target.matched, false);
  });
});

describe("chemins : le carnet", () => {
  it("une personne de ton export LinkedIn chez la cible : 1er degré, lien faible, preuve datée", () => {
    const r = P.findPaths(input({ carnet: [carnetRow()] }));
    assert.equal(r.paths[0].degree, 1);
    assert.equal(r.paths[0].warmth, 1);
    assert.equal(r.paths[0].sentence, "Marc Dupont (ton carnet LinkedIn, depuis mars 2024) → travaille chez Optiver (Trader)");
    assert.equal(r.paths[0].people[0].proof.label, "ton export LinkedIn (connecté·es en mars 2024)");
  });

  it("le carnet passe par les alias explicites : « QRT » dans LinkedIn mène à Qube Research & Technologies", () => {
    const r = P.findPaths(qrt({ carnet: [carnetRow({ company: "QRT", companyKey: "qrt" })] }));
    assert.equal(r.paths.length, 1);
  });

  it("une personne ignorée ne revient dans aucun chemin", () => {
    const r = P.findPaths(input({ carnet: [carnetRow({ dismissed: true })] }));
    assert.equal(r.paths.length, 0);
    assert.equal(r.others.length, 0);
  });

  it("le plus court d'abord, puis le plus chaud : carnet (1er) avant la sœur (2e), famille avant connaissance", () => {
    const lea = contact({ id: "lea", firstName: "Léa", name: "Léa D." });
    const sab = contact({ id: "sab", firstName: "Sabrina", name: "Sabrina M.", affiliations: [aff()] });
    const tom = contact({ id: "tom", firstName: "Tom", name: "Tom K.", affiliations: [aff()] });
    const cousin = contact({ id: "cou", firstName: "Noé", name: "Noé L.", affiliations: [aff()] });
    const r = P.findPaths(
      input({
        contacts: [lea, sab, tom, cousin],
        ties: { lea: { kind: "famille", label: "sœur" }, tom: { kind: "connaissance", label: null }, cou: { kind: "famille", label: "cousin" } },
        links: [{ id: "k", personA: "lea", personB: "sab", kind: "ami", how: null, evidence: null, source: "saisie" }],
        carnet: [carnetRow()],
      }),
    );
    assert.deepEqual(
      r.paths.map((p) => `${p.degree}·${p.people.at(-1)!.name}`),
      ["1·Noé L.", "1·Tom K.", "1·Marc Dupont", "2·Sabrina M."],
    );
  });

  it("le carnet ne remplace jamais ta fiche : LinkedIn dit QRT, ta fiche dit Jane Street → à confirmer, aucun chemin", () => {
    const paul = contact({ metAt: "au ski", affiliations: [aff({ orgId: "o-js", orgName: "Jane Street" })] });
    const entry = carnetRow({ company: "Qube Research & Technologies", companyKey: "qube research technologies", personId: "p1" });
    const r = P.findPaths(qrt({ contacts: [paul], carnet: [entry] }));
    assert.equal(r.paths.length, 0);
    assert.deepEqual(r.toConfirm, [{ contactId: "p1", contactName: "Paul Martin", carnetId: "c1", carnetCompany: "Qube Research & Technologies", ficheOrgs: ["Jane Street"] }]);
    const refused = P.findPaths(qrt({ contacts: [paul], carnet: [{ ...entry, dismissedCompanyKeys: ["qube research technologies"] }] }));
    assert.deepEqual(refused.toConfirm, []);
    assert.equal(refused.paths.length, 0);
  });

  it("une fiche sans poste actuel se complète par le carnet ; le carnet seul suffit à dire que tu le connais", () => {
    const paul = contact({ affiliations: [] });
    const r = P.findPaths(input({ contacts: [paul], carnet: [carnetRow({ personId: "p1" })] }));
    assert.equal(r.paths.length, 1);
    assert.equal(r.paths[0].people[0].ref.kind, "contact");
    assert.equal(r.paths[0].sentence, "Paul Martin (ton carnet LinkedIn, depuis mars 2024) → travaille chez Optiver (Trader)");
  });

  it("« connu·e de nom » posé par toi reste vrai même s'il est dans ton carnet LinkedIn", () => {
    const paul = contact({ affiliations: [aff()] });
    const r = P.findPaths(input({ contacts: [paul], ties: { p1: { kind: "de_nom", label: null } }, carnet: [carnetRow({ personId: "p1" })] }));
    assert.equal(r.paths.length, 0);
    assert.equal(r.others.length, 1);
  });
});

describe("chemins : affinités avec ton parcours", () => {
  const self = [
    { kind: "organization" as const, organizationId: "o-epfl", relation: "current" as const, source: "saisie" as const },
    { kind: "group" as const, groupId: "g1", source: "saisie" as const },
    { kind: "city" as const, city: "Lausanne", source: "saisie" as const },
    { kind: "city" as const, city: "Lyon", source: "saisie" as const },
  ];
  const groups = [{ id: "g1", name: "Club alpin" }, { id: "g2", name: "Recruteurs" }];

  it("sans chemin, les personnes de l'entreprise qui partagent ton école, ton groupe ou ta ville passent en tête", () => {
    const alumni = contact({ id: "al", name: "Alice V.", firstName: "Alice", affiliations: [aff(), aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école", relation: "past" })] });
    const scout = contact({ id: "sc", name: "Léa S.", firstName: "Léa", affiliations: [aff()], groupIds: ["g1"], location: "Lyon, France" });
    const plain = contact({ id: "pl", name: "Aaron Z.", firstName: "Aaron", affiliations: [aff()], groupIds: ["g2"] });
    const r = P.findPaths(input({ contacts: [plain, alumni, scout], self, groups }));
    assert.deepEqual(
      r.others.map((o) => [o.person.name, o.affinities.map((a) => a.phrase)]),
      [
        ["Léa S.", ["de ton groupe Club alpin", "à Lyon, comme toi"]],
        ["Alice V.", ["EPFL, comme toi"]],
        ["Aaron Z.", []],
      ],
    );
  });

  it("un chemin dit aussi ce que la personne au bout partage avec toi", () => {
    const alumni = contact({ id: "al", name: "Alice V.", firstName: "Alice", metAt: "au forum EPFL", affiliations: [aff(), aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école", relation: "past" })] });
    const r = P.findPaths(input({ contacts: [alumni], self, groups }));
    assert.deepEqual(r.paths[0].affinities.map((a) => a.kind), ["ecole"]);
  });
});

describe("chemins : une personne, une fois", () => {
  it("la même personne dans deux carnets (même e-mail ou même profil) n'est qu'un chemin", () => {
    const li = carnetRow({ email: "marc@example.com" });
    const google = carnetRow({ id: "c2", source: "google", linkedinUrl: null, connectedOn: null, email: "marc@example.com" });
    const r = P.findPaths(input({ carnet: [li, google] }));
    assert.equal(r.paths.length, 1);
  });
});

describe("chemins : corrections des revues (20/10)", () => {
  it("la même personne, reconnue dans un carnet et pas dans l'autre : un seul chemin, celui du contact, quel que soit l'ordre", () => {
    const paul = contact({ affiliations: [] });
    const google = carnetRow({ id: "c2", source: "google", linkedinUrl: null, email: "paul@example.com" });
    const linkedin = carnetRow({ email: "paul@example.com", personId: "p1" });
    const r = P.findPaths(input({ contacts: [paul], carnet: [google, linkedin] }));
    assert.deepEqual(r.paths.map((p) => p.people[0].ref.kind), ["contact"]);
  });

  it("« Garder la fiche » vaut pour toutes ses lignes du carnet : Google ne repropose pas ce que LinkedIn a vu refuser", () => {
    const paul = contact({ metAt: "au ski", affiliations: [aff({ orgId: "o-js", orgName: "Jane Street" })] });
    const li = carnetRow({ company: "QRT", companyKey: "qrt", personId: "p1", dismissedCompanyKeys: ["qrt"] });
    const google = carnetRow({ id: "c2", source: "google", company: "QRT", companyKey: "qrt", linkedinUrl: null, personId: "p1" });
    const r = P.findPaths(qrt({ contacts: [paul], carnet: [li, google] }));
    assert.deepEqual([r.toConfirm.length, r.paths.length], [0, 0]);
  });

  it("une école commune n'est pas un pont : c'est une affinité, jamais un chemin", () => {
    const marc = contact({ id: "marc", firstName: "Marc", name: "Marc B.", metAt: "au ski", affiliations: [aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école", relation: "past" })] });
    const quentin = contact({ id: "q", firstName: "Quentin", name: "Quentin R.", affiliations: [aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école", relation: "past" }), atQrt()] });
    const r = P.findPaths(qrt({ contacts: [marc, quentin] }));
    assert.equal(r.paths.length, 0);
    assert.deepEqual(r.others.map((o) => o.person.name), ["Quentin R."]);
  });

  it("un pont par une entreprise commune montre les deux preuves : celle de chaque personne", () => {
    const marc = contact({ id: "marc", firstName: "Marc", name: "Marc B.", metAt: "au ski", affiliations: [aff({ orgId: "o-js", orgName: "Jane Street", evidence: "Marc est chez Jane Street" })] });
    const quentin = contact({ id: "q", firstName: "Quentin", name: "Quentin R.", affiliations: [aff({ orgId: "o-js", orgName: "Jane Street", relation: "past" }), atQrt()] });
    const p = P.findPaths(qrt({ contacts: [marc, quentin] })).paths[0];
    assert.deepEqual(p.people[1].bridge, { kind: "note_capture", label: "note de la Capture", quote: "Marc est chez Jane Street" });
    assert.equal(p.people[1].proof.label, "ta saisie");
  });

  it("chaque personne du chemin dit la force du lien qui y mène (le brouillon en tire le vouvoiement)", () => {
    const tom = contact({ id: "tom", firstName: "Tom", name: "Tom K.", affiliations: [aff()] });
    const p = P.findPaths(input({ contacts: [tom], ties: { tom: { kind: "connaissance", label: "voisin de palier" } } })).paths[0];
    assert.deepEqual([p.people[0].how, p.people[0].strength], ["voisin de palier", 1]);
  });

  it("une affinité porte le nom de ce qui est partagé (sans relire sa phrase)", () => {
    const alice = contact({ id: "al", name: "Alice V.", firstName: "Alice", affiliations: [aff(), aff({ orgId: "o-epfl", orgName: "EPFL", orgKind: "école", relation: "past" })] });
    const r = P.findPaths(input({ contacts: [alice], self: [{ kind: "organization", organizationId: "o-epfl", relation: "current", source: "saisie" }] }));
    assert.deepEqual(r.others[0].affinities, [{ kind: "ecole", name: "EPFL", phrase: "EPFL, comme toi" }]);
  });

  it("le carnet garde le genre de l'organisation : « EPFL » d'un export LinkedIn n'est pas un employeur où l'on « travaille »", () => {
    const r = P.findPaths(
      input({
        target: { name: "EPFL", keys: ["epfl"] },
        orgKinds: { "o-epfl": "école" },
        carnet: [carnetRow({ company: "EPFL", companyKey: "epfl", position: "Doctorant" })],
      }),
    );
    assert.equal(r.paths[0].endText, "chez EPFL (Doctorant)");
  });
});
