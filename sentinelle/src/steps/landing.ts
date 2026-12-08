/**
 * Étape « landing » : kairocareer.app répond, « Créer mon compte » et « Connexion » mènent à la
 * page de connexion de l'app, qui montre son formulaire et le bouton Google. Rien n'est envoyé.
 */
import { newContext, PageWatch, safeUrl, shot } from "../browser.js";
import type { RunContext } from "../context.js";
import { SEND_BUTTON } from "../login.js";
import type { StepResult } from "../types.js";

export const SIGNUP_LINK = /créer mon compte|create an account|get started/i;
export const SIGNIN_LINK = /^(connexion|log in)$/i;

export async function landing(run: RunContext): Promise<StepResult> {
  const { cfg } = run;
  const t0 = Date.now();
  const ctx = await newContext(run.browser);
  const page = await ctx.newPage();
  const watch = new PageWatch(page, [new URL(cfg.landingUrl).host, new URL(cfg.appUrl).host], cfg.consoleIgnore);
  const metrics: Record<string, number> = {};
  const problems: string[] = [];
  try {
    let t = Date.now();
    const res = await page.goto(cfg.landingUrl, { waitUntil: "load" });
    metrics.landing_ms = Date.now() - t;
    if (!res || res.status() >= 400) problems.push(`la landing répond ${res?.status() ?? "rien"}`);
    if (metrics.landing_ms > cfg.thresholds.landingMs)
      problems.push(`landing lente : ${metrics.landing_ms} ms (seuil ${cfg.thresholds.landingMs})`);

    const signup = page.getByRole("link", { name: SIGNUP_LINK }).first();
    const signin = page.getByRole("link", { name: SIGNIN_LINK }).first();
    const signinHref = await signin.getAttribute("href").catch(() => null);
    if (!(await signup.count())) problems.push("lien « Créer mon compte » absent");
    if (!signinHref) problems.push("lien « Connexion » absent");

    if (await signup.count()) {
      t = Date.now();
      await Promise.all([page.waitForURL((u) => u.host === new URL(cfg.appUrl).host, { timeout: 30_000 }), signup.click()]);
      await page.waitForLoadState("load");
      metrics.signup_to_login_ms = Date.now() - t;
      const here = new URL(page.url());
      if (here.pathname !== "/login") problems.push(`« Créer mon compte » mène à ${safeUrl(page.url())} au lieu de /login`);
      if (!(await page.locator("input[type='email']").count())) problems.push("/login sans champ e-mail");
      if (!(await page.getByRole("button", { name: SEND_BUTTON }).count()))
        problems.push("/login sans bouton « Recevoir un lien et un code »");
      if (!(await page.getByRole("button", { name: /continuer avec google/i }).count()))
        problems.push("/login sans bouton « Continuer avec Google »");
    }
    if (signinHref) {
      t = Date.now();
      await page.goto(new URL(signinHref, cfg.landingUrl).toString(), { waitUntil: "load" });
      metrics.signin_to_login_ms = Date.now() - t;
      if (new URL(page.url()).pathname !== "/login") problems.push(`« Connexion » mène à ${safeUrl(page.url())} au lieu de /login`);
    }
    problems.push(...watch.serverErrors.map((e) => `réponse ${e}`));
    if (problems.length) {
      return {
        id: "landing",
        status: "fail",
        ms: Date.now() - t0,
        detail: problems.join(" ; "),
        metrics,
        screenshot: await shot(page),
        url: safeUrl(page.url()),
      };
    }
    const warn = watch.consoleErrors.length ? ` Console : ${watch.consoleErrors[0]}` : "";
    return {
      id: "landing",
      status: watch.consoleErrors.length ? "warn" : "ok",
      ms: Date.now() - t0,
      detail: `landing en ${metrics.landing_ms} ms ; « Créer mon compte » et « Connexion » mènent à /login.${warn}`,
      metrics,
    };
  } finally {
    await ctx.close();
  }
}
