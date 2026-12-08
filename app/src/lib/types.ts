/**
 * Modèle de domaine du Career CRM.
 *
 * Aligné sur le schéma Supabase de SPEC.md §4 (source de vérité). Les noms de
 * champs sont en camelCase côté app ; la couche `data.ts` fera la correspondance
 * avec les colonnes Postgres (snake_case) le jour où l'on branchera Supabase.
 */

import type { Eligibility } from "./eligibility";
import type { CoverageReport } from "./coverage";
import type { OrgKind, RelationKind } from "./reseau/types";

/** Espace global (switch en tête d'app). Filtre inbox / kanban / stats. */
export type Space = "stages" | "jobs" | "programmes";

/** Nature de l'opportunité. Chaque kind appartient à un seul espace. */
export type Kind =
  | "internship"
  | "job"
  | "scholarship"
  | "hackathon"
  | "excellence_program"
  | "api_credits"
  | "conference"
  /** Programme de recherche d'été en labo (CONTEXT.md), tenu d'après `research_programs.yaml`. */
  | "research_program"
  /** Demande à un labo (CONTEXT.md) : offre PRIVÉE du compte, la page du labo comme annonce. */
  | "lab_request";

/**
 * Statut de candidature — valeurs alignées sur le schéma (SPEC.md §4).
 * `saved` = colonne "Repéré" / Wishlist (le "like" depuis le feed y dépose la carte).
 * Les libellés FR des colonnes kanban vivent dans `constants.ts`.
 */
export type ApplicationStatus =
  | "saved"
  | "applied"
  | "followed_up"
  | "replied"
  | "interview"
  | "offer"
  | "rejected"
  | "ghosted"
  | "ignored";

/** Une opportunité scrapée (table `opportunity`). */
export interface Opportunity {
  id: string;
  space: Space;
  kind: Kind;
  title: string;
  company: string;
  /** Domaine racine (ex: "openai.com") pour dériver le favicon/logo. */
  companyDomain: string | null;
  location: string;
  remote: boolean;
  /** URL de l'annonce — clé de dédoublonnage côté scraper. */
  url: string;
  /**
   * Texte de l'annonce. `null` = pas encore chargé : le snapshot initial ne
   * l'embarque pas (36 Mo sur 14 000 offres), la fiche le charge à l'ouverture.
   */
  description: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  currency: string | null;
  /** Provenance : 'linkedin', 'indeed', 'custom:mlh', ... */
  source: string;
  postedAt: string; // ISO date (YYYY-MM-DD)
  /** Date limite de CANDIDATURE / inscription uniquement — jamais une date d'événement. */
  deadline: string | null; // ISO date
  /** Fenêtre de l'ÉVÉNEMENT (hackathon, conf, soumissions) — distincte de la deadline. */
  startsAt: string | null; // ISO date
  endsAt: string | null; // ISO date
  /** 0-100 ; 0 = écarté par les règles. null = pas encore scoré (run sans LLM). */
  score: number | null;
  /**
   * Explication affichée dans l'UI. Préfixée « [heuristique] » quand le score
   * est un REPLI (titre + société, LLM indisponible) : voir `isProvisionalScore`.
   */
  scoreReason: string;
  scrapedAt: string; // ISO datetime — 1er passage du scraper
  /**
   * Éligibilité du compte pour cette offre (`lib/eligibility.ts`). Absente = pas encore
   * lue : la fiche la charge à l'ouverture ; `null` = annonce jamais analysée.
   */
  eligibility?: Eligibility | null;
}

/** Suivi de candidature (table `application`), créé quand on "active" une opportunité. */
/** Préparation d'une candidature (« Candidater » phase 1) — à côté du statut kanban. */
export type ApplyStatus =
  | "queued"
  | "drafted"
  | "ready"
  | "approved"
  | "submitting"
  | "submitted"
  | "failed"
  | "needs_human";

export type DossierFieldKind =
  | "known"
  | "choice"
  | "file"
  | "free_text"
  | "unknown"
  | "attestation"
  | "sensitive"
  | "hidden";

/**
 * Un champ du formulaire : valeur + source + drapeau. Une question sensible FERMÉE (Oui / Non,
 * liste) porte sa réponse, que l'utilisateur lit et corrige dans la fiche (décision du 01/10/2026) ;
 * une question sensible ouverte ne porte jamais la sienne (profil local, lu à l'envoi).
 */
export interface DossierField {
  key: string;
  label: string;
  fieldName: string;
  type: string;
  required: boolean;
  kind: DossierFieldKind;
  value: string | string[] | boolean;
  source: string;
  confidence: "high" | "medium" | "low";
  flag: "a_remplir" | "a_valider" | "attestation" | "sensitive" | "optionnel" | null;
  options?: string[];
  sources?: string[];
  filename?: string;
  /** Valeur saisie ou corrigée par l'utilisateur : jamais écrasée par une replanification. */
  edited?: boolean;
  /** Quand l'utilisateur l'a saisie (ISO) : un essai à blanc plus ancien ne dit plus rien de ce champ. */
  editedAt?: string;
  /** Champ sensible : a-t-il une réponse ? (fermé : dans le dossier ; ouvert : dans le profil local) */
  answered?: boolean;
  /** Champ sensible : où la réponse vit dans apply/profile.yaml. */
  profileKey?: string | null;
  /* Dossier V2 (copilote, docs/archive/copilote/COPILOT-SPEC.md § 6.1) : tous absents d'un dossier V1. */
  /** Clé de la question dans le relevé de la page (JSON `survey_key`). */
  surveyKey?: string;
  /** Pilote reconnu sur la page. */
  widget?: Widget;
  /** Étape du formulaire (0 quand elle manque). */
  step?: number;
  /** Classe de la question (JSON `class`) : décide qui a le droit d'y répondre. */
  cls?: FieldClass;
  /** Champ « à vérifier » relu par la personne — « ok » ou correction (JSON `reviewed_at`, ISO). */
  reviewedAt?: string;
  /** Sensible ouvert : la réponse est dans le coffre de l'extension, pas ici. */
  local?: boolean;
  /** Clés du planificateur non typées ici (role, wanted…) : conservées telles quelles. */
  extras?: Record<string, unknown>;
}

/* Champs d'un dossier V2 écrits par l'ancien copilote (retiré le 02/12/2026) : gardés pour lire les dossiers déjà en base. */
/** Pilote reconnu sur le contrôle (spec § 8.2) ; `unknown` = contrôle vu, aucun pilote. */
export type Widget =
  | "text"
  | "textarea"
  | "native_select"
  | "radio_group"
  | "checkbox"
  | "checkbox_group"
  | "react_select"
  | "combobox_remote"
  | "phone_intl"
  | "file"
  | "date_parts"
  | "chosen"
  | "dropdown_custom"
  | "contenteditable"
  | "unknown";

/** Classe d'une question : décide qui a le droit d'y répondre (spec § 6.1, § 7.2). */
export type FieldClass = "plain" | "free_text" | "work_auth" | "eeo" | "attestation";

/** Résultat de l'écriture RELUE d'un champ dans la page. */
export type WriteStatus = "ok" | "failed" | "skipped";

/** Pourquoi une écriture n'a pas eu lieu ou pas pris (codes stables, jamais une valeur). */
export type WriteReason =
  | "not_found" //      contrôle introuvable sur la page
  | "hidden" //         contrôle invisible ou hors écran : jamais écrit
  | "no_option" //      aucune option de la liste ne correspond
  | "ambiguous" //      plusieurs options candidates : aucune choisie
  | "no_driver" //      contrôle inconnu
  | "no_mark" //        champ incertain dont la marque n'a pas pu être posée : pas écrit
  | "occupied" //       la page porte déjà une valeur que ni le dossier ni le copilote n'y ont mise : jamais écrasée
  | "forbidden" //      mot de passe, paiement, captcha, bouton final
  | "verify_failed" //  la relecture ne montre pas la valeur voulue
  | "no_file" //        document absent de l'appareil
  | "error";

/** Statut d'un champ après un essai de l'exécuteur (apply_runner.py). */
export type RunnerFieldStatus =
  | "filled"
  | "no_option"
  | "not_found"
  | "error"
  | "mismatch"
  | "sensitive_missing"
  | "same_target"
  /** Requis sur la page (relevé de l'essai) et resté vide. */
  | "required_empty";

export interface RunnerFieldReport {
  status: RunnerFieldStatus;
  /** Valeur essayée (problèmes seulement) : le rapport ne vaut que tant qu'elle n'a pas changé. */
  value?: DossierField["value"];
  /** Options relevées sur la page quand aucune ne correspondait. */
  options?: string[];
  /** Option retenue par équivalence (alias du profil). */
  chosen?: string;
  /** Copilote : résultat de l'écriture relue dans la page (JSON `write`). */
  write?: WriteStatus;
  /** Copilote : pourquoi l'écriture n'a pas eu lieu ou pas pris (JSON `write_reason`). */
  writeReason?: WriteReason;
  /** Copilote : où la personne a corrigé ce champ (JSON `corrected_in`) — sert à la mesure. */
  correctedIn?: "panel" | "page";
}

/** Rapport du dernier essai (à blanc ou envoi) écrit dans le dossier par l'exécuteur. */
export interface RunnerReport {
  at: string;
  ok: boolean;
  captcha: boolean;
  mode: string;
  /** Écarts relevés sur la page : requis vide, ou valeur affichée autre que celle du dossier. */
  gaps?: string[];
  fields: Record<string, RunnerFieldReport>;
}

export interface Dossier {
  version: number;
  job: {
    provider: string;
    board: string;
    ghId: string;
    title: string | null;
    company: string | null;
    location: string | null;
    url: string | null;
    employmentType: string | null;
    duration: string | null;
    applyUrls: string[];
    /** Clés du poste non typées ici (form_url du dossier V2…) : conservées telles quelles. */
    extras?: Record<string, unknown>;
  };
  eligibility: { verdict: string | null; reasons: string[]; forced: boolean };
  fields: DossierField[];
  empty: string[];
  profileMissing: string[];
  generatedAt: string;
  hash: string;
  /** Dernier essai de l'exécuteur (null tant qu'aucun n'a tourné). */
  runner?: RunnerReport | null;
  /** Clés du planificateur non typées ici (profile_fingerprint, runner brut…) : conservées. */
  extras?: Record<string, unknown>;
}

/** Valeurs neutres des colonnes « Candidater » pour une candidature créée côté client. */
export const NO_APPLY = {
  applyStatus: null,
  dossier: null,
  dossierHash: null,
  approvedAt: null,
  submittedAt: null,
  applyError: null,
  captures: [] as string[],
  currentStep: null,
  nextDueAt: null,
} as const;

export interface Application {
  id: string;
  opportunityId: string;
  status: ApplicationStatus;
  appliedAt: string | null;
  lastContactAt: string | null;
  nextAction: string | null;
  nextActionDate: string | null; // badge rouge si dépassé
  notes: string | null;
  /** « Candidater » : null tant qu'aucun dossier n'a été demandé. */
  applyStatus: ApplyStatus | null;
  dossier: Dossier | null;
  dossierHash: string | null;
  approvedAt: string | null;
  submittedAt: string | null;
  applyError: string | null;
  captures: string[];
  /** Timeline : étape courante et échéance de la prochaine action (dérivées, migration 022). */
  currentStep: string | null;
  nextDueAt: string | null;
  /** Jeton de concurrence renvoyé par Postgres. Null pour une création locale. */
  updatedAt?: string | null;
}

/** Une étape datée de la timeline d'une candidature (table `application_event`). */
export interface ApplicationEvent {
  id: string;
  applicationId: string;
  step: string;
  occurredAt: string; // ISO datetime
  dueAt: string | null;
  note: string | null;
  link: string | null;
  /** `copilot` : étape posée par l'envoi constaté dans le copilote (migration 080). */
  source: "manual" | "runner" | "email" | "copilot";
  createdAt: string;
}

export type ActivityType = "email_sent" | "reply" | "status_change" | "note";

/** Event de la timeline (table `activity`), affiché dans la vue détail. */
export interface Activity {
  id: string;
  applicationId: string;
  type: ActivityType;
  content: string;
  createdAt: string; // ISO datetime
}

export type ScrapeTrigger = "cron" | "manual";

/**
 * Types de job (`llm_job.kind`, migrations 016 + 100) — même liste que scraper/llm_worker.py.
 * `rerank` : recalcul du classement, le seul qui n'appelle aucune IA (backend `none`).
 */
export type LlmJobKind = "score" | "rescore" | "deadlines" | "requirements" | "apply_plan" | "rerank" | "research_read" | "apply_policy_read";
export type LlmJobStatus = "queued" | "waiting" | "running" | "done" | "failed";
export type LlmBackend = "claude-cli" | "sdk" | "none";

/**
 * Job de la file `llm_job` (migrations 016 + 018), affiché dans Réglages :
 * « N offres à renoter · état · backend · tokens ». Vercel ne fait jamais
 * d'appel LLM : il enfile (RPC `llm_job_enqueue`), le worker du backend exécute.
 */
export interface LlmJob {
  id: string;
  kind: LlmJobKind;
  backend: LlmBackend;
  status: LlmJobStatus;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  runAfter: string | null;
  lastError: string | null;
  /** payload.estimated posé par le RPC : offres notées au moment de l'enfilement. */
  estimated: number | null;
  reason: string | null;
  progress: { planned?: number; scored?: number; remaining?: number; passes?: number } | null;
  usage: {
    calls?: number;
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    model?: string;
    billed?: boolean;
  } | null;
}

/** Journal d'un run du scraper (table `scrape_run`), affiché dans les réglages. */
export interface ScrapeRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  trigger: ScrapeTrigger;
  newCount: number;
  scoredCount: number;
  alertsSent: number;
  errors: string[];
  /** Garde-fou de couverture des firmes de tête joint par l'ingestion (`lib/coverage.ts`). */
  coverage: CoverageReport | null;
}

/** Niveau d'études — l'échelle de `scraper/fit.py` (éligibilité). */
export const STUDY_LEVELS = ["highschool", "bsc", "bsc_final", "msc", "phd"] as const;
export type StudyLevel = (typeof STUDY_LEVELS)[number];
export const isStudyLevel = (v: unknown): v is StudyLevel =>
  typeof v === "string" && (STUDY_LEVELS as readonly string[]).includes(v);

/** Seuil de l'e-mail du jour d'un compte qui n'a rien réglé (défaut de `profile.alert_threshold`). */
export const DEFAULT_ALERT_THRESHOLD = 75;

/** Profil de recherche (table `profile`, une ligne PAR COMPTE). */
export interface Profile {
  headline: string;
  keywords: string[];
  excludeKeywords: string[];
  locations: string[];
  alertThreshold: number; // score min pour alerte email
  /** Le compte a demandé l'e-mail du jour (migration 101) ; faux tant qu'il ne l'a pas fait. */
  alertEmail: boolean;
  /** Niveau d'études ; null = non renseigné (une offre au-dessus de ce niveau descend). */
  studyLevel: StudyLevel | null;
  /** Début possible au plus tôt, « AAAA-MM » ; null = non renseigné. */
  earliestStart: string | null;
  /** Durée maximale à temps plein, en mois ; null = non renseignée. */
  maxFullTimeMonths: number | null;
  /** Pays où le compte travaille sans visa : ISO-2 ou groupe `EU`. Vide = lieu sans effet sur la note. */
  workCountries: string[];
  /** Pays où il partirait avec un visa parrainé par l'employeur (ISO-2 ou `EU`). */
  visaCountries: string[];
  /** Tous les pays sont envisagés avec visa ; ils portent le badge sans pénalité de zone. */
  worldwide: boolean;
  /** Langues de travail, ISO 639-1. Vide = langue de l'annonce sans effet sur la note. */
  languages: string[];
  /** Faux = accueil du nouveau compte à faire : sans profil, la notation n'a pas de sens. */
  onboarded: boolean;
  /**
   * Ses études, telles que l'éligibilité des programmes de recherche les lit (migration 192).
   * `null` : la base n'a pas encore ces colonnes ; absent : l'écran qui enregistre ne les montre
   * pas (l'accueil) — rien n'est réécrit.
   */
  studies?: Studies | null;
}

export interface Studies {
  /** L'école où il est inscrit, telle qu'il l'écrit (reconnue par égalité aux noms du registre). */
  school: string;
  /** Pays d'inscription, ISO-2. */
  schoolCountry: string | null;
  /** Nationalités, ISO-2 (cinq au plus). Jamais dans un prompt ni un journal. */
  citizenships: string[];
  /** Année d'études en cours dans son cursus (1 à 8). */
  studyYear: number | null;
  /** Année de diplôme prévue, déclarée (migration 204). */
  graduationYear?: number | null;
}

/** Vue jointe pratique pour l'UI : opportunité + sa candidature éventuelle. */
export interface OpportunityWithApplication extends Opportunity {
  application: Application | null;
}

/**
 * « Ton réseau ici » (migrations 013 → 024) : un contact que l'utilisateur connaît dans
 * l'entreprise d'une offre, tel que renvoyé par le RPC
 * `reseau_contacts_for_opportunity_v2` (rapprochement par alias explicites
 * seulement, jamais de fuzzy matching).
 */
export interface OfferContact {
  personId: string;
  slug: string;
  name: string;
  organizationId: string;
  organizationName: string;
  /** Type du lien (migration 023) ; null : lien « à préciser » (migration 117). */
  relationKind: RelationKind | null;
  startDate: string | null; // ISO date
  endDate: string | null; // ISO date
  /** Citation de la note qui justifie le type de lien. */
  evidence: string | null;
  role: string | null;
  isPrimary: boolean;
  metAt: string | null;
  metOn: string | null; // ISO date
  metContext: string | null;
  lastContactAt: string | null; // ISO date
  lastInteractionAt: string | null; // ISO date
  lastInteractionTitle: string | null;
}

/** Organisation du Réseau de l'utilisateur (pour « Lier à une organisation »). */
export interface LinkableOrganization {
  id: string;
  name: string;
  kind: OrgKind;
  contactCount: number;
}

/** Réponse du rapprochement : `available` = false quand il est indisponible (rien à afficher). */
export interface OfferContactsLookup {
  available: boolean;
  contacts: OfferContact[];
}
