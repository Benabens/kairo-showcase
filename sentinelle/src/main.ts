/**
 * Un passage de la sentinelle (service cron Railway `kairo-sentinelle`, toutes les heures ;
 * docs/SENTINELLE.md). Enchaîne les étapes dues, garde l'historique en base, décide des alertes,
 * envoie le résumé du jour, range son état chiffré. Chaque étape a son délai ; le passage entier
 * aussi (Railway ne coupe jamais un cron qui traîne, il saute les suivants).
 *
 * Sortie 0 même quand Kairo est en panne (c'est l'alerte qui le dit, au 2e échec de suite) ;
 * sortie 1 seulement quand la sentinelle elle-même n'a pas pu tourner.
 */
import { acknowledgeAlerts, decide, digestKind } from "./alerts.js";
import { launchBrowser, scrubUrls } from "./browser.js";
import { type Config, loadConfig } from "./config.js";
import { RunContext, StepError } from "./context.js";
import { ResendInbox } from "./mail.js";
import { type Mail, recordRun, sendMail } from "./notify.js";
import { alertMail, type Captures, recoveredMail, reminderMail, weeklyMail } from "./render.js";
import { planRun } from "./schedule.js";
import { pushRun } from "./state.js";
import { callback } from "./steps/callback.js";
import { checkout } from "./steps/checkout.js";
import { emailCode, emailLink } from "./steps/email.js";
import { google } from "./steps/google.js";
import { landing } from "./steps/landing.js";
import { pages } from "./steps/pages.js";
import { crons, services } from "./steps/services.js";
import { wishlist } from "./steps/wishlist.js";
import { captureName, storeFor } from "./store.js";
import type { RunRecord, StepId, StepResult } from "./types.js";

const STEPS: Partial<Record<StepId, (run: RunContext) => Promise<StepResult>>> = {
  services: (run) => services(run),
  crons: (run) => crons(run),
  landing,
  google,
  callback: (run) => callback(run),
  "email-link": emailLink,
  "email-code": emailCode,
  checkout,
  pages,
  wishlist,
};

const STEP_CAP_MS = 4 * 60_000;

function log(event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
}

async function runStep(id: StepId, run: RunContext, deadline: number): Promise<StepResult> {
  const fn = STEPS[id];
  const t0 = Date.now();
  if (!fn) return { id, status: "skip", ms: 0, detail: "étape inconnue" };
  const budget = Math.min(STEP_CAP_MS, deadline - Date.now());
  if (budget <= 5000) return { id, status: "skip", ms: 0, detail: "délai du passage épuisé avant cette étape" };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<StepResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ id, status: "fail", ms: Date.now() - t0, detail: `l'étape n'a pas fini en ${Math.round(budget / 1000)} s` }),
      budget,
    );
  });
  // Un détail part au journal, en base et dans l'alerte : aucune adresse n'y garde ses paramètres.
  try {
    const result = await Promise.race([fn(run), timeout]);
    return { ...result, detail: scrubUrls(result.detail) };
  } catch (err) {
    if (err instanceof StepError) return { id, status: err.status, ms: Date.now() - t0, detail: scrubUrls(err.message) };
    const msg = scrubUrls(err instanceof Error ? (err.message.split("\n")[0] ?? "") : String(err)).slice(0, 240);
    return { id, status: "fail", ms: Date.now() - t0, detail: `erreur de la sentinelle : ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function main(cfg: Config = loadConfig()): Promise<number> {
  const started = new Date();
  const deadline = started.getTime() + cfg.deadlineMs;
  const store = storeFor(cfg);
  const state = await store.load().catch((err: Error) => {
    log("state.unreadable", { error: err.message });
    return null;
  });
  const memory = state ?? (await storeFor({ ...cfg, bucket: null }).load());
  const plan = planRun(cfg, memory, started);
  const durable = store.durable && state !== null;
  log("run.start", { steps: plan.steps, version: cfg.version, durable });

  const results: StepResult[] = Object.entries(plan.skipped).map(([id, why]) => ({ id: id as StepId, status: "skip", ms: 0, detail: why }));
  const browser = await launchBrowser();
  const run = new RunContext(cfg, browser, memory, cfg.resendReadKey ? new ResendInbox(cfg.resendReadKey) : null, started, durable);
  try {
    for (const id of plan.steps) {
      const result = await runStep(id, run, deadline);
      results.push(result);
      log("step", { id, status: result.status, ms: result.ms, detail: result.detail });
    }
    await run.keepSessions();
  } finally {
    await run.close();
    await browser.close().catch(() => undefined);
  }

  const record: RunRecord = {
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    ok: results.every((r) => r.status !== "fail"),
    steps: results.map(({ screenshot: _s, ...r }) => r),
    loginEmails: run.loginEmails,
  };

  // Historique en base (Réglages › Santé). Son échec est une étape comme une autre.
  const history: StepResult = await recordRun(cfg, record).then(
    (r): StepResult =>
      r === "recorded"
        ? { id: "history", status: "ok", ms: 0, detail: "passage enregistré en base." }
        : {
            id: "history",
            status: "skip",
            ms: 0,
            detail: r === "dry" ? "essai (SENTINELLE_DRY)" : "SUPABASE_URL / SUPABASE_ANON_KEY / SENTINELLE_RPC_SECRET absentes",
          },
    (err: Error): StepResult => ({ id: "history", status: "fail", ms: 0, detail: `historique non enregistré : ${err.message}` }),
  );
  if (!durable) {
    history.status = history.status === "fail" ? "fail" : "warn";
    history.detail += " État non durable (bucket ou clé absents, ou illisibles) : séries d'échecs et sessions oubliées à chaque passage.";
  }
  results.push(history);
  record.steps.push(history);
  record.ok = record.ok && history.status !== "fail";

  const decision = decide(memory, results, new Date(), cfg.failsBeforeAlert);
  pushRun(memory, record);
  const failures = Object.fromEntries(decision.alerts.map((a) => [a.id, memory.streaks[a.id]?.failures ?? cfg.failsBeforeAlert]));
  // Les captures d'une panne vont au bucket ; l'e-mail en donne un lien signé (plus de pièce jointe).
  const captures: Captures = {};
  if (!cfg.dry) {
    for (const a of decision.alerts) {
      if (!a.screenshot) continue;
      captures[a.id] =
        (await store.keepCapture(captureName(a.id, new Date()), a.screenshot, new Date()).catch((err: Error) => {
          log("capture.unsaved", { id: a.id, error: err.message });
          return null;
        })) ?? undefined;
    }
  }
  const outbox: Array<{ kind: "alert" | "recovered" | "weekly" | "reminder"; mail: Mail }> = [
    ...(decision.alerts.length
      ? [{ kind: "alert" as const, mail: alertMail(decision.alerts, failures, cfg.appUrl, new Date(), captures) }]
      : []),
    ...(decision.recovered.length ? [{ kind: "recovered" as const, mail: recoveredMail(decision.recovered, cfg.appUrl) }] : []),
  ];
  // Sans état durable, digestDay est oublié : le point du jour ne se fait qu'à son heure, pas à chaque passage.
  const kind = digestKind(memory, new Date(), cfg.digestHourUtc);
  if (kind && (durable || new Date().getUTCHours() === cfg.digestHourUtc)) {
    const mail = kind === "weekly" ? weeklyMail(memory, new Date(), cfg.appUrl) : reminderMail(memory, new Date(), cfg.appUrl);
    if (mail) outbox.push({ kind, mail });
    memory.digestDay = new Date().toISOString().slice(0, 10);
  }
  for (const item of outbox) {
    try {
      const delivery = await sendMail(cfg, item.mail);
      if (item.kind === "alert" && delivery.status === "accepted") acknowledgeAlerts(memory, decision.alerts, new Date());
      log("mail", { kind: item.kind, subject: item.mail.subject, ...delivery });
    } catch (err) {
      log("mail.failed", { kind: item.kind, subject: item.mail.subject, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // État illisible ce passage-ci (bucket en panne) : on ne l'écrase pas avec un état vide.
  if (!cfg.dry && state !== null) await store.save(memory).catch((err: Error) => log("state.unsaved", { error: err.message }));
  log("run.end", {
    ok: record.ok,
    ms: Date.now() - started.getTime(),
    alerts: decision.alerts.map((a) => a.id),
    recovered: decision.recovered,
  });
  return 0;
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("main.js") || entry.endsWith("main.ts")) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error("sentinelle : passage impossible", err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
