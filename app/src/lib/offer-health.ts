/**
 * Offre retirée par l'employeur (migration 125, test réel du 17/10) — module pur.
 *
 * L'expiration est un fait de l'annonce, posé la nuit par `scraper/offers_health.py` : la page
 * répond 404, redirige vers une page d'erreur, dit « Page not found », l'annonce n'est plus
 * dans la liste de son board, ou c'est une reprise LinkedIn / Indeed trop ancienne. L'offre
 * n'est jamais supprimée : elle sort de l'Inbox et de la file « À envoyer », la fiche dit
 * quand et pourquoi, Kairo ne la prépare plus.
 */
import { AGGREGATOR_LABELS, aggregatorOf } from "./ats";
import { formatDateShort } from "./format";

export const EXPIRED_REASONS = [
  "absent_from_board",
  "api_gone",
  "http_gone",
  "error_redirect",
  "not_found_page",
  "copy_of_expired",
  "aggregator_age",
] as const;
export type ExpiredReason = (typeof EXPIRED_REASONS)[number];

export interface OfferExpiry {
  /** Quand Kairo a vu l'annonce retirée. */
  at: string;
  /** null : une raison que cette version de l'app ne connaît pas — l'offre reste retirée. */
  reason: ExpiredReason | null;
  /** Ce qui a été vu (« HTTP 404 »…), tel que la passe de nuit l'a écrit. */
  evidence: string | null;
}

/** Badge des listes (capitales réservées aux badges, par le style). */
export const EXPIRED_BADGE = "Retirée";

const WHY: Record<ExpiredReason, string> = {
  absent_from_board: "Elle n'est plus listée sur la page carrière de l'employeur.",
  api_gone: "La plateforme de recrutement ne la connaît plus.",
  http_gone: "Sa page n'existe plus.",
  error_redirect: "Sa page renvoie vers une page d'erreur.",
  not_found_page: "Sa page dit qu'elle n'existe plus.",
  copy_of_expired: "L'annonce de l'employeur dont elle est la copie a été retirée.",
  aggregator_age: "Reprise LinkedIn ou Indeed trop ancienne, sans annonce de l'employeur : présumée retirée.",
};

/** Une ligne de la base (`my_opportunity` / `opportunity`, colonnes de la 125) ; null : ouverte. */
export function parseExpiry(row: unknown): OfferExpiry | null {
  const r = (row ?? {}) as { expired_at?: unknown; expired_reason?: unknown; expired_evidence?: unknown };
  if (typeof r.expired_at !== "string" || !r.expired_at) return null;
  const reason = (EXPIRED_REASONS as readonly unknown[]).includes(r.expired_reason) ? (r.expired_reason as ExpiredReason) : null;
  const evidence = typeof r.expired_evidence === "string" && r.expired_evidence.trim() ? r.expired_evidence.trim() : null;
  return { at: r.expired_at, reason, evidence };
}

export function expiryHeadline(e: OfferExpiry): string {
  return `Annonce retirée le ${formatDateShort(e.at)}`;
}

export function expiryWhy(e: OfferExpiry): string {
  return e.reason ? WHY[e.reason] : "L'annonce ne répond plus.";
}

/* ------------------------------------------------------------------ */
/* Reprise d'agrégateur âgée : à vérifier (entreprises cibles, 175)    */
/* ------------------------------------------------------------------ */

/** Même seuil que la passe de nuit (`offers_health.AGGREGATOR_MAX_AGE_DAYS`, même témoin). */
export const AGGREGATOR_MAX_AGE_DAYS = 60;

/**
 * Les sources d'agrégateur de `liveness.AGGREGATOR_SOURCES` (témoin : scraper/tests/test_offers_health.py) ;
 * à défaut, l'hôte de l'annonce, LinkedIn ou Indeed (`ats.aggregatorOf`).
 */
export const AGGREGATOR_SOURCES: Readonly<Record<string, string>> = {
  linkedin: "LinkedIn",
  indeed: "Indeed",
  glassdoor: "Glassdoor",
  zip_recruiter: "ZipRecruiter",
  google: "Google",
};

function aggregatorName(source: string, url: string): string | null {
  const bySource = AGGREGATOR_SOURCES[source.split(":", 1)[0]];
  if (bySource) return bySource;
  const byHost = aggregatorOf(url);
  return byHost ? AGGREGATOR_LABELS[byHost] : null;
}

const DAY_MS = 86_400_000;

function dayMs(value: string | null | undefined): number | null {
  const day = String(value ?? "").slice(0, 10);
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Une reprise LinkedIn / Indeed encore ouverte dont la date la plus récente (publication,
 * première vue) a plus de 60 jours : la passe de nuit ne l'a pas fermée (elle ne lit que la tête
 * des comptes, et laisse ouverte la reprise d'une entreprise cible dont Kairo ne lit aucune page
 * carrière, `offers_health.Unread`) — rien ne dit qu'elle est close, rien ne dit qu'elle est
 * ouverte. null : pas une reprise, ou récente.
 */
export function agedCopy(
  offer: { source: string; url: string; postedAt: string | null; scrapedAt: string | null },
  nowMs: number,
): { platform: string; days: number } | null {
  const platform = aggregatorName(offer.source ?? "", offer.url ?? "");
  if (!platform) return null;
  const seen = [dayMs(offer.postedAt), dayMs(offer.scrapedAt)].filter((d): d is number => d !== null);
  if (seen.length === 0) return null;
  const today = dayMs(new Date(nowMs).toISOString());
  if (today === null) return null;
  const days = Math.floor((today - Math.max(...seen)) / DAY_MS);
  return days > AGGREGATOR_MAX_AGE_DAYS ? { platform, days } : null;
}

/** Badge et titre de l'avis de la fiche (capitales réservées aux badges, par le style). */
export const UNSURE_BADGE = "À vérifier";
export const UNSURE_HEADLINE = "Annonce peut-être close";

/** Ce que la fiche en dit. */
export function agedCopyNotice(company: string, aged: { platform: string; days: number }): string {
  return (
    `Reprise ${aged.platform} d'il y a ${aged.days} jours, sans annonce de ${company} dans Kairo. ` +
    "Vérifie sur l'annonce qu'elle est encore ouverte avant de préparer ta candidature."
  );
}
