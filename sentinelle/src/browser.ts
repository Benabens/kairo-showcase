/**
 * Le navigateur de la sentinelle : Chromium sans écran, une identité honnête (« KairoSentinelle »
 * dans l'agent utilisateur), la mesure d'audience de Vercel neutralisée (la sentinelle n'est pas
 * une visite), et un témoin par page des erreurs de console et des réponses 5xx de Kairo.
 */
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import type { StoredSession } from "./state.js";

export const UA_TAG = "KairoSentinelle/1.0 (moniteur interne de Kairo)";

export async function launchBrowser(): Promise<Browser> {
  return chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
}

export async function newContext(browser: Browser, session?: StoredSession): Promise<BrowserContext> {
  const ctx = await browser.newContext({
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36 ${UA_TAG}`,
    locale: "fr-FR",
    timezoneId: "Europe/Zurich",
    viewport: { width: 1440, height: 900 },
  });
  ctx.setDefaultTimeout(20_000);
  ctx.setDefaultNavigationTimeout(45_000);
  // Vercel Web Analytics (app et landing) : le script est servi vide et aucun envoi ne part.
  await ctx.route("**/_vercel/insights/**", (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ status: 200, contentType: "application/javascript", body: "" })
      : route.fulfill({ status: 204, body: "" }),
  );
  if (session?.cookies.length) await ctx.addCookies(session.cookies);
  return ctx;
}

/** Les cookies de l'app seulement (pas ceux de Stripe ou de Google vus pendant le passage). */
export async function sessionOf(ctx: BrowserContext, appHost: string): Promise<StoredSession> {
  const { cookies } = await ctx.storageState();
  return { savedAt: new Date().toISOString(), cookies: cookies.filter((c) => c.domain.replace(/^\./, "") === appHost) };
}

/** Adresse sans paramètres ni ancre : jamais un jeton dans un rapport. */
export function safeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(adresse illisible)";
  }
}

/** Toute adresse d'un texte réduite par `safeUrl`. La première ligne d'une erreur de Playwright
 * (`page.goto: … at https://…`) porte l'adresse entière : le lien de connexion et son jeton. */
export function scrubUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>()]+/g, (u) => safeUrl(u));
}

export class PageWatch {
  readonly consoleErrors: string[] = [];
  readonly serverErrors: string[] = [];
  readonly failedRequests: string[] = [];

  constructor(
    page: Page,
    private readonly hosts: string[],
    private readonly ignore: RegExp | null,
  ) {
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      const text = m.text().replace(/\s+/g, " ").slice(0, 200);
      if (!this.ignore?.test(text)) this.consoleErrors.push(text);
    });
    page.on("pageerror", (e) => {
      const text = `exception : ${e.message.replace(/\s+/g, " ").slice(0, 180)}`;
      if (!this.ignore?.test(text)) this.consoleErrors.push(text);
    });
    page.on("response", (r) => {
      if (r.status() >= 500 && this.ours(r.url())) this.serverErrors.push(`${r.status()} ${r.request().method()} ${safeUrl(r.url())}`);
    });
    page.on("requestfailed", (r) => {
      if (this.ours(r.url())) this.failedRequests.push(`${r.failure()?.errorText ?? "échec"} ${safeUrl(r.url())}`);
    });
  }

  private ours(raw: string): boolean {
    try {
      return this.hosts.includes(new URL(raw).host);
    } catch {
      return false;
    }
  }

  /** Les problèmes vus depuis la dernière remise à zéro, en phrases courtes. */
  problems(): string[] {
    return [...this.serverErrors.map((e) => `réponse ${e}`), ...this.consoleErrors.map((e) => `console : ${e}`)];
  }

  reset(): void {
    this.consoleErrors.length = 0;
    this.serverErrors.length = 0;
    this.failedRequests.length = 0;
  }
}

export async function shot(page: Page | null | undefined): Promise<Buffer | undefined> {
  if (!page || page.isClosed()) return undefined;
  try {
    return await page.screenshot({ type: "png", fullPage: false, timeout: 10_000 });
  } catch {
    return undefined;
  }
}

/** Texte visible de la page, espaces insécables ramenés à des espaces (montants Stripe : « 9,00 € »). */
export async function visibleText(page: Page): Promise<string> {
  // innerText (pas textContent) : seulement ce qui est affiché, comme le lit une personne.
  // biome-ignore lint/performance/useDomNodeTextContent: texte visible voulu
  const text = await page.locator("body").innerText({ timeout: 10_000 });
  return normalizeVisibleText(text);
}

/** Texte rendu dans le document et ses shadow roots ouverts. Stripe encapsule parfois le total
 * dans un composant : `innerText` du body ne le restitue alors pas selon la version de Chromium. */
export async function renderedFrameTexts(page: Page): Promise<string[]> {
  const texts = await Promise.all(
    page.frames().map(async (frame) => {
      try {
        // Les sélecteurs Playwright traversent les shadow roots ouverts. `:visible` exclut les
        // scripts/styles, dont le source pourrait contenir un montant sans qu'il soit affiché.
        const parts = await frame.locator(":visible").allInnerTexts();
        return parts.join("\n");
      } catch {
        return "";
      }
    }),
  );
  return texts.map(normalizeVisibleText).filter(Boolean);
}

export function normalizeVisibleText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[ \t]+/g, " ");
}
