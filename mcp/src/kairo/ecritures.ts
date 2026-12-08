/**
 * Écritures du serveur MCP (module B) — au nom du compte (client à son jeton, RLS + paywall), en
 * reprenant À L'IDENTIQUE ce que fait l'app (`app/src/lib/store.tsx`, `data.ts`,
 * `apply-cloud-actions.ts`) :
 *
 * - « Suivre » / « Ignorer » une offre = RPC `application_save` (032) avec une ligne neuve complète,
 *   SEULEMENT quand le compte n'a pas encore de candidature pour l'offre (la RPC rend alors la
 *   candidature canonique sans la toucher si une autre session l'a créée entre-temps) ;
 * - changer d'étape = UPDATE ÉTROIT (`status`, `applied_at`, `last_contact_at`) conditionné par
 *   `updated_at` (même garde que `changeDossier` de l'app) : on n'envoie jamais une ligne entière
 *   relue, donc jamais un dossier ni une note réécrits — rien de la personne n'est remplacé par du vide ;
 * - une note = une ligne `activity` de type `note` (ajout), jamais la colonne `notes` écrasée ;
 * - préparer le dossier = `apply_job` `plan` (cloud, comptes publics) ou `llm_job_enqueue('apply_plan')`
 *   (propriétaire, son Mac) — comme `queueApply`. Jamais d'envoi : `send` n'est jamais demandé.
 *
 * Idempotence côté base : un `requestState` MRTR peut être rejoué (core/request-state.ts) ; chaque
 * ligne ajoutée porte un id STABLE dérivé de la demande (`stableUuid`), donc un rejeu bute sur la clé
 * primaire (23505) au lieu d'écrire deux fois. Les messages d'erreur bruts restent au journal.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fromDbError, KairoError, NO_ACCESS_MESSAGE } from "../core/errors.js";
import { OPPORTUNITY_VIEW } from "./columns.js";

type DbError = { message: string; code?: string };

/** Erreur PostgREST d'une écriture → `KairoError` (paywall, concurrence, refus métier lisibles). */
export function writeError(error: DbError): KairoError {
  const code = error.code ?? "";
  const msg = error.message ?? "";
  // `kairo_paywall_guard` (140) et la politique RESTRICTIVE `paywall` : 42501.
  if (code === "42501" && /abonnement/i.test(msg)) {
    return new KairoError("acces_inactif", NO_ACCESS_MESSAGE, { logDetail: `${code} ${msg}` });
  }
  if (code === "40001" || code === "23505") {
    return new KairoError("conflit", "Cette candidature vient d'être modifiée ailleurs : relis-la puis réessaie.", {
      logDetail: `${code} ${msg}`,
    });
  }
  // Refus métier écrits pour la personne par un déclencheur (`apply_job_guard`, 051) : en clair.
  if (code === "P0001" && msg.length > 0 && msg.length <= 200) {
    return new KairoError("entree_invalide", msg, { logDetail: `${code} ${msg}` });
  }
  return fromDbError(error);
}

/** UUID déterministe (format v8, RFC 9562) tiré des parties : la clé d'idempotence d'une écriture. */
export function stableUuid(...parts: string[]): string {
  const h = createHash("sha256").update(parts.join("\u001f")).digest();
  h[6] = (h[6] & 0x0f) | 0x80; // version 8
  h[8] = (h[8] & 0x3f) | 0x80; // variante RFC
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * Paywall (docs/BILLING.md § Paywall) vérifié AVANT de demander quoi que ce soit : sans accès, la
 * politique RESTRICTIVE ferait échouer l'écriture (ou, pour un UPDATE, ne toucherait rien en
 * silence) — on le dit tout de suite. Fonction absente (base sans la 140) = pas de paywall.
 */
export async function assertWriteAccess(sb: SupabaseClient): Promise<void> {
  const { data, error } = await sb.rpc("kairo_has_access");
  if (error) {
    if (error.code === "PGRST202") return;
    throw writeError(error);
  }
  if (data === false) {
    throw new KairoError("acces_inactif", NO_ACCESS_MESSAGE);
  }
}

/** Le propriétaire, tel que le dit la base (`kairo_is_owner()`, docs/TENANCY.md § 6) — jamais une adresse. */
export async function isOwner(sb: SupabaseClient): Promise<boolean> {
  const { data, error } = await sb.rpc("kairo_is_owner");
  if (error) throw writeError(error);
  return data === true;
}

// ---------------------------------------------------------------- lectures étroites

export const WRITABLE_STATUSES = ["saved", "applied", "followed_up", "replied", "interview", "offer", "rejected", "ghosted"] as const;
export type WritableStatus = (typeof WRITABLE_STATUSES)[number];

/** Colonnes d'une candidature lues avant d'écrire — jamais `dossier`, `notes` ni `captures`. */
const CANDIDATURE_COLUMNS = "id,opportunity_id,status,applied_at,last_contact_at,apply_status,apply_error,updated_at";
const OFFER_BRIEF = "id,title,company,score,expired_at";

export interface OfferBrief {
  id: string;
  title: string;
  company: string;
  score: number | null;
  expired_at: string | null;
}

export interface CandidatureRow {
  id: string;
  opportunity_id: string;
  status: string;
  applied_at: string | null;
  last_contact_at: string | null;
  apply_status: string | null;
  apply_error?: string | null;
  updated_at: string;
  opportunity: OfferBrief | null;
}

const CANDIDATURE_SELECT = `${CANDIDATURE_COLUMNS}, opportunity:${OPPORTUNITY_VIEW}!opportunity_id(${OFFER_BRIEF})`;

/** Une candidature du compte (RLS), avec le résumé de son offre — null si absente ou hors du compte. */
export async function candidatureById(sb: SupabaseClient, id: string): Promise<CandidatureRow | null> {
  const { data, error } = await sb.from("application").select(CANDIDATURE_SELECT).eq("id", id).maybeSingle();
  if (error) throw fromDbError(error);
  return (data as unknown as CandidatureRow | null) ?? null;
}

/** La candidature du compte pour une offre (une seule par offre et par compte, 028). */
export async function candidatureForOffer(sb: SupabaseClient, opportunityId: string): Promise<CandidatureRow | null> {
  const { data, error } = await sb.from("application").select(CANDIDATURE_SELECT).eq("opportunity_id", opportunityId).maybeSingle();
  if (error) throw fromDbError(error);
  return (data as unknown as CandidatureRow | null) ?? null;
}

/** Résumé d'une offre visible par le compte (`my_opportunity`) — null si absente ou hors de sa lecture. */
export async function offerBrief(sb: SupabaseClient, id: string): Promise<OfferBrief | null> {
  const { data, error } = await sb.from(OPPORTUNITY_VIEW).select(OFFER_BRIEF).eq("id", id).maybeSingle();
  if (error) throw fromDbError(error);
  return (data as unknown as OfferBrief | null) ?? null;
}

// ---------------------------------------------------------------- candidatures

/**
 * Crée la candidature d'une offre (`saved` = Wishlist, `ignored` = mise de côté) par
 * `application_save`, exactement la ligne de `follow` / `ignore` (store.tsx) : rien d'autre que
 * l'offre et le statut. Rend la candidature canonique (celle d'une autre session si elle a gagné).
 */
export async function createCandidature(
  sb: SupabaseClient,
  input: { id: string; opportunityId: string; status: "saved" | "ignored" },
): Promise<{ id: string; status: string; created: boolean; updated_at: string }> {
  const row = {
    id: input.id,
    opportunity_id: input.opportunityId,
    status: input.status,
    applied_at: null,
    last_contact_at: null,
    next_action: null,
    next_action_date: null,
    notes: null,
    apply_status: null,
    dossier: null,
    dossier_previous: null,
    dossier_hash: null,
    approved_at: null,
    submitted_at: null,
    apply_error: null,
    captures: [],
    current_step: null,
    next_due_at: null,
  };
  const { data, error } = await sb.rpc("application_save", { p_row: row, p_expected_updated_at: null }).select("id,status,updated_at");
  if (error) throw writeError(error);
  const saved = (Array.isArray(data) ? data[0] : data) as { id: string; status: string; updated_at: string } | null;
  if (!saved) throw new KairoError("indisponible", "La candidature enregistrée n'a pas pu être relue : réessaie.");
  return { id: saved.id, status: saved.status, created: saved.id === input.id, updated_at: saved.updated_at };
}

/**
 * Change l'étape d'une candidature comme `setStatus` + `withStatus` de l'app : `applied_at` posé à
 * la première candidature, `last_contact_at` = aujourd'hui. UPDATE conditionné par `updated_at`
 * (0 ligne = quelqu'un l'a modifiée entre-temps → `conflit`, rien d'écrit).
 */
export async function updateStatus(
  sb: SupabaseClient,
  app: Pick<CandidatureRow, "id" | "applied_at" | "updated_at">,
  status: WritableStatus,
  today: string,
): Promise<{ updated_at: string; patch: Record<string, string> }> {
  const patch: Record<string, string> = {
    status,
    last_contact_at: today,
    ...(status === "applied" && { applied_at: today }),
  };
  const { data, error } = await sb.from("application").update(patch).eq("id", app.id).eq("updated_at", app.updated_at).select("updated_at");
  if (error) throw writeError(error);
  const [row] = (data ?? []) as { updated_at: string }[];
  if (!row) throw new KairoError("conflit", "Cette candidature vient d'être modifiée ailleurs : relis-la puis réessaie.");
  return { updated_at: row.updated_at, patch };
}

/** Les valeurs d'avant des colonnes qu'a écrites `updateStatus` (de quoi l'annuler). */
export function statusBefore(
  app: Pick<CandidatureRow, "status" | "applied_at" | "last_contact_at">,
  patch: Record<string, string>,
): Record<string, unknown> {
  const before: Record<string, unknown> = { status: app.status, applied_at: app.applied_at, last_contact_at: app.last_contact_at };
  return Object.fromEntries(Object.keys(patch).map((k) => [k, before[k] ?? null]));
}

/**
 * Ajoute une ligne à la timeline (`activity`, types de 001 : status_change, note…). `id` stable :
 * déjà là (rejeu) → `false`, rien d'écrit deux fois.
 */
export async function addActivity(
  sb: SupabaseClient,
  a: { id: string; applicationId: string; type: "status_change" | "note"; content: string },
): Promise<boolean> {
  const { error } = await sb.from("activity").insert({ id: a.id, application_id: a.applicationId, type: a.type, content: a.content });
  if (!error) return true;
  if (error.code === "23505") return false;
  throw writeError(error);
}

// ---------------------------------------------------------------- préparation du dossier

export type JobTable = "apply_job" | "llm_job";

export interface JobRow {
  id: string;
  status: string;
  message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

const APPLY_JOB_COLUMNS = "id,application_id,kind,status,message,result,created_at,started_at,finished_at";
const LLM_JOB_COLUMNS = "id,kind,status,last_error,created_at,started_at,finished_at";

/**
 * Demande la préparation du dossier d'une candidature, comme `queueApply` (store.tsx) :
 * `apply_status = 'queued'` sur la candidature, puis le travail. Propriétaire → `llm_job` `apply_plan`
 * (son Mac, abonnement Claude) ; autre compte → `apply_job` `plan` (exécuteur du cloud, plafond et
 * quota mensuel vérifiés par la base et le worker). Déjà un travail ouvert → on rend celui-là
 * (un seul ouvert par candidature : index `apply_job_one_active`, idempotence côté base).
 */
export async function requestPlan(
  sb: SupabaseClient,
  app: Pick<CandidatureRow, "id" | "opportunity_id">,
  owner: boolean,
): Promise<{ table: JobTable; job: JobRow; created: boolean }> {
  const queued = await sb.from("application").update({ apply_status: "queued", apply_error: null }).eq("id", app.id).select("id");
  if (queued.error) throw writeError(queued.error);
  if (((queued.data ?? []) as unknown[]).length === 0) throw new KairoError("introuvable", "Candidature introuvable pour ce compte.");
  if (owner) {
    const { data, error } = await sb.rpc("llm_job_enqueue", { p_kind: "apply_plan", p_payload: { opportunity: app.opportunity_id } });
    if (error) throw writeError(error);
    // `llm_job_enqueue` rend le job ouvert s'il y en a déjà un : « créé » ne se sait pas, on ne le prétend pas.
    return { table: "llm_job", job: llmJobRow(Array.isArray(data) ? data[0] : data), created: false };
  }
  const inserted = await sb.from("apply_job").insert({ application_id: app.id, kind: "plan" }).select(APPLY_JOB_COLUMNS).single();
  if (!inserted.error) return { table: "apply_job", job: inserted.data as unknown as JobRow, created: true };
  if (inserted.error.code !== "23505") throw writeError(inserted.error);
  const open = await sb
    .from("apply_job")
    .select(APPLY_JOB_COLUMNS)
    .eq("application_id", app.id)
    .in("status", ["queued", "running"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (open.error) throw fromDbError(open.error);
  if (!open.data) throw new KairoError("conflit", "Un travail vient de se terminer pour cette candidature : réessaie.");
  return { table: "apply_job", job: open.data as unknown as JobRow, created: false };
}

function llmJobRow(raw: unknown): JobRow {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (typeof r.id !== "string") throw new KairoError("indisponible", "La file de préparation n'a pas répondu : réessaie.");
  return {
    id: r.id,
    status: String(r.status ?? "queued"),
    // `last_error` peut porter un texte technique du worker : jamais renvoyé tel quel.
    message: null,
    created_at: String(r.created_at ?? ""),
    started_at: (r.started_at as string | null) ?? null,
    finished_at: (r.finished_at as string | null) ?? null,
  };
}

/** Un travail du compte (RLS : select des siens seulement) — null s'il n'est pas (ou plus) visible. */
export async function jobById(sb: SupabaseClient, table: JobTable, id: string): Promise<JobRow | null> {
  const { data, error } = await sb
    .from(table)
    .select(table === "apply_job" ? APPLY_JOB_COLUMNS : LLM_JOB_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (error) throw fromDbError(error);
  if (!data) return null;
  return table === "apply_job" ? (data as unknown as JobRow) : llmJobRow(data);
}

/**
 * Annule un travail pas encore pris (`apply_job_cancel`, 051 — seul moyen : aucun droit d'UPDATE).
 * Rend vrai s'il est annulé ; faux s'il a déjà démarré (annulation coopérative, spec Tasks).
 * `llm_job` ne s'annule pas côté compte (aucune RPC) : faux.
 */
export async function cancelJob(sb: SupabaseClient, table: JobTable, id: string): Promise<boolean> {
  if (table !== "apply_job") return false;
  const { data, error } = await sb.rpc("apply_job_cancel", { p_job: id });
  if (error) throw writeError(error);
  return data === true;
}

/** `apply_status` actuel d'une candidature (état du dossier, sans le dossier). */
export async function applyStatusOf(sb: SupabaseClient, applicationId: string): Promise<string | null> {
  const { data, error } = await sb.from("application").select("id,apply_status").eq("id", applicationId).maybeSingle();
  if (error) throw fromDbError(error);
  return ((data as { apply_status?: string | null } | null)?.apply_status ?? null) as string | null;
}
