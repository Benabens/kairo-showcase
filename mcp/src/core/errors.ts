/**
 * Erreurs typées du serveur MCP Kairo. Une capacité ne jette QUE `KairoError` (ou laisse filer
 * une exception inattendue, que le moteur range en `interne` sans jamais en montrer le texte brut).
 *
 * Deux familles côté protocole (ARCHITECTURE.md § Erreurs) :
 * - outil (`tools/call`) : toujours un résultat `isError: true` lisible par le modèle — jamais une
 *   erreur JSON-RPC, pour qu'il puisse se corriger (spec 2025-11-25, SEP-1303) ;
 * - ressource, prompt, complétion, méthode : une erreur JSON-RPC (`McpError`) avec un code stable.
 */
import { McpError } from "@modelcontextprotocol/sdk/types.js";

export const ERROR_CODES = [
  /** Argument refusé par le schéma ou par une règle métier (type d'offre inconnu…). */
  "entree_invalide",
  /** Objet absent, ou hors de la lecture RLS du compte (on ne distingue jamais les deux). */
  "introuvable",
  /** Session absente, expirée, ou jeton refusé. */
  "non_autorise",
  /**
   * Compte sans accès actif (paywall, docs/BILLING.md) — rien n'est appelé. Texte neutre, sans prix
   * ni abonnement (règles des annuaires, ChatGPT en tête : `NO_ACCESS_MESSAGE`).
   */
  "acces_inactif",
  /** Plafond de cadence atteint (quota MCP) : réessayer après `retryAfterMs`. */
  "quota_depasse",
  /** État concurrent (la candidature a bougé entre-temps…). */
  "conflit",
  /** Le client ne sait pas faire ce que l'outil exige (élicitation, tâches…). */
  "client_incompatible",
  /** Supabase / réseau en panne : réessayable. */
  "indisponible",
  /** La sortie d'une capacité ne respecte pas son `outputSchema` : bug du serveur, jamais envoyé tel quel. */
  "sortie_invalide",
  /** Tout le reste : bug. Le texte brut reste au journal, jamais dans la réponse. */
  "interne",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Refus d'un compte sans accès : ni prix, ni offre, ni abonnement, ni lien de paiement. */
export const NO_ACCESS_MESSAGE =
  "Ce compte n'a pas d'accès actif à Kairo : rien n'a été lu ni modifié. La personne peut voir l'état de son compte dans l'app Kairo (app.kairocareer.app), puis relancer la demande.";

export interface KairoErrorOptions {
  retryAfterMs?: number;
  /** Détail pour le journal seulement (jamais renvoyé au client, jamais de contenu ni d'e-mail). */
  logDetail?: string;
  cause?: unknown;
}

export class KairoError extends Error {
  readonly code: ErrorCode;
  readonly retryAfterMs?: number;
  readonly logDetail?: string;

  constructor(code: ErrorCode, message: string, opts: KairoErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "KairoError";
    this.code = code;
    this.retryAfterMs = opts.retryAfterMs;
    this.logDetail = opts.logDetail;
  }

  get retryable(): boolean {
    return this.code === "indisponible" || this.code === "quota_depasse" || this.code === "conflit";
  }
}

/** Toute exception → `KairoError` ; une exception inconnue devient `interne` sans fuite de texte. */
export function asKairoError(err: unknown): KairoError {
  if (err instanceof KairoError) return err;
  const detail = err instanceof Error ? err.message : String(err);
  return new KairoError("interne", "Erreur interne du serveur Kairo.", { logDetail: detail, cause: err });
}

/**
 * Codes JSON-RPC. `-32000…-32019` = plage libre des implémentations (spec 2026-07-28, politique
 * d'allocation) ; `-32020…-32099` = réservée à la spec (on n'y met que les codes qu'elle définit).
 */
export const JSONRPC = {
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  /** 2025-11-25 seulement : ressource introuvable (2026-07-28 : `INVALID_PARAMS`). */
  LEGACY_RESOURCE_NOT_FOUND: -32002,
  /** 2026-07-28 : `HeaderMismatchError`. */
  HEADER_MISMATCH: -32020,
  /** 2026-07-28 : `MissingRequiredClientCapabilityError`. */
  MISSING_CLIENT_CAPABILITY: -32021,
  /** 2026-07-28 : `UnsupportedProtocolVersionError`. */
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
  // --- Kairo (plage implémentation) ---
  KAIRO_UNAUTHORIZED: -32010,
  KAIRO_SUBSCRIPTION_REQUIRED: -32011,
  KAIRO_RATE_LIMITED: -32012,
  KAIRO_CONFLICT: -32013,
  KAIRO_UNAVAILABLE: -32014,
} as const;

/** `KairoError` → erreur JSON-RPC (ressources, prompts, complétions, méthodes d'extension). */
export function toMcpError(
  err: KairoError,
  era: "modern" | "legacy",
  what: "resource" | "other" = "other",
  extra?: Record<string, unknown>,
): McpError {
  const data = { ...extra, kairo: { code: err.code, ...(err.retryAfterMs !== undefined && { retryAfterMs: err.retryAfterMs }) } };
  switch (err.code) {
    case "entree_invalide":
      return new McpError(JSONRPC.INVALID_PARAMS, err.message, data);
    case "introuvable":
      return new McpError(
        what === "resource" && era === "legacy" ? JSONRPC.LEGACY_RESOURCE_NOT_FOUND : JSONRPC.INVALID_PARAMS,
        err.message,
        data,
      );
    case "non_autorise":
      return new McpError(JSONRPC.KAIRO_UNAUTHORIZED, err.message, data);
    case "acces_inactif":
      return new McpError(JSONRPC.KAIRO_SUBSCRIPTION_REQUIRED, err.message, data);
    case "quota_depasse":
      return new McpError(JSONRPC.KAIRO_RATE_LIMITED, err.message, data);
    case "conflit":
      return new McpError(JSONRPC.KAIRO_CONFLICT, err.message, data);
    case "client_incompatible":
      return new McpError(JSONRPC.MISSING_CLIENT_CAPABILITY, err.message, data);
    case "indisponible":
      return new McpError(JSONRPC.KAIRO_UNAVAILABLE, err.message, data);
    default:
      return new McpError(JSONRPC.INTERNAL, err.message, data);
  }
}

/**
 * Erreur PostgREST / Supabase → `KairoError`. Le message brut (qui peut nommer une table ou une
 * colonne) part au journal, jamais au client.
 */
export function fromDbError(error: { message: string; code?: string }): KairoError {
  const code = error.code ?? "";
  const msg = error.message ?? "";
  if (code === "PGRST301" || code === "PGRST303" || /jwt/i.test(msg)) {
    return new KairoError("non_autorise", "Session Kairo expirée ou refusée : reconnecte-toi.", { logDetail: `${code} ${msg}` });
  }
  if (code === "42501") {
    return new KairoError("non_autorise", "Accès refusé par Kairo pour ce compte.", { logDetail: `${code} ${msg}` });
  }
  return new KairoError("indisponible", "Kairo ne répond pas pour l'instant, réessaie dans un moment.", {
    logDetail: `${code} ${msg}`,
  });
}
