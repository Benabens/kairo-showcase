/**
 * Réglages de la sentinelle, lus dans l'environnement du service Railway `kairo-sentinelle`
 * (liste et provenance : docs/SENTINELLE.md § Variables). Aucune valeur secrète n'a de défaut ;
 * une variable absente éteint ce qui en dépend (l'étape est « skip » avec sa raison), jamais
 * tout le passage.
 */
import type { AccountKey } from "./types.js";

export interface Config {
  landingUrl: string;
  appUrl: string;
  mcpUrl: string;
  /** Jeton de projet Railway (lecture) : crons qui n'ont pas tourné, services plantés. */
  railway: { token: string; projectId: string; environmentId: string } | null;
  /** Services qui doivent avoir un horaire cron (docs/CRONS.md). */
  expectedCrons: string[];
  supabaseUrl: string | null;
  /** Clé publique (anon) : la même que celle du navigateur. Jamais la service-role. */
  supabaseAnonKey: string | null;
  /** Jeton partagé avec `sentinel_record` (migration 210). */
  rpcSecret: string | null;
  accounts: Record<AccountKey, string | null>;
  /** Mots de passe des comptes internes ; absents, la reconnexion par e-mail reste disponible. */
  passwords: Record<AccountKey, string | null>;
  /** Clé Resend qui ENVOIE les alertes. */
  resendSendKey: string | null;
  /** Clé Resend qui LIT les e-mails reçus par les comptes de la sentinelle. */
  resendReadKey: string | null;
  alertTo: string | null;
  /** Expéditeur des e-mails techniques : KAIRO_OPS_FROM, à défaut KAIRO_ALERT_FROM. */
  opsFrom: string;
  /** Clé AES-256 de l'état (32 octets, base64). */
  stateKey: Buffer | null;
  bucket: { endpoint: string; name: string; accessKeyId: string; secretAccessKey: string; region: string } | null;
  google: { clientId: string | null; redirectUri: string | null };
  /** Un e-mail de connexion toutes les `emailEveryHours` heures par étape (lien, code), décalées. */
  emailEveryHours: number;
  /** Les écrans de l'abonné (pages, Wishlist) toutes les `appEveryHours` heures (quota Supabase). */
  appEveryHours: number;
  /** Plafond d'e-mails de connexion demandés par la sentinelle sur 24 h glissantes (quota Resend). */
  emailDailyMax: number;
  failsBeforeAlert: number;
  digestHourUtc: number;
  only: Set<string> | null;
  dry: boolean;
  requireCode: boolean;
  offerId: string | null;
  /** Erreurs de console connues et acceptées (expression régulière), sinon toute erreur compte. */
  consoleIgnore: RegExp | null;
  deadlineMs: number;
  thresholds: { landingMs: number; pageMs: number; deliveryMs: number };
  version: string;
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string): string | null {
  const v = env[key]?.trim();
  return v ? v : null;
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = str(env, key);
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} : entier entre ${min} et ${max} attendu.`);
  return n;
}

function url(env: Env, key: string, fallback: string): string {
  const raw = str(env, key) ?? fallback;
  const u = new URL(raw);
  if (u.protocol !== "https:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
    throw new Error(`${key} : https attendu.`);
  }
  return u.origin;
}

function stateKey(env: Env): Buffer | null {
  const raw = str(env, "SENTINELLE_STATE_KEY");
  if (raw === null) return null;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("SENTINELLE_STATE_KEY : 32 octets en base64 attendus (openssl rand -base64 32).");
  return key;
}

function bucket(env: Env): Config["bucket"] {
  const endpoint = str(env, "BUCKET_ENDPOINT");
  const name = str(env, "BUCKET_NAME");
  const accessKeyId = str(env, "BUCKET_ACCESS_KEY_ID");
  const secretAccessKey = str(env, "BUCKET_SECRET_ACCESS_KEY");
  if (!endpoint || !name || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, name, accessKeyId, secretAccessKey, region: str(env, "BUCKET_REGION") ?? "auto" };
}

/** Les crons du projet (docs/CRONS.md) ; la sentinelle elle-même en est un. */
const DEFAULT_CRONS = "kairo-scan,kairo-season,kairo-digest,kairo-backup,kairo-models-watch,kairo-sentinelle";

/** RAILWAY_PROJECT_ID et RAILWAY_ENVIRONMENT_ID sont posés par Railway dans chaque service. */
function railway(env: Env): Config["railway"] {
  const token = str(env, "RAILWAY_API_TOKEN");
  const projectId = str(env, "RAILWAY_PROJECT_ID");
  const environmentId = str(env, "RAILWAY_ENVIRONMENT_ID");
  return token && projectId && environmentId ? { token, projectId, environmentId } : null;
}

function email(env: Env, key: string): string | null {
  const v = str(env, key)?.toLowerCase() ?? null;
  if (v !== null && !/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(v)) throw new Error(`${key} : adresse e-mail invalide.`);
  return v;
}

export function loadConfig(env: Env = process.env): Config {
  const supabaseUrl = str(env, "SUPABASE_URL") ? url(env, "SUPABASE_URL", "") : null;
  const resendSendKey = str(env, "RESEND_API_KEY");
  const accounts = { libre: email(env, "SENTINELLE_LIBRE_EMAIL"), abonne: email(env, "SENTINELLE_ABONNE_EMAIL") };
  if (accounts.libre && accounts.libre === accounts.abonne) throw new Error("Les deux comptes de la sentinelle ont la même adresse.");
  const only = str(env, "SENTINELLE_ONLY");
  return {
    landingUrl: url(env, "KAIRO_LANDING_URL", "https://kairocareer.app"),
    appUrl: url(env, "KAIRO_APP_URL", "https://app.kairocareer.app"),
    mcpUrl: url(env, "KAIRO_MCP_URL", "https://mcp.kairocareer.app"),
    railway: railway(env),
    expectedCrons: (str(env, "SENTINELLE_CRONS") ?? DEFAULT_CRONS)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    supabaseUrl,
    supabaseAnonKey: str(env, "SUPABASE_ANON_KEY"),
    rpcSecret: str(env, "SENTINELLE_RPC_SECRET"),
    accounts,
    passwords: {
      libre: str(env, "SENTINELLE_LIBRE_PASSWORD"),
      abonne: str(env, "SENTINELLE_ABONNE_PASSWORD"),
    },
    resendSendKey,
    // Une clé d'envoi Resend ne sait pas forcément lire Receiving (401 en production).
    // La lecture est donc opt-in : sans clé dédiée, les étapes email-* sont sautées.
    resendReadKey: str(env, "SENTINELLE_RESEND_READ_KEY"),
    alertTo: email(env, "KAIRO_ALERT_TO"),
    opsFrom: str(env, "KAIRO_OPS_FROM") ?? str(env, "KAIRO_ALERT_FROM") ?? "Kairo (ops) <ops@kairocareer.app>",
    stateKey: stateKey(env),
    bucket: bucket(env),
    google: {
      clientId: str(env, "SENTINELLE_GOOGLE_CLIENT_ID"),
      redirectUri: str(env, "SENTINELLE_GOOGLE_REDIRECT_URI") ?? (supabaseUrl ? `${supabaseUrl}/auth/v1/callback` : null),
    },
    emailEveryHours: int(env, "SENTINELLE_EMAIL_EVERY_H", 4, 1, 24),
    appEveryHours: int(env, "SENTINELLE_APP_EVERY_H", 4, 1, 24),
    emailDailyMax: int(env, "SENTINELLE_EMAIL_DAILY_MAX", 16, 0, 200),
    failsBeforeAlert: int(env, "SENTINELLE_FAILS_BEFORE_ALERT", 2, 1, 10),
    digestHourUtc: int(env, "SENTINELLE_DIGEST_HOUR_UTC", 6, 0, 23),
    only: only
      ? new Set(
          only
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : null,
    dry: str(env, "SENTINELLE_DRY") === "1",
    requireCode: str(env, "SENTINELLE_REQUIRE_CODE") === "1",
    offerId: str(env, "SENTINELLE_OFFER_ID"),
    consoleIgnore: str(env, "SENTINELLE_CONSOLE_IGNORE") ? new RegExp(str(env, "SENTINELLE_CONSOLE_IGNORE") as string, "i") : null,
    deadlineMs: int(env, "SENTINELLE_DEADLINE_MIN", 12, 2, 50) * 60_000,
    thresholds: {
      landingMs: int(env, "SENTINELLE_LANDING_MAX_MS", 4000, 500, 60_000),
      pageMs: int(env, "SENTINELLE_PAGE_MAX_MS", 10_000, 500, 120_000),
      deliveryMs: int(env, "SENTINELLE_DELIVERY_MAX_MS", 120_000, 10_000, 600_000),
    },
    version: str(env, "RAILWAY_GIT_COMMIT_SHA")?.slice(0, 12) ?? "local",
  };
}
