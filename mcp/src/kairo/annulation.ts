/**
 * Annuler une écriture du MCP (décision produit du 04/11, mcp/docs/confirmation.md § 3).
 *
 * Chaque outil d'écriture note, au fil de ses écritures, leur INVERSE dans un `Journal` (une
 * « unité » par objet touché : une candidature, une fiche…). Après la dernière écriture, le journal
 * est enregistré dans `mcp_undo` (migration 201 : par compte, RLS + paywall, valable 7 jours) et
 * l'outil rend son `jeton`. `annuler(jeton)` rejoue les inverses, unité par unité, en ordre inverse :
 *
 * - une annulation ne défait QUE ce que l'écriture a fait (les inverses notés, rien d'autre) ;
 * - elle REFUSE une unité dont une ligne a bougé depuis (`depuis` = son `updated_at` après
 *   l'écriture, ou `empreinte` des colonnes écrites quand la table n'en a pas) — toutes ses gardes
 *   sont lues AVANT la première écriture de l'unité ;
 * - elle passe par le client du compte (RLS, paywall), sur une liste fermée de tables.
 *
 * Le journal ne garde que des identifiants, des valeurs d'avant à remettre, et des empreintes
 * (jamais le texte écrit par la personne pour un simple ajout). Journal du serveur : l'outil et
 * des nombres seulement (`logEvent` du MCP : `ctx.log`).
 */
import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Ctx } from "../core/context.js";
import { fromDbError, KairoError } from "../core/errors.js";
import { writeError } from "./ecritures.js";

/** Durée de validité d'un jeton (aussi bornée par la base, 201). */
export const ANNULATION_JOURS = 7;
/** Unités au plus par écriture (lot de `changer_etape_lot` : 25). */
export const ANNULATION_MAX_UNITES = 25;

/** Tables qu'une annulation peut toucher (défense en profondeur : la RLS du compte s'applique de toute façon). */
export const TABLES = [
  "application",
  "activity",
  "opportunity",
  "application_event",
  "interview",
  "interview_exercise",
  "interview_answer",
  "interview_file",
  "echeance",
  "cv_adaptation",
  "company_apply_rule",
  "training_review",
  "skill_post",
  "prep_entry",
  "subject_course",
  "subject_course_entry",
  "interview_tag",
  "reseau.person",
  "reseau.person_organization",
  "reseau.organization",
  "reseau.interaction",
] as const;
export type Table = (typeof TABLES)[number];

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
/** Table lue seulement (garde « sans enfants ») : un nom, éventuellement du schéma `reseau`. */
const CHILD = z.tuple([z.string().regex(/^(reseau\.)?[a-z_]{1,63}$/), z.string().regex(/^[a-z_]{1,63}$/)]);
const TABLE = z.enum(TABLES);
const VALEURS = z.record(z.string(), z.unknown());

export const OP = z.discriminatedUnion("op", [
  // inverse d'un ajout : supprimer la ligne (si elle n'a pas bougé ; déjà partie = rien à faire)
  z.object({
    op: z.literal("supprimer"),
    table: TABLE,
    id: UUID,
    depuis: z.string().optional(),
    colonnes: z.array(z.string()).optional(),
    empreinte: z.string().optional(),
    /** Candidature : seulement si rien ne l'a touchée depuis (règle de l'Annuler de la 176). */
    intacte: z.boolean().optional(),
    /** Colonnes que CETTE écriture a changées après la création (étape, date d'envoi) : pas « touchée depuis ». */
    posees: z.array(z.string().max(64)).max(40).optional(),
    /** Seulement si aucune ligne de ces tables ([table, colonne]) ne s'y rattache — hors celles que l'unité retire. */
    sans_enfants: z.array(CHILD).max(12).optional(),
    /** Capture : l'image au chemin de la ligne (bucket privé `interview-files`) part avec elle. */
    fichier: z.string().max(500).optional(),
  }),
  // inverse d'une modification : remettre les valeurs d'avant (si la ligne a encore celles écrites)
  z.object({
    op: z.literal("restaurer"),
    table: TABLE,
    id: UUID,
    valeurs: VALEURS,
    depuis: z.string().optional(),
    empreinte: z.string().optional(),
  }),
  // inverse d'un retrait : remettre la ligne telle qu'elle était (même id)
  z.object({ op: z.literal("recreer"), table: TABLE, ligne: VALEURS }),
  // inverse d'une préparation demandée : annuler le travail s'il est encore en file
  z.object({ op: z.literal("annuler_travail"), id: UUID }),
  // inverse exact d'un bouton Courrier : la RPC de l'app sait retirer son étape, son échéance et sa carte intacte.
  z.object({ op: z.literal("annuler_courrier"), id: UUID, depuis: z.string().optional(), ecarte: z.boolean().optional() }),
]);
export type Op = z.infer<typeof OP>;

export const UNITE = z.object({
  /** L'objet, lisible (« Google — SWE Intern »), jamais un id. */
  objet: z.string().max(300),
  /** Ce que l'écriture a posé, et ce que l'annulation remet (« Candidaté » → « Repéré »). */
  etat: z.string().max(300).nullable(),
  retour: z.string().max(300).nullable(),
  ops: z.array(OP).min(1).max(60),
});
export type Unite = z.infer<typeof UNITE>;

/** Ce que rend un outil d'écriture : de quoi annuler, ou rien (rien d'écrit, ou base sans la 201). */
export const annulationRef = z
  .object({
    jeton: z.string().describe("À passer à `annuler` pour défaire exactement cette écriture."),
    expire_le: z.string().describe("Au-delà (7 jours), l'écriture ne s'annule plus par `annuler`."),
  })
  .nullable()
  .describe("De quoi annuler cette écriture (outil `annuler`) ; null = rien d'écrit, ou annulation indisponible.");
export type AnnulationRef = z.infer<typeof annulationRef>;

// ------------------------------------------------------------ empreintes

const TS = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/** Un horodatage à la MICROSECONDE (Postgres), quel que soit son format (`Z`, `+00:00`, espace). */
function instant(v: string): string | null {
  const m = TS.exec(v);
  if (!m) return null;
  const raw = m[4] ?? "Z";
  const off = raw === "Z" ? "Z" : raw.length === 3 ? `${raw}:00` : raw.includes(":") ? raw : `${raw.slice(0, 3)}:${raw.slice(3)}`;
  const t = Date.parse(`${m[1]}T${m[2]}${off}`);
  return Number.isNaN(t) ? null : `@${t / 1000}.${(m[3] ?? "").padEnd(6, "0")}`;
}

/** Valeur comparable : un horodatage vaut son instant (la base rend `+00:00`, nous écrivons `Z`). */
function canon(v: unknown): unknown {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "string") return instant(v) ?? v;
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, canon(o[k])]),
    );
  }
  return v;
}

/** Empreinte des colonnes écrites (rien du contenu n'est gardé en clair). */
export function empreinte(valeurs: Record<string, unknown>, colonnes = Object.keys(valeurs)): string {
  const picked = Object.fromEntries([...colonnes].sort().map((c) => [c, canon(valeurs[c])]));
  return createHash("sha256").update(JSON.stringify(picked)).digest("base64url");
}

export function memeInstant(a: unknown, b: unknown): boolean {
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

// ------------------------------------------------------------ journal

/** Les inverses d'UNE écriture, notés au fil de l'outil. Une même ligne écrite deux fois = un seul inverse. */
export class Journal {
  private readonly list: Unite[] = [];

  /** Ouvre l'unité d'un objet. `etat` / `retour` : ce que l'aperçu de l'annulation dira. */
  unite(objet: string, etat: string | null = null, retour: string | null = null): UniteJournal {
    const u: Unite = { objet: objet.slice(0, 300), etat: etat?.slice(0, 300) ?? null, retour: retour?.slice(0, 300) ?? null, ops: [] };
    this.list.push(u);
    return new UniteJournal(u);
  }

  unites(): Unite[] {
    return this.list.filter((u) => u.ops.length > 0);
  }

  vide(): boolean {
    return this.unites().length === 0;
  }
}

export class UniteJournal {
  /** Ce que l'écriture a posé, ligne par ligne (cumulé) : de quoi recalculer une empreinte. Jamais sérialisé. */
  private readonly ecrits = new Map<string, Record<string, unknown>>();

  constructor(private readonly u: Unite) {}

  private find(table: Table, id: string): Op | undefined {
    return this.u.ops.find(
      (o) => o.op !== "annuler_travail" && o.op !== "annuler_courrier" && o.op !== "recreer" && o.table === table && o.id === id,
    );
  }

  /**
   * La ligne `id` vient d'être AJOUTÉE. Sa garde : `depuis` (updated_at relu), ou `ecrit` (les colonnes
   * posées, gardées par empreinte). `intacte` : candidature que rien n'a touchée ; `sans_enfants` : rien
   * ne s'y est rattaché depuis (sinon la supprimer emporterait le travail de la personne).
   */
  ajout(
    table: Table,
    id: string,
    garde: {
      depuis?: string;
      ecrit?: Record<string, unknown>;
      intacte?: boolean;
      sans_enfants?: [string, string][];
      fichier?: string;
    } = {},
  ): this {
    if (garde.ecrit) this.ecrits.set(`${table}:${id}`, { ...garde.ecrit });
    this.u.ops.push({
      op: "supprimer",
      table,
      id,
      ...(garde.depuis && { depuis: garde.depuis }),
      ...(garde.ecrit && !garde.depuis && { colonnes: Object.keys(garde.ecrit), empreinte: empreinte(garde.ecrit) }),
      ...(garde.intacte && { intacte: true }),
      ...(garde.sans_enfants?.length && { sans_enfants: garde.sans_enfants }),
      ...(garde.fichier && { fichier: garde.fichier }),
    });
    return this;
  }

  /**
   * La ligne `id` vient d'être MODIFIÉE : `avant` = ses valeurs d'avant (colonnes écrites SEULEMENT),
   * `apres` = ce qui a été écrit, `depuis` = son `updated_at` relu après l'écriture s'il existe.
   * Déjà notée dans cette écriture : on garde le PREMIER avant et la DERNIÈRE garde.
   */
  modification(table: Table, id: string, avant: Record<string, unknown>, apres: Record<string, unknown>, depuis?: string): this {
    const key = `${table}:${id}`;
    const ecrit = { ...this.ecrits.get(key), ...apres };
    this.ecrits.set(key, ecrit);
    const prev = this.find(table, id);
    if (prev?.op === "supprimer") {
      // Ajoutée PUIS modifiée dans la même écriture : l'inverse reste la suppression, garde mise à jour.
      if (prev.intacte) prev.posees = [...new Set([...(prev.posees ?? []), ...Object.keys(apres)])];
      if (depuis) {
        prev.depuis = depuis;
        delete prev.colonnes;
        delete prev.empreinte;
      } else if (prev.colonnes) {
        prev.colonnes = Object.keys(ecrit);
        prev.empreinte = empreinte(ecrit);
      }
      return this;
    }
    if (prev?.op === "restaurer") {
      for (const [k, v] of Object.entries(avant)) if (!(k in prev.valeurs)) prev.valeurs[k] = v;
      if (depuis) {
        prev.depuis = depuis;
        delete prev.empreinte;
      } else if (!prev.depuis) prev.empreinte = empreinte(ecrit, Object.keys(prev.valeurs));
      return this;
    }
    this.u.ops.push({
      op: "restaurer",
      table,
      id,
      valeurs: { ...avant },
      ...(depuis ? { depuis } : { empreinte: empreinte(ecrit, Object.keys(avant)) }),
    });
    return this;
  }

  /**
   * Fin d'une écriture en plusieurs temps (Réseau : déclencheurs, lien principal promu…) : la garde
   * des lignes datées de ces tables devient leur `updated_at` FINAL. Illisible : garde impossible à
   * satisfaire (l'annulation dira « a bougé », jamais un effacement à l'aveugle).
   */
  async relire(sb: SupabaseClient, tables: readonly Table[]): Promise<this> {
    for (const op of this.u.ops) {
      if ((op.op !== "supprimer" && op.op !== "restaurer") || !tables.includes(op.table)) continue;
      op.depuis = (await depuisDe(sb, op.table, op.id)) ?? "1970-01-01T00:00:00Z";
      delete op.empreinte;
      if (op.op === "supprimer") delete op.colonnes;
    }
    return this;
  }

  /** La ligne vient d'être RETIRÉE : `ligne` = de quoi la remettre à l'identique (même id). */
  retrait(table: Table, ligne: Record<string, unknown>): this {
    // Le compte est reposé par la base à la recréation : jamais d'identifiant de compte dans le journal.
    const { user_id: _u, ...rest } = ligne;
    this.u.ops.push({ op: "recreer", table, ligne: rest });
    return this;
  }

  /** Un travail de préparation vient d'être mis en file (`apply_job`). */
  travail(id: string): this {
    this.u.ops.push({ op: "annuler_travail", id });
    return this;
  }

  /** Un effet Courrier vient d'être posé par `mail_apply` / `mail_found_add`. */
  courrier(id: string, depuis?: string, ecarte = false): this {
    this.u.ops.push({ op: "annuler_courrier", id, ...(depuis && { depuis }), ...(ecarte && { ecarte: true }) });
    return this;
  }
}

// ------------------------------------------------------------ enregistrement

function missingTable(error: { code?: string; message?: string }): boolean {
  return error.code === "PGRST205" || error.code === "42P01" || /schema cache|does not exist/i.test(error.message ?? "");
}

/**
 * Enregistre le journal APRÈS l'écriture et rend le jeton. Ne fait jamais échouer l'écriture (déjà
 * faite) : base sans la 201, ou panne → `null` (l'outil dit que l'annulation est indisponible).
 */
export async function enregistrer(ctx: Ctx, outil: string, journal: Journal): Promise<AnnulationRef> {
  const unites = journal.unites();
  if (unites.length === 0) return null;
  // Un journal que `annuler` ne saurait pas relire n'est jamais enregistré (un jeton inutilisable serait pire qu'aucun).
  const lisible = z.array(UNITE).min(1).max(ANNULATION_MAX_UNITES).safeParse(unites);
  if (!lisible.success) {
    ctx.log.warn("annulation non enregistrée", { outil, invalide: lisible.error.issues[0]?.path.join(".") ?? "" });
    return null;
  }
  const id = randomUUID();
  const { data, error } = await ctx.db
    .from("mcp_undo")
    .insert({ id, tool: outil, units: unites.slice(0, ANNULATION_MAX_UNITES) })
    .select("id,expires_at")
    .single();
  if (error || !data) {
    ctx.log.warn("annulation non enregistrée", { outil, absente: error ? missingTable(error) : false, code: error?.code ?? "" });
    return null;
  }
  // Ménage du compte : ses jetons échus (RLS : les siens seulement). Jamais bloquant.
  await ctx.db
    .from("mcp_undo")
    .delete()
    .lt("expires_at", ctx.clock.now().toISOString())
    .then(
      () => undefined,
      () => undefined,
    );
  ctx.log.info("annulation enregistrée", { outil, unites: unites.length });
  const row = data as { id: string; expires_at: string };
  return { jeton: row.id, expire_le: row.expires_at };
}

/** Une phrase pour le texte rendu par un outil : de quoi annuler (le jeton est dans la sortie structurée). */
export function annulationTexte(a: AnnulationRef): string {
  return a ? ` · annulable 7 jours : \`annuler\` jeton ${a.jeton}` : "";
}

// ------------------------------------------------------------ lecture d'un jeton

export interface UndoRow {
  id: string;
  tool: string;
  units: Unite[];
  created_at: string;
  expires_at: string;
  undone_at: string | null;
  outcome: unknown;
}

const UNITES = z.array(UNITE).min(1).max(ANNULATION_MAX_UNITES);

/** Le jeton du compte (RLS) — null s'il n'existe pas pour lui. Un journal illisible est refusé. */
export async function lireJeton(sb: SupabaseClient, jeton: string): Promise<UndoRow | null> {
  const { data, error } = await sb
    .from("mcp_undo")
    .select("id,tool,units,created_at,expires_at,undone_at,outcome")
    .eq("id", jeton)
    .maybeSingle();
  if (error) {
    if (missingTable(error)) return null;
    throw fromDbError(error);
  }
  if (!data) return null;
  const row = data as Record<string, unknown>;
  const units = UNITES.safeParse(row.units);
  if (!units.success) return null;
  return {
    id: String(row.id),
    tool: String(row.tool),
    units: units.data,
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    undone_at: (row.undone_at as string | null) ?? null,
    outcome: row.outcome ?? null,
  };
}

/** Bucket des captures d'entretien (142) — la seule image qu'une annulation retire. */
const CAPTURES = "interview-files";

/** Lecture d'une table enfant (garde « sans enfants ») : jamais une écriture. */
function childFrom(sb: SupabaseClient, table: string) {
  return table.startsWith("reseau.") ? sb.schema("reseau").from(table.slice("reseau.".length)) : sb.from(table);
}

/**
 * `updated_at` d'une ligne qu'on vient d'écrire (garde `depuis` d'une création : toute retouche
 * ultérieure, même d'une colonne qu'on n'a pas écrite, bloque l'annulation). Illisible : `undefined`.
 */
export async function depuisDe(sb: SupabaseClient, table: Table, id: string): Promise<string | undefined> {
  const { data, error } = await tableFrom(sb, table).select("updated_at").eq("id", id).maybeSingle();
  if (error || !data) return undefined;
  const v = (data as { updated_at?: unknown }).updated_at;
  return typeof v === "string" && v ? v : undefined;
}

/** Ce qu'un entretien porte (rattaché par la personne ensuite : son annulation ne l'emporte jamais). */
export const ENFANTS_ENTRETIEN: [string, string][] = [
  ["interview_exercise", "interview_id"],
  ["interview_resource", "interview_id"],
  ["interview_file", "interview_id"],
];

/** Ce qui pend à un contact du Réseau (cascade, ou carnet détaché) : rattaché depuis → jamais emporté. */
export const ENFANTS_CONTACT: [string, string][] = [
  ["reseau.person_organization", "person_id"],
  ["reseau.fact", "person_id"],
  ["reseau.interaction", "person_id"],
  ["reseau.person_link", "person_a"],
  ["reseau.person_link", "person_b"],
  ["reseau.reminder", "person_id"],
  ["reseau.person_group_member", "person_id"],
  ["reseau.carnet_entry", "person_id"],
];

/** Ce qui pend à une organisation du Réseau (ses alias, posés par la base, partent avec elle). */
export const ENFANTS_ORGANISATION: [string, string][] = [
  ["reseau.person_organization", "org_id"],
  ["reseau.self_tie", "organization_id"],
];

/** Les tables du Réseau dont la garde est l'`updated_at` final (`relire`). */
export const RESEAU_DATEES: readonly Table[] = ["reseau.person", "reseau.person_organization"];

/** Ce qu'un exercice porte (réponses, captures, essais, révisions, compétences, variantes). */
export const ENFANTS_EXERCICE: [string, string][] = [
  ["interview_answer", "exercise_id"],
  ["interview_resource", "exercise_id"],
  ["interview_file", "exercise_id"],
  ["interview_attempt", "exercise_id"],
  ["interview_review", "exercise_id"],
  ["interview_tag", "exercise_id"],
  ["practice_variant", "source_exercise_id"],
];

/** Le client d'une table de la liste (Réseau : schéma `reseau`). */
export function tableFrom(sb: SupabaseClient, table: Table) {
  return table.startsWith("reseau.") ? sb.schema("reseau").from(table.slice("reseau.".length)) : sb.from(table);
}

// ------------------------------------------------------------ « carte intacte »

/**
 * Une candidature que rien n'a touchée depuis sa création — même règle que l'Annuler du Courrier
 * (176, `mail_found_undo`), étendue à la carte elle-même : encore dans Repéré, jamais envoyée, sans
 * dossier ni note ni capture, au plus sa ligne de création dans la timeline, et rien de rattaché
 * ailleurs dans Kairo (étape de timeline, entretien, préparation, ancien copilote, formulaire officiel,
 * dossier demandé, échéance, e-mail). `propres` = lignes de timeline écrites par l'écriture qu'on
 * annule (elles partent avec la carte). Rend la raison du refus, ou null si la carte est intacte.
 */
export async function carteTouchee(
  sb: SupabaseClient,
  applicationId: string,
  propres: ReadonlySet<string> = new Set(),
  /**
   * Ce que l'écriture annulée a elle-même posé sur la carte qu'elle a créée (phase 9) : les colonnes
   * qu'elle a changées (gardées par son `restaurer`, vérifié à part) et ses lignes rattachées (étape de
   * timeline, échéance) — ce n'est pas « touchée depuis ». Sans cela, `marquer_candidate` ou un lot
   * qui crée la carte directement en Candidaté ne s'annulait jamais (« n'est plus dans Repéré »).
   */
  siennes: { colonnes?: ReadonlySet<string>; lignes?: ReadonlyMap<string, ReadonlySet<string>> } = {},
): Promise<string | null> {
  const { data, error } = await sb
    .from("application")
    .select("id,status,applied_at,submitted_at,approved_at,apply_status,notes,dossier,captures")
    .eq("id", applicationId)
    .maybeSingle();
  if (error) throw fromDbError(error);
  const a = data as Record<string, unknown> | null;
  if (!a) return "elle n'est plus dans ton Pipeline";
  const sienne = (col: string) => siennes.colonnes?.has(col) === true;
  if (a.status !== "saved" && !sienne("status")) return "elle n'est plus dans Repéré";
  if ((a.applied_at && !sienne("applied_at")) || (a.submitted_at && !sienne("submitted_at")) || (a.approved_at && !sienne("approved_at")))
    return "elle a été marquée envoyée";
  if (a.apply_status) return "un dossier de candidature a été demandé ou préparé";
  if (typeof a.notes === "string" && a.notes.trim()) return "elle porte une note";
  if (a.dossier !== null && a.dossier !== undefined) return "elle a un dossier";
  if (Array.isArray(a.captures) && a.captures.length > 0) return "elle a des captures";

  const acts = await sb.from("activity").select("id,type").eq("application_id", applicationId);
  if (acts.error) throw fromDbError(acts.error);
  const autres = ((acts.data ?? []) as { id: string; type: string }[]).filter((r) => !propres.has(r.id));
  if (autres.some((r) => r.type !== "status_change")) return "sa timeline porte une note ou un échange";
  if (autres.length > (propres.size > 0 ? 0 : 1)) return "elle a déjà changé d'étape";

  const rattaches: [string, string, string][] = [
    ["application_event", "application_id", "une étape de timeline y est rattachée"],
    ["interview", "application_id", "un entretien y est rattaché"],
    ["cv_interview", "application_id", "une préparation d'entretien y est rattachée"],
    // Copilote retiré le 02/12/2026 : la table reste jusqu'à la migration 234 (puis absente, donc sautée).
    ["copilot_run", "application_id", "le copilote a travaillé dessus"],
    ["application_official_form", "application_id", "un formulaire officiel y est rattaché"],
    ["apply_job", "application_id", "une préparation de dossier a été demandée"],
    ["echeance", "application_id", "une échéance y est rattachée"],
    ["mail_message", "application_id", "un e-mail y est rattaché (Courrier)"],
    ["mail_message", "created_application", "elle vient du Courrier : annule-la depuis Courrier"],
  ];
  for (const [table, col, raison] of rattaches) {
    const own = siennes.lignes?.get(table);
    const r = await sb
      .from(table)
      .select("id")
      .eq(col, applicationId)
      .limit(own ? 50 : 1);
    if (r.error) {
      if (missingTable(r.error)) continue; // table absente de cette base : rien n'y est rattaché
      throw fromDbError(r.error);
    }
    if (((r.data ?? []) as { id: string }[]).some((x) => !own?.has(x.id))) return raison;
  }
  return null;
}

// ------------------------------------------------------------ exécution

export type Issue = "annulee" | "deja_defaite" | "a_bouge" | "erreur";

export interface Bilan {
  objet: string;
  etat: string | null;
  retour: string | null;
  issue: Issue;
  raison: string | null;
}

type Verdict = { kind: "faire" } | { kind: "fait" } | { kind: "garder"; raison: string } | { kind: "bouge"; raison: string };

const MOVED = "elle a été modifiée depuis";

async function lireLigne(sb: SupabaseClient, table: Table, id: string, cols: string[]): Promise<Record<string, unknown> | null> {
  const list = [...new Set(["id", ...cols])].join(",");
  const { data, error } = await tableFrom(sb, table).select(list).eq("id", id).maybeSingle();
  if (error) throw fromDbError(error);
  return (data as Record<string, unknown> | null) ?? null;
}

function sameValues(row: Record<string, unknown>, valeurs: Record<string, unknown>): boolean {
  return Object.entries(valeurs).every(([k, v]) => JSON.stringify(canon(row[k])) === JSON.stringify(canon(v)));
}

/** Une offre privée du compte que plus rien ne référence (sinon elle reste : la supprimer emporterait le reste). */
async function offreReferencee(sb: SupabaseClient, id: string, partantes: ReadonlySet<string>): Promise<string | null> {
  const apps = await sb.from("application").select("id").eq("opportunity_id", id);
  if (apps.error) throw fromDbError(apps.error);
  if (((apps.data ?? []) as { id: string }[]).some((a) => !partantes.has(a.id))) return "l'offre a une autre candidature";
  for (const table of ["cv_adaptation", "research_page"]) {
    const r = await sb.from(table).select("id").eq("opportunity_id", id).limit(1);
    if (r.error) {
      if (missingTable(r.error)) continue;
      throw fromDbError(r.error);
    }
    if (((r.data ?? []) as unknown[]).length > 0) return "l'offre sert ailleurs dans Kairo (CV adapté, recherche)";
  }
  return null;
}

async function verifierOp(sb: SupabaseClient, op: Op, unite: Unite): Promise<Verdict> {
  const partantes = new Set(
    unite.ops.filter((o): o is Extract<Op, { op: "supprimer" }> => o.op === "supprimer" && o.table === "application").map((o) => o.id),
  );
  const propres = new Set(
    unite.ops.filter((o): o is Extract<Op, { op: "supprimer" }> => o.op === "supprimer" && o.table === "activity").map((o) => o.id),
  );
  switch (op.op) {
    case "supprimer": {
      const row = await lireLigne(sb, op.table, op.id, [...(op.depuis ? ["updated_at"] : []), ...(op.colonnes ?? [])]);
      if (!row) return { kind: "fait" };
      if (op.depuis && !memeInstant(row.updated_at, op.depuis)) return { kind: "bouge", raison: MOVED };
      if (op.empreinte && op.colonnes && empreinte(row, op.colonnes) !== op.empreinte) return { kind: "bouge", raison: MOVED };
      if (op.intacte) {
        // Ce que CETTE unité a posé sur la carte (ses `restaurer` gardent, eux, « rien depuis »).
        const colonnes = new Set([
          ...(op.posees ?? []),
          ...unite.ops.flatMap((o) => (o.op === "restaurer" && o.table === "application" && o.id === op.id ? Object.keys(o.valeurs) : [])),
        ]);
        const lignes = new Map<string, Set<string>>();
        for (const o of unite.ops) {
          if (o.op !== "supprimer" || o.table === "application") continue;
          lignes.set(o.table, (lignes.get(o.table) ?? new Set()).add(o.id));
        }
        const raison = await carteTouchee(sb, op.id, propres, { colonnes, lignes });
        if (raison) return { kind: "bouge", raison };
      }
      if (op.table === "opportunity") {
        const raison = await offreReferencee(sb, op.id, partantes);
        if (raison) return { kind: "garder", raison };
      }
      for (const [child, col] of op.sans_enfants ?? []) {
        const own = new Set(unite.ops.flatMap((o) => (o.op === "supprimer" && o.table === child ? [o.id] : [])));
        const r = await childFrom(sb, child).select("id").eq(col, op.id).limit(50);
        if (r.error) {
          if (missingTable(r.error)) continue;
          throw fromDbError(r.error);
        }
        if (((r.data ?? []) as { id: string }[]).some((c) => !own.has(c.id))) {
          return { kind: "bouge", raison: "des éléments y ont été ajoutés depuis" };
        }
      }
      return { kind: "faire" };
    }
    case "restaurer": {
      const row = await lireLigne(sb, op.table, op.id, [...Object.keys(op.valeurs), ...(op.depuis ? ["updated_at"] : [])]);
      if (!row) return { kind: "bouge", raison: "elle n'existe plus" };
      if (sameValues(row, op.valeurs)) return { kind: "fait" };
      if (op.depuis && !memeInstant(row.updated_at, op.depuis)) return { kind: "bouge", raison: MOVED };
      if (op.empreinte && empreinte(row, Object.keys(op.valeurs)) !== op.empreinte) return { kind: "bouge", raison: MOVED };
      return { kind: "faire" };
    }
    case "recreer": {
      const id = String(op.ligne.id ?? "");
      if (await lireLigne(sb, op.table, id, [])) return { kind: "fait" };
      if (op.table === "application") {
        const again = await sb.from("application").select("id").eq("opportunity_id", String(op.ligne.opportunity_id)).limit(1);
        if (again.error) throw fromDbError(again.error);
        if (((again.data ?? []) as unknown[]).length > 0) return { kind: "bouge", raison: "elle est déjà de retour dans ton Pipeline" };
      }
      return { kind: "faire" };
    }
    case "annuler_travail": {
      const { data, error } = await sb.from("apply_job").select("id,status").eq("id", op.id).maybeSingle();
      if (error) throw fromDbError(error);
      const status = (data as { status?: string } | null)?.status;
      if (status === "cancelled") return { kind: "fait" };
      if (status === "queued") return { kind: "faire" };
      return { kind: "bouge", raison: status ? "la préparation a déjà commencé" : "la préparation n'existe plus" };
    }
    case "annuler_courrier": {
      const { data, error } = await sb.from("mail_message").select("id,fate,updated_at").eq("id", op.id).maybeSingle();
      if (error) throw fromDbError(error);
      const row = data as { fate?: string; updated_at?: string } | null;
      if (!row || row.fate === (op.ecarte ? "pending" : "undone")) return { kind: "fait" };
      if (row.fate !== (op.ecarte ? "dismissed" : "applied") || (op.depuis && !memeInstant(row.updated_at, op.depuis)))
        return { kind: "bouge", raison: MOVED };
      return { kind: "faire" };
    }
  }
}

/** Vérifie une unité SANS RIEN ÉCRIRE : ce que ferait l'annulation. */
export async function verifierUnite(
  sb: SupabaseClient,
  u: Unite,
): Promise<{ issue: "pret" | "deja_defaite" | "a_bouge"; raison: string | null; garder: string[] }> {
  let todo = 0;
  const garder: string[] = [];
  for (const op of u.ops) {
    const v = await verifierOp(sb, op, u);
    if (v.kind === "bouge") return { issue: "a_bouge", raison: v.raison, garder };
    if (v.kind === "garder") garder.push(v.raison);
    if (v.kind === "faire") todo++;
  }
  return todo === 0 ? { issue: "deja_defaite", raison: null, garder } : { issue: "pret", raison: null, garder };
}

function stripOwner(ligne: Record<string, unknown>): Record<string, unknown> {
  const { user_id: _u, ...rest } = ligne;
  return rest;
}

async function appliquerOp(sb: SupabaseClient, op: Op, u: Unite): Promise<void> {
  const v = await verifierOp(sb, op, u);
  if (v.kind === "fait" || v.kind === "garder") return;
  if (v.kind === "bouge") throw new KairoError("conflit", v.raison);
  switch (op.op) {
    case "supprimer": {
      if (op.fichier) {
        // L'image d'abord (politique du bucket : celles du compte) ; déjà absente = rien à faire.
        const rm = await sb.storage.from(CAPTURES).remove([op.fichier]);
        if (rm.error && !/not.?found/i.test(rm.error.message))
          throw new KairoError("indisponible", "L'image n'a pas pu être retirée : réessaie.");
      }
      let q = tableFrom(sb, op.table).delete().eq("id", op.id);
      if (op.depuis) q = q.eq("updated_at", op.depuis);
      const { data, error } = await q.select("id");
      if (error) throw writeError(error);
      if (((data ?? []) as unknown[]).length === 0) throw new KairoError("conflit", MOVED);
      return;
    }
    case "restaurer": {
      let q = tableFrom(sb, op.table).update(op.valeurs).eq("id", op.id);
      if (op.depuis) q = q.eq("updated_at", op.depuis);
      const { data, error } = await q.select("id");
      if (error) throw writeError(error);
      if (((data ?? []) as unknown[]).length === 0) throw new KairoError("conflit", MOVED);
      return;
    }
    case "recreer": {
      const { error } = await tableFrom(sb, op.table).insert(stripOwner(op.ligne));
      if (error && error.code !== "23505") throw writeError(error);
      return;
    }
    case "annuler_travail": {
      const { data, error } = await sb.rpc("apply_job_cancel", { p_job: op.id });
      if (error) throw writeError(error);
      if (data !== true) throw new KairoError("conflit", "la préparation a déjà commencé");
      return;
    }
    case "annuler_courrier": {
      const { error } = await sb.rpc(op.ecarte ? "mail_reopen" : "mail_found_undo", { p_id: op.id });
      if (error) throw writeError(error);
      return;
    }
  }
}

/**
 * Rejoue une unité : gardes relues juste avant, puis les inverses en ORDRE INVERSE de l'écriture
 * (la timeline avant la carte, la carte avant l'offre). Une course perdue entre la vérification et
 * l'écriture (millisecondes) rend `erreur` avec sa raison.
 */
export async function annulerUnite(sb: SupabaseClient, u: Unite): Promise<Bilan> {
  const base = { objet: u.objet, etat: u.etat, retour: u.retour };
  const check = await verifierUnite(sb, u);
  if (check.issue === "a_bouge") return { ...base, issue: "a_bouge", raison: check.raison };
  if (check.issue === "deja_defaite") return { ...base, issue: "deja_defaite", raison: null };
  try {
    for (const op of [...u.ops].reverse()) await appliquerOp(sb, op, u);
  } catch (err) {
    const k = err instanceof KairoError ? err : null;
    if (k?.code === "acces_inactif") throw k;
    return { ...base, issue: "erreur", raison: k?.code === "conflit" ? k.message : "Kairo n'a pas pu tout remettre : réessaie." };
  }
  return { ...base, issue: "annulee", raison: check.garder.length > 0 ? `gardée : ${check.garder.join(", ")}` : null };
}

/** Clôt le jeton (une fois) : l'issue de chaque unité, sans aucun contenu. */
export async function clore(sb: SupabaseClient, jeton: string, bilans: Bilan[], now: string): Promise<void> {
  const outcome = { issues: bilans.map((b) => b.issue) };
  const { error } = await sb.from("mcp_undo").update({ undone_at: now, outcome }).eq("id", jeton).is("undone_at", null);
  if (error && error.code !== "P0001") throw writeError(error);
}
