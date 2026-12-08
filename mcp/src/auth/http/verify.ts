/**
 * Vérification d'un jeton porteur HTTP (ARCHITECTURE.md § 7.2.3). Le serveur MCP est un
 * « resource server » OAuth 2.1 : il n'accepte QUE des jetons émis par le serveur OAuth de
 * Supabase Auth pour lui (spec MCP 2026-07-28, Authorization › Token Handling : « MUST validate
 * that access tokens were issued specifically for them », « MUST NOT accept or transit any other
 * tokens »).
 *
 * Ce qui est vérifié, dans l'ordre :
 * 1. signature par les clés publiques du projet (JWKS, `jose.createRemoteJWKSet`, cache et
 *    rotation gérés par jose) — algorithmes asymétriques seulement (`ES256`, `RS256`, `EdDSA`) :
 *    un `HS256` (secret partagé de l'ancien Supabase) est refusé, pas de confusion d'algorithme ;
 * 2. `iss` exact (`https://<ref>.supabase.co/auth/v1`) ;
 * 3. `exp` / `nbf` / `iat` avec une dérive de 30 s au plus ;
 * 4. `sub` = UUID, `role` = `kairo_mcp` (rôle restreint que le hook de la migration 187 pose sur
 *    tout jeton d'un client OAuth : sans la preuve du serveur MCP, il ne lit RIEN en base — S3,
 *    `docs/s3.md`), compte non anonyme. Un jeton resté `authenticated` (session de l'app, ou jeton
 *    OAuth que le hook n'a pas restreint) est refusé : il ouvrirait PostgREST hors du MCP ;
 * 5. **liaison à la ressource** : `aud` contient l'URL publique du point MCP (RFC 8707, quand
 *    Supabase la pose) ; sinon le jeton doit venir du serveur OAuth (claim `client_id` présent) et
 *    son `aud` ne doit nommer AUCUNE autre ressource. Un jeton de session de l'app (sans
 *    `client_id`) est refusé : pas de « token passthrough », pas de confused deputy.
 *
 * Supabase (doc « OAuth 2.1 Server › Token security », lue le 26/10/2026) : `aud` vaut
 * `"authenticated"` et le jeton porte `client_id` ; rien ne dit que l'indicateur de ressource
 * (RFC 8707) soit reporté dans `aud`. `audience: "strict"` exige l'URL dans `aud` (à activer le
 * jour où Supabase la pose). Le jeton n'est jamais journalisé : seule la raison du refus l'est.
 */
import { createRemoteJWKSet, type JWTPayload, type JWTVerifyGetKey, errors as joseErrors, jwtVerify } from "jose";

export const ACCEPTED_ALGORITHMS = ["ES256", "RS256", "EdDSA"] as const;
export const CLOCK_TOLERANCE_S = 30;
/** Rôle Postgres des jetons OAuth restreints (migration 187, hook « Custom Access Token »). */
export const MCP_TOKEN_ROLE = "kairo_mcp";

/** Raisons de refus (journal et `error_description`, jamais le jeton). */
export type TokenRejection =
  | "absent"
  | "malforme"
  | "signature"
  | "expire"
  | "pas_encore_valide"
  | "emetteur"
  | "compte"
  | "role_non_restreint"
  | "ressource"
  | "client_oauth_absent"
  | "cles_indisponibles";

export class TokenError extends Error {
  constructor(
    readonly reason: TokenRejection,
    message: string,
  ) {
    super(message);
    this.name = "TokenError";
  }
}

export interface VerifiedToken {
  /** `auth.uid()` du compte. */
  sub: string;
  /** Client OAuth qui a obtenu le jeton (claim `client_id`) ; absent seulement si `aud` nomme ce serveur. */
  clientId?: string;
  scopes: string[];
  /** Échéance (secondes epoch). */
  exp: number;
  /** Le jeton nomme-t-il ce serveur dans `aud` (RFC 8707) ? */
  audienceBound: boolean;
}

export interface TokenVerifierOptions {
  /** `iss` attendu, ex. `https://<ref>.supabase.co/auth/v1`. */
  issuer: string;
  /** URL publique du point MCP (= `resource` RFC 8707 / 9728). */
  resource: URL;
  /** Clés de vérification ; défaut : JWKS distant `<issuer>/.well-known/jwks.json`. */
  keys?: JWTVerifyGetKey;
  /** `client-id` (défaut) : `aud` = ressource OU jeton du serveur OAuth ; `strict` : `aud` doit nommer la ressource. */
  audience?: "client-id" | "strict";
  /** Horloge (secondes epoch), pour les tests. */
  now?: () => number;
}

export type TokenVerifier = (token: string) => Promise<VerifiedToken>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Forme canonique d'une URL de ressource : schéma et hôte en minuscules, sans `/` final ni fragment. */
export function canonicalResource(u: string | URL): string | null {
  try {
    const url = new URL(String(u));
    if (url.hash || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
  } catch {
    return null;
  }
}

function audiences(payload: JWTPayload): string[] {
  const aud = payload.aud;
  if (typeof aud === "string") return [aud];
  return Array.isArray(aud) ? aud.filter((a): a is string => typeof a === "string") : [];
}

function scopesOf(payload: JWTPayload): string[] {
  const raw = payload.scope ?? payload.scp;
  if (typeof raw === "string") return raw.split(" ").filter(Boolean);
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
}

export function createTokenVerifier(opts: TokenVerifierOptions): TokenVerifier {
  const issuer = opts.issuer.replace(/\/+$/, "");
  const keys =
    opts.keys ?? createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { cacheMaxAge: 10 * 60_000, cooldownDuration: 30_000 });
  const resource = canonicalResource(opts.resource);
  if (!resource) throw new Error("URL de ressource MCP invalide.");
  const strict = opts.audience === "strict";

  return async (token) => {
    if (!token) throw new TokenError("absent", "Jeton absent.");
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer,
        algorithms: [...ACCEPTED_ALGORITHMS],
        clockTolerance: CLOCK_TOLERANCE_S,
        requiredClaims: ["exp", "sub"],
        ...(opts.now && { currentDate: new Date(opts.now() * 1000) }),
      }));
    } catch (err) {
      throw mapJoseError(err);
    }
    if (typeof payload.sub !== "string" || !UUID.test(payload.sub)) throw new TokenError("compte", "Jeton sans compte valide.");
    if (payload.is_anonymous === true) throw new TokenError("compte", "Ce jeton n'est pas celui d'un compte Kairo connecté.");
    if (payload.role === "authenticated") {
      throw new TokenError("role_non_restreint", "Jeton non restreint refusé : seul un jeton OAuth Kairo MCP est accepté.");
    }
    if (payload.role !== MCP_TOKEN_ROLE) throw new TokenError("compte", "Ce jeton n'est pas celui d'un compte Kairo connecté.");
    const auds = audiences(payload);
    const bound = auds.some((a) => canonicalResource(a) === resource);
    const clientId = typeof payload.client_id === "string" && payload.client_id ? payload.client_id : undefined;
    if (!bound) {
      // Un `aud` qui nomme une AUTRE ressource (URL) : jeton émis pour un autre serveur.
      if (auds.some((a) => canonicalResource(a) !== null)) throw new TokenError("ressource", "Jeton émis pour une autre ressource.");
      if (strict) throw new TokenError("ressource", "Jeton non lié à ce serveur MCP (aud).");
      if (!clientId) throw new TokenError("client_oauth_absent", "Jeton de session de l'app refusé : connecte ce client par OAuth.");
    }
    return { sub: payload.sub, ...(clientId && { clientId }), scopes: scopesOf(payload), exp: payload.exp as number, audienceBound: bound };
  };
}

function mapJoseError(err: unknown): TokenError {
  if (err instanceof TokenError) return err;
  if (err instanceof joseErrors.JWTExpired) return new TokenError("expire", "Jeton expiré.");
  if (err instanceof joseErrors.JWTClaimValidationFailed) {
    if (err.claim === "iss") return new TokenError("emetteur", "Jeton d'un autre émetteur.");
    if (err.claim === "nbf" || err.claim === "iat") return new TokenError("pas_encore_valide", "Jeton pas encore valide.");
    return new TokenError("malforme", "Jeton incomplet.");
  }
  if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JOSEError) {
    if (err instanceof joseErrors.JWKSTimeout || err.code === "ERR_JWKS_INVALID") {
      return new TokenError("cles_indisponibles", "Clés de vérification indisponibles.");
    }
    if (err instanceof joseErrors.JWSSignatureVerificationFailed || err instanceof joseErrors.JWKSNoMatchingKey) {
      return new TokenError("signature", "Signature du jeton refusée.");
    }
    if (err instanceof joseErrors.JOSEAlgNotAllowed) return new TokenError("signature", "Algorithme de signature refusé.");
    return new TokenError("malforme", "Jeton illisible.");
  }
  // Panne réseau du JWKS distant (fetch) : réessayable, pas un jeton refusé.
  const network = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError" || /fetch failed/i.test(err.message));
  return network
    ? new TokenError("cles_indisponibles", "Clés de vérification indisponibles.")
    : new TokenError("malforme", "Jeton illisible.");
}
