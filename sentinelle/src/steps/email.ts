/**
 * Étapes « email-link » (compte sans abonnement, avec faux scanner devant le clic) et
 * « email-code » (compte abonné, code de l'e-mail). Chacune demande UN e-mail de connexion.
 * Une connexion réussie devient la session du compte pour la suite du passage.
 */
import { newContext, safeUrl, shot } from "../browser.js";
import { type RunContext, StepError } from "../context.js";
import { followLink, loginByCode, loginByEmail, requestLoginEmail } from "../login.js";
import type { StepResult } from "../types.js";

export async function emailLink(run: RunContext): Promise<StepResult> {
  const t0 = Date.now();
  run.address("libre");
  const ctx = await newContext(run.browser);
  const outcome = await loginByEmail(run, ctx, "libre", { scanner: true });
  const base = { id: "email-link" as const, ms: Date.now() - t0, metrics: outcome.metrics };
  if (!outcome.loggedIn) {
    const result: StepResult = {
      ...base,
      status: "fail",
      detail: outcome.detail,
      screenshot: await shot(outcome.page),
      url: safeUrl(outcome.page.url()),
    };
    await ctx.close();
    return result;
  }
  await outcome.page.close();
  run.adopt("libre", ctx);
  const code = outcome.parsed?.code ? " Code présent dans l'e-mail." : " Pas de code dans l'e-mail.";
  return { ...base, status: "ok", detail: `${outcome.detail}${code}` };
}

export async function emailCode(run: RunContext): Promise<StepResult> {
  const t0 = Date.now();
  const address = run.address("abonne");
  const ctx = await newContext(run.browser);
  const page = await ctx.newPage();
  const metrics: Record<string, number> = {};
  const fail = async (detail: string): Promise<StepResult> => {
    const result: StepResult = {
      id: "email-code",
      status: "fail",
      ms: Date.now() - t0,
      detail,
      metrics,
      screenshot: await shot(page),
      url: safeUrl(page.url()),
    };
    await ctx.close();
    return result;
  };
  let req: Awaited<ReturnType<typeof requestLoginEmail>>;
  try {
    req = await requestLoginEmail(run, page, "abonne");
  } catch (err) {
    if (err instanceof StepError && err.status !== "fail") {
      await ctx.close();
      return { id: "email-code", status: err.status, ms: Date.now() - t0, detail: err.message, metrics };
    }
    return fail(err instanceof Error ? err.message : String(err));
  }
  metrics.request_ms = req.requestMs;
  metrics.delivery_ms = req.deliveryMs;

  if (!req.parsed.code) {
    const missing = "pas de code dans l'e-mail (le gabarit Supabase n'a pas `{{ .Token }}`)";
    if (run.cfg.requireCode) return fail(missing);
    // Le code n'existe pas encore : le lien du même e-mail garde la session du compte.
    if (!req.parsed.link) return fail(`${missing}, et aucun lien non plus`);
    const t = Date.now();
    const landed = await followLink(page, req.parsed.link);
    metrics.click_to_screen_ms = Date.now() - t;
    if (landed.path.startsWith("/login"))
      return fail(`${missing} ; le lien du même e-mail ne connecte pas non plus (/login?error=${landed.error ?? ""})`);
    await page.close();
    run.adopt("abonne", ctx);
    return {
      id: "email-code",
      status: "warn",
      ms: Date.now() - t0,
      detail: `${missing} : connexion faite par le lien (arrivée sur ${landed.path}).`,
      metrics,
    };
  }

  const t = Date.now();
  const outcome = await loginByCode(run, ctx, page, address, req.parsed.code);
  metrics.code_to_screen_ms = Date.now() - t;
  if (!outcome.loggedIn) return fail(outcome.detail);
  await page.close();
  run.adopt("abonne", ctx);
  return {
    id: "email-code",
    status: outcome.how === "écran" ? "ok" : "warn",
    ms: Date.now() - t0,
    detail:
      outcome.how === "écran"
        ? `connecté par le code tapé dans /login ; arrivée sur ${outcome.path} ; e-mail reçu en ${Math.round(req.deliveryMs / 1000)} s.`
        : `le code de l'e-mail connecte (vérifié par l'API), mais /login ne propose pas de champ pour le taper ; arrivée sur ${outcome.path}.`,
    metrics,
  };
}
