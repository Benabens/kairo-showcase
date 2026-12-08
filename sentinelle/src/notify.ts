/**
 * Les deux sorties vers l'extérieur : l'e-mail au propriétaire (Resend, `KAIRO_ALERT_TO`, jamais codée ici)
 * et la ligne d'historique en base (`sentinel_record`, migration 210 : clé anon + jeton partagé,
 * jamais la service-role). En `SENTINELLE_DRY=1`, rien ne part : le passage dit ce qu'il aurait envoyé.
 */
import type { Config } from "./config.js";
import { type RunRecord, STEP_LABELS } from "./types.js";

/** Un e-mail technique, toujours en HTML et en texte (gabarit commun, `templates.ts`). Plus de
 * pièce jointe : la capture d'une panne est un lien signé vers le bucket (`store.ts`). */
export interface Mail {
  subject: string;
  html: string;
  text: string;
}

type FetchLike = typeof fetch;

export type MailDelivery = { status: "accepted"; providerId: string } | { status: "dry" | "no-config" };

export async function sendMail(cfg: Config, mail: Mail, fetchImpl: FetchLike = fetch): Promise<MailDelivery> {
  if (cfg.dry) return { status: "dry" };
  if (!cfg.resendSendKey || !cfg.alertTo) return { status: "no-config" };
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.resendSendKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: cfg.opsFrom,
      to: [cfg.alertTo],
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Resend (envoi) a répondu ${res.status}`);
  const body = (await res.json().catch(() => ({}))) as { id?: unknown };
  if (typeof body.id !== "string" || !body.id) throw new Error("Resend (envoi) n'a pas fourni d'identifiant");
  return { status: "accepted", providerId: body.id };
}

/** Ce qui part en base : statuts, durées, phrases. Ni capture, ni adresse de page. */
export function runPayload(run: RunRecord, version: string): Record<string, unknown> {
  return {
    started_at: run.startedAt,
    finished_at: run.finishedAt,
    ok: run.ok,
    version,
    steps: run.steps.map((s) => ({
      id: s.id,
      status: s.status,
      label: STEP_LABELS[s.id],
      ms: Math.round(s.ms),
      detail: s.detail.slice(0, 300),
      metrics: s.metrics ?? {},
    })),
  };
}

export async function recordRun(cfg: Config, run: RunRecord, fetchImpl: FetchLike = fetch): Promise<"recorded" | "dry" | "no-config"> {
  if (cfg.dry) return "dry";
  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey || !cfg.rpcSecret) return "no-config";
  const res = await fetchImpl(`${cfg.supabaseUrl}/rest/v1/rpc/sentinel_record`, {
    method: "POST",
    headers: {
      apikey: cfg.supabaseAnonKey,
      authorization: `Bearer ${cfg.supabaseAnonKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ p_secret: cfg.rpcSecret, p_run: runPayload(run, cfg.version) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const code = ((await res.json().catch(() => ({}))) as { code?: string }).code ?? "";
    throw new Error(`sentinel_record a répondu ${res.status}${code ? ` (${code})` : ""}`);
  }
  return "recorded";
}
