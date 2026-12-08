/**
 * Se connecter comme une personne : /login → « Recevoir le lien de connexion » → l'e-mail arrive
 * dans la boîte Resend du compte → on ouvre le lien (ou on tape le code). Le « faux scanner »
 * imite l'antivirus d'une messagerie (Microsoft Safe Links, cas réel du 29/10) : il suit le lien
 * en HEAD puis en GET, sans cookies, AVANT la personne. Si le jeton ne survit pas à ce passage,
 * la personne retombe sur /login : c'est exactement le bug du 29/10.
 */
import { createServerClient } from "@supabase/ssr";
import type { BrowserContext, Page } from "playwright";
import { safeUrl, visibleText } from "./browser.js";
import { type RunContext, StepError } from "./context.js";
import { type LoginEmail, parseLoginEmail } from "./mail.js";
import type { AccountKey } from "./types.js";

/** « Recevoir un lien et un code » (depuis le 02/11), « Recevoir le lien de connexion » (avant). */
export const SEND_BUTTON = /recevoir (le|un) lien/i;
/** « C'est envoyé… » (depuis le 02/11), « Lien envoyé… » (avant) : le message `ok` du formulaire. */
const SENT = /envoy/i;
/** Page intermédiaire d'un lien qui ne se consomme plus en GET (chantier lien-scanner) : un bouton. */
const CONFIRM_BUTTON = /se connecter|me connecter|continuer|ouvrir kairo|confirmer/i;

export interface Requested {
  parsed: LoginEmail;
  requestMs: number;
  deliveryMs: number;
}

/** Demande un e-mail de connexion depuis /login et l'attend dans la boîte du compte. */
export async function requestLoginEmail(run: RunContext, page: Page, account: AccountKey): Promise<Requested> {
  const address = run.address(account);
  if (!run.inbox) throw new StepError("clé de lecture Resend absente (SENTINELLE_RESEND_READ_KEY)", "skip");
  if (!run.emailAllowed()) throw new StepError(`plafond de ${run.cfg.emailDailyMax} e-mails de connexion sur 24 h atteint`, "skip");
  const since = new Date();
  const t0 = Date.now();
  await page.goto(`${run.cfg.appUrl}/login`, { waitUntil: "domcontentloaded" });
  if ((await page.locator("iframe[src*='challenges.cloudflare.com'], .cf-turnstile").count()) > 0) {
    throw new StepError("défi anti-robot (Turnstile) actif sur /login : la sentinelle ne le contourne pas", "warn");
  }
  await page.locator("input[type='email']").first().fill(address);
  await page.getByRole("button", { name: SEND_BUTTON }).click();
  run.noteEmail();
  // `.login-msg` : la réponse du formulaire (ok ou erreur) — pas l'annonceur de route de Next (role=alert).
  const answer = page.locator("form .login-msg").first();
  await answer.waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined);
  const said = ((await answer.textContent().catch(() => null)) ?? "").trim();
  const ok = await answer.evaluate((el) => el.classList.contains("ok")).catch(() => false);
  if (!ok || !SENT.test(said)) throw new StepError(`/login refuse l'envoi du lien : « ${said.slice(0, 160) || "aucune réponse en 30 s"} »`);
  const requestMs = Date.now() - t0;
  const mail = await run.inbox.waitFor(address, since, run.cfg.thresholds.deliveryMs, run.seenMail);
  if (!mail)
    throw new StepError(
      `aucun e-mail de connexion reçu en ${Math.round(run.cfg.thresholds.deliveryMs / 1000)} s (Supabase → Resend → boîte)`,
    );
  return { parsed: parseLoginEmail(mail, run.cfg.appUrl), requestMs, deliveryMs: Date.now() - t0 - requestMs };
}

export interface ScanTrace {
  /** Codes HTTP vus, dans l'ordre (HEAD puis GET et leurs redirections). */
  statuses: number[];
  /** Dernière adresse atteinte par le scanner, sans paramètres. */
  landed: string;
}

/** Le faux scanner : HEAD puis GET du lien, redirections suivies, sans cookies ni JavaScript. */
export async function scannerVisit(link: string, fetchImpl: typeof fetch = fetch): Promise<ScanTrace> {
  const statuses: number[] = [];
  let landed = link;
  for (const method of ["HEAD", "GET"] as const) {
    let url = link;
    for (let hop = 0; hop < 6; hop++) {
      const res = await fetchImpl(url, {
        method,
        redirect: "manual",
        headers: { "user-agent": "Mozilla/5.0 (compatible; KairoSentinelle-faux-scanner/1.0)" },
        signal: AbortSignal.timeout(15_000),
      });
      statuses.push(res.status);
      if (method === "GET") await res.arrayBuffer().catch(() => undefined);
      const next = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !next) break;
      url = new URL(next, url).toString();
    }
    landed = url;
  }
  return { statuses, landed: safeUrl(landed) };
}

/** Ouvre le lien comme la personne qui clique, passe la page intermédiaire s'il y en a une. */
export async function followLink(page: Page, link: string): Promise<{ path: string; error: string | null; confirmPage: boolean }> {
  await page.goto(link, { waitUntil: "domcontentloaded" });
  let confirmPage = false;
  const here = new URL(page.url());
  if (here.pathname.startsWith("/auth/")) {
    const button = page.getByRole("button", { name: CONFIRM_BUTTON }).first();
    if (await button.isVisible({ timeout: 3000 }).catch(() => false)) {
      confirmPage = true;
      const left = page.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 30_000 }).catch(() => undefined);
      await button.click();
      await left;
    }
  }
  await page.waitForLoadState("domcontentloaded");
  const final = new URL(page.url());
  return { path: final.pathname, error: final.searchParams.get("error"), confirmPage };
}

export interface LoginOutcome {
  loggedIn: boolean;
  detail: string;
  metrics: Record<string, number>;
  page: Page;
  parsed: LoginEmail | null;
}

interface PasswordConfig {
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
  appUrl: string;
}

/**
 * Connexion des seuls comptes internes par le grant `password`. `@supabase/ssr` produit exactement
 * les cookies `sb-<ref>-auth-token` que lisent le middleware et les clients serveur de l'app.
 */
export async function loginByPassword(cfg: PasswordConfig, ctx: BrowserContext, address: string, password: string): Promise<string | null> {
  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) return "SUPABASE_URL / SUPABASE_ANON_KEY absentes";
  const jar = new Map<string, string>();
  const sb = createServerClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const cookie of cookies) jar.set(cookie.name, cookie.value);
      },
    },
  });
  const { error } = await sb.auth.signInWithPassword({ email: address, password });
  if (error) return `Supabase refuse le mot de passe (${error.code ?? error.status ?? "erreur"})`;
  const host = new URL(cfg.appUrl).hostname;
  await ctx.addCookies(
    [...jar].map(([name, value]) => ({
      name,
      value,
      domain: host,
      path: "/",
      secure: true,
      httpOnly: false,
      sameSite: "Lax" as const,
      expires: -1,
    })),
  );
  return null;
}

/** Une connexion par lien complète, avec ou sans faux scanner devant. */
export async function loginByEmail(
  run: RunContext,
  ctx: BrowserContext,
  account: AccountKey,
  opts: { scanner: boolean },
): Promise<LoginOutcome> {
  const page = await ctx.newPage();
  const metrics: Record<string, number> = {};
  let req: Requested;
  try {
    req = await requestLoginEmail(run, page, account);
  } catch (err) {
    if (err instanceof StepError && err.status !== "fail") throw err;
    return { loggedIn: false, detail: err instanceof Error ? err.message : String(err), metrics, page, parsed: null };
  }
  metrics.request_ms = req.requestMs;
  metrics.delivery_ms = req.deliveryMs;
  if (!req.parsed.link)
    return { loggedIn: false, detail: "l'e-mail de connexion ne contient aucun lien de connexion", metrics, page, parsed: req.parsed };

  let scan: ScanTrace | null = null;
  if (opts.scanner) {
    scan = await scannerVisit(req.parsed.link);
    metrics.scanner_last_status = scan.statuses.at(-1) ?? 0;
  }
  const t0 = Date.now();
  const landed = await followLink(page, req.parsed.link);
  metrics.click_to_screen_ms = Date.now() - t0;
  if (landed.path.startsWith("/login")) {
    const why = landed.error ? `/login?error=${landed.error}` : "/login";
    const detail = opts.scanner
      ? `après le passage du faux scanner (HEAD + GET sans cookies : ${scan?.statuses.join(" → ")}), le lien ne connecte plus : retour sur ${why}. Le jeton à usage unique a été consommé par le GET du scanner — exactement le bug du 29/10.`
      : `le lien ne connecte pas : retour sur ${why}.`;
    return { loggedIn: false, detail, metrics, page, parsed: req.parsed };
  }
  const screen = landed.path === "/" ? "Aujourd'hui (/)" : landed.path;
  const via = landed.confirmPage ? " via la page « Se connecter »" : "";
  const scanned = opts.scanner ? " après le passage d'un faux scanner" : "";
  return {
    loggedIn: true,
    detail: `connecté par le lien${scanned}${via} ; arrivée sur ${screen} ; e-mail reçu en ${Math.round(req.deliveryMs / 1000)} s.`,
    metrics,
    page,
    parsed: req.parsed,
  };
}

const CODE_INPUT = "input[autocomplete='one-time-code'], input[name='code']";

/**
 * Le code de l'e-mail, tapé dans /login si la page le propose : le champ est déjà ouvert juste
 * après l'envoi ; sinon « J'ai déjà un code » l'ouvre. Jamais un bouton qui renverrait un e-mail.
 */
async function codeByScreen(page: Page, appUrl: string, address: string, code: string): Promise<boolean> {
  let input = page.locator(CODE_INPUT).first();
  if (!new URL(page.url()).pathname.startsWith("/login") || !(await input.isVisible().catch(() => false))) {
    await page.goto(`${appUrl}/login`, { waitUntil: "domcontentloaded" });
    const opener = page.getByRole("button", { name: /déjà un code|entrer (le|un) code/i }).first();
    if (await opener.isVisible({ timeout: 2000 }).catch(() => false)) await opener.click();
    input = page.locator(CODE_INPUT).first();
  }
  if (!(await input.isVisible({ timeout: 2000 }).catch(() => false))) return false;
  const email = page.locator("input[type='email']").first();
  if ((await email.isVisible().catch(() => false)) && !(await email.inputValue())) await email.fill(address);
  await input.fill(code);
  // « Se connecter avec le code » (ou le bouton qui valide), jamais « Recevoir un nouveau lien ».
  const submit = input
    .locator("xpath=ancestor::form[1]")
    .getByRole("button", { name: /se connecter|valider/i })
    .first();
  const leave = page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 }).catch(() => undefined);
  if (await submit.isVisible().catch(() => false)) await submit.click();
  else await input.press("Enter");
  await leave;
  return true;
}

/**
 * Le code de l'e-mail vérifié par Supabase (`verifyOtp`, clé publique), avec la même bibliothèque
 * que l'app (@supabase/ssr) pour écrire ses cookies ; puis la session est posée dans le navigateur.
 */
async function codeByApi(run: RunContext, ctx: BrowserContext, address: string, code: string): Promise<string | null> {
  const { supabaseUrl, supabaseAnonKey, appUrl } = run.cfg;
  if (!supabaseUrl || !supabaseAnonKey) return "SUPABASE_URL / SUPABASE_ANON_KEY absentes";
  const jar = new Map<string, string>();
  const sb = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const c of cookies) jar.set(c.name, c.value);
      },
    },
  });
  const { error } = await sb.auth.verifyOtp({ email: address, token: code, type: "email" });
  if (error) return `Supabase refuse le code (${error.code ?? error.status ?? "erreur"})`;
  const host = new URL(appUrl).hostname;
  await ctx.addCookies(
    [...jar].map(([name, value]) => ({
      name,
      value,
      domain: host,
      path: "/",
      secure: true,
      httpOnly: false,
      sameSite: "Lax" as const,
      expires: -1,
    })),
  );
  return null;
}

export interface CodeOutcome {
  loggedIn: boolean;
  how: "écran" | "API" | null;
  detail: string;
  path: string;
}

export async function loginByCode(run: RunContext, ctx: BrowserContext, page: Page, address: string, code: string): Promise<CodeOutcome> {
  let how: CodeOutcome["how"] = null;
  if (await codeByScreen(page, run.cfg.appUrl, address, code)) {
    how = "écran";
  } else {
    const refused = await codeByApi(run, ctx, address, code);
    if (refused) return { loggedIn: false, how: "API", detail: refused, path: "" };
    how = "API";
    await page.goto(`${run.cfg.appUrl}/`, { waitUntil: "domcontentloaded" });
  }
  const path = new URL(page.url()).pathname;
  if (path.startsWith("/login")) {
    const said = (await visibleText(page).catch(() => "")).slice(0, 200);
    return {
      loggedIn: false,
      how,
      detail: `le code ne connecte pas (saisi par ${how === "écran" ? "l'écran" : "l'API"}) : ${said || "retour sur /login"}`,
      path,
    };
  }
  return { loggedIn: true, how, detail: "", path };
}
