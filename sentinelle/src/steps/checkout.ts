/**
 * Étape « checkout » (compte SANS abonnement) : l'app le garde sur /abonnement (paywall), la page
 * montre les deux prix, « S'abonner » ouvre une page Stripe Checkout en mode LIVE (identifiant
 * `cs_live_…`) au bon montant. La sentinelle s'arrête sur la page de Stripe : aucune carte, aucun
 * paiement. La session de paiement ouverte expire seule (24 h) ; aucun client Stripe n'est créé
 * tant qu'elle n'est pas payée. Mensuel les heures paires, annuel les heures impaires.
 */

import type { Page } from "playwright";
import { normalizeVisibleText, PageWatch, renderedFrameTexts, safeUrl, shot, visibleText } from "../browser.js";
import type { RunContext } from "../context.js";
import type { StepResult } from "../types.js";

export const PRICES = {
  monthly: { radio: /mensuel/i, page: /\b9\s€/, stripe: stripeAmount(9) },
  yearly: { radio: /annuel/i, page: /\b79\s€/, stripe: stripeAmount(79) },
};

/** Stripe localise le montant : `79,00 €`, `€79.00` ou `79,00 EUR`. */
export function stripeAmount(amount: number): RegExp {
  return new RegExp(`(?<![\\d.,])(?:(?:€|EUR)\\s*${amount}(?:[.,]00)?|${amount}(?:[.,]00)?\\s*(?:€|EUR))(?![\\d.,])`, "i");
}

/** Attend le total réellement rendu, frames et shadow DOM compris. */
async function stripeTextsOnPage(page: Page, amount: number, timeoutMs = 25_000): Promise<string[]> {
  const until = Date.now() + timeoutMs;
  let texts: string[] = [];
  do {
    texts = await renderedFrameTexts(page);
    if (stripePriceShown(texts, amount)) return texts;
    await page.waitForTimeout(Math.min(250, Math.max(0, until - Date.now())));
  } while (Date.now() < until);
  return renderedFrameTexts(page);
}

export async function stripePriceShownOnPage(page: Page, amount: number, timeoutMs = 25_000): Promise<boolean> {
  return stripePriceShown(await stripeTextsOnPage(page, amount, timeoutMs), amount);
}

export function stripePriceShown(texts: readonly string[], amount: number): boolean {
  const expected = stripeAmount(amount);
  const amountLabel = /(?:total(?:\s+(?:dû|a payer|à payer))?(?:\s+(?:aujourd'hui|aujourd’hui|due))?|total due today|payment amount)/gi;
  return texts.some((text) => {
    const normalized = text.replace(/\s+/g, " ");
    for (const label of normalized.matchAll(amountLabel)) {
      if (expected.test(normalized.slice(label.index, label.index + 160))) return true;
    }
    return false;
  });
}

type StripeMoney = { amount: number; currency: string };
export type StripeInitEvidence = StripeMoney & { original?: StripeMoney & { path: string }; diagnostic?: string };

function integerAmount(value: unknown): number | null {
  const amount = typeof value === "string" ? Number(value) : value;
  return typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}

export function stripeInitEvidence(payload: unknown): StripeInitEvidence | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown> & { currency?: unknown; total_summary?: { total?: unknown } };
  const amount = integerAmount(root.total_summary?.total);
  if (amount === null || typeof root.currency !== "string") return null;
  const currency = root.currency.toLowerCase();
  if (currency === "eur") return { amount, currency };

  const adaptive =
    root.adaptive_pricing_info && typeof root.adaptive_pricing_info === "object"
      ? (root.adaptive_pricing_info as Record<string, unknown>)
      : null;
  const invoice = root.invoice && typeof root.invoice === "object" ? (root.invoice as Record<string, unknown>) : null;
  const invoiceLines = invoice?.lines && typeof invoice.lines === "object" ? (invoice.lines as Record<string, unknown>) : null;
  const lineData = Array.isArray(invoiceLines?.data) ? invoiceLines.data : [];
  const firstLine = lineData[0] && typeof lineData[0] === "object" ? (lineData[0] as Record<string, unknown>) : null;
  const moneyIn = (
    record: Record<string, unknown> | null,
    amountKeys: readonly string[],
    currencyKeys: readonly string[],
    path: string,
  ): StripeInitEvidence["original"] => {
    if (!record) return undefined;
    const sourceAmount = amountKeys.map((key) => integerAmount(record[key])).find((value) => value !== null);
    const sourceCurrency = currencyKeys.map((key) => record[key]).find((value) => typeof value === "string");
    if (sourceAmount === undefined || sourceAmount === null || typeof sourceCurrency !== "string" || sourceCurrency.toLowerCase() !== "eur")
      return undefined;
    return { amount: sourceAmount, currency: "eur", path };
  };
  let original =
    moneyIn(adaptive, ["integration_amount"], ["integration_currency", "currency"], "adaptive_pricing_info") ??
    moneyIn(firstLine, ["unit_amount", "unit_amount_decimal"], ["currency"], "invoice.lines.data.0") ??
    moneyIn(invoice, ["amount_due", "total"], ["currency"], "invoice");
  const expectedPaths: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (typeof value === "number" || typeof value === "string") {
      if (integerAmount(value) === 900 || integerAmount(value) === 7900) expectedPaths.push(path);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const price = record.price;
    if (!original && price && typeof price === "object") {
      const priceRecord = price as Record<string, unknown>;
      const sourceAmount = integerAmount(priceRecord.unit_amount ?? priceRecord.unit_amount_decimal);
      if (sourceAmount !== null && typeof priceRecord.currency === "string" && priceRecord.currency.toLowerCase() === "eur") {
        original = { amount: sourceAmount, currency: "eur", path: path ? `${path}.price` : "price" };
      }
    }
    for (const [key, child] of Object.entries(record)) visit(child, path ? `${path}.${key}` : key);
  };
  visit(payload, "");
  const keys = Object.keys(root).sort().slice(0, 24).join(",");
  const adaptiveKeys = adaptive ? Object.keys(adaptive).sort().slice(0, 16).join(",") : "absent";
  const lineKeys = firstLine ? Object.keys(firstLine).sort().slice(0, 16).join(",") : "absent";
  const paths = [...new Set(expectedPaths)].sort().slice(0, 12).join(",") || "aucun";
  return {
    amount,
    currency,
    ...(original ? { original } : {}),
    diagnostic: `keys=${keys} ; adaptive-keys=${adaptiveKeys} ; line0-keys=${lineKeys} ; expected-paths=${paths}`,
  };
}

export function stripeCheckoutProof(expectedCents: number, texts: readonly string[], init: StripeInitEvidence | null) {
  const text = stripePriceShown(texts, expectedCents / 100);
  const json = init?.amount === expectedCents && init.currency === "eur";
  const jsonOriginal = init?.original?.amount === expectedCents && init.original.currency === "eur";
  const source =
    text && json
      ? "texte+json"
      : text && jsonOriginal
        ? "texte+json-original"
        : text
          ? "texte"
          : json
            ? "json"
            : jsonOriginal
              ? "json-original"
              : "aucune";
  return { ok: text || json || jsonOriginal, source, text, init } as const;
}

export type StripeFrameSnapshot = { url: string; chars: number; lang: string; title: string; text: string };

function maskEmails(text: string): string {
  return text.replace(/[\w.!#$%&'*+/=?^`{|}~-]+@([\w-]+(?:\.[\w-]+)+)/gi, "***@$1");
}

function shortFrameUrl(raw: string): string {
  try {
    const url = new URL(/^https?:/i.test(raw) ? safeUrl(raw) : raw);
    const parts = url.pathname.split("/").filter(Boolean);
    const path = parts.slice(0, 2).join("/");
    return maskEmails(`${url.host}${path ? `/${path}` : ""}${parts.length > 2 ? "/…" : ""}`).replace(/cs_(live|test)_[^/]+/gi, "cs_$1_…");
  } catch {
    return maskEmails(raw).slice(0, 36);
  }
}

function signalExcerpts(text: string): string[] {
  const clean = maskEmails(text.replace(/\s+/g, " ").trim());
  const excerpts: string[] = [];
  let coveredUntil = -1;
  for (const match of clean.matchAll(/€|\bEUR\b|\btotal\b|payment amount/gi)) {
    if (match.index < coveredUntil) continue;
    const start = Math.max(0, match.index - 28);
    coveredUntil = match.index + 82;
    excerpts.push(clean.slice(start, coveredUntil).trim());
    if (excerpts.length === 2) break;
  }
  return excerpts;
}

/** Une ligne Railway utile, bornée et sans adresse ni identifiant de session. */
export function formatStripeDiagnostic(frames: readonly StripeFrameSnapshot[], challengeCount: number): string {
  const chunks = frames.map((frame, index) => {
    const excerpts = signalExcerpts(frame.text)
      .map((excerpt) => `«${excerpt}»`)
      .join(" ");
    const title = maskEmails(frame.title.replace(/\s+/g, " ").trim()).slice(0, 28);
    return `f${index} ${shortFrameUrl(frame.url)} ${frame.chars}c lang=${frame.lang || "-"} title=«${title}»${excerpts ? ` ${excerpts}` : ""}`;
  });
  const line = `${frames.length} frames ; challenge=${challengeCount} ; ${chunks.join(" ; ")}`;
  return line.length <= 700 ? line : `${line.slice(0, 699)}…`;
}

async function stripePageDiagnostic(page: Page): Promise<string> {
  const frames = await Promise.all(
    page.frames().map(async (frame): Promise<StripeFrameSnapshot> => {
      const [meta, parts] = await Promise.all([
        frame.evaluate(() => ({ lang: document.documentElement.lang, title: document.title })).catch(() => ({ lang: "", title: "" })),
        frame
          .locator(":visible")
          .allInnerTexts()
          .catch(() => []),
      ]);
      const text = normalizeVisibleText(parts.join("\n"));
      return { url: frame.url(), chars: text.length, lang: meta.lang, title: meta.title, text };
    }),
  );
  const challenges = frames.filter((frame) =>
    /hcaptcha|captcha|challenge/i.test(`${frame.url} ${frame.title} ${frame.text.slice(0, 200)}`),
  ).length;
  return formatStripeDiagnostic(frames, challenges);
}

/** Repli Adaptive Pricing : seulement une commande explicite de devise, jamais « Payer ». */
export async function switchStripeToEur(page: Page): Promise<boolean> {
  const eur = /\bEUR\b|euros?/i;
  for (const frame of page.frames()) {
    const selects = frame.locator("select:visible");
    for (let index = 0; index < (await selects.count()); index += 1) {
      const select = selects.nth(index);
      const option = await select
        .locator("option")
        .evaluateAll((nodes) => nodes.map((node) => ({ value: (node as HTMLOptionElement).value, text: node.textContent?.trim() ?? "" })))
        .then((options) => options.find((item) => eur.test(`${item.value} ${item.text}`)))
        .catch(() => undefined);
      if (option) {
        await select.selectOption(option.value);
        return true;
      }
    }

    const radio = frame.getByRole("radio", { name: eur }).first();
    if ((await radio.isVisible().catch(() => false)) && !(await radio.isChecked().catch(() => false))) {
      await radio.check();
      return true;
    }

    const labels = frame.locator("label:visible");
    for (let index = 0; index < (await labels.count()); index += 1) {
      const label = labels.nth(index);
      const text = ((await label.textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
      if (eur.test(text) && !/payer|pay/i.test(text)) {
        await label.click();
        return true;
      }
    }

    const controls = frame.locator("button:visible, a:visible");
    const explicitSwitch =
      /(?:utiliser|afficher|convertir|changer|use|show|convert|switch).*(?:\bEUR\b|euros?)|(?:\bEUR\b|euros?).*(?:utiliser|afficher|convertir|changer|use|show|convert|switch)/i;
    for (let index = 0; index < (await controls.count()); index += 1) {
      const control = controls.nth(index);
      const label = ((await control.textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
      if (explicitSwitch.test(label) && !/payer|pay/i.test(label)) {
        await control.click();
        return true;
      }
    }
  }
  return false;
}

export async function checkout(run: RunContext): Promise<StepResult> {
  const { cfg } = run;
  const t0 = Date.now();
  const ctx = await run.session("libre");
  const page = await ctx.newPage();
  const watch = new PageWatch(page, [new URL(cfg.appUrl).host], cfg.consoleIgnore);
  const interval = run.now.getUTCHours() % 2 === 0 ? "monthly" : "yearly";
  const want = PRICES[interval];
  const metrics: Record<string, number> = {};
  const fail = async (detail: string): Promise<StepResult> => ({
    id: "checkout",
    status: "fail",
    ms: Date.now() - t0,
    detail,
    metrics,
    screenshot: await shot(page),
    url: safeUrl(page.url()),
  });
  try {
    let t = Date.now();
    await page.goto(`${cfg.appUrl}/`, { waitUntil: "load" });
    metrics.paywall_ms = Date.now() - t;
    const path = new URL(page.url()).pathname;
    if (path.startsWith("/login")) return await fail("le compte sans abonnement n'est plus connecté");
    if (path !== "/abonnement")
      return await fail(`le compte SANS abonnement entre dans l'app (${path}) au lieu d'être gardé sur /abonnement : paywall ouvert ?`);
    const text = await visibleText(page);
    for (const [name, p] of Object.entries(PRICES)) {
      if (!p.page.test(text))
        return await fail(`la page Abonnement n'affiche pas le prix ${name === "monthly" ? "mensuel (9 €)" : "annuel (79 €)"}`);
    }
    await page.locator("label.paywall-plan", { hasText: want.radio }).first().click();
    const cta = page.getByRole("button", { name: /s'abonner/i });
    if (await cta.isDisabled()) return await fail("le bouton « S'abonner » est désactivé (paiement fermé ?)");
    const initPromise = page
      .waitForResponse(
        (response) => {
          try {
            const url = new URL(response.url());
            return url.host === "api.stripe.com" && /^\/v1\/payment_pages\/cs_live_[^/]+\/init$/.test(url.pathname);
          } catch {
            return false;
          }
        },
        { timeout: 25_000 },
      )
      .then(async (response) => stripeInitEvidence(await response.json()))
      .catch(() => null);
    t = Date.now();
    await Promise.all([page.waitForURL((u) => u.host === "checkout.stripe.com", { timeout: 30_000 }), cta.click()]).catch(() => undefined);
    const stripeUrl = new URL(page.url());
    if (stripeUrl.host !== "checkout.stripe.com") {
      const said = await page
        .locator(".login-msg.error")
        .first()
        .textContent({ timeout: 1000 })
        .catch(() => null);
      return await fail(
        `« S'abonner » n'ouvre pas Stripe Checkout en 30 s${said ? ` : « ${said.trim()} »` : ""}${watch.serverErrors.length ? ` (${watch.serverErrors[0]})` : ""}`,
      );
    }
    if (stripeUrl.pathname.includes("cs_test_"))
      return await fail("Stripe Checkout s'ouvre en mode TEST (cs_test_…) : la prod n'encaisserait rien");
    if (!stripeUrl.pathname.includes("cs_live_")) return await fail(`page Stripe inattendue (${stripeUrl.pathname.slice(0, 40)}…)`);
    await page.waitForFunction(() => document.readyState === "complete", undefined, { timeout: 25_000 }).catch(() => undefined);
    const amount = interval === "monthly" ? 9 : 79;
    let init = await Promise.race([initPromise, page.waitForTimeout(5_000).then(() => null)]);
    let texts: string[];
    if (stripeCheckoutProof(amount * 100, [], init).ok) {
      texts = await renderedFrameTexts(page);
    } else {
      [texts, init] = await Promise.all([stripeTextsOnPage(page, amount), initPromise]);
    }
    let proof = stripeCheckoutProof(amount * 100, texts, init);
    let switchedToEur = false;
    if (!proof.ok && (await switchStripeToEur(page))) {
      switchedToEur = true;
      await page.waitForTimeout(750);
      texts = await stripeTextsOnPage(page, amount, 5_000);
      proof = stripeCheckoutProof(amount * 100, texts, init);
    }
    metrics.checkout_ms = Date.now() - t;
    const initSeen = init
      ? `${init.amount} ${init.currency}${init.original ? `, origine=${init.original.amount} ${init.original.currency} (${init.original.path})` : ""}`
      : "absent";
    if (!proof.ok) {
      const diagnostic = await stripePageDiagnostic(page);
      return await fail(
        `Stripe Checkout (LIVE) ne prouve pas ${interval === "monthly" ? "9,00 €" : "79,00 €"} (texte=${proof.text ? "bon" : "absent/autre"}, init=${initSeen}${init?.diagnostic ? `, ${init.diagnostic}` : ""}${switchedToEur ? ", bascule EUR tentée" : ""}) ; ${diagnostic}`,
      );
    }
    return {
      id: "checkout",
      status: "ok",
      ms: Date.now() - t0,
      detail: `paywall sur /abonnement (9 € et 79 €) ; Stripe Checkout LIVE ouvert en ${(metrics.checkout_ms / 1000).toFixed(1)} s à ${interval === "monthly" ? "9,00 € par mois" : "79,00 € par an"}, preuve=${proof.source}${proof.source === "json" || proof.source === "json-original" ? ` (texte absent/autre ; init=${initSeen})` : proof.text && init && (init.amount !== amount * 100 || init.currency !== "eur") ? ` (écart init=${initSeen})` : ""}${switchedToEur ? " après bascule EUR" : ""}, sans payer.`,
      metrics,
    };
  } finally {
    await page.close().catch(() => undefined);
  }
}
