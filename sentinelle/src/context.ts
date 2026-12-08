/**
 * Ce que reçoit chaque étape : réglages, navigateur, boîte mail, état, et les sessions des deux
 * comptes. Une session se reprend de l'état (cookies chiffrés) ; perdue, elle se refait par un
 * e-mail de connexion, dans la limite du plafond d'e-mails sur 24 h.
 */
import type { Browser, BrowserContext } from "playwright";
import { newContext, sessionOf } from "./browser.js";
import type { Config } from "./config.js";
import { loginByEmail, loginByPassword } from "./login.js";
import type { ResendInbox } from "./mail.js";
import { emailsInLastDay, noteLoginEmail, type State } from "./state.js";
import type { AccountKey } from "./types.js";

export class StepError extends Error {
  constructor(
    message: string,
    readonly status: "fail" | "skip" | "warn" = "fail",
  ) {
    super(message);
  }
}

export class RunContext {
  readonly seenMail = new Set<string>();
  loginEmails = 0;
  private readonly contexts = new Map<AccountKey, BrowserContext>();

  constructor(
    readonly cfg: Config,
    readonly browser: Browser,
    readonly state: State,
    readonly inbox: ResendInbox | null,
    readonly now: Date,
    /** État relu et réécrit d'un passage à l'autre : sans lui, le plafond sur 24 h ne compte rien. */
    readonly durable: boolean = true,
  ) {}

  /** Peut-on demander un e-mail de connexion de plus ? (quota Resend partagé avec les vrais comptes) */
  emailAllowed(): boolean {
    return emailsInLastDay(this.state, new Date()) < this.cfg.emailDailyMax;
  }

  noteEmail(): void {
    this.loginEmails += 1;
    noteLoginEmail(this.state, new Date());
  }

  address(account: AccountKey): string {
    const a = this.cfg.accounts[account];
    if (!a) throw new StepError(`adresse du compte « ${account} » absente (SENTINELLE_${account.toUpperCase()}_EMAIL)`, "skip");
    return a;
  }

  /** Une session ouverte par une étape (connexion par lien ou code) devient celle du compte. */
  adopt(account: AccountKey, ctx: BrowserContext): void {
    const old = this.contexts.get(account);
    if (old && old !== ctx) void old.close().catch(() => undefined);
    this.contexts.set(account, ctx);
  }

  /**
   * Le navigateur connecté du compte : session gardée si elle tient encore, sinon une connexion
   * par lien (sans faux scanner). Lève StepError si ni l'une ni l'autre n'est possible.
   */
  async session(account: AccountKey): Promise<BrowserContext> {
    const open = this.contexts.get(account);
    if (open) return open;
    const ctx = await newContext(this.browser, this.state.sessions[account]);
    if (this.state.sessions[account]) {
      const page = await ctx.newPage();
      try {
        await page.goto(`${this.cfg.appUrl}/`, { waitUntil: "domcontentloaded" });
        if (!new URL(page.url()).pathname.startsWith("/login")) {
          this.contexts.set(account, ctx);
          return ctx;
        }
      } finally {
        await page.close();
      }
    }
    const password = this.cfg.passwords[account];
    if (password) {
      const refused = await loginByPassword(this.cfg, ctx, this.address(account), password);
      if (!refused) {
        this.contexts.set(account, ctx);
        return ctx;
      }
      await ctx.close();
      throw new StepError(`connexion par mot de passe impossible : ${refused}`);
    }
    const refused = !this.inbox
      ? new StepError("pas de session gardée et pas de clé de lecture Resend pour se reconnecter", "skip")
      : !this.durable
        ? new StepError(
            "état non durable : pas de reconnexion par e-mail à chaque passage (le plafond sur 24 h ne compterait rien)",
            "skip",
          )
        : !this.emailAllowed()
          ? new StepError(`session perdue et plafond de ${this.cfg.emailDailyMax} e-mails de connexion sur 24 h atteint`)
          : null;
    if (refused) {
      await ctx.close();
      throw refused;
    }
    const outcome = await loginByEmail(this, ctx, account, { scanner: false });
    if (!outcome.loggedIn) {
      await ctx.close();
      throw new StepError(`session perdue, reconnexion par lien impossible : ${outcome.detail}`);
    }
    this.contexts.set(account, ctx);
    return ctx;
  }

  /** Garde les cookies de chaque compte (rafraîchis par l'app pendant le passage) dans l'état. */
  async keepSessions(): Promise<void> {
    for (const [account, ctx] of this.contexts) {
      try {
        this.state.sessions[account] = await sessionOf(ctx, new URL(this.cfg.appUrl).hostname);
      } catch {
        // Contexte déjà fermé : la session gardée reste celle d'avant.
      }
    }
  }

  async close(): Promise<void> {
    for (const ctx of this.contexts.values()) await ctx.close().catch(() => undefined);
    this.contexts.clear();
  }
}
