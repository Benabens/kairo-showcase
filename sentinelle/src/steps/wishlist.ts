/**
 * Étape « wishlist » (compte ABONNÉ), une action réversible comme la ferait une personne : sur la
 * fiche d'une offre, « Ajouter à la Wishlist » (RPC `application_save`), puis « Annuler » dans le
 * message qui suit (suppression de la candidature, activité comprise). On vérifie ensuite que
 * l'offre est revenue telle quelle. Aucun autre bouton n'est touché (« Préparer la candidature »,
 * « Postuler », copilote : jamais).
 */
import type { Page } from "playwright";
import { PageWatch, safeUrl, shot } from "../browser.js";
import type { RunContext } from "../context.js";
import { offerCandidates, waitForApplication } from "../rest.js";
import type { StepResult } from "../types.js";

const ADD = /ajouter à la wishlist/i;

async function addButton(page: Page, url: string) {
  await page.goto(url, { waitUntil: "load" });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  const add = page.getByRole("button", { name: ADD }).first();
  return (await add.isVisible({ timeout: 5000 }).catch(() => false)) ? add : null;
}

export async function wishlist(run: RunContext): Promise<StepResult> {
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
  const fail = async (detail: string): Promise<StepResult> => ({
    id: "wishlist",
    status: "fail",
    ms: Date.now() - t0,
    detail,
    metrics,
    screenshot: await shot(page),
    url: safeUrl(page.url()),
  });
  try {
    const offers = await offerCandidates(cfg, ctx);
    let target: { id: string; button: NonNullable<Awaited<ReturnType<typeof addButton>>> } | null = null;
    let leftovers = 0;
    for (const id of offers.slice(0, 5)) {
      const button = await addButton(page, `${cfg.appUrl}/offres/${id}`);
      if (button) {
        target = { id, button };
        break;
      }
      leftovers += 1;
    }
    if (!target) return await fail(`aucune des ${Math.min(offers.length, 5)} offres essayées ne propose « Ajouter à la Wishlist »`);

    let t = Date.now();
    await target.button.click();
    const saved = await waitForApplication(cfg, ctx, target.id, true).catch(() => false);
    metrics.add_ms = Date.now() - t;
    if (!saved) return await fail("« Ajouter à la Wishlist » : aucune candidature visible en base après 20 s");

    const undo = page.getByRole("button", { name: /^annuler$/i }).first();
    if (!(await undo.isVisible({ timeout: 4000 }).catch(() => false))) {
      return await fail(
        "ajoutée à la Wishlist, mais le message « Annuler » n'est pas apparu : l'offre reste dans la Wishlist du compte sentinelle",
      );
    }
    t = Date.now();
    await undo.hover().catch(() => undefined);
    await undo.click();
    const removed = await waitForApplication(cfg, ctx, target.id, false).catch(() => false);
    metrics.undo_ms = Date.now() - t;
    if (!removed) return await fail("« Annuler » : la candidature reste visible en base après 20 s — l'offre reste dans la Wishlist");

    if (!(await addButton(page, `${cfg.appUrl}/offres/${target.id}`)))
      return await fail("après « Annuler », la fiche ne propose plus « Ajouter à la Wishlist » : l'offre est restée suivie");
    const problems = watch.problems();
    if (problems.length) return await fail(`ajout puis retrait faits, mais : ${problems.slice(0, 3).join(", ")}`);
    const rest = leftovers ? ` (${leftovers} offre(s) déjà suivie(s) d'un passage précédent, laissées telles quelles)` : "";
    return {
      id: "wishlist",
      status: leftovers ? "warn" : "ok",
      ms: Date.now() - t0,
      detail: `ajoutée à la Wishlist en ${(metrics.add_ms / 1000).toFixed(1)} s puis retirée par « Annuler »${rest}.`,
      metrics,
    };
  } finally {
    await page.close().catch(() => undefined);
  }
}
