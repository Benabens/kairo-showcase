/**
 * Formatage FR des dates et montants — 100 % déterministe.
 *
 * Tout le relatif ("il y a 3 j", "J-5") se calcule contre `referenceNowMs()`,
 * stable sur la journée pour garantir SSR = client, zéro mismatch
 * d'hydratation. Mode Supabase : début du jour courant (date Europe/Paris),
 * recalculé À CHAQUE APPEL — jamais figé à l'init du module (un process
 * serveur qui traverse minuit resterait sinon sur la veille). Mode mocks :
 * horloge fixe des fixtures. Conséquence assumée en mode Supabase : la
 * granularité du relatif est la journée ("hier", "il y a 3 j"), pas l'heure.
 */
import { MOCK_NOW_MS } from "./mock-data";
import { supabaseConfigured } from "./supabase-env";

const PARIS_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" });

/** Minuit UTC de la date courante à Paris — même valeur côté serveur et client. */
function startOfTodayMs(): number {
  return Date.parse(`${PARIS_DAY.format(new Date())}T00:00:00Z`);
}

/** Horloge de référence du rendu. Voir l'en-tête du fichier. */
export function referenceNowMs(): number {
  return supabaseConfigured ? startOfTodayMs() : MOCK_NOW_MS;
}

const DAY_MS = 86_400_000;

/** Jours calendaires (Paris) entre `iso` et la référence — exact aux bords de journée. */
function calendarDaysSince(iso: string, nowMs: number): number {
  const eventDay = PARIS_DAY.format(new Date(iso));
  // +12 h : viser midi pour rester dans la bonne journée quel que soit le DST.
  const refDay = PARIS_DAY.format(new Date(nowMs + DAY_MS / 2));
  return Math.round((Date.parse(refDay) - Date.parse(eventDay)) / DAY_MS);
}

// timeZone explicite partout : le rendu ne doit jamais dépendre du fuseau
// de la machine (SSR sur Vercel = UTC, client = local) → zéro mismatch.
const DATE_SHORT = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "short",
  timeZone: "Europe/Paris",
});

const DATE_FULL = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Paris",
});

const TIME = new Intl.DateTimeFormat("fr-FR", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Paris",
});

/** "28 août" */
export function formatDateShort(iso: string): string {
  return DATE_SHORT.format(new Date(iso));
}

/** "28 août 2026" */
export function formatDateFull(iso: string): string {
  return DATE_FULL.format(new Date(iso));
}

/** "13 juil. à 08:00" — pour la timeline et le dernier scan. */
export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return `${DATE_SHORT.format(d)} à ${TIME.format(d)}`;
}

/** Jours entiers écoulés depuis `iso` (négatif si futur). */
export function daysSince(iso: string, nowMs: number = referenceNowMs()): number {
  return Math.floor((nowMs - Date.parse(iso)) / DAY_MS);
}

/** Jours restants jusqu'à `iso` (négatif si passé). */
export function daysUntil(iso: string, nowMs: number = referenceNowMs()): number {
  return Math.ceil((Date.parse(iso) - nowMs) / DAY_MS);
}

/**
 * Mocks : "à l'instant", "il y a 25 min", "il y a 6 h", "il y a 3 j", sinon date.
 * Supabase : granularité jour — "aujourd'hui", "hier", "il y a 3 j", sinon date
 * (la référence est minuit, l'infra-journalier serait mensonger).
 */
export function formatRelative(
  iso: string,
  nowMs: number = referenceNowMs(),
): string {
  if (supabaseConfigured) {
    const days = calendarDaysSince(iso, nowMs);
    if (days <= 0) return "aujourd'hui";
    if (days === 1) return "hier";
    if (days < 30) return `il y a ${days} j`;
    return formatDateShort(iso);
  }
  const delta = nowMs - Date.parse(iso);
  if (delta < 60_000) return "à l'instant";
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `il y a ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `il y a ${days} j`;
  return formatDateShort(iso);
}

/** Badge d'âge compact façon Huntr : "6 h", "3 j", "2 sem", "1 mois". */
export function formatAge(iso: string, nowMs: number = referenceNowMs()): string {
  if (supabaseConfigured) {
    const days = calendarDaysSince(iso, nowMs);
    if (days <= 0) return "auj.";
    if (days < 7) return `${days} j`;
    if (days < 30) return `${Math.floor(days / 7)} sem`;
    return `${Math.floor(days / 30)} mois`;
  }
  const delta = nowMs - Date.parse(iso);
  const hours = Math.floor(delta / 3_600_000);
  if (hours < 1) return "< 1 h";
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} j`;
  if (days < 30) return `${Math.floor(days / 7)} sem`;
  return `${Math.floor(days / 30)} mois`;
}

export interface DeadlineInfo {
  /** "J-5", "Demain", "Aujourd'hui" ou "Dépassée". */
  label: string;
  /** ≤ 7 jours → badge rouge (UX.md). */
  urgent: boolean;
  overdue: boolean;
}

export function deadlineInfo(
  iso: string,
  nowMs: number = referenceNowMs(),
): DeadlineInfo {
  const days = daysUntil(iso, nowMs);
  if (days < 0) return { label: "Dépassée", urgent: true, overdue: true };
  if (days === 0) return { label: "Aujourd'hui", urgent: true, overdue: false };
  if (days === 1) return { label: "Demain", urgent: true, overdue: false };
  return { label: `J-${days}`, urgent: days <= 7, overdue: false };
}

/** Compteurs lisibles : « 6 921 » plutôt que « 6921 » (espace fine insécable). */
const COUNT = new Intl.NumberFormat("fr-FR");
export function formatCount(n: number): string {
  return COUNT.format(n);
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  EUR: "€",
  USD: "$",
  GBP: "£",
  CHF: "CHF",
};

/**
 * "1 900 – 2 300 € / mois" (stages) ou "48 – 58 k€ / an" (jobs annualisés).
 * Heuristique : au-delà de 20 000, on considère un salaire annuel.
 */
export function formatSalary(
  min: number | null,
  max: number | null,
  currency: string | null,
): string | null {
  if (min === null && max === null) return null;
  const symbol = CURRENCY_SYMBOLS[currency ?? ""] ?? currency ?? "";
  const lo = min ?? max!;
  const hi = max ?? min!;
  const yearly = hi >= 20_000;
  const fmt = (n: number) =>
    yearly ? `${Math.round(n / 1000)}` : n.toLocaleString("fr-FR");
  const range = lo === hi ? fmt(lo) : `${fmt(lo)} – ${fmt(hi)}`;
  return yearly
    ? `${range} k${symbol} / an`
    : `${range} ${symbol} / mois`;
}
