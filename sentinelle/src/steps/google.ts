/**
 * Étape « google » : /login → « Continuer avec Google » → Supabase `/auth/v1/authorize` →
 * accounts.google.com. On lit le client OAuth, l'adresse de retour et le PKCE (le cookie du
 * vérificateur doit être posé sur l'app avant le départ, sinon le retour échoue), puis le texte de
 * l'écran de Google. On ne saisit rien, on ne clique rien chez Google : la sentinelle s'arrête là.
 */
import { newContext, safeUrl, shot, visibleText } from "../browser.js";
import type { RunContext } from "../context.js";
import { checkGoogleRedirect, readGoogleScreen } from "../google.js";
import type { StepResult } from "../types.js";

export async function google(run: RunContext): Promise<StepResult> {
  const { cfg } = run;
  const t0 = Date.now();
  const ctx = await newContext(run.browser);
  const page = await ctx.newPage();
  let authorize: string | null = null;
  let firstGoogle: string | null = null;
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (!authorize && u.pathname.endsWith("/auth/v1/authorize")) authorize = r.url();
    if (!firstGoogle && u.host === "accounts.google.com") firstGoogle = r.url();
  });
  try {
    await page.goto(`${cfg.appUrl}/login`, { waitUntil: "domcontentloaded" });
    const t = Date.now();
    await Promise.all([
      page.waitForURL((u) => u.host === "accounts.google.com", { timeout: 30_000 }),
      page.getByRole("button", { name: /continuer avec google/i }).click(),
    ]).catch(() => undefined);
    const metrics = { to_google_ms: Date.now() - t };
    if (!firstGoogle) {
      const said = (await visibleText(page).catch(() => "")).slice(0, 160);
      return {
        id: "google",
        status: "fail",
        ms: Date.now() - t0,
        detail: `« Continuer avec Google » ne mène pas à Google en 30 s (page : ${safeUrl(page.url())}${said ? ` — « ${said} »` : ""})`,
        metrics,
        screenshot: await shot(page),
        url: safeUrl(page.url()),
      };
    }
    const check = checkGoogleRedirect(firstGoogle, authorize, {
      appOrigin: cfg.appUrl,
      supabaseOrigin: cfg.supabaseUrl,
      clientId: cfg.google.clientId,
      redirectUri: cfg.google.redirectUri,
    });
    const appHost = new URL(cfg.appUrl).hostname;
    const verifier = (await ctx.cookies()).some((c) => c.domain.replace(/^\./, "") === appHost && c.name.endsWith("-code-verifier"));
    if (!verifier) check.problems.push("aucun cookie de vérificateur PKCE sur l'app au départ : le retour de Google échouera");

    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    const screen = readGoogleScreen(await visibleText(page).catch(() => ""));
    if (check.problems.length) {
      return {
        id: "google",
        status: "fail",
        ms: Date.now() - t0,
        detail: check.problems.join(" ; "),
        metrics,
        screenshot: await shot(page),
        url: safeUrl(page.url()),
      };
    }
    const unchecked = cfg.google.clientId ? "" : " (client OAuth attendu non réglé : SENTINELLE_GOOGLE_CLIENT_ID)";
    if (screen === "kairo") {
      return {
        id: "google",
        status: cfg.google.clientId ? "ok" : "warn",
        ms: Date.now() - t0,
        detail: `départ vers Google correct, l'écran de Google affiche « Kairo »${unchecked}.`,
        metrics,
      };
    }
    return {
      id: "google",
      status: "warn",
      ms: Date.now() - t0,
      detail:
        screen === "blocked"
          ? `départ vers Google correct${unchecked} ; Google refuse d'afficher son écran à un navigateur automatisé (rien n'est tenté au-delà).`
          : `départ vers Google correct${unchecked}, mais l'écran de Google ne montre pas « Kairo ».`,
      metrics,
      screenshot: await shot(page),
      url: safeUrl(page.url()),
    };
  } finally {
    await ctx.close();
  }
}
