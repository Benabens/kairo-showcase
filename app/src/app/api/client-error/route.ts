/**
 * POST /api/client-error — relais des erreurs d'écran vers le suivi côté serveur.
 *
 * Publique (une erreur peut survenir sur /login, avant toute session), donc bornée :
 * même origine exigée, 2 Ko au plus, champs normalisés, et un plafond par instance
 * pour qu'un script ne puisse pas épuiser le quota du suivi d'erreurs. Répond toujours
 * 204 : rien à apprendre pour l'appelant.
 */
import * as Sentry from "@sentry/nextjs";
import { normalizeClientError } from "@/lib/client-error";
import { logEvent } from "@/lib/log";
import { sameOrigin } from "@/lib/same-origin";

export const runtime = "nodejs";

const MAX_BYTES = 2048;
const MAX_PER_MINUTE = 30;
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
  if (!sameOrigin(request)) return done();
  if (!underCeiling(Date.now())) return done();

  const text = await request.text().catch(() => "");
  if (!text || text.length > MAX_BYTES) return done();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return done();
  }
  const report = normalizeClientError(parsed);
  if (!report) return done();

  logEvent("error", "client.error", { ...report });
  Sentry.withScope((scope) => {
    scope.setTag("side", "client");
    scope.setTag("path", report.path);
    if (report.digest) scope.setTag("digest", report.digest);
    scope.setFingerprint(["client", report.name, report.message]);
    Sentry.captureMessage(`${report.name}: ${report.message}`, "error");
  });
  return done();
}
