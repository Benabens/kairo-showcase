/**
 * Les e-mails de la sentinelle, sur le gabarit commun des e-mails techniques (`templates.ts`) :
 * « Panne » (étapes, phrase, temps, lien vers la capture), « Rétabli », la semaine du lundi, et un
 * rappel les autres jours seulement quand une étape alertée est encore rouge. Du texte et des
 * chiffres ; jamais un lien de connexion, un code ou une adresse de compte.
 */
import type { Mail } from "./notify.js";
import type { State } from "./state.js";
import { type Line, opsMail } from "./templates.js";
import { type RunRecord, STEP_LABELS, type StepId, type StepResult } from "./types.js";

export function seconds(ms: number): string {
  return ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
}

const DAY_MS = 24 * 3600_000;
const NOTE = "Sentinelle : un passage par heure, service Railway kairo-sentinelle (docs/SENTINELLE.md).";

function day(d: Date): string {
  return new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(d);
}

function moment(d: Date): string {
  const time = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(d);
  return `${day(d)}, ${time} UTC`;
}

function health(appUrl: string) {
  return { label: "Ouvrir Réglages › Santé", href: `${appUrl}/reglages#sante` };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n > 1 ? many : one}`;
}

/** Captures gardées dans le bucket : étape → lien signé (7 jours). Sans bucket : rien. */
export type Captures = Partial<Record<StepId, string>>;

export function alertMail(
  steps: StepResult[],
  failures: Partial<Record<StepId, number>>,
  appUrl: string,
  at: Date,
  captures: Captures = {},
): Mail {
  const names = steps.map((s) => STEP_LABELS[s.id]).join(", ");
  return opsMail({
    subject: `Panne : ${names}`,
    aside: day(at),
    title: steps.length > 1 ? `${steps.length} étapes en panne` : "Une étape en panne",
    why: `La sentinelle a vu ${steps.length > 1 ? "ces étapes échouer" : "cette étape échouer"} deux passages de suite (dernier passage : ${moment(at)}).`,
    items: steps.map((s) => {
      const lines: Line[] = [s.detail, `${plural(failures[s.id] ?? 2, "échec", "échecs")} de suite · durée de l'étape ${seconds(s.ms)}`];
      if (s.url) lines.push(`Page : ${s.url}`);
      const shot = captures[s.id];
      if (shot) lines.push({ href: shot, text: "Voir la capture (lien valable 7 jours)" });
      else if (s.screenshot) lines.push("Capture prise mais non gardée (bucket absent ou en panne).");
      return { label: STEP_LABELS[s.id], lines };
    }),
    paragraphs: ["Un e-mail « Rétabli » partira au premier passage au vert."],
    button: health(appUrl),
    note: NOTE,
  });
}

export function recoveredMail(ids: StepId[], appUrl: string, at: Date = new Date()): Mail {
  const names = ids.map((id) => STEP_LABELS[id]).join(", ");
  return opsMail({
    subject: `Rétabli : ${names}`,
    aside: day(at),
    title: "De nouveau au vert",
    why: `${names} : ${ids.length > 1 ? "ces étapes sont repassées" : "l'étape est repassée"} au vert à ce passage.`,
    button: health(appUrl),
    note: NOTE,
  });
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  if (v.length === 0) return 0;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? (v[mid] as number) : ((v[mid - 1] as number) + (v[mid] as number)) / 2;
}

export interface StepSummary {
  id: StepId;
  runs: number;
  ok: number;
  fail: number;
  warn: number;
  medianMs: number;
  maxMs: number;
  lastProblem: string | null;
}

export function summarize(runs: RunRecord[], since: Date): StepSummary[] {
  const recent = runs.filter((r) => Date.parse(r.startedAt) >= since.getTime());
  const by = new Map<StepId, StepSummary & { times: number[] }>();
  for (const run of recent) {
    for (const s of run.steps) {
      if (s.status === "skip") continue;
      const cur = by.get(s.id) ?? { id: s.id, runs: 0, ok: 0, fail: 0, warn: 0, medianMs: 0, maxMs: 0, lastProblem: null, times: [] };
      cur.runs += 1;
      cur[s.status] += 1;
      cur.times.push(s.ms);
      if (s.status !== "ok") cur.lastProblem = s.detail;
      by.set(s.id, cur);
    }
  }
  return [...by.values()].map(({ times, ...s }) => ({ ...s, medianMs: median(times), maxMs: Math.max(0, ...times) }));
}

/** Étapes alertées et encore rouges (rappelées tant qu'elles le restent). */
export function stillRed(state: State): StepId[] {
  return Object.entries(state.streaks)
    .filter(([, s]) => s?.lastStatus === "fail" && s.alertedAt !== null)
    .map(([id]) => id as StepId);
}

/**
 * La semaine du lundi : passages au vert, ce qui est encore rouge. Le détail d'abord pour les étapes
 * qui ont échoué ou averti ; les autres, toujours au vert, tiennent en une ligne chacune.
 */
export function weeklyMail(state: State, now: Date, appUrl: string): Mail {
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const runs = state.runs.filter((r) => Date.parse(r.startedAt) >= since.getTime());
  const green = runs.filter((r) => r.ok).length;
  const red = stillRed(state).map((id) => STEP_LABELS[id]);
  const emails = runs.reduce((n, r) => n + r.loginEmails, 0);
  const steps = summarize(state.runs, since);
  const calm = steps.filter((s) => s.fail === 0 && s.warn === 0);
  return opsMail({
    subject: `Sentinelle : ${green}/${runs.length} passages au vert cette semaine${red.length ? ` — ${red.length} en panne` : ""}`,
    aside: `semaine au ${day(now)}`,
    title: "La semaine de la sentinelle",
    why: red.length ? `Encore en panne : ${red.join(", ")}.` : `Rien en panne en ce moment ; ${green} passages au vert sur ${runs.length}.`,
    items: [
      ...steps
        .filter((s) => !calm.includes(s))
        .map((s) => ({
          label: STEP_LABELS[s.id],
          lines: [
            `Au vert ${s.ok}/${s.runs} · ${plural(s.fail, "échec", "échecs")} · ${plural(s.warn, "avertissement", "avertissements")}`,
            `Durée médiane ${seconds(s.medianMs)} · au plus ${seconds(s.maxMs)}`,
            ...(s.lastProblem ? [`Dernier signal : ${s.lastProblem}`] : []),
          ],
        })),
      ...(calm.length
        ? [
            {
              label: "Au vert à chaque passage",
              lines: calm.map((s) => `${STEP_LABELS[s.id]} · médiane ${seconds(s.medianMs)}, au plus ${seconds(s.maxMs)}`),
            },
          ]
        : []),
    ],
    paragraphs: [
      `E-mails de connexion demandés par la sentinelle : ${emails} (quota Resend : chaque e-mail compte deux fois, à l'envoi et à la réception).`,
      `Le détail heure par heure : Réglages › Santé, ${appUrl}/reglages#sante.`,
    ],
    // Un rapport, pas une action : pas de bouton (plan des e-mails v2, e-mail 8).
    note: NOTE,
  });
}

/** Les autres jours : seulement si une étape alertée est encore rouge (sinon, aucun e-mail). */
export function reminderMail(state: State, now: Date, appUrl: string): Mail | null {
  const red = stillRed(state);
  if (red.length === 0) return null;
  const last = (id: StepId) =>
    [...state.runs]
      .reverse()
      .flatMap((r) => r.steps)
      .find((s) => s.id === id && s.status === "fail");
  return opsMail({
    subject: `Toujours en panne : ${red.map((id) => STEP_LABELS[id]).join(", ")}`,
    aside: day(now),
    title: "Toujours en panne",
    why: `${red.length > 1 ? "Ces étapes sont encore rouges" : "Cette étape est encore rouge"} depuis l'alerte : rappel une fois par jour, tant que ça dure.`,
    items: red.map((id) => {
      const streak = state.streaks[id];
      const since = streak?.alertedAt ? `Alertée ${moment(new Date(streak.alertedAt))}` : "Alertée";
      return {
        label: STEP_LABELS[id],
        lines: [
          `${since} · ${plural(streak?.failures ?? 0, "échec", "échecs")} de suite`,
          ...(last(id)?.detail ? [last(id)?.detail as string] : []),
        ],
      };
    }),
    button: health(appUrl),
    note: NOTE,
  });
}
