/**
 * Limites d'abus par compte — côté app de la migration 071 (`rate_limit_hit`).
 *
 * À appeler dans une route serveur APRÈS l'authentification et AVANT tout travail
 * coûteux. Les plafonds vivent en base (`rate_limit_rule`) : ici, seulement le nom de
 * l'action. Cadence, pas quota : le volume d'IA par plan reste l'affaire de `llm_quota`.
 *
 * Si la base ne répond pas (ou si la 071 n'est pas encore appliquée), la requête PASSE
 * et l'incident est journalisé : une panne du compteur ne doit pas fermer l'app, et un
 * visiteur ne peut pas provoquer cette panne.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { errorSummary, logEvent } from "./log";

/** Les actions connues de `rate_limit_rule` (migration 071). */
export type RateScope =
  | "capture"
  | "scan"
  | "billing_checkout"
  | "billing_portal"
  | "llm_enqueue"
  | "apply_job"
  | "profile_save"
  | "account_export"
  /** Demande de suivi d'une page carrière (migration 095). */
  | "source_request"
  /** Import d'un export dans le carnet du Réseau (migration 147). */
  | "carnet_import"
  /** Recherche de chemins vers une entreprise (migration 148). */
  | "chemins"
  /** « Connecter Gmail » : autorisation Google demandée (migration 177). */
  | "gmail_connect"
  /** Composer le PDF adapté à une offre (« Mon CV », migration 179). */
  | "cv_pdf"
  /** « Un souci, une idée ? » : message au support (migration 240). */
  | "support";

export interface RateDecision {
  allowed: boolean;
  /** Secondes avant la prochaine fenêtre ; 0 si l'appel est accepté. */
  retryAfter: number;
}

type RpcClient = Pick<SupabaseClient, "rpc">;

export async function rateLimit(sb: RpcClient, scope: RateScope): Promise<RateDecision> {
  try {
    const { data, error } = await sb.rpc("rate_limit_hit", { p_scope: scope });
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as
      | { allowed?: unknown; retry_after_seconds?: unknown }
      | null
      | undefined;
    if (!row || typeof row.allowed !== "boolean") throw new Error("réponse inattendue de rate_limit_hit");
    if (!row.allowed) logEvent("warn", "rate_limit.blocked", { scope });
    return { allowed: row.allowed, retryAfter: row.allowed ? 0 : Math.max(1, Number(row.retry_after_seconds) || 60) };
  } catch (err) {
    logEvent("error", "rate_limit.unavailable", { scope, error: errorSummary(err) });
    return { allowed: true, retryAfter: 0 };
  }
}

/** « 40 s », « 12 min », « 2 h » — pour dire quand réessayer. */
export function retryDelayLabel(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  return `${Math.ceil(seconds / 3600)} h`;
}

/** Réponse 429 commune : même forme `{ error }` que les autres refus des routes. */
export function tooManyRequests(retryAfter: number): Response {
  return Response.json(
    { error: `Trop de demandes d'affilée. Réessaie dans ${retryDelayLabel(retryAfter)}.` },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );
}
