/**
 * Mémoire de la sentinelle d'un passage à l'autre : séries d'échecs (pour n'alerter qu'au 2e échec
 * de suite), derniers passages (la semaine du lundi), sessions des deux comptes, e-mails demandés
 * (plafond). Gardée CHIFFRÉE (AES-256-GCM) dans le bucket Railway `kairo-sentinelle-state`, hors de
 * Supabase : un moniteur ne range pas sa mémoire chez ce qu'il surveille.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { AccountKey, RunRecord, Status, StepId } from "./types.js";

export interface Streak {
  /** Échecs de suite (remis à 0 au premier passage ok ; un « skip » ne change rien). */
  failures: number;
  /** Date de l'alerte envoyée pour cette série (null : pas encore alertée). */
  alertedAt: string | null;
  lastStatus: Status;
  lastAt: string;
}

/** Cookies du navigateur d'un compte (forme `storageState` de Playwright, cookies seulement). */
export interface StoredSession {
  savedAt: string;
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: "Strict" | "Lax" | "None";
  }>;
}

export interface State {
  v: 1;
  streaks: Partial<Record<StepId, Streak>>;
  runs: RunRecord[];
  sessions: Partial<Record<AccountKey, StoredSession>>;
  /** Jour (UTC, AAAA-MM-JJ) du dernier point du jour (semaine du lundi ou rappel). */
  digestDay: string | null;
  /** Heures des e-mails de connexion demandés par la sentinelle (24 h glissantes). */
  loginEmails: string[];
}

/** Une semaine de passages horaires, et de la marge (la semaine du lundi). */
export const KEEP_RUNS = 180;
const DAY_MS = 24 * 3600_000;

export function emptyState(): State {
  return { v: 1, streaks: {}, runs: [], sessions: {}, digestDay: null, loginEmails: [] };
}

/** Un état relu illisible ou d'une autre version repart de zéro (les sessions se refont par e-mail). */
export function parseState(raw: unknown): State {
  if (!raw || typeof raw !== "object" || (raw as { v?: unknown }).v !== 1) return emptyState();
  const s = raw as Partial<State>;
  return {
    v: 1,
    streaks: s.streaks && typeof s.streaks === "object" ? s.streaks : {},
    runs: Array.isArray(s.runs) ? s.runs.slice(-KEEP_RUNS) : [],
    sessions: s.sessions && typeof s.sessions === "object" ? s.sessions : {},
    digestDay: typeof s.digestDay === "string" ? s.digestDay : null,
    loginEmails: Array.isArray(s.loginEmails) ? s.loginEmails.filter((t) => typeof t === "string") : [],
  };
}

export function emailsInLastDay(state: State, now: Date): number {
  return state.loginEmails.filter((t) => now.getTime() - Date.parse(t) < DAY_MS).length;
}

export function noteLoginEmail(state: State, now: Date): void {
  state.loginEmails = [...state.loginEmails.filter((t) => now.getTime() - Date.parse(t) < DAY_MS), now.toISOString()];
}

/** Garde le passage, compacté : la phrase d'une étape au vert ne sert à aucun e-mail (seul le
 * dernier signal d'une étape rouge ou avertie est cité), ni l'adresse de page. */
export function pushRun(state: State, run: RunRecord): void {
  const steps = run.steps.map(({ url: _url, ...s }) => (s.status === "ok" ? { ...s, detail: "" } : s));
  state.runs = [...state.runs, { ...run, steps }].slice(-KEEP_RUNS);
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

export function encryptState(state: State, key: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Lève si la clé ne correspond pas ou si le contenu a été modifié (GCM). */
export function decryptState(blob: Buffer, key: Buffer): State {
  if (blob.length < IV_BYTES + TAG_BYTES) throw new Error("état tronqué");
  const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, IV_BYTES));
  decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  const json = Buffer.concat([decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  return parseState(JSON.parse(json));
}
