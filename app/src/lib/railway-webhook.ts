/**
 * Webhook Railway → alerte (docs/OBSERVABILITY.md § Services Railway).
 *
 * Railway poste un événement à chaque plantage, échec de build ou manque de mémoire d'un
 * service du projet `kairo`. On n'en garde que des étiquettes bornées (type, service,
 * environnement) : la route en fait une issue Sentry groupée par service, par type et par
 * SEMAINE (`alertFingerprint`), et la règle d'alerte écrit au propriétaire à la première occurrence de la
 * semaine — une issue restée ouverte ne rend donc pas muet un plantage de la semaine suivante —
 * puis au pic (> 20 en 1 h : redémarrages en boucle d'un service continu).
 *
 * Le secret voyage dans l'adresse (`?token=`) : l'outil de création du webhook ne pose pas
 * d'en-tête. Comparaison en temps constant ; aucun secret configuré = route fermée.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export const RAILWAY_ALERT_EVENTS = [
  "Deployment.crashed",
  "Deployment.failed",
  "Deployment.oom_killed",
] as const;

export type RailwayAlert = {
  type: string;
  service: string;
  environment: string;
  /** Événement d'alerte (plantage, build, mémoire) ; les autres sont acceptés et ignorés. */
  alerting: boolean;
};

const LABEL = /^[\w.\- ]{1,64}$/;

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && LABEL.test(value) ? value : fallback;
}

function pick(source: unknown, ...path: string[]): unknown {
  let cur: unknown = source;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Lit un événement Railway (forme `resource.service.name` ou l'ancienne `service.name`). */
export function parseRailwayEvent(body: unknown): RailwayAlert | null {
  if (!body || typeof body !== "object") return null;
  const type = label(pick(body, "type"), "");
  if (!type) return null;
  const service = label(pick(body, "resource", "service", "name") ?? pick(body, "service", "name"), "inconnu");
  const environment = label(
    pick(body, "resource", "environment", "name") ?? pick(body, "environment", "name"),
    "inconnu",
  );
  const alerting = (RAILWAY_ALERT_EVENTS as readonly string[]).includes(type);
  return { type, service, environment, alerting };
}

/** Le jeton de l'adresse correspond-il au secret ? (temps constant, secret vide = refus) */
export function tokenMatches(given: string | null, secret: string | undefined): boolean {
  if (!secret || !given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

/** Phrase de l'alerte, lisible dans l'objet de l'e-mail de Sentry. */
export function alertMessage(alert: RailwayAlert): string {
  const what =
    alert.type === "Deployment.crashed"
      ? "a planté"
      : alert.type === "Deployment.oom_killed"
        ? "a manqué de mémoire"
        : alert.type === "Deployment.failed"
          ? "n'a pas pu être déployé"
          : `événement ${alert.type}`;
  return `Railway : ${alert.service} ${what} (${alert.environment})`;
}

/** Semaine ISO (« 2026-W49 ») : un service qui plante tous les jours écrit une fois par semaine. */
export function isoWeek(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function alertFingerprint(alert: RailwayAlert, now: Date): string[] {
  return ["railway", alert.service, alert.type, isoWeek(now)];
}
