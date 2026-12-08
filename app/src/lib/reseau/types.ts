/**
 * Espace Réseau (28/09/2026) — modèle de domaine.
 *
 * Les données vivent dans le schéma Postgres `reseau` (migrations 013, 020, 021,
 * 023) ; les noms ici sont ceux de l'UI. Vocabulaire (DESIGN.md) : un
 * **contact** est une personne du Réseau ; une **organisation** est son
 * employeur, son école ou son club (côté offre, on dit « entreprise ») ; un
 * **rappel** est une chose à faire pour un contact.
 */

/** Type du lien contact ↔ organisation (migration 023). */
export type RelationKind = "current" | "past" | "intern" | "knows_someone";
export const RELATION_KINDS: RelationKind[] = ["current", "intern", "past", "knows_someone"];

/** D'où vient une ligne du Réseau : sa preuve (reseau.*.source_kind, migration 145). */
export type SourceKind = "saisie" | "note_capture" | "import_linkedin" | "import_google" | "import_vcard" | "profil";
export const SOURCE_KINDS: SourceKind[] = ["saisie", "note_capture", "import_linkedin", "import_google", "import_vcard", "profil"];

/** Ce qu'un contact est pour toi (reseau.person.tie_kind, migration 145) — dit par toi seul, jamais déduit. */
export type TieKind = "famille" | "ami" | "camarade" | "collegue" | "connaissance" | "de_nom";
export const TIE_KINDS: TieKind[] = ["famille", "ami", "camarade", "collegue", "connaissance", "de_nom"];

export interface ContactTie {
  kind: TieKind;
  /** Tes mots (« sœur », « coloc de L3 ») ; sinon le libellé du type. */
  label: string | null;
}

/** Type d'un lien entre deux contacts (reseau.person_link.kind, 145) ; null = à préciser. */
export type LinkKind = "famille" | "ami" | "camarade" | "collegue" | "connaissance";
export const LINK_KINDS: LinkKind[] = ["famille", "ami", "camarade", "collegue", "connaissance"];

/** reseau.org_kind */
export type OrgKind = "entreprise" | "école" | "club" | "event";
export const ORG_KINDS: OrgKind[] = ["entreprise", "école", "club", "event"];

/** reseau.fact_kind */
export type FactKind = "joke" | "topic" | "event_mentioned" | "preference" | "family" | "info";
export const FACT_KINDS: FactKind[] = ["topic", "info", "preference", "family", "joke", "event_mentioned"];

/** reseau.interaction_kind */
export type InteractionKind = "rencontre" | "message" | "call" | "note";
export const INTERACTION_KINDS: InteractionKind[] = ["rencontre", "message", "call", "note"];

export type ReminderKind = "birthday" | "follow_up" | "event";
export type ReminderStatus = "pending" | "done" | "snoozed" | "dismissed";

/** Teintes des groupes (tokens --grp-*). */
export type GroupTone = "cyan" | "green" | "amber" | "coral" | "violet";
export const GROUP_TONES: GroupTone[] = ["cyan", "green", "amber", "violet", "coral"];

/** Un lien contact ↔ organisation (reseau.person_organization). */
export interface Affiliation {
  linkId: string;
  orgId: string;
  orgName: string;
  orgKind: OrgKind;
  /** null : lien enregistré « à préciser » (la note ne disait pas son type — migration 117). */
  relation: RelationKind | null;
  role: string | null;
  startDate: string | null; // ISO date
  endDate: string | null; // ISO date
  isPrimary: boolean;
  /** Citation de la note qui justifie le type (capture), sinon null. */
  evidence: string | null;
  /** D'où vient le lien (migration 145) ; absent avant elle : déduit de la citation. */
  source?: SourceKind | null;
}

/** Un contact tel que listé (reseau.person + liens + groupes). */
export interface Contact {
  id: string;
  slug: string;
  firstName: string | null;
  lastName: string | null;
  /** Titre de repli quand aucun nom (« Maire de Montreux »). */
  descriptor: string | null;
  /** Nom affiché : prénom + nom, sinon descripteur, sinon « Contact sans nom ». */
  name: string;
  nameKnown: boolean;
  title: string | null;
  location: string | null;
  tags: string[];
  phone: string | null;
  email: string | null;
  linkedinUrl: string | null;
  birthday: string | null; // ISO date (année 2000 si inconnue)
  birthdayHasYear: boolean;
  metAt: string | null;
  metOn: string | null; // ISO date
  metContext: string | null;
  summary: string | null;
  lastContactAt: string | null; // ISO date
  followUpEveryMonths: number | null;
  createdAt: string;
  affiliations: Affiliation[];
  groupIds: string[];
}

export interface Group {
  id: string;
  name: string;
  tone: GroupTone;
  position: number;
  /** ids des contacts membres */
  memberIds: string[];
}

export interface Organization {
  id: string;
  name: string;
  kind: OrgKind;
}

/** Un rappel stocké (reseau.reminder). */
export interface StoredReminder {
  id: string;
  personId: string;
  kind: ReminderKind;
  dueDate: string | null;
  angle: string | null;
  factId: string | null;
  status: ReminderStatus;
}

/** (offre, contact, organisation, type de lien) — RPC reseau_network_opportunities (023-024). */
export interface NetworkLink {
  opportunityId: string;
  personId: string;
  organizationId: string;
  organizationName: string;
  relation: RelationKind | null;
}

/** Photo du Réseau lue par le layout (tolérante : null si le schéma manque). */
export interface NetworkSnapshot {
  contacts: Contact[];
  groups: Group[];
  organizations: Organization[];
  /** rappels stockés EN ATTENTE seulement */
  reminders: StoredReminder[];
  links: NetworkLink[];
  /** false tant que la migration 023 (RPC) n'est pas appliquée */
  linksAvailable: boolean;
  /** false tant que la migration 021 (groupes) n'est pas appliquée */
  groupsAvailable: boolean;
}

export interface Fact {
  id: string;
  kind: FactKind;
  content: string;
  resurfaceOn: string | null;
  createdAt: string;
}

export interface Interaction {
  id: string;
  kind: InteractionKind;
  title: string | null;
  content: string | null;
  happenedAt: string; // ISO date
  createdAt: string;
}

export interface RelatedPerson {
  /** Le lien (reseau.person_link) : à modifier ou retirer depuis la fiche. */
  linkId: string;
  personId: string;
  name: string;
  how: string | null;
  /** null : à préciser, ou base d'avant la 145. */
  kind: LinkKind | null;
}

/** Détail d'une fiche, chargé à l'ouverture. */
export interface ContactDetail {
  personId: string;
  facts: Fact[];
  interactions: Interaction[];
  reminders: StoredReminder[];
  related: RelatedPerson[];
  /** Ce que ce contact est pour toi ; null : tu ne l'as pas dit. */
  tie?: ContactTie | null;
  /** false tant que la migration 145 n'est pas appliquée : le sélecteur se tait. */
  tieAvailable?: boolean;
}
