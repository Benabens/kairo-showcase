/**
 * `requestState` des requêtes à plusieurs allers-retours (MRTR, SEP-2322) : opaque pour le client,
 * mais **contrôlé par lui** — la spec impose d'en protéger l'intégrité dès qu'il influence la
 * logique (ici : les réponses déjà données, dont une confirmation d'écriture). Scellé en
 * AES-256-GCM (AEAD : intégrité + confidentialité), lié au compte, à la requête d'origine
 * (méthode + empreinte des arguments) et à une échéance courte.
 *
 * Ne garantit PAS l'usage unique (la spec le dit) : un outil dont la confirmation ne doit servir
 * qu'une fois le garantit côté serveur (clé d'idempotence en base, module B).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { KairoError } from "./errors.js";

export const REQUEST_STATE_TTL_MS = 10 * 60_000;

export interface SealedPayload {
  v: 1;
  /** Compte qui a reçu l'état. */
  sub: string;
  /** Requête d'origine : `méthode` + empreinte des paramètres saillants. */
  req: string;
  /** Échéance (ms epoch). */
  exp: number;
  /** Réponses déjà obtenues, par clé d'`inputRequests`. */
  answers: Record<string, unknown>;
  /** Clés demandées au dernier tour : seules leurs réponses sont lues au tour suivant. */
  pending: string[];
}

/** JSON à clés triées : deux objets égaux ont la même empreinte quel que soit l'ordre des clés. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export function requestFingerprint(method: string, salient: unknown): string {
  return `${method}:${createHash("sha256").update(canonicalJson(salient)).digest("base64url")}`;
}

export interface StateSealer {
  seal(payload: Omit<SealedPayload, "v" | "exp">, now?: number): string;
  /** Ouvre et vérifie (intégrité, compte, requête, échéance) ; sinon `entree_invalide`. */
  open(token: string, expect: { sub: string; req: string }, now?: number): SealedPayload;
}

/** `key` = 32 octets. stdio : aléatoire par processus ; HTTP : secret partagé entre instances (2A). */
export function createStateSealer(key: Uint8Array, ttlMs = REQUEST_STATE_TTL_MS): StateSealer {
  if (key.length !== 32) throw new Error("La clé de requestState doit faire 32 octets.");
  const invalid = () => new KairoError("entree_invalide", "requestState invalide ou expiré : relance la demande depuis le début.");
  return {
    seal(payload, now = Date.now()) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body: SealedPayload = { v: 1, exp: now + ttlMs, ...payload };
      const ct = Buffer.concat([cipher.update(JSON.stringify(body), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url");
    },
    open(token, expect, now = Date.now()) {
      let body: SealedPayload;
      try {
        const raw = Buffer.from(token, "base64url");
        if (raw.length < 29) throw invalid();
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        body = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as SealedPayload;
      } catch {
        throw invalid();
      }
      if (body.v !== 1 || body.sub !== expect.sub || body.req !== expect.req || typeof body.exp !== "number" || body.exp < now) {
        throw invalid();
      }
      return body;
    },
  };
}
