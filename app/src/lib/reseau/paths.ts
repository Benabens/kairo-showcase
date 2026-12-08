/**
 * Chemins vers une entreprise (Réseau › Chemins, 20/10/2026) — logique pure.
 *
 * Le graphe d'un compte : toi, tes contacts, ton carnet (tes exports LinkedIn / contacts),
 * leurs organisations, tes groupes. Chaque lien porte sa preuve (CONTEXT.md) ; un lien sans
 * preuve n'existe pas. On cherche les chemins les plus courts vers une personne liée à
 * l'entreprise cible, puis les plus chauds, chacun dit en une phrase.
 *
 * Règles (spécification, 20/10 ; règles du dépôt) :
 *   - l'entreprise se reconnaît par des clés EXACTES : son nom normalisé par la base et les
 *     alias explicites d'une organisation du Réseau — jamais de ressemblance ;
 *   - un contact n'est « direct » que sur preuve (ta saisie, une rencontre, un échange, ton
 *     carnet) ; « tu ne le connais pas directement » se respecte même s'il y a une rencontre ;
 *   - deux personnes ne sont liées que par un lien écrit (Personnes liées) ou une organisation
 *     commune où elles ont pu se croiser (périodes compatibles) — jamais par un nom de famille,
 *     un lieu ou un indice ; une appartenance (groupe) n'existe que posée par toi ;
 *   - une valeur du carnet qui contredit ta fiche est « à confirmer » : elle ne fait aucun
 *     chemin ; refusée, elle ne revient pas ;
 *   - rien n'est envoyé : le résultat dit à qui écrire, la personne écrit (`path-draft.ts`).
 *
 * Données : `paths-server.ts` les lit sous la session (RLS) ; migrations 145-148.
 */
import { foldText } from "../search";
import { dayDiff, monthYear, shortDate } from "./dates";
import { LINK_LABELS, TIE_LABELS } from "./labels";
import { metPhrase, periodLabel, relationRank } from "./relations";
import type { Contact, ContactTie, Group, LinkKind, OrgKind, RelationKind, SourceKind } from "./types";

/* ------------------------------------------------------------------ */
/* Entrée                                                             */
/* ------------------------------------------------------------------ */

/** Source d'une personne du carnet (reseau.carnet_entry.source, 147). */
export type CarnetSource = "linkedin" | "google" | "vcard";

export interface PersonLinkRow {
  id: string;
  personA: string;
  personB: string;
  kind: LinkKind | null;
  /** Tes mots, ou ceux de la note. */
  how: string | null;
  evidence: string | null;
  source: SourceKind;
}

export interface CarnetRow {
  id: string;
  source: CarnetSource;
  name: string;
  firstName: string | null;
  company: string | null;
  /** Nom de l'entreprise normalisé PAR LA BASE (`reseau.organization_match_key`), '' sans entreprise. */
  companyKey: string;
  position: string | null;
  connectedOn: string | null;
  linkedinUrl: string | null;
  email: string | null;
  /** Contact du Réseau reconnu (identité stricte, faite par la base), sinon null. */
  personId: string | null;
  /** « Ignorer » : jamais dans un chemin, jamais reproposée. */
  dismissed: boolean;
  /** Entreprises du carnet refusées pour ce contact (« garder la fiche ») : elles ne reviennent pas, d'aucune source. */
  dismissedCompanyKeys: string[];
}

/** Ton parcours (reseau.self_tie, 146). */
export type SelfTie =
  | { kind: "organization"; organizationId: string; relation: RelationKind; source: SourceKind }
  | { kind: "group"; groupId: string; source: SourceKind }
  | { kind: "city"; city: string; source: SourceKind };

export interface PathInput {
  today: string;
  contacts: Contact[];
  /** Ce que chaque contact est pour toi, par id de contact (absent = non dit). */
  ties: Record<string, ContactTie>;
  links: PersonLinkRow[];
  carnet: CarnetRow[];
  groups: Pick<Group, "id" | "name">[];
  self: SelfTie[];
  /** Clés d'alias du Réseau (posées par la base) → organisation. */
  aliases: { organizationId: string; matchKey: string }[];
  /** Genre des organisations du Réseau (école, club…), pour dire juste ce qu'une personne du carnet y fait. */
  orgKinds?: Record<string, OrgKind>;
  /** L'entreprise cible : son nom affiché et ses clés (son nom normalisé + les alias de son organisation). */
  target: { name: string; keys: string[] };
}

/* ------------------------------------------------------------------ */
/* Sortie                                                             */
/* ------------------------------------------------------------------ */

/** fort = famille, ami·e proche, camarade ; moyen = collègue, rencontre, échange ; faible = le reste. */
export type Strength = 1 | 2 | 3;

export type ProofKind = SourceKind | "rencontre" | "echange";

export interface Proof {
  kind: ProofKind;
  /** « ta saisie », « note de la Capture », « ton export LinkedIn (connecté·es en mars 2024) »… */
  label: string;
  quote: string | null;
}

export type PersonRef = { kind: "contact"; id: string } | { kind: "carnet"; id: string };

export interface PathPerson {
  ref: PersonRef;
  name: string;
  firstName: string | null;
  nameKnown: boolean;
  linkedinUrl: string | null;
  email: string | null;
  /** Comment cette personne se rattache au point précédent (toi, ou la personne d'avant). */
  how: string;
  /** Force de ce lien-là (fort, moyen, faible). */
  strength: Strength;
  proof: Proof;
  /** Pont par une organisation commune : la preuve côté personne d'avant (`proof` est celle de cette personne). */
  bridge?: Proof;
}

export interface AffinityItem {
  kind: "ecole" | "employeur" | "club" | "groupe" | "ville";
  /** Ce qui est partagé : « EPFL », « EEIF », « Lausanne ». */
  name: string;
  /** « EPFL, comme toi », « de ton groupe Club alpin », « vit à Lausanne, comme toi ». */
  phrase: string;
}

export interface CompanyPath {
  degree: number;
  warmth: Strength;
  /** De la personne que tu connais à celle qui est liée à l'entreprise. */
  people: PathPerson[];
  end: { relation: RelationKind | null; orgName: string; orgKind: OrgKind; role: string | null; proof: Proof };
  /** « Léa (sœur) → Sabrina (amie) → travaille chez QRT ». */
  sentence: string;
  /** La fin de la phrase seule : « travaille chez QRT ». */
  endText: string;
  /** Ce que la personne au bout partage avec ton parcours. */
  affinities: AffinityItem[];
}

export interface PathResult {
  target: { name: string; matched: boolean };
  paths: CompanyPath[];
  /** Personnes liées à l'entreprise sans chemin depuis toi, avec ce qu'elles partagent avec toi. */
  others: { person: PathPerson; end: CompanyPath["end"]; endText: string; affinities: AffinityItem[] }[];
  toConfirm: { contactId: string; contactName: string; carnetId: string; carnetCompany: string; ficheOrgs: string[] }[];
}

/* ------------------------------------------------------------------ */
/* Recherche                                                          */
/* ------------------------------------------------------------------ */

/** Au-delà, un chemin ne mène plus à personne qui te répondra. */
export const MAX_DEGREE = 3;
export const MAX_PATHS = 25;

export const SOURCE_LABELS: Record<SourceKind, string> = {
  saisie: "ta saisie",
  note_capture: "note de la Capture",
  import_linkedin: "ton export LinkedIn",
  import_google: "tes contacts Google",
  import_vcard: "ton carnet de contacts",
  profil: "ton profil",
};

/** Force d'un lien dit par toi : le même barème pour toi → contact (`tie_kind`) et contact ↔ contact (`person_link.kind`). */
const STRENGTH: Record<LinkKind, Strength> = { famille: 3, ami: 3, camarade: 3, collegue: 2, connaissance: 1 };

export const isImportProof = (p: Proof) => p.kind.startsWith("import_");

interface Direct {
  strength: Strength;
  how: string;
  proof: Proof;
}

/** Une appartenance : à une organisation du Réseau (`o:<id>`) ou à une entreprise connue par la seule clé du carnet (`k:<clé>`). */
interface Membership {
  org: string;
  orgName: string;
  orgKind: OrgKind;
  relation: RelationKind | null;
  role: string | null;
  startDate: string | null;
  endDate: string | null;
  proof: Proof;
  /** Lu dans le carnet : on sait l'entreprise et le poste, pas le lien exact (employé, étudiant…). */
  fromCarnet?: boolean;
}

interface Node {
  key: string;
  ref: PersonRef;
  name: string;
  firstName: string | null;
  nameKnown: boolean;
  linkedinUrl: string | null;
  email: string | null;
  direct: Direct | null;
  /** « Connu·e de nom » posé par toi : aucune preuve ne le rend direct. */
  notDirect: boolean;
  memberships: Membership[];
  groupIds: string[];
  location: string | null;
  lastContactAt: string | null;
}

interface Edge {
  to: string;
  strength: Strength;
  how: string;
  proof: Proof;
  bridge?: Proof;
}

const saisie = (quote: string | null = null): Proof => ({ kind: "saisie", label: SOURCE_LABELS.saisie, quote });

function sourceProof(source: SourceKind | null | undefined, quote: string | null): Proof {
  const kind: SourceKind = source ?? (quote ? "note_capture" : "saisie");
  return { kind, label: SOURCE_LABELS[kind], quote };
}

const CARNET_SOURCE: Record<CarnetSource, SourceKind> = { linkedin: "import_linkedin", google: "import_google", vcard: "import_vcard" };

function carnetHow(e: CarnetRow): string {
  if (e.source === "linkedin") return e.connectedOn ? `ton carnet LinkedIn, depuis ${monthYear(e.connectedOn)}` : "ton carnet LinkedIn";
  return e.source === "google" ? "tes contacts Google" : "ton carnet de contacts";
}

function carnetProof(e: CarnetRow): Proof {
  const kind = CARNET_SOURCE[e.source];
  const since = e.connectedOn ? ` (connecté·es en ${monthYear(e.connectedOn)})` : "";
  return { kind, label: `${SOURCE_LABELS[kind]}${since}`, quote: null };
}

/** Le lien de toi à un contact, sur preuve seulement : ta saisie, puis une rencontre, puis un échange. */
function directOf(c: Contact, tie: ContactTie | undefined, today: string): Direct | null {
  if (tie?.kind === "de_nom") return null;
  if (tie) return { strength: STRENGTH[tie.kind], how: tie.label?.trim() || TIE_LABELS[tie.kind], proof: saisie() };
  const met = metPhrase(c);
  if (met) return { strength: 2, how: met, proof: { kind: "rencontre", label: "rencontre notée sur sa fiche", quote: null } };
  if (c.lastContactAt) {
    return {
      strength: 2,
      how: `dernier échange le ${shortDate(c.lastContactAt, today)}`,
      proof: { kind: "echange", label: "échange noté sur sa fiche", quote: null },
    };
  }
  return null;
}

function contactNode(c: Contact, tie: ContactTie | undefined, today: string): Node {
  return {
    key: `contact:${c.id}`,
    ref: { kind: "contact", id: c.id },
    name: c.name,
    firstName: c.firstName,
    nameKnown: c.nameKnown,
    linkedinUrl: c.linkedinUrl,
    email: c.email,
    direct: directOf(c, tie, today),
    notDirect: tie?.kind === "de_nom",
    memberships: c.affiliations.map((a) => ({
      org: `o:${a.orgId}`,
      orgName: a.orgName,
      orgKind: a.orgKind,
      relation: a.relation,
      role: a.role,
      startDate: a.startDate,
      endDate: a.endDate,
      proof: sourceProof(a.source, a.evidence),
    })),
    groupIds: c.groupIds,
    location: c.location,
    lastContactAt: c.lastContactAt,
  };
}

/** Deux appartenances ont pu se croiser, sauf si leurs dates disent le contraire. */
function mayOverlap(a: Membership, b: Membership): boolean {
  if (a.endDate && b.startDate && a.endDate < b.startDate) return false;
  if (b.endDate && a.startDate && b.endDate < a.startDate) return false;
  return true;
}

const PRESENCE: (RelationKind | null)[] = ["current", "intern", "past"];

/** « travaille chez Optiver (Trader) », « a fait un stage chez Optiver (2025) »… */
function endPhrase(end: CompanyPath["end"] & { startDate: string | null; endDate: string | null; fromCarnet?: boolean }, today: string): string {
  const org = end.orgName;
  // Le carnet dit l'organisation et le poste, pas le lien : « chez EPFL (Doctorant) », jamais « travaille » pour une école.
  if (end.fromCarnet && end.orgKind !== "entreprise") return `chez ${org}${end.role ? ` (${end.role})` : ""}`;
  const period = periodLabel(end);
  const when = period ? ` (${period})` : "";
  const school = end.orgKind === "école";
  const club = end.orgKind === "club" || end.orgKind === "event";
  switch (end.relation) {
    case "current":
      if (school) return `étudie à ${org}`;
      if (club) return `membre de ${org}`;
      return `travaille chez ${org}${end.role ? ` (${end.role})` : ""}`;
    case "intern":
      return end.endDate && dayDiff(today, end.endDate) >= 0 ? `en stage chez ${org}${when}` : `a fait un stage chez ${org}${when}`;
    case "past":
      if (school) return `a étudié à ${org}${when}`;
      if (club) return `ancien·ne membre de ${org}`;
      return `a travaillé chez ${org}${when}`;
    case "knows_someone":
      return `connaît quelqu'un chez ${org}`;
    case null:
      return `lié·e à ${org} (lien à préciser)`;
  }
}

/** Le lieu d'un contact, ramené à sa ville : « Lausanne, Suisse » → « lausanne ». */
const cityKey = (s: string | null) => (s ? foldText(s.split(",")[0]).replace(/[^\p{L}\p{N}]+/gu, " ").trim() : "");

const personOf = (n: Node, step: { how: string; strength: Strength; proof: Proof; bridge?: Proof }): PathPerson => ({
  ref: n.ref,
  name: n.name,
  firstName: n.firstName,
  nameKnown: n.nameKnown,
  linkedinUrl: n.linkedinUrl,
  email: n.email,
  how: step.how,
  strength: step.strength,
  proof: step.proof,
  ...(step.bridge ? { bridge: step.bridge } : {}),
});

export function findPaths(input: PathInput): PathResult {
  const { today } = input;
  const orgOfKey = new Map(input.aliases.map((a) => [a.matchKey, `o:${a.organizationId}`]));
  const nodeOfCompany = (key: string) => orgOfKey.get(key) ?? `k:${key}`;
  const targetKeys = input.target.keys.filter(Boolean);
  const targets = new Set(targetKeys.map(nodeOfCompany));

  const nodes = new Map<string, Node>();
  for (const c of input.contacts) {
    const n = contactNode(c, input.ties[c.id], today);
    nodes.set(n.key, n);
  }

  // Le carnet : une personne reconnue enrichit sa fiche (sans jamais la contredire) ; les autres sont des nœuds à part.
  const toConfirm: PathResult["toConfirm"] = [];
  let carnetAtTarget = false;
  // Une personne présente dans deux carnets (même profil LinkedIn ou même e-mail) n'en fait qu'une :
  // les lignes reconnues comme contacts passent d'abord, l'ordre de lecture ne décide de rien.
  const carnetSeen = new Set<string>();
  const carnet = [...input.carnet].sort((a, b) => Number(b.personId !== null) - Number(a.personId !== null));
  // « Garder la fiche » vaut pour toutes les lignes du contact, de toutes les sources.
  const refusedFor = new Map<string, Set<string>>();
  for (const e of carnet) {
    if (e.personId) refusedFor.set(e.personId, new Set([...(refusedFor.get(e.personId) ?? []), ...e.dismissedCompanyKeys]));
  }
  const orgKinds = input.orgKinds ?? {};
  for (const e of carnet) {
    if (e.dismissed) continue;
    const ids = [e.linkedinUrl, e.email].filter((v): v is string => Boolean(v));
    if (!e.personId && ids.some((v) => carnetSeen.has(v))) continue;
    for (const v of ids) carnetSeen.add(v);
    const org = e.companyKey ? nodeOfCompany(e.companyKey) : null;
    if (org && targets.has(org)) carnetAtTarget = true;
    const membership = (): Membership | null =>
      org
        ? {
            org,
            orgName: e.company ?? "",
            orgKind: (org.startsWith("o:") ? orgKinds[org.slice(2)] : undefined) ?? "entreprise",
            relation: "current",
            role: e.position,
            startDate: null,
            endDate: null,
            proof: carnetProof(e),
            fromCarnet: true,
          }
        : null;
    const linked = e.personId ? nodes.get(`contact:${e.personId}`) : undefined;
    if (!linked) {
      const m = membership();
      nodes.set(`carnet:${e.id}`, {
        key: `carnet:${e.id}`,
        ref: { kind: "carnet", id: e.id },
        name: e.name,
        firstName: e.firstName,
        nameKnown: true,
        linkedinUrl: e.linkedinUrl,
        email: e.email,
        direct: { strength: 1, how: carnetHow(e), proof: carnetProof(e) },
        notDirect: false,
        memberships: m ? [m] : [],
        groupIds: [],
        location: null,
        lastContactAt: null,
      });
      continue;
    }
    if (!linked.direct && !linked.notDirect) linked.direct = { strength: 1, how: carnetHow(e), proof: carnetProof(e) };
    linked.linkedinUrl ??= e.linkedinUrl;
    linked.email ??= e.email;
    if (!org || linked.memberships.some((m) => m.org === org)) continue;
    if (refusedFor.get(e.personId!)?.has(e.companyKey)) continue;
    const elsewhere = linked.memberships.filter((m) => m.relation === "current");
    if (elsewhere.length > 0) {
      // Ta fiche dit autre chose : à confirmer, jamais dans un chemin ; refusé, ne revient pas.
      if (!refusedFor.get(e.personId!)?.has(e.companyKey) && targets.has(org)) {
        toConfirm.push({
          contactId: linked.ref.id,
          contactName: linked.name,
          carnetId: e.id,
          carnetCompany: e.company ?? "",
          ficheOrgs: elsewhere.map((m) => m.orgName),
        });
      }
      continue;
    }
    const m = membership();
    if (m) linked.memberships.push(m);
  }

  // Liens entre personnes : écrits (Personnes liées), ou une organisation où elles ont pu se croiser.
  const edges = new Map<string, Edge[]>();
  const addEdge = (from: string, e: Edge) => edges.set(from, [...(edges.get(from) ?? []), e]);
  for (const l of input.links) {
    const a = `contact:${l.personA}`;
    const b = `contact:${l.personB}`;
    if (a === b || !nodes.has(a) || !nodes.has(b)) continue;
    const strength: Strength = l.kind ? STRENGTH[l.kind] : 1;
    const how = l.how?.trim() || (l.kind ? LINK_LABELS[l.kind] : "lien à préciser");
    const proof = sourceProof(l.source, l.evidence);
    addEdge(a, { to: b, strength, how, proof });
    addEdge(b, { to: a, strength, how, proof });
  }
  // Un pont par une organisation commune : une ENTREPRISE (des collègues), jamais une école, un club ou un
  // événement — des milliers d'anciens de l'EPFL ne se connaissent pas ; ça, c'est une affinité.
  const bridges = (m: Membership) => m.orgKind === "entreprise" && PRESENCE.includes(m.relation) && !targets.has(m.org);
  const byOrg = new Map<string, { node: Node; m: Membership }[]>();
  for (const n of nodes.values()) {
    for (const m of n.memberships) if (bridges(m)) byOrg.set(m.org, [...(byOrg.get(m.org) ?? []), { node: n, m }]);
  }
  function sharedEdges(u: Node): Edge[] {
    const out: Edge[] = [];
    for (const mu of u.memberships) {
      if (!bridges(mu)) continue;
      for (const { node: v, m: mv } of byOrg.get(mu.org) ?? []) {
        if (v.key === u.key || !mayOverlap(mu, mv)) continue;
        out.push({ to: v.key, strength: 1, how: `${mu.orgName}, comme ${u.firstName?.trim() || u.name}`, proof: mv.proof, bridge: mu.proof });
      }
    }
    return out;
  }

  // Couches : 1 = ceux que tu connais ; on garde, à degré égal, le chemin dont le lien le plus faible est le plus fort.
  type Reach = { degree: number; warmth: Strength; prev: string | null; how: string; strength: Strength; proof: Proof; bridge?: Proof };
  const reach = new Map<string, Reach>();
  let layer: string[] = [];
  for (const n of nodes.values()) {
    if (n.direct) {
      reach.set(n.key, { degree: 1, warmth: n.direct.strength, prev: null, how: n.direct.how, strength: n.direct.strength, proof: n.direct.proof });
      layer.push(n.key);
    }
  }
  for (let d = 2; d <= MAX_DEGREE && layer.length > 0; d++) {
    const next = new Map<string, Reach>();
    for (const uk of layer) {
      const u = nodes.get(uk)!;
      const from = reach.get(uk)!;
      for (const e of [...(edges.get(uk) ?? []), ...sharedEdges(u)]) {
        if (reach.has(e.to)) continue;
        const warmth = Math.min(from.warmth, e.strength) as Strength;
        const seen = next.get(e.to);
        if (!seen || warmth > seen.warmth) next.set(e.to, { degree: d, warmth, prev: uk, how: e.how, strength: e.strength, proof: e.proof, bridge: e.bridge });
      }
    }
    for (const [k, r] of next) reach.set(k, r);
    layer = [...next.keys()];
  }

  // Ce que chacun partage avec ton parcours.
  const selfOrgs = new Set(input.self.flatMap((t) => (t.kind === "organization" ? [`o:${t.organizationId}`] : [])));
  const selfGroups = new Set(input.self.flatMap((t) => (t.kind === "group" ? [t.groupId] : [])));
  const selfCities = input.self.flatMap((t) => (t.kind === "city" && cityKey(t.city) ? [t.city.trim()] : []));
  const groupName = new Map(input.groups.map((g) => [g.id, g.name]));
  function affinitiesOf(n: Node): AffinityItem[] {
    const out: AffinityItem[] = [];
    for (const m of n.memberships) {
      if (!selfOrgs.has(m.org) || targets.has(m.org) || !PRESENCE.includes(m.relation)) continue;
      const name = m.orgName;
      if (m.orgKind === "école") out.push({ kind: "ecole", name, phrase: `${name}, comme toi` });
      else if (m.orgKind === "entreprise") out.push({ kind: "employeur", name, phrase: `passé·e par ${name}, comme toi` });
      else out.push({ kind: "club", name, phrase: `${name}, comme toi` });
    }
    for (const g of n.groupIds) {
      const name = groupName.get(g);
      if (selfGroups.has(g) && name) out.push({ kind: "groupe", name, phrase: `de ton groupe ${name}` });
    }
    const city = cityKey(n.location) ? selfCities.find((c) => cityKey(c) === cityKey(n.location)) : undefined;
    if (city) out.push({ kind: "ville", name: city, phrase: `à ${city}, comme toi` });
    return out.filter((a, i) => out.findIndex((b) => b.phrase === a.phrase) === i);
  }

  const endOf = (n: Node) => {
    const at = n.memberships.filter((m) => targets.has(m.org)).sort((a, b) => relationRank(a.relation) - relationRank(b.relation))[0];
    return at ?? null;
  };
  const paths: CompanyPath[] = [];
  const others: PathResult["others"] = [];
  for (const n of nodes.values()) {
    const m = endOf(n);
    if (!m) continue;
    const end = { relation: m.relation, orgName: m.orgName, orgKind: m.orgKind, role: m.relation === "current" ? m.role : null, proof: m.proof };
    const endText = endPhrase({ ...end, startDate: m.startDate, endDate: m.endDate, fromCarnet: m.fromCarnet }, today);
    const r = reach.get(n.key);
    const degree = r ? r.degree + (m.relation === "knows_someone" ? 1 : 0) : Infinity;
    if (!r || degree > MAX_DEGREE) {
      others.push({ person: personOf(n, { how: "connu·e de ton Réseau", strength: 1, proof: m.proof }), end, endText, affinities: affinitiesOf(n) });
      continue;
    }
    const chain: PathPerson[] = [];
    for (let k: string | null = n.key; k; k = reach.get(k)!.prev) {
      const step = reach.get(k)!;
      chain.unshift(personOf(nodes.get(k)!, step));
    }
    paths.push({
      degree,
      warmth: r.warmth,
      people: chain,
      end,
      sentence: `${chain.map((p) => `${p.name} (${p.how})`).join(" → ")} → ${endText}`,
      endText,
      affinities: affinitiesOf(n),
    });
  }

  // À chaleur égale, ce que tu as dit toi-même passe avant ce que dit un import.
  const byImport = (p: CompanyPath) => (isImportProof(p.people[0].proof) ? 1 : 0);
  const lastContact = (p: CompanyPath) => nodes.get(keyOf(p.people[0].ref))?.lastContactAt ?? "";
  paths.sort(
    (a, b) =>
      a.degree - b.degree ||
      b.warmth - a.warmth ||
      byImport(a) - byImport(b) ||
      relationRank(a.end.relation) - relationRank(b.end.relation) ||
      b.affinities.length - a.affinities.length ||
      lastContact(b).localeCompare(lastContact(a)) ||
      a.sentence.localeCompare(b.sentence, "fr"),
  );
  others.sort(
    (a, b) =>
      b.affinities.length - a.affinities.length ||
      relationRank(a.end.relation) - relationRank(b.end.relation) ||
      a.person.name.localeCompare(b.person.name, "fr"),
  );
  return {
    target: { name: input.target.name, matched: carnetAtTarget || [...targets].some((t) => t.startsWith("o:")) },
    paths: paths.slice(0, MAX_PATHS),
    others,
    toConfirm,
  };
}

const keyOf = (ref: PersonRef) => `${ref.kind}:${ref.id}`;
