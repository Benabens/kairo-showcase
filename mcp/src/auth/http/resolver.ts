/**
 * Compte d'une requête HTTP (ARCHITECTURE.md § 7.2.4-5) : jeton porteur vérifié → `AuthContext`
 * dont le client Supabase agit AU NOM du compte (clé anon + son jeton : PostgREST applique la RLS
 * de `sub` et la politique RESTRICTIVE `paywall`). Jamais de service_role sur ce service.
 * Le jeton est restreint (`role: kairo_mcp`, migration 187) : PostgREST ne le fait passer en
 * `authenticated` que si la requête porte la preuve du serveur (`x-kairo-mcp-proof`, S3).
 *
 * Paywall : la RLS rendrait des listes vides en silence à un compte sans abonnement (trompeur).
 * Le transport demande donc `hasAccess()` avant toute méthode autre que `server/discover` :
 * `rpc("kairo_has_access")` (migration 140), une fois par jeton, gardé jusqu'à son `exp`
 * (au plus 5 min : un abonnement repris ou perdu se voit vite). Faux → `acces_inactif`.
 */
import { createHash } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { fromDbError } from "../../core/errors.js";
import type { AuthContext, AuthResolver } from "../principal.js";
import { TokenError, type TokenVerifier, type VerifiedToken } from "./verify.js";

/** `AuthContext` d'une requête HTTP : + le jeton vérifié (sans sa valeur) et le paywall. */
export interface HttpAuthContext extends AuthContext {
  readonly token: VerifiedToken;
  /** Le compte a-t-il accès à Kairo (abonnement en cours ou propriétaire) ? Jette `indisponible` si la base ne répond pas. */
  hasAccess(): Promise<boolean>;
}

export function isHttpAuthContext(auth: AuthContext | null | undefined): auth is HttpAuthContext {
  return !!auth && typeof (auth as Partial<HttpAuthContext>).hasAccess === "function";
}

export interface HttpAuthOptions {
  verify: TokenVerifier;
  supabaseUrl: string;
  supabaseAnonKey: string;
  /**
   * Preuve du serveur MCP (`KAIRO_MCP_DB_PROOF`) : en-tête `x-kairo-mcp-proof` de chaque requête
   * PostgREST. La base (pre-request, migration 187) ne fait lire un jeton `kairo_mcp` sous la RLS
   * du compte qu'avec elle ; le client OAuth ne la connaît pas. Jamais journalisée.
   */
  dbProof?: string;
  /** Client du compte pour un jeton (tests : faux Supabase). Défaut : supabase-js, clé anon + jeton. */
  createDb?: (accessToken: string) => SupabaseClient;
  /** Horloge (ms epoch). */
  now?: () => number;
  /** Entrées max du cache du paywall. */
  accessCacheSize?: number;
}

const ACCESS_TTL_MAX_MS = 5 * 60_000;

/** `Authorization: Bearer <jeton>` (schéma insensible à la casse, RFC 6750 § 2.1). Jamais la query string. */
export function bearerToken(headers: Record<string, string | string[] | undefined> | undefined): string | null {
  const raw = headers?.authorization;
  const value = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : undefined) : raw;
  if (!value) return null;
  const m = /^Bearer[ ]+([A-Za-z0-9\-._~+/]+=*)$/i.exec(value.trim());
  return m ? m[1] : null;
}

/** En-tête qui porte la preuve du serveur MCP (lu par `kairo_private.mcp_proof_ok()`, migration 187). */
export const DB_PROOF_HEADER = "x-kairo-mcp-proof";

export function defaultAccountClient(
  supabaseUrl: string,
  anonKey: string,
  accessToken: string,
  dbProof?: string,
  fetchImpl?: typeof fetch,
): SupabaseClient {
  return createClient(supabaseUrl, anonKey, {
    accessToken: async () => accessToken,
    global: {
      headers: { "x-client-info": "kairo-mcp-http", ...(dbProof && { [DB_PROOF_HEADER]: dbProof }) },
      ...(fetchImpl && { fetch: fetchImpl }),
    },
  });
}

export interface HttpAuth {
  /** Jeton → compte ; jette `TokenError` (→ `401`). */
  authenticate(token: string | null): Promise<HttpAuthContext>;
  /** Même chose au format `AuthResolver` du socle (en-têtes de la requête). */
  resolver: AuthResolver;
}

export function createHttpAuth(opts: HttpAuthOptions): HttpAuth {
  const now = opts.now ?? (() => Date.now());
  const createDb = opts.createDb ?? ((t: string) => defaultAccountClient(opts.supabaseUrl, opts.supabaseAnonKey, t, opts.dbProof));
  const cacheSize = opts.accessCacheSize ?? 10_000;
  // Empreinte du jeton → décision ; la valeur du jeton n'est jamais gardée en clé.
  const access = new Map<string, { allowed: boolean; until: number }>();

  async function checkAccess(key: string, db: SupabaseClient, exp: number): Promise<boolean> {
    const t = now();
    const hit = access.get(key);
    if (hit && hit.until > t) return hit.allowed;
    const { data, error } = await db.rpc("kairo_has_access");
    if (error) throw fromDbError(error);
    const allowed = data === true;
    if (access.size >= cacheSize) {
      // Purge simple : d'abord les échues, sinon la plus ancienne (ordre d'insertion de Map).
      for (const [k, v] of access) if (v.until <= t) access.delete(k);
      if (access.size >= cacheSize) access.delete(access.keys().next().value as string);
    }
    access.set(key, { allowed, until: Math.min(exp * 1000, t + ACCESS_TTL_MAX_MS) });
    return allowed;
  }

  async function authenticate(token: string | null): Promise<HttpAuthContext> {
    if (!token) throw new TokenError("absent", "Jeton absent.");
    const verified = await opts.verify(token);
    const db = createDb(token);
    const key = createHash("sha256").update(token).digest("base64url");
    return {
      principal: {
        userId: verified.sub,
        via: "http-bearer",
        ...(verified.clientId && { clientId: verified.clientId }),
        scopes: verified.scopes,
      },
      db,
      token: verified,
      hasAccess: () => checkAccess(key, db, verified.exp),
    };
  }

  return {
    authenticate,
    resolver: async (hint) => authenticate(bearerToken(hint.headers)),
  };
}
