/**
 * Qui prévenir, et quand. Une étape alerte à son `failsBeforeAlert`-ième échec de suite (2 par
 * défaut : un raté isolé du réseau ne réveille personne), une seule fois par série ; quand elle
 * repasse au vert après une alerte, un e-mail « rétabli ». Un « skip » ne compte ni pour ni contre.
 * Une étape restée rouge est rappelée une fois par jour, pas toutes les heures ; le lundi, la
 * semaine en chiffres (aucun e-mail les autres jours quand tout est vert).
 */
import type { State, Streak } from "./state.js";
import type { StepId, StepResult } from "./types.js";

export interface Decision {
  /** Étapes qui viennent d'atteindre le seuil : un e-mail d'alerte (avec leurs captures). */
  alerts: StepResult[];
  /** Étapes alertées qui repassent au vert : un e-mail « rétabli ». */
  recovered: StepId[];
  /** Étapes rouges déjà alertées (rappelées une fois par jour). */
  stillFailing: StepId[];
}

export function decide(state: State, results: StepResult[], now: Date, failsBeforeAlert: number): Decision {
  const decision: Decision = { alerts: [], recovered: [], stillFailing: [] };
  const at = now.toISOString();
  for (const r of results) {
    if (r.status === "skip") continue;
    const prev: Streak = state.streaks[r.id] ?? { failures: 0, alertedAt: null, lastStatus: "skip", lastAt: at };
    if (r.status === "fail") {
      const failures = prev.failures + 1;
      if (prev.alertedAt === null && failures >= failsBeforeAlert) {
        decision.alerts.push(r);
      } else if (prev.alertedAt !== null) {
        decision.stillFailing.push(r.id);
      }
      state.streaks[r.id] = { failures, alertedAt: prev.alertedAt, lastStatus: "fail", lastAt: at };
    } else {
      if (prev.alertedAt !== null) decision.recovered.push(r.id);
      state.streaks[r.id] = { failures: 0, alertedAt: null, lastStatus: r.status, lastAt: at };
    }
  }
  return decision;
}

/** Une décision ne devient « déjà alertée » qu'après acceptation par le fournisseur d'e-mail.
 * Sans cet acquittement, le passage suivant réessaie au lieu de perdre l'alerte. */
export function acknowledgeAlerts(state: State, alerts: readonly StepResult[], now: Date): void {
  const at = now.toISOString();
  for (const alert of alerts) {
    const streak = state.streaks[alert.id];
    if (streak?.lastStatus === "fail" && streak.alertedAt === null) streak.alertedAt = at;
  }
}

/** Le point du jour, au premier passage après l'heure dite, une fois par jour (UTC) : la semaine
 * le lundi (décision produit, 24/11/2026), un rappel les autres jours — envoyé seulement si une
 * étape alertée est encore rouge (`reminderMail`). */
export function digestKind(state: State, now: Date, digestHourUtc: number): "weekly" | "reminder" | null {
  if (now.getUTCHours() < digestHourUtc || state.digestDay === now.toISOString().slice(0, 10)) return null;
  return now.getUTCDay() === 1 ? "weekly" : "reminder";
}
