/**
 * Étape « callback » : les routes de retour d'authentification répondent proprement à ce qu'un
 * vrai visiteur peut leur envoyer de travers (code expiré, consentement refusé, lien abîmé) :
 * une redirection vers /login avec sa raison, jamais une erreur 5xx ni une page blanche ; et un POST
 * de /auth/verify venu d'un autre site est refusé (403).
 */
import type { RunContext } from "../context.js";
import type { StepResult } from "../types.js";

interface Probe {
  path: string;
  /** Raisons acceptées dans `/login?error=…`. */
  reasons: string[];
  /** Une page 200 est acceptée aussi (la page « Se connecter à Kairo »). */
  page200: boolean;
  /** POST de formulaire (`/auth/verify`) ; `origin` : l'en-tête Origin qu'envoie le navigateur. */
  post?: { body: string; origin: "app" | "foreign" };
  /** Code attendu à la place d'une redirection (403 : POST d'un autre site refusé). */
  status?: number;
}

const BAD_LINK = "token_hash=sentinelle-jeton-invalide&type=email";

export const PROBES: Probe[] = [
  { path: "/auth/callback?code=sentinelle-code-invalide", reasons: ["oauth", "invalid"], page200: false },
  { path: "/auth/callback?error=access_denied&error_description=sentinelle", reasons: ["oauth"], page200: false },
  { path: "/auth/callback", reasons: ["invalid"], page200: false },
  // Depuis le 02/11 (lien-scanner), un GET de /auth/confirm montre une page avec un bouton (200) ;
  // seul le POST de ce bouton vers /auth/verify consomme le jeton.
  { path: `/auth/confirm?${BAD_LINK}`, reasons: ["invalid"], page200: true },
  { path: "/auth/verify", reasons: ["invalid", "used"], page200: false, post: { body: BAD_LINK, origin: "app" } },
  { path: "/auth/verify", reasons: [], page200: false, post: { body: BAD_LINK, origin: "foreign" }, status: 403 },
];

export function judge(probe: Probe, status: number, location: string | null, appUrl: string): string | null {
  if (status >= 500) return `${probe.path.split("?")[0]} répond ${status}`;
  if (probe.status !== undefined)
    return status === probe.status ? null : `${probe.path} (POST d'un autre site) répond ${status} au lieu de ${probe.status}`;
  if (status === 200 && probe.page200) return null;
  if (status < 300 || status >= 400 || !location) return `${probe.path.split("?")[0]} répond ${status} sans redirection`;
  const to = new URL(location, appUrl);
  if (to.origin !== appUrl || to.pathname !== "/login") return `${probe.path.split("?")[0]} renvoie vers ${to.origin}${to.pathname}`;
  const reason = to.searchParams.get("error");
  if (!reason || !probe.reasons.includes(reason))
    return `${probe.path.split("?")[0]} renvoie /login?error=${reason ?? "(rien)"} (attendu : ${probe.reasons.join(" ou ")})`;
  return null;
}

export async function callback(run: RunContext, fetchImpl: typeof fetch = fetch): Promise<StepResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  const metrics: Record<string, number> = {};
  for (const [i, probe] of PROBES.entries()) {
    const t = Date.now();
    try {
      const res = await fetchImpl(`${run.cfg.appUrl}${probe.path}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
        ...(probe.post
          ? {
              method: "POST",
              body: probe.post.body,
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                origin: probe.post.origin === "app" ? run.cfg.appUrl : "https://sentinelle-autre-site.example",
              },
            }
          : {}),
      });
      await res.arrayBuffer().catch(() => undefined);
      const problem = judge(probe, res.status, res.headers.get("location"), run.cfg.appUrl);
      if (problem) problems.push(problem);
    } catch (err) {
      problems.push(`${probe.path.split("?")[0]} injoignable (${err instanceof Error ? err.name : "erreur"})`);
    }
    metrics[`probe${i + 1}_ms`] = Date.now() - t;
  }
  return problems.length
    ? { id: "callback", status: "fail", ms: Date.now() - t0, detail: problems.join(" ; "), metrics }
    : {
        id: "callback",
        status: "ok",
        ms: Date.now() - t0,
        detail: `${PROBES.length - 1} retours invalides → /login avec leur raison, POST d'un autre site refusé (403), aucune erreur serveur.`,
        metrics,
      };
}
