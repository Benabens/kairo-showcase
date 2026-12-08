/**
 * Étape « pages » (compte ABONNÉ) : chaque écran s'ouvre sur sa propre adresse (pas de renvoi vers
 * /login, /abonnement ou /bienvenue), sans réponse 5xx de Kairo ni erreur de console, sans l'écran
 * « Quelque chose a lâché », sous le seuil de temps. Ouvrir ces écrans ne lance aucune IA (relevé
 * du 02/11 : seuls des clics explicites enfilent un travail payant — aucun n'est fait ici).
 */
import type { Page } from "playwright";
import { PageWatch, safeUrl, shot, visibleText } from "../browser.js";
import type { RunContext } from "../context.js";
import { offerCandidates } from "../rest.js";
import type { StepResult } from "../types.js";

export const SCREENS: Array<{ path: string; name: string; key: string }> = [
  { path: "/", name: "Aujourd'hui", key: "today_ms" },
  { path: "/inbox", name: "Inbox", key: "inbox_ms" },
  { path: "/offres/:id", name: "Fiche d'offre", key: "offer_ms" },
  { path: "/pipeline", name: "Pipeline", key: "pipeline_ms" },
  { path: "/entreprises", name: "Entreprises", key: "entreprises_ms" },
  { path: "/entrainement", name: "Entraînement", key: "entrainement_ms" },
  { path: "/courrier", name: "Courrier", key: "courrier_ms" },
  { path: "/cv", name: "Mon CV", key: "cv_ms" },
];

const BROKEN = /Quelque chose a lâché|La fiche n'a pas pu être lue|Application error/i;

async function open(page: Page, url: string, maxMs: number): Promise<{ ms: number; status: number | null }> {
  const t = Date.now();
  const res = await page.goto(url, { waitUntil: "load", timeout: Math.max(maxMs * 2, 30_000) });
  // Le cadre part tout de suite (streaming) : on attend que les données aient fini d'arriver.
  await page.waitForLoadState("networkidle", { timeout: maxMs }).catch(() => undefined);
  return { ms: Date.now() - t, status: res?.status() ?? null };
}

export async function pages(run: RunContext): Promise<StepResult> {
  const { cfg } = run;
  const t0 = Date.now();
  const ctx = await run.session("abonne");
  const page = await ctx.newPage();
  const watch = new PageWatch(
    page,
    [new URL(cfg.appUrl).host, cfg.supabaseUrl ? new URL(cfg.supabaseUrl).host : ""].filter(Boolean),
    cfg.consoleIgnore,
  );
  const metrics: Record<string, number> = {};
  const problems: string[] = [];
  let firstBroken: { screenshot?: Buffer; url: string } | null = null;
  try {
    const offers = await offerCandidates(cfg, ctx).catch((err: Error) => {
      problems.push(`aucune offre à ouvrir : ${err.message}`);
      return [] as string[];
    });
    for (const screen of SCREENS) {
      if (screen.path.includes(":id") && offers.length === 0) {
        if (!problems.some((p) => p.startsWith("aucune offre")))
          problems.push("aucune offre ouverte visible par le compte : fiche non testée");
        continue;
      }
      const path = screen.path.replace(":id", offers[0] ?? "");
      watch.reset();
      let seen: string[] = [];
      try {
        const { ms, status } = await open(page, `${cfg.appUrl}${path}`, cfg.thresholds.pageMs);
        metrics[screen.key] = ms;
        const landed = new URL(page.url()).pathname;
        if (landed !== path) seen.push(`renvoyé vers ${landed}`);
        if (status !== null && status >= 400) seen.push(`page ${status}`);
        if (BROKEN.test(await visibleText(page).catch(() => ""))) seen.push("écran d'erreur affiché");
        if (ms > cfg.thresholds.pageMs) seen.push(`lente : ${(ms / 1000).toFixed(1)} s (seuil ${cfg.thresholds.pageMs / 1000} s)`);
        seen.push(...watch.problems());
      } catch (err) {
        seen = [`ne s'ouvre pas (${err instanceof Error ? err.message.split("\n")[0]?.slice(0, 120) : "erreur"})`];
      }
      if (seen.length) {
        problems.push(`${screen.name} : ${seen.slice(0, 3).join(", ")}`);
        firstBroken ??= { screenshot: await shot(page), url: safeUrl(page.url()) };
      }
    }
    const times = SCREENS.map((s) => metrics[s.key])
      .filter((v): v is number => typeof v === "number")
      .sort((a, b) => b - a);
    if (problems.length) {
      return {
        id: "pages",
        status: "fail",
        ms: Date.now() - t0,
        detail: problems.join(" ; "),
        metrics,
        screenshot: firstBroken?.screenshot,
        url: firstBroken?.url,
      };
    }
    return {
      id: "pages",
      status: "ok",
      ms: Date.now() - t0,
      detail: `${SCREENS.length} écrans ouverts sans erreur ; le plus lent en ${((times[0] ?? 0) / 1000).toFixed(1)} s.`,
      metrics,
    };
  } finally {
    await page.close().catch(() => undefined);
  }
}
