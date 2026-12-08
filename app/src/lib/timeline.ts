/**
 * Suivi natif des candidatures — logique PURE (testée) : étapes d'une timeline,
 * mapping étape → colonne du kanban, étape courante, prochaine action et urgence.
 * Aucune donnée n'est perdue : le kanban existant se déduit de l'étape courante.
 */
import type { Venue } from "./user";
import { dossierSummary } from "./dossier";
import type { Application, ApplicationEvent, ApplicationStatus, ApplyStatus } from "./types";

export type Step =
  | "wishlist"
  | "prep_queued"
  | "prep_drafted"
  | "prep_ready"
  | "prep_approved"
  | "prep_submitting"
  | "prep_needs_human"
  | "sent"
  | "followed_up"
  | "replied"
  | "oa"
  /** Le test en ligne d'un entretien rattaché, noté passé (`interviews/outcome.ts`) : « à passer » est clos. */
  | "oa_done"
  | "phone_screen"
  | "tech_interview"
  | "final_round"
  | "offer"
  | "rejected"
  | "ghosted"
  | "ignored";

export const STEP_LABELS: Record<Step, string> = {
  wishlist: "Wishlist",
  prep_queued: "Dossier en préparation",
  prep_drafted: "Dossier à compléter",
  prep_ready: "Dossier à valider",
  prep_approved: "Dossier validé",
  prep_submitting: "Envoi en cours",
  prep_needs_human: "Dossier à corriger",
  sent: "Envoyée",
  followed_up: "Relancée",
  replied: "Réponse reçue",
  oa: "Test en ligne",
  oa_done: "Test en ligne passé",
  phone_screen: "Appel de présélection",
  tech_interview: "Entretien technique",
  final_round: "Dernier tour",
  offer: "Offre",
  rejected: "Refus",
  ghosted: "Sans nouvelles",
  ignored: "Ignorée",
};

/** Étapes que l'utilisateur peut ajouter en deux clics après l'envoi (répétables, datées). */
export const POST_SEND_STEPS: Step[] = ["oa", "phone_screen", "tech_interview", "final_round", "replied", "followed_up", "offer", "rejected", "ghosted"];

/** Mapping explicite étape → colonne du kanban existant. */
export const KANBAN_OF_STEP: Record<Step, ApplicationStatus> = {
  wishlist: "saved",
  prep_queued: "saved",
  prep_drafted: "saved",
  prep_ready: "saved",
  prep_approved: "saved",
  prep_submitting: "saved",
  prep_needs_human: "saved",
  sent: "applied",
  followed_up: "followed_up",
  replied: "replied",
  oa: "interview",
  oa_done: "interview",
  phone_screen: "interview",
  tech_interview: "interview",
  final_round: "interview",
  offer: "offer",
  rejected: "rejected",
  ghosted: "ghosted",
  ignored: "ignored",
};

export function isStep(v: string | null | undefined): v is Step {
  return typeof v === "string" && v in STEP_LABELS;
}

/** Étape de préparation correspondant à un apply_status. */
export function prepStep(applyStatus: ApplyStatus | null): Step | null {
  switch (applyStatus) {
    case "queued": return "prep_queued";
    case "drafted": return "prep_drafted";
    case "ready": return "prep_ready";
    case "approved": return "prep_approved";
    case "submitting": return "prep_submitting";
    case "needs_human": return "prep_needs_human";
    case "submitted": return "sent";
    case "failed": return "prep_needs_human";
    default: return null;
  }
}

/** Étape d'une carte héritée (avant la timeline) — miroir du backfill SQL de la migration 022. */
export function legacyStepFor(app: Pick<Application, "status" | "applyStatus">): Step {
  if (app.status === "saved") return prepStep(app.applyStatus) ?? "wishlist";
  const map: Record<Exclude<ApplicationStatus, "saved">, Step> = {
    applied: "sent",
    followed_up: "followed_up",
    replied: "replied",
    interview: "tech_interview",
    offer: "offer",
    rejected: "rejected",
    ghosted: "ghosted",
    ignored: "ignored",
  };
  return map[app.status];
}

/** Dernière étape datée (occurred_at le plus récent, puis created_at). */
export function latestEvent(events: ApplicationEvent[]): ApplicationEvent | null {
  if (events.length === 0) return null;
  return [...events].sort((a, b) => (b.occurredAt + b.createdAt).localeCompare(a.occurredAt + a.createdAt))[0];
}

/**
 * Étape de préparation RÉELLE : un dossier validé dont l'essai a relevé des champs à
 * régler est « à corriger », pas « validé » (même règle que la fiche, lib/dossier.ts).
 */
function realPrepStep(app: Application): Step | null {
  const prep = prepStep(app.applyStatus);
  if (prep === "prep_approved" && dossierSummary(app)?.state === "to_fix") return "prep_needs_human";
  return prep;
}

/** Les colonnes d'une issue : posées à la main (glisser la carte, « Refusé » de la fiche), elles n'écrivent pas d'étape. */
const OUTCOME_STATUSES: ReadonlySet<ApplicationStatus> = new Set(["rejected", "ghosted", "offer"]);

/** Étape courante : dernier événement, sinon l'état de préparation, sinon l'héritage du kanban. */
export function currentStepOf(app: Application, events: ApplicationEvent[]): Step {
  const last = latestEvent(events);
  const prep = realPrepStep(app);
  // Un dossier en cours (non envoyé) prime sur un événement « wishlist » antérieur.
  if (prep && prep !== "sent" && (!last || last.step === "wishlist" || last.step.startsWith("prep_"))) return prep;
  // Une issue posée à la main après la dernière étape (carte glissée en Refusé, étape « Candidaté ») :
  // la colonne du Pipeline fait foi — sinon Entreprises et Aujourd'hui la disaient encore en cours (28/10).
  if (last && isStep(last.step) && OUTCOME_STATUSES.has(app.status) && KANBAN_OF_STEP[last.step] !== app.status) {
    return legacyStepFor(app);
  }
  if (last && isStep(last.step)) return last.step;
  return prep ?? legacyStepFor(app);
}

/** Numéro d'un entretien technique (1, 2, …) = rang parmi les entretiens techniques passés. */
export function interviewIndex(events: ApplicationEvent[], event: ApplicationEvent): number {
  const same = events
    .filter((e) => e.step === "tech_interview")
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  return Math.max(1, same.findIndex((e) => e.id === event.id) + 1);
}

export function stepLabelFor(events: ApplicationEvent[], event: ApplicationEvent): string {
  const base = isStep(event.step) ? STEP_LABELS[event.step] : event.step;
  return event.step === "tech_interview" ? `${base} ${interviewIndex(events, event)}` : base;
}

export type Urgency = "overdue" | "today" | "week" | "later" | "none";
export const FOLLOW_UP_DAYS = 10;

export interface NextAction {
  label: string;
  dueAt: string | null; // ISO date (AAAA-MM-JJ)
  urgency: Urgency;
  /** Où « Reprendre » ramène : le dossier, l'exécuteur, un lien externe, ou la fiche. */
  resume: "dossier" | "runner" | "link" | "drawer";
  link: string | null;
}

const DAY = 86_400_000;
function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}
function addDays(iso: string, n: number): string {
  return new Date(new Date(dateOnly(iso) + "T00:00:00Z").getTime() + n * DAY).toISOString().slice(0, 10);
}
export function urgencyOf(dueAt: string | null, today: string): Urgency {
  if (!dueAt) return "none";
  const d = dateOnly(dueAt);
  if (d < today) return "overdue";
  if (d === today) return "today";
  return d <= addDays(today, 7) ? "week" : "later";
}
export function fmtDay(iso: string): string {
  return new Date(dateOnly(iso) + "T00:00:00Z").toLocaleDateString("fr-CH", { day: "numeric", month: "short", timeZone: "UTC" });
}

/**
 * Prochaine action lisible + échéance, à partir de l'étape courante, du dossier et des
 * événements. `null` = rien à faire (refus, sans nouvelles, ignorée, wishlist sans dossier).
 */
export function nextActionFor(app: Application, events: ApplicationEvent[], today: string, venue: Venue = "local"): NextAction | null {
  const step = currentStepOf(app, events);
  const last = latestEvent(events);
  const mk = (label: string, dueAt: string | null, resume: NextAction["resume"], link: string | null = null): NextAction => ({
    label, dueAt, urgency: urgencyOf(dueAt, today), resume, link,
  });
  // Préparation : un libellé court, le détail vit sur les champs du dossier.
  const summary = step.startsWith("prep_") ? dossierSummary(app, venue) : null;
  const toSettle = summary?.issues.length ?? 0;
  const settle = `${toSettle} champ${toSettle > 1 ? "s" : ""} à régler`;
  switch (step) {
    case "prep_queued":
      return mk("Dossier en préparation", today, "dossier");
    case "prep_drafted":
      return mk(toSettle > 0 ? settle : "Dossier à compléter", today, "dossier");
    case "prep_ready":
      return mk("Valider le dossier", today, "dossier");
    case "prep_approved":
      if (venue === "cloud") return mk(summary?.state === "ready_to_send" ? "Envoyer depuis la page de l'annonce" : "Lancer un essai à blanc", today, "runner");
      return mk(summary?.state === "ready_to_send" ? "Envoyer depuis ton Mac" : "Lancer l'essai à blanc sur ton Mac", today, "runner");
    case "prep_submitting":
      return mk("Envoi en cours", today, "runner");
    case "prep_needs_human":
      return mk(toSettle > 0 ? settle : "Finir l'envoi toi-même", today, "dossier");
    case "oa": {
      const due = last?.dueAt ?? null;
      return mk(due ? `Test en ligne à passer avant le ${fmtDay(due)}` : "Test en ligne à passer", due, "link", last?.link ?? null);
    }
    case "oa_done": {
      // Le test est passé : on attend la suite, comme après un entretien.
      const due = addDays(last?.occurredAt ?? today, FOLLOW_UP_DAYS);
      return mk(`Attendre la suite, relancer le ${fmtDay(due)}`, due, "drawer");
    }
    case "phone_screen":
    case "tech_interview":
    case "final_round": {
      const when = last?.occurredAt ?? null;
      if (when && dateOnly(when) >= today) {
        return mk(`${STEP_LABELS[step]} le ${fmtDay(when)}${last?.note ? ` — ${last.note.slice(0, 60)}` : ""}`, dateOnly(when), "link", last?.link ?? null);
      }
      const due = addDays(when ?? today, FOLLOW_UP_DAYS);
      return mk(`Attendre la suite, relancer le ${fmtDay(due)}`, due, "drawer");
    }
    case "sent":
    case "followed_up":
    case "replied": {
      const base = last?.occurredAt ?? app.lastContactAt ?? app.appliedAt ?? today;
      const due = addDays(base, FOLLOW_UP_DAYS);
      return mk(step === "replied" ? `Répondre / relancer le ${fmtDay(due)}` : `Relancer le ${fmtDay(due)}`, due, "drawer");
    }
    case "offer":
      return mk("Répondre à l'offre", last?.dueAt ? dateOnly(last.dueAt) : today, "drawer", last?.link ?? null);
    default:
      return null;
  }
}

export const URGENCY_ORDER: Record<Urgency, number> = { overdue: 0, today: 1, week: 2, later: 3, none: 4 };
export const URGENCY_LABEL: Record<Urgency, string> = { overdue: "en retard", today: "aujourd'hui", week: "cette semaine", later: "plus tard", none: "" };
