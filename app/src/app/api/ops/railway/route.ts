/**
 * POST /api/ops/railway?token=… — webhook Railway (plantage, build raté, mémoire) → issue Sentry
 * → e-mail au propriétaire (règles d'alerte du projet kairo-app). Logique et garde-fous :
 * `lib/railway-webhook.ts`. Publique (Railway n'a pas de session) : secret exigé, 8 Ko au plus,
 * 60 événements par minute et par instance ; 401 sans le bon secret, 204 sinon.
 */
import * as Sentry from "@sentry/nextjs";
import { logEvent } from "@/lib/log";
import { alertFingerprint, alertMessage, parseRailwayEvent, tokenMatches } from "@/lib/railway-webhook";

export const runtime = "nodejs";

const MAX_BYTES = 8192;
const MAX_PER_MINUTE = 60;
let windowStart = 0;
let windowCount = 0;

function underCeiling(now: number): boolean {
  if (now - windowStart >= 60_000) {
    windowStart = now;
    windowCount = 0;
  }
  windowCount += 1;
  return windowCount <= MAX_PER_MINUTE;
}

const done = () => new Response(null, { status: 204 });

export async function POST(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token");
  if (!tokenMatches(token, process.env.KAIRO_OPS_WEBHOOK_SECRET)) {
    return new Response(null, { status: 401 });
  }
  if (!underCeiling(Date.now())) return done();

  const text = await request.text().catch(() => "");
  if (!text || text.length > MAX_BYTES) return done();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return done();
  }
  const alert = parseRailwayEvent(parsed);
  if (!alert) return done();

  logEvent(alert.alerting ? "error" : "info", "ops.railway", { ...alert });
  if (!alert.alerting) return done();
  Sentry.withScope((scope) => {
    scope.setTag("side", "ops");
    scope.setTag("service", alert.service);
    scope.setTag("railway_event", alert.type);
    scope.setTag("railway_env", alert.environment);
    scope.setFingerprint(alertFingerprint(alert, new Date()));
    Sentry.captureMessage(alertMessage(alert), "error");
  });
  await Sentry.flush(2000);
  return done();
}
