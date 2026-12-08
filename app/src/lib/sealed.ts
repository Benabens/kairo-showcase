/**
 * Réponses sensibles du profil candidat : chiffrées HORS de la base (migration 050).
 *
 *     v1.<nonce b64url>.<chiffré + étiquette b64url>      AES-256-GCM, nonce de 12 octets
 *
 * La clé (`KAIRO_APPLY_PROFILE_KEY`, 32 octets en base64) ne vit que dans l'environnement
 * du serveur (ici) et de l'exécuteur : jamais en base, jamais dans le navigateur. La donnée
 * associée est le `user_id` : un chiffré recopié sur la ligne d'un autre compte ne se
 * déchiffre pas. Miroir : scraper/apply/sealed.py (même format, vecteur de test commun).
 * Serveur seulement : `node:crypto` n'existe pas dans un bundle navigateur (le build casse).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const KEY_ENV = "KAIRO_APPLY_PROFILE_KEY";

/** Clé absente ou mal formée, chiffré illisible. Le message ne cite jamais de contenu. */
export class SealError extends Error {}

/** La clé de 32 octets en base64 ; `name` : la variable d'environnement qui la porte (une clé par
 * usage — réponses sensibles du profil, jetons Gmail : `mail-gmail-server.ts`). */
export function loadKey(raw: string | undefined = process.env[KEY_ENV], name: string = KEY_ENV): Buffer {
  const text = (raw ?? "").trim();
  if (!text) throw new SealError(`${name} absente`);
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(text)) throw new SealError(`${name} n'est pas du base64`);
  const key = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (key.length !== 32) throw new SealError(`${name} doit faire 32 octets (openssl rand -base64 32)`);
  return key;
}

/** JSON aux clés triées : deux enregistrements des mêmes réponses chiffrent le même clair. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function seal(value: Record<string, unknown>, userId: string, key: Buffer, nonce: Buffer = randomBytes(12)): string {
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(userId.toLowerCase(), "ascii"));
  const body = Buffer.concat([cipher.update(canonical(value), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `v1.${nonce.toString("base64url")}.${body.toString("base64url")}`;
}

export function unseal(sealed: string, userId: string, key: Buffer): Record<string, unknown> {
  try {
    const [version, nonce, body, ...rest] = sealed.split(".");
    if (version !== "v1" || !nonce || !body || rest.length) throw new Error("format");
    const raw = Buffer.from(body, "base64url");
    const iv = Buffer.from(nonce, "base64url");
    if (iv.length !== 12 || raw.length < 17) throw new Error("format");
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(userId.toLowerCase(), "ascii"));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
    const value: unknown = JSON.parse(plain.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("forme");
    return value as Record<string, unknown>;
  } catch {
    // Jamais le chiffré ni un fragment de clair dans l'erreur : elle finit dans un journal.
    throw new SealError("réponses sensibles illisibles (clé changée ou ligne altérée)");
  }
}
