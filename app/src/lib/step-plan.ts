/**
 * Ajouter une étape datée à une candidature — logique PURE, celle de `store.addEvent` :
 * l'étape de la timeline, la carte recalculée depuis sa timeline (colonne, étape courante,
 * prochaine action, dates) et, pour un rendez-vous à venir, son échéance (clé `event:<étape>`,
 * docs/adr/0001). Le store l'applique (état optimiste + écritures) ; le rattachement d'un
 * entretien (`interviews/link.ts`) et le serveur MCP (copie générée, `mcp/src/kairo/generated/`)
 * passent par ici — une seule règle.
 */
import { echeanceOfStep } from "./agenda/timeline";
import type { EcheanceDraft } from "./agenda/echeance";
import { DEFAULT_TIME_ZONE, todayIn } from "./agenda/when";
import { KANBAN_OF_STEP, currentStepOf, nextActionFor, type Step } from "./timeline";
import type { Application, ApplicationEvent } from "./types";
import type { Venue } from "./user";

/** Ce que l'ajout d'une étape lit de l'état du compte. */
export interface StepContext {
  app: Application;
  /** La timeline de la candidature AVANT l'étape. */
  events: readonly ApplicationEvent[];
  /** L'entreprise de l'offre (titre de l'échéance). */
  company: string | null;
  venue: Venue;
  /** Maintenant (ISO) : date de l'étape par défaut, jour de la prochaine action. */
  now: string;
  /** La table des échéances est lue (migration 160) : un rendez-vous à venir y écrit le sien. */
  echeances: boolean;
}

export interface StepOptions {
  occurredAt?: string;
  dueAt?: string | null;
  note?: string | null;
  link?: string | null;
  source?: ApplicationEvent["source"];
  /** L'étape que la carte montre ensuite (par défaut, celle qu'on ajoute). */
  currentStep?: Step;
}

export interface StepPlan {
  event: ApplicationEvent;
  /** La candidature recalculée (même identifiant, même `updatedAt` : celui qu'on a lu). */
  application: Application;
  /** L'échéance du rendez-vous à venir, ou null. Son `applicationId` est celui de `ctx.app`. */
  echeance: EcheanceDraft | null;
}

const CONTACT_STEPS: readonly Step[] = ["sent", "followed_up", "replied"];

/**
 * Statut kanban + colonnes dérivées d'une candidature depuis sa timeline (`store.syncDerived`).
 * `today` = AAAA-MM-JJ (UTC, comme `nowIso().slice(0, 10)` dans le store).
 */
export function deriveApplication(
  app: Application,
  events: readonly ApplicationEvent[],
  forcedStep: Step | undefined,
  today: string,
  venue: Venue,
): Application {
  const list = [...events];
  const step = forcedStep ?? currentStepOf(app, list);
  const next = nextActionFor({ ...app, currentStep: step }, list, today, venue);
  const status = KANBAN_OF_STEP[step];
  return {
    ...app,
    status,
    currentStep: step,
    nextAction: next?.label ?? null,
    nextActionDate: next?.dueAt ?? null,
    nextDueAt: next?.dueAt ? `${next.dueAt}T00:00:00.000Z` : null,
    appliedAt: status === "applied" && app.appliedAt === null ? today : app.appliedAt,
    lastContactAt: CONTACT_STEPS.includes(step) ? today : app.lastContactAt,
  };
}

/** L'étape `step` ajoutée à la candidature, d'identifiant `id`. */
export function planStep(ctx: StepContext, step: Step, opts: StepOptions, id: string): StepPlan {
  const event: ApplicationEvent = {
    id,
    applicationId: ctx.app.id,
    step,
    occurredAt: opts.occurredAt ?? ctx.now,
    dueAt: opts.dueAt ?? null,
    note: opts.note?.trim() ? opts.note.trim() : null,
    link: opts.link?.trim() ? opts.link.trim() : null,
    source: opts.source ?? "manual",
    createdAt: ctx.now,
  };
  const application = deriveApplication(ctx.app, [event, ...ctx.events], opts.currentStep ?? step, ctx.now.slice(0, 10), ctx.venue);
  // Le jour de l'échéance se lit dans le fuseau du compte (celui de l'app, comme `store.addEvent`).
  const echeance = ctx.echeances ? echeanceOfStep(event, ctx.company, todayIn(DEFAULT_TIME_ZONE, new Date(ctx.now))) : null;
  return { event, application, echeance };
}
