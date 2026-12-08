/**
 * Variables d'environnement du service HTTP (`src/http-server.ts`, service Railway `kairo-mcp`).
 * Le serveur REFUSE de démarrer (principe 5 d'ARCHITECTURE.md) si :
 * - `KAIRO_MCP_STATE_KEY` manque ou ne fait pas 32 octets (base64) — le `requestState` MRTR doit
 *   s'ouvrir sur toute instance, une clé aléatoire par processus le casserait au redéploiement ;
 * - la clé Supabase fournie est une clé service_role / secrète (`role: service_role` dans le JWT,
 *   ou préfixe `sb_secret_`) — ce service n'agit qu'au nom du compte ;
 * - `KAIRO_MCP_PUBLIC_URL` n'est pas en https (sauf localhost, pour les essais) ;
 * - `KAIRO_MCP_DB_PROOF` manque, est trop courte ou vaut la clé d'état — sans elle, la base
 *   refuse tous les jetons OAuth restreints (S3, migration 187, `docs/s3.md`).
 *
 * | Variable | Rôle | Défaut |
 * |---|---|---|
 * | `KAIRO_SUPABASE_URL` | `https://<ref>.supabase.co` | requis |
 * | `KAIRO_SUPABASE_ANON_KEY` | clé publique (anon / `sb_publishable_…`) | requis |
 * | `KAIRO_MCP_STATE_KEY` | 32 octets base64 (`openssl rand -base64 32`) | requis |
 * | `KAIRO_MCP_PUBLIC_URL` | `https://mcp.kairocareer.app/mcp` | requis |
 * | `KAIRO_MCP_DB_PROOF` | preuve envoyée à PostgREST (`openssl rand -base64 32`), son empreinte dans `kairo_private.mcp_proof` | requis |
 * | `PORT` | port d'écoute (posé par Railway) | 8080 |
 * | `KAIRO_MCP_HOST` | interface d'écoute | 127.0.0.1 (`::` dans l'image) |
 * | `KAIRO_MCP_ISSUER` | émetteur des jetons | `<KAIRO_SUPABASE_URL>/auth/v1` |
 * | `KAIRO_MCP_ALLOWED_ORIGINS` | origines navigateur admises, séparées par des virgules | aucune |
 * | `KAIRO_MCP_ALLOWED_HOSTS` | en-têtes Host admis | hôte de l'URL publique |
 * | `KAIRO_MCP_SCOPES` | portées publiées (espaces) | aucune |
 * | `KAIRO_MCP_AUDIENCE` | `client-id` ou `strict` (§ 7.2.3) | client-id |
 * | `KAIRO_MCP_LOG_LEVEL` | debug / info / warn / error | info |
 * | `OPENAI_APPS_CHALLENGE` | jeton de vérification du domaine donné par platform.openai.com (texte brut, public) | aucun (404) |
 */
import { type LogLevel, levelFromEnv } from "../../observability/logger.js";

export interface HttpConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  stateKey: Uint8Array;
  /** Preuve du serveur MCP pour la base (en-tête `x-kairo-mcp-proof`). Jamais journalisée. */
  dbProof: string;
  publicUrl: URL;
  port: number;
  host: string;
  issuer: string;
  allowedOrigins: string[];
  allowedHosts: string[];
  scopes: string[];
  audience: "client-id" | "strict";
  logLevel: LogLevel;
  /** Jeton de vérification du domaine (portail OpenAI), servi sur `/.well-known/openai-apps-challenge`. */
  openaiAppsChallenge?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new ConfigError(`${name} est requise (voir mcp/docs/http.md § Variables).`);
  return v;
}

function list(v: string | undefined, sep: RegExp): string[] {
  return (v ?? "")
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Clé « secrète » de Supabase (service_role ou `sb_secret_…`) : interdite sur ce service. */
export function isPrivilegedSupabaseKey(key: string): boolean {
  if (key.startsWith("sb_secret_")) return true;
  const parts = key.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { role?: unknown };
    return payload.role === "service_role" || payload.role === "supabase_admin";
  } catch {
    return false;
  }
}

export function decodeStateKey(raw: string): Uint8Array {
  // 32 octets = 43 caractères base64 (+ un `=`), alphabet standard ou URL.
  const key = Buffer.from(raw, "base64");
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(raw) || key.length !== 32) {
    throw new ConfigError("KAIRO_MCP_STATE_KEY doit faire exactement 32 octets en base64 (openssl rand -base64 32).");
  }
  return new Uint8Array(key);
}

/** Preuve du serveur MCP : 32 à 256 caractères base64 / base64url (borne de `kairo_private.mcp_proof_ok`). */
export function checkDbProof(raw: string, stateKeyRaw: string): string {
  if (!/^[A-Za-z0-9+/_=-]{32,256}$/.test(raw)) {
    throw new ConfigError("KAIRO_MCP_DB_PROOF doit faire 32 à 256 caractères base64 (openssl rand -base64 32).");
  }
  if (raw === stateKeyRaw) throw new ConfigError("KAIRO_MCP_DB_PROOF doit être différente de KAIRO_MCP_STATE_KEY.");
  return raw;
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const supabaseUrl = required(env, "KAIRO_SUPABASE_URL").replace(/\/+$/, "");
  const supabaseAnonKey = required(env, "KAIRO_SUPABASE_ANON_KEY");
  if (isPrivilegedSupabaseKey(supabaseAnonKey)) {
    throw new ConfigError(
      "KAIRO_SUPABASE_ANON_KEY est une clé service_role / secrète : refusée. Ce service n'agit qu'au nom du compte (clé anon).",
    );
  }
  const stateKeyRaw = required(env, "KAIRO_MCP_STATE_KEY");
  const stateKey = decodeStateKey(stateKeyRaw);
  const dbProof = checkDbProof(required(env, "KAIRO_MCP_DB_PROOF"), stateKeyRaw);

  let publicUrl: URL;
  try {
    publicUrl = new URL(required(env, "KAIRO_MCP_PUBLIC_URL"));
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError("KAIRO_MCP_PUBLIC_URL n'est pas une URL.");
  }
  if (publicUrl.hash || publicUrl.search) throw new ConfigError("KAIRO_MCP_PUBLIC_URL ne doit porter ni fragment ni paramètres.");
  if (publicUrl.protocol !== "https:" && !(publicUrl.protocol === "http:" && LOCAL_HOSTS.has(publicUrl.hostname))) {
    throw new ConfigError("KAIRO_MCP_PUBLIC_URL doit être en https (http seulement pour localhost).");
  }
  if (!/^https:\/\//.test(supabaseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(supabaseUrl)) {
    throw new ConfigError("KAIRO_SUPABASE_URL doit être en https.");
  }

  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError("PORT invalide.");
  const audience = env.KAIRO_MCP_AUDIENCE === "strict" ? "strict" : "client-id";

  return {
    supabaseUrl,
    supabaseAnonKey,
    stateKey,
    dbProof,
    publicUrl,
    port,
    host: env.KAIRO_MCP_HOST?.trim() || "127.0.0.1",
    issuer: (env.KAIRO_MCP_ISSUER?.trim() || `${supabaseUrl}/auth/v1`).replace(/\/+$/, ""),
    allowedOrigins: list(env.KAIRO_MCP_ALLOWED_ORIGINS, /,/),
    allowedHosts: list(env.KAIRO_MCP_ALLOWED_HOSTS, /,/).length > 0 ? list(env.KAIRO_MCP_ALLOWED_HOSTS, /,/) : [publicUrl.host],
    scopes: list(env.KAIRO_MCP_SCOPES, /\s+/),
    audience,
    logLevel: levelFromEnv(env.KAIRO_MCP_LOG_LEVEL),
    openaiAppsChallenge: env.OPENAI_APPS_CHALLENGE?.trim() || undefined,
  };
}
