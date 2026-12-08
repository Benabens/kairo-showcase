/**
 * Dates du Réseau — jours calendaires ISO (AAAA-MM-JJ), sans fuseau : une date
 * de rencontre ou d'échéance est une date civile, pas un instant. Toutes les
 * fonctions prennent « aujourd'hui » en argument (rendu déterministe, testable).
 */

const DAY_MS = 86_400_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** « 2026-08-28 » ou « 2026-08-28T… » → « 2026-08-28 » si la date existe, sinon null. */
export function toISODate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = raw.trim().match(ISO_DAY);
  if (!m) return null;
  const [, y, mo, d] = m;
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d));
  const back = new Date(t);
  if (back.getUTCMonth() !== Number(mo) - 1 || back.getUTCDate() !== Number(d)) return null;
  return `${y}-${mo}-${d}`;
}

function dayNumber(iso: string): number {
  const m = iso.match(ISO_DAY);
  if (!m) return Number.NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS;
}

/** Jours de `from` à `to` (positif si `to` est après). */
export function dayDiff(from: string, to: string): number {
  return Math.round(dayNumber(to) - dayNumber(from));
}

export function addDays(iso: string, days: number): string {
  return new Date((dayNumber(iso) + days) * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Période d'un poste : « 2025 », « 2025-09 » ou « 2025-09-15 » → date ISO
 * (premier jour de la période). Tout autre texte → null, jamais deviné.
 */
export function periodToISO(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (/^\d{4}$/.test(s)) return toISODate(`${s}-01-01`);
  const ym = s.match(/^(\d{4})-(\d{2})$/);
  if (ym) return toISODate(`${ym[1]}-${ym[2]}-01`);
  return toISODate(s);
}

const MONTHS_SHORT = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const MONTHS_LONG = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

/** Date d'un poste : « 2025 » au 1er janvier (précision annuelle), sinon « sept. 2025 ». */
export function monthYear(iso: string): string {
  const m = iso.match(ISO_DAY);
  if (!m) return iso;
  if (m[2] === "01" && m[3] === "01") return m[1];
  return `${MONTHS_SHORT[Number(m[2]) - 1]} ${m[1]}`;
}

/** « 12 mars 2026 », ou « 12 mars » si `withYear` est faux. */
export function dayMonth(iso: string, withYear = true): string {
  const m = iso.match(ISO_DAY);
  if (!m) return iso;
  const base = `${Number(m[3])} ${MONTHS_LONG[Number(m[2]) - 1]}`;
  return withYear ? `${base} ${m[1]}` : base;
}

/** « 12 mars » (année du jour) ou « 12 mars 2025 ». */
export function shortDate(iso: string, todayIso: string): string {
  return dayMonth(iso, iso.slice(0, 4) !== todayIso.slice(0, 4));
}

/** Échéance relative : « 3 j de retard », « hier », « aujourd'hui », « demain », « dans 5 j », sinon la date. */
export function dueLabel(dueIso: string, todayIso: string): string {
  const d = dayDiff(todayIso, dueIso);
  if (d < -1) return `${-d} j de retard`;
  if (d === -1) return "hier";
  if (d === 0) return "aujourd'hui";
  if (d === 1) return "demain";
  if (d < 14) return `dans ${d} j`;
  return shortDate(dueIso, todayIso);
}

/** Ancienneté d'un dernier échange : « aujourd'hui », « il y a 3 j », « il y a 2 mois », « il y a 1 an ». */
export function sinceLabel(days: number | null): string {
  if (days === null) return "jamais contacté";
  if (days <= 0) return "aujourd'hui";
  if (days === 1) return "hier";
  if (days < 45) return `il y a ${days} j`;
  if (days < 365) return `il y a ${Math.round(days / 30.4)} mois`;
  const y = Math.floor(days / 365);
  return `il y a ${y} an${y > 1 ? "s" : ""}`;
}
