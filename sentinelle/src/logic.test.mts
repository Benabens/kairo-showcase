import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { acknowledgeAlerts, decide, digestKind } from "./alerts.js";
import { loadConfig } from "./config.js";
import { checkGoogleRedirect, readGoogleScreen } from "./google.js";
import { addressOf, parseLoginEmail } from "./mail.js";
import { runPayload, sendMail } from "./notify.js";
import { alertMail, recoveredMail, reminderMail, summarize, weeklyMail } from "./render.js";
import { accessTokenFrom } from "./rest.js";
import { planRun } from "./schedule.js";
import { decryptState, emailsInLastDay, emptyState, encryptState, KEEP_RUNS, noteLoginEmail, parseState, pushRun } from "./state.js";
import { judge, PROBES } from "./steps/callback.js";
import { formatStripeDiagnostic, stripeAmount, stripeCheckoutProof, stripeInitEvidence, stripePriceShown } from "./steps/checkout.js";
import { SIGNIN_LINK, SIGNUP_LINK } from "./steps/landing.js";
import { captureName, staleKeys } from "./store.js";
import type { RunRecord, StepResult } from "./types.js";

const APP = "https://app.kairocareer.app";
const at = (iso: string) => new Date(iso);
const fail = (id: StepResult["id"], detail = "cassé"): StepResult => ({ id, status: "fail", ms: 10, detail });
const ok = (id: StepResult["id"]): StepResult => ({ id, status: "ok", ms: 10, detail: "ok" });

describe("libellés et montants localisés", () => {
  it("reconnaît les liens de landing français et anglais", () => {
    for (const label of ["Créer mon compte", "Create an account", "Get started"]) assert.match(label, SIGNUP_LINK);
    for (const label of ["Connexion", "Log in"]) assert.match(label, SIGNIN_LINK);
    assert.doesNotMatch("Learn more", SIGNUP_LINK);
  });
  it("reconnaît le prix Stripe avec virgule ou point, symbole avant ou après", () => {
    for (const label of ["79,00 €", "79.00€", "€79.00", "€ 79,00", "79,00\u202fEUR", "EUR 79.00"]) assert.match(label, stripeAmount(79));
    assert.doesNotMatch("€9.00", stripeAmount(79));
    assert.doesNotMatch("€790.00", stripeAmount(79));
    for (const wrong of ["€79.99", "79,90 EUR", "€79.000", "179,00 €"]) assert.doesNotMatch(wrong, stripeAmount(79));
  });
  it("reconnaît le montant dans la frame de récapitulatif Stripe observée en LIVE", () => {
    const frames = ["Pay with card\nEmail\nCard information", "Kairo Pro\n9,00 € par mois\nSous-total 9,00 €\nTotal dû aujourd’hui 9,00 €"];
    assert.equal(stripePriceShown(frames, 9), true);
    assert.equal(stripePriceShown(frames, 79), false);
    assert.equal(stripePriceShown(["Kairo Pro 9,00 €\nTotal dû aujourd’hui 8,00 €"], 9), false);
    assert.equal(stripePriceShown(["Total due today EUR 9.99"], 9), false);
  });
  it("reconnaît le montant dans la frame de paiement Stripe observée en LIVE", () => {
    const frames = [
      "Contact\nE-mail\nMoyens de paiement\nCarte bancaire\nPayment amount: 9,00 €\nCurrency: eur\nPayment mode: Live mode. Test data not accepted.",
    ];
    assert.equal(stripePriceShown(frames, 9), true);
    assert.equal(stripePriceShown(frames, 79), false);
  });
  it("lit le total et la devise de la vraie réponse init Stripe enregistrée", () => {
    const payload = JSON.parse(readFileSync(new URL("./fixtures/stripe-checkout-init.json", import.meta.url), "utf8"));
    assert.deepEqual(stripeInitEvidence(payload), { amount: 7900, currency: "eur" });
    assert.deepEqual(stripeInitEvidence({ currency: "eur", total_summary: { total: "900" } }), { amount: 900, currency: "eur" });
    assert.equal(stripeCheckoutProof(7900, [], { amount: 7900, currency: "eur" }).source, "json");
    assert.equal(stripeCheckoutProof(7900, ["Total dû aujourd'hui 79,00 €"], null).source, "texte");
    assert.equal(stripeCheckoutProof(7900, ["Total dû aujourd'hui 8,00 €"], { amount: 900, currency: "eur" }).ok, false);
  });
  it("valide l'origine EUR exacte dans les vraies formes Adaptive Pricing", () => {
    const monthly = JSON.parse(readFileSync(new URL("./fixtures/stripe-checkout-init-chf-monthly.json", import.meta.url), "utf8"));
    const yearly = JSON.parse(readFileSync(new URL("./fixtures/stripe-checkout-init-chf-yearly.json", import.meta.url), "utf8"));
    const monthlyInit = stripeInitEvidence(monthly);
    const yearlyInit = stripeInitEvidence(yearly);
    assert.equal(monthlyInit?.amount, 864);
    assert.deepEqual(monthlyInit?.original, { amount: 900, currency: "eur", path: "adaptive_pricing_info" });
    assert.equal(yearlyInit?.amount, 7593);
    assert.deepEqual(yearlyInit?.original, { amount: 7900, currency: "eur", path: "adaptive_pricing_info" });
    assert.match(yearlyInit?.diagnostic ?? "", /adaptive-keys=integration_amount,integration_currency/);
    assert.match(yearlyInit?.diagnostic ?? "", /line0-keys=currency,unit_amount,unit_amount_decimal/);
    assert.equal(stripeCheckoutProof(900, ["Total dû aujourd'hui 8,64 CHF"], monthlyInit).source, "json-original");
    assert.equal(stripeCheckoutProof(7900, ["Total dû aujourd'hui 75,93 CHF"], yearlyInit).source, "json-original");
    assert.equal(stripeCheckoutProof(7900, ["Total dû aujourd'hui 8,64 CHF"], monthlyInit).ok, false);
  });
  it("diagnostique chaque frame sans confondre recruteurs et EUR", () => {
    const summary = formatStripeDiagnostic(
      [
        {
          url: "https://checkout.stripe.com/c/pay/cs_live_secret#fragment",
          chars: 180,
          lang: "fr",
          title: "Paiement",
          text: "tes e-mails de recruteurs, le copilote remplit les formulaires. Total dû aujourd'hui 8,00 € ben@example.com",
        },
        { url: "https://js.stripe.com/v3/challenge", chars: 12, lang: "en", title: "Challenge", text: "hcaptcha" },
      ],
      1,
    );
    assert.match(summary, /^2 frames ; challenge=1 ; f0 /);
    assert.match(summary, /total dû aujourd'hui 8,00 €/i);
    assert.doesNotMatch(summary, /recruteurs/);
    assert.doesNotMatch(summary, /ben@example\.com/);
    assert.match(summary, /\*\*\*@example\.com/);
    assert.doesNotMatch(summary, /cs_live_secret/);
    assert.ok(summary.length <= 700);
  });
});

describe("config", () => {
  it("rien de secret n'a de défaut ; les adresses publiques en ont un", () => {
    const cfg = loadConfig({});
    assert.equal(cfg.appUrl, APP);
    assert.equal(cfg.landingUrl, "https://kairocareer.app");
    assert.equal(cfg.resendSendKey, null);
    assert.equal(cfg.rpcSecret, null);
    assert.deepEqual(cfg.passwords, { libre: null, abonne: null });
    assert.equal(cfg.alertTo, null);
    assert.equal(cfg.bucket, null);
    assert.equal(cfg.emailEveryHours, 4);
    assert.equal(cfg.failsBeforeAlert, 2);
  });
  it("une clé d'envoi Resend n'active jamais implicitement la lecture", () => {
    assert.equal(loadConfig({ RESEND_API_KEY: "re_x" }).resendReadKey, null);
    assert.equal(loadConfig({ RESEND_API_KEY: "re_x", SENTINELLE_RESEND_READ_KEY: "re_y" }).resendReadKey, "re_y");
  });
  it("refuse une clé d'état qui n'a pas 32 octets, une adresse http, deux comptes identiques", () => {
    assert.throws(() => loadConfig({ SENTINELLE_STATE_KEY: Buffer.alloc(16).toString("base64") }), /32 octets/);
    assert.throws(() => loadConfig({ KAIRO_APP_URL: "http://app.kairocareer.app" }), /https/);
    assert.throws(
      () => loadConfig({ SENTINELLE_LIBRE_EMAIL: "a@x.resend.app", SENTINELLE_ABONNE_EMAIL: "A@x.resend.app" }),
      /même adresse/,
    );
  });
  it("le retour Google attendu se déduit de l'adresse Supabase", () => {
    const cfg = loadConfig({ SUPABASE_URL: "https://ref.supabase.co/" });
    assert.equal(cfg.google.redirectUri, "https://ref.supabase.co/auth/v1/callback");
  });
});

describe("planRun : les e-mails de connexion ne partent pas à chaque passage", () => {
  const cfg = loadConfig({});
  it("lien aux heures 0, 4, 8… ; code aux heures 2, 6, 10… ; le reste toujours", () => {
    const steps = (h: number) => planRun(cfg, emptyState(), at(`2026-11-02T${String(h).padStart(2, "0")}:17:00Z`)).steps;
    assert.ok(steps(8).includes("email-link"));
    assert.ok(!steps(8).includes("email-code"));
    assert.ok(steps(10).includes("email-code"));
    assert.ok(!steps(9).includes("email-link") && !steps(9).includes("email-code"));
    for (const h of [0, 9, 23]) assert.ok(["landing", "google", "callback", "checkout"].every((s) => steps(h).includes(s as never)));
  });
  it("écrans de l'abonné aux heures 1, 5, 9… seulement (quota Supabase), jamais avec un e-mail", () => {
    const steps = (h: number) => planRun(cfg, emptyState(), at(`2026-11-02T${String(h).padStart(2, "0")}:17:00Z`)).steps;
    const hours = Array.from({ length: 24 }, (_, h) => h).filter((h) => steps(h).includes("pages"));
    assert.deepEqual(hours, [1, 5, 9, 13, 17, 21]);
    for (const h of hours) assert.ok(steps(h).includes("wishlist") && !steps(h).some((s) => s.startsWith("email-")));
    const plan = planRun(cfg, emptyState(), at("2026-11-02T10:17:00Z"));
    assert.match(plan.skipped.pages ?? "", /une fois toutes les 4 h, quota Supabase/);
    const hourly = loadConfig({ SENTINELLE_APP_EVERY_H: "1" });
    assert.ok(planRun(hourly, emptyState(), at("2026-11-02T10:17:00Z")).steps.includes("pages"));
  });
  it("écran en échec : rejoué l'heure suivante, pour que la panne soit dite en une heure", () => {
    const state = emptyState();
    state.streaks.pages = { failures: 1, alertedAt: null, lastStatus: "fail", lastAt: "2026-11-02T09:17:00Z" };
    const steps = planRun(cfg, state, at("2026-11-02T10:17:00Z")).steps;
    assert.ok(steps.includes("pages") && !steps.includes("wishlist"));
  });
  it("rejoue une fois l'heure suivante après un premier échec, pas au-delà", () => {
    const state = emptyState();
    state.streaks["email-link"] = { failures: 1, alertedAt: null, lastStatus: "fail", lastAt: "2026-11-02T08:17:00Z" };
    assert.ok(planRun(cfg, state, at("2026-11-02T09:17:00Z")).steps.includes("email-link"));
    state.streaks["email-link"] = { failures: 2, alertedAt: "2026-11-02T09:17:00Z", lastStatus: "fail", lastAt: "2026-11-02T09:17:00Z" };
    const plan = planRun(cfg, state, at("2026-11-02T10:17:00Z"));
    assert.ok(!plan.steps.includes("email-link"));
    assert.match(plan.skipped["email-link"] ?? "", /une fois toutes les 4 h/);
  });
  it("SENTINELLE_ONLY ne lance que les étapes nommées, e-mails compris", () => {
    const only = loadConfig({ SENTINELLE_ONLY: "email-code,landing" });
    assert.deepEqual(planRun(only, emptyState(), at("2026-11-02T09:00:00Z")).steps, ["landing", "email-code"]);
  });
});

describe("decide : deux échecs de suite, une alerte par série", () => {
  it("premier échec : rien ; deuxième : alerte ; troisième : rien de plus ; vert : rétabli", () => {
    const state = emptyState();
    assert.deepEqual(decide(state, [fail("pages")], at("2026-11-02T08:00:00Z"), 2).alerts, []);
    const second = decide(state, [fail("pages")], at("2026-11-02T09:00:00Z"), 2);
    assert.deepEqual(
      second.alerts.map((a) => a.id),
      ["pages"],
    );
    acknowledgeAlerts(state, second.alerts, at("2026-11-02T09:00:01Z"));
    const third = decide(state, [fail("pages")], at("2026-11-02T10:00:00Z"), 2);
    assert.deepEqual(third.alerts, []);
    assert.deepEqual(third.stillFailing, ["pages"]);
    const back = decide(state, [ok("pages")], at("2026-11-02T11:00:00Z"), 2);
    assert.deepEqual(back.recovered, ["pages"]);
    assert.equal(state.streaks.pages?.failures, 0);
  });
  it("réessaie une alerte non acquittée, puis la déduplique après confirmation d'envoi", () => {
    const state = emptyState();
    decide(state, [fail("checkout")], at("2026-11-02T08:00:00Z"), 2);
    const firstAttempt = decide(state, [fail("checkout")], at("2026-11-02T09:00:00Z"), 2);
    assert.deepEqual(
      firstAttempt.alerts.map((r) => r.id),
      ["checkout"],
    );
    assert.equal(state.streaks.checkout?.alertedAt, null);
    const retry = decide(state, [fail("checkout")], at("2026-11-02T10:00:00Z"), 2);
    assert.deepEqual(
      retry.alerts.map((r) => r.id),
      ["checkout"],
    );
    acknowledgeAlerts(state, retry.alerts, at("2026-11-02T10:00:01Z"));
    assert.equal(state.streaks.checkout?.alertedAt, "2026-11-02T10:00:01.000Z");
    assert.deepEqual(decide(state, [fail("checkout")], at("2026-11-02T11:00:00Z"), 2).alerts, []);
  });
  it("un skip ne compte ni pour ni contre ; un vert isolé remet la série à zéro sans « rétabli »", () => {
    const state = emptyState();
    decide(state, [fail("checkout")], at("2026-11-02T08:00:00Z"), 2);
    decide(state, [{ id: "checkout", status: "skip", ms: 0, detail: "" }], at("2026-11-02T09:00:00Z"), 2);
    assert.equal(state.streaks.checkout?.failures, 1);
    const green = decide(state, [ok("checkout")], at("2026-11-02T10:00:00Z"), 2);
    assert.deepEqual(green.recovered, []);
    assert.deepEqual(decide(state, [fail("checkout")], at("2026-11-02T11:00:00Z"), 2).alerts, []);
  });
  it("un avertissement n'alerte pas et clôt une série", () => {
    const state = emptyState();
    decide(state, [fail("email-code")], at("2026-11-02T08:00:00Z"), 2);
    const d = decide(state, [{ id: "email-code", status: "warn", ms: 1, detail: "pas de code" }], at("2026-11-02T09:00:00Z"), 2);
    assert.deepEqual(d.alerts, []);
    assert.equal(state.streaks["email-code"]?.failures, 0);
  });
  it("le point du jour : une fois par jour après l'heure dite, la semaine le lundi, un rappel sinon", () => {
    const state = emptyState();
    // 2026-11-02 est un lundi.
    assert.equal(digestKind(state, at("2026-11-02T05:17:00Z"), 6), null);
    assert.equal(digestKind(state, at("2026-11-02T06:17:00Z"), 6), "weekly");
    state.digestDay = "2026-11-02";
    assert.equal(digestKind(state, at("2026-11-02T07:17:00Z"), 6), null);
    assert.equal(digestKind(state, at("2026-11-03T06:17:00Z"), 6), "reminder");
  });
});

describe("envoi d'alerte enregistré", () => {
  it("ne confirme l'acceptation que si Resend fournit son identifiant", async () => {
    const cfg = loadConfig({ RESEND_API_KEY: "re_test", KAIRO_ALERT_TO: "ben@example.com" });
    const mail = { subject: "Sentinelle", html: "<p>rouge</p>", text: "rouge" };
    const sent: Array<Record<string, unknown>> = [];
    const accepted = await sendMail(cfg, mail, async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response('{"id":"email_123"}', { status: 200 });
    });
    assert.deepEqual(accepted, { status: "accepted", providerId: "email_123" });
    // Expéditeur des e-mails techniques, HTML et texte, plus aucune pièce jointe.
    assert.equal(sent[0]?.from, "Kairo (ops) <ops@kairocareer.app>");
    assert.equal(sent[0]?.text, "rouge");
    assert.equal("attachments" in (sent[0] ?? {}), false);
    assert.equal(loadConfig({ KAIRO_ALERT_FROM: "Kairo <kairo@x>" }).opsFrom, "Kairo <kairo@x>");
    assert.equal(loadConfig({ KAIRO_OPS_FROM: "Ops <ops@x>", KAIRO_ALERT_FROM: "K <k@x>" }).opsFrom, "Ops <ops@x>");
    await assert.rejects(() => sendMail(cfg, mail, async () => new Response("{}", { status: 200 })), /identifiant/);
    await assert.rejects(() => sendMail(cfg, mail, async () => new Response("{}", { status: 422 })), /422/);
  });
});

describe("état chiffré", () => {
  it("aller-retour AES-GCM ; mauvaise clé ou contenu modifié refusés", () => {
    const key = randomBytes(32);
    const state = emptyState();
    state.digestDay = "2026-11-02";
    const blob = encryptState(state, key);
    assert.deepEqual(decryptState(blob, key), state);
    assert.throws(() => decryptState(blob, randomBytes(32)));
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 1;
    assert.throws(() => decryptState(tampered, key));
    assert.ok(!blob.toString("utf8").includes("2026-11-02"));
  });
  it("un état d'une autre forme repart de zéro ; les passages sont bornés", () => {
    assert.deepEqual(parseState({ v: 2 }), emptyState());
    const state = emptyState();
    const run: RunRecord = { startedAt: "x", finishedAt: "x", ok: true, steps: [], loginEmails: 0 };
    for (let i = 0; i < KEEP_RUNS + 10; i++) pushRun(state, run);
    assert.equal(state.runs.length, KEEP_RUNS);
  });
  it("le plafond d'e-mails compte sur 24 h glissantes", () => {
    const state = emptyState();
    noteLoginEmail(state, at("2026-11-01T07:00:00Z"));
    noteLoginEmail(state, at("2026-11-02T06:00:00Z"));
    assert.equal(emailsInLastDay(state, at("2026-11-02T08:00:00Z")), 1);
  });
});

describe("e-mail de connexion", () => {
  const today = {
    html: '<p>Bonjour,</p><p>Voici ton lien pour entrer dans Kairo. Il est valable une heure et ne sert qu\'une fois.</p><p><a href="https://app.kairocareer.app/auth/confirm?token_hash=pkce_0a1b2c3d4e5f60718293a4b5c6d7e8f9&amp;type=email">Ouvrir Kairo</a></p><p>Kairo, édité par Benabens.</p>',
    text: null,
  };
  it("gabarit d'aujourd'hui : le lien de l'app, &amp; décodé, pas de code", () => {
    const parsed = parseLoginEmail(today, APP);
    assert.equal(parsed.link, "https://app.kairocareer.app/auth/confirm?token_hash=pkce_0a1b2c3d4e5f60718293a4b5c6d7e8f9&type=email");
    assert.equal(parsed.linkKind, "app-confirm");
    assert.equal(parsed.code, null);
  });
  it("gabarit avec code : le code près du mot « code », jamais des chiffres du lien", () => {
    const parsed = parseLoginEmail(
      {
        html: `${today.html}<p>Ou entre ce code dans Kairo : <strong>482913</strong></p><p>Benabens — 2026</p>`,
        text: null,
      },
      APP,
    );
    assert.equal(parsed.code, "482913");
    const tricky = parseLoginEmail(
      { html: '<a href="https://app.kairocareer.app/auth/confirm?token_hash=123456789">x</a>', text: null },
      APP,
    );
    assert.equal(tricky.code, null);
  });
  it("lien Supabase /verify reconnu ; e-mail sans lien utile", () => {
    const verify = parseLoginEmail(
      { html: '<a href="https://ref.supabase.co/auth/v1/verify?token=abc&type=magiclink">x</a>', text: null },
      APP,
    );
    assert.equal(verify.linkKind, "supabase-verify");
    assert.equal(parseLoginEmail({ html: '<a href="https://kairocareer.app/legal">x</a>', text: null }, APP).link, null);
  });
  it("adresse d'un destinataire « Nom <a@b> »", () => {
    assert.equal(addressOf("Kairo <Libre@X.resend.app>"), "libre@x.resend.app");
    assert.equal(addressOf("abonne@x.resend.app"), "abonne@x.resend.app");
  });
});

// Les deux gabarits se lisent : celui d'avant les e-mails v2 (fixtures/login-v1-*, tel qu'en prod
// jusqu'à ce que la prod applique les nouveaux) et celui du dépôt (supabase/templates, React Email).
describe("gabarits de connexion : ancien (v1) et nouveau (v2, supabase/templates)", () => {
  const fill = (raw: string) =>
    raw.replaceAll("{{ .SiteURL }}", APP).replaceAll("{{ .TokenHash }}", "pkce_abc123").replaceAll("{{ .Token }}", "482913");
  const sources = {
    v1: (name: string) => new URL(`./fixtures/login-v1-${name}`, import.meta.url),
    v2: (name: string) => new URL(`../../supabase/templates/${name}`, import.meta.url),
  };
  for (const [era, at] of Object.entries(sources)) {
    for (const name of ["magic_link.html", "confirmation.html"]) {
      it(`${era} ${name} : le lien de /auth/confirm et le code se lisent`, () => {
        const parsed = parseLoginEmail({ html: fill(readFileSync(at(name), "utf8")), text: null }, APP);
        assert.equal(parsed.link, `${APP}/auth/confirm?token_hash=pkce_abc123&type=email`);
        assert.equal(parsed.linkKind, "app-confirm");
        assert.equal(parsed.code, "482913");
      });
    }
    it(`${era} invite.html : le lien d'invitation se lit`, () => {
      const parsed = parseLoginEmail({ html: fill(readFileSync(at("invite.html"), "utf8")), text: null }, APP);
      assert.equal(parsed.link, `${APP}/auth/confirm?token_hash=pkce_abc123&type=invite`);
    });
  }
  it("v2 : le code se lit aussi dans la version texte que Resend peut joindre à la réception", () => {
    const html = fill(readFileSync(sources.v2("magic_link.html"), "utf8"));
    const text = html.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
    assert.equal(parseLoginEmail({ html, text }, APP).code, "482913");
  });
});

describe("Google : départ vérifié sans se connecter", () => {
  const want = {
    appOrigin: APP,
    supabaseOrigin: "https://ref.supabase.co",
    clientId: "123.apps.googleusercontent.com",
    redirectUri: "https://ref.supabase.co/auth/v1/callback",
  };
  const authorize = `https://ref.supabase.co/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(`${APP}/auth/callback`)}&code_challenge=abc&code_challenge_method=s256`;
  const googleUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=123.apps.googleusercontent.com&redirect_uri=${encodeURIComponent(want.redirectUri)}&response_type=code&scope=email+profile&state=x`;
  it("tout correspond", () => {
    assert.deepEqual(checkGoogleRedirect(googleUrl, authorize, want).problems, []);
  });
  it("mauvais client, mauvais retour, pas de PKCE : chacun dit", () => {
    const bad = checkGoogleRedirect(
      googleUrl.replace("123.apps", "999.apps"),
      authorize.replace(encodeURIComponent("/auth/callback"), encodeURIComponent("/login")).replace("&code_challenge=abc", ""),
      want,
    );
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => /client OAuth/.test(p)));
    assert.ok(bad.problems.some((p) => /retour vers/.test(p)));
    assert.ok(bad.problems.some((p) => /PKCE/.test(p)));
  });
  it("écran de Google : Kairo, refus d'un navigateur automatisé, autre", () => {
    assert.equal(readGoogleScreen("Choisissez un compte pour accéder à Kairo"), "kairo");
    assert.equal(readGoogleScreen("Ce navigateur ou cette application ne sont peut-être pas sécurisés"), "blocked");
    assert.equal(readGoogleScreen("Choisissez un compte pour accéder à ref.supabase.co"), "other");
  });
});

describe("retours d'authentification", () => {
  type P = (typeof PROBES)[0];
  const [code, denied, empty, confirm, verify, foreign] = PROBES as [P, P, P, P, P, P];
  it("ce que la prod répond le 02/11 (après lien-scanner) passe", () => {
    assert.equal(judge(code, 307, `${APP}/login?error=oauth`, APP), null);
    assert.equal(judge(denied, 307, `${APP}/login?error=oauth`, APP), null);
    assert.equal(judge(empty, 307, `${APP}/login?error=invalid`, APP), null);
    assert.equal(judge(confirm, 200, null, APP), null);
    assert.equal(judge(confirm, 307, `${APP}/login?error=invalid`, APP), null);
    assert.equal(judge(verify, 303, "/login?error=used", APP), null);
    assert.equal(judge(foreign, 403, null, APP), null);
  });
  it("page 200 admise pour /auth/confirm seulement ; 5xx jamais ; un POST d'un autre site doit être refusé", () => {
    assert.match(judge(code, 200, null, APP) ?? "", /sans redirection/);
    assert.match(judge(code, 500, null, APP) ?? "", /500/);
    assert.match(judge(empty, 307, "https://evil.example/login?error=invalid", APP) ?? "", /renvoie vers/);
    assert.match(judge(foreign, 303, "/", APP) ?? "", /au lieu de 403/);
    assert.match(judge(verify, 303, "/", APP) ?? "", /renvoie vers/);
  });
});

describe("jeton de session dans les cookies de @supabase/ssr", () => {
  const session = { access_token: "eyJ.sentinelle", refresh_token: "r" };
  const encoded = `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
  it("cookie entier ou découpé en morceaux", () => {
    assert.equal(accessTokenFrom([{ name: "sb-abc-auth-token", value: encoded }]), "eyJ.sentinelle");
    const cut = Math.floor(encoded.length / 2);
    assert.equal(
      accessTokenFrom([
        { name: "sb-abc-auth-token.1", value: encoded.slice(cut) },
        { name: "sb-abc-auth-token.0", value: encoded.slice(0, cut) },
        { name: "sb-abc-auth-token-code-verifier", value: "v" },
      ]),
      "eyJ.sentinelle",
    );
    assert.equal(accessTokenFrom([{ name: "autre", value: "x" }]), null);
  });
});

describe("rapports", () => {
  const runs: RunRecord[] = [
    {
      startedAt: "2026-11-02T07:17:00Z",
      finishedAt: "x",
      ok: false,
      loginEmails: 1,
      steps: [{ id: "pages", status: "fail", ms: 9000, detail: "Inbox : lente" }],
    },
    {
      startedAt: "2026-11-02T08:17:00Z",
      finishedAt: "x",
      ok: true,
      loginEmails: 0,
      steps: [{ id: "pages", status: "ok", ms: 3000, detail: "ok" }],
    },
  ];
  it("résumé par étape sur 24 h", () => {
    const [pages] = summarize(runs, at("2026-11-01T09:00:00Z"));
    assert.deepEqual(
      { ...pages, medianMs: pages?.medianMs },
      { id: "pages", runs: 2, ok: 1, fail: 1, warn: 0, medianMs: 6000, maxMs: 9000, lastProblem: "Inbox : lente" },
    );
  });
  const shot = "https://bucket.example/captures/20261102-0817-email-link.png?X-Amz-Signature=abc";
  it("panne : gabarit commun, étape, phrase échappée, lien signé vers la capture", () => {
    const mail = alertMail(
      [{ ...fail("email-link", "jeton consommé <b>"), screenshot: Buffer.from("png") }],
      { "email-link": 2 },
      APP,
      at("2026-11-02T08:17:00Z"),
      { "email-link": shot },
    );
    assert.equal(mail.subject, "Panne : Connexion par lien (avec faux scanner)");
    assert.match(mail.html, /jeton consommé &lt;b&gt;/);
    assert.ok(mail.html.includes(`href="${shot.replaceAll("&", "&amp;")}"`));
    assert.match(mail.html, /lundi 2 novembre, 08:17 UTC/);
    assert.match(mail.html, /lang="fr"/);
    assert.doesNotMatch(mail.html, /\{\{/);
    assert.match(mail.text, /Voir la capture \(lien valable 7 jours\) : https:\/\/bucket/);
    assert.equal(mail.html.split('class="btn"').length - 1, 1);
    // Sans bucket : la capture n'est pas gardée, et l'e-mail le dit.
    const bare = alertMail([{ ...fail("pages"), screenshot: Buffer.from("png") }], {}, APP, at("2026-11-02T08:17:00Z"));
    assert.match(bare.text, /Capture prise mais non gardée/);
  });
  it("rétabli : sujet court, un bouton vers Santé", () => {
    const mail = recoveredMail(["checkout"], APP, at("2026-11-02T09:17:00Z"));
    assert.equal(mail.subject, "Rétabli : Abonnement → Stripe Checkout (sans payer)");
    assert.ok(mail.html.includes(`href="${APP}/reglages#sante"`));
  });
  it("semaine du lundi : compte des passages sur 7 jours ; rappel seulement si une étape alertée est rouge", () => {
    const state = emptyState();
    state.runs = runs.map((r) => ({ ...r, steps: [...r.steps, { id: "landing" as const, status: "ok" as const, ms: 1200, detail: "" }] }));
    const week = weeklyMail(state, at("2026-11-02T09:00:00Z"), APP);
    assert.match(week.subject, /1\/2 passages au vert cette semaine$/);
    assert.equal(week.html.includes('class="btn"'), false); // un rapport : pas de bouton
    // L'étape qui a échoué garde son détail ; celles toujours au vert tiennent en une ligne.
    assert.match(week.text, /Parcours abonné : les écrans\n {2}Au vert 1\/2 · 1 échec/);
    assert.match(week.text, /Au vert à chaque passage\n {2}Landing → page de connexion · médiane/);
    assert.doesNotMatch(week.text, /Landing → page de connexion\n {2}Au vert/);
    assert.equal(reminderMail(state, at("2026-11-03T06:17:00Z"), APP), null);
    state.streaks.pages = { failures: 5, alertedAt: "2026-11-02T08:17:00Z", lastStatus: "fail", lastAt: "2026-11-03T06:17:00Z" };
    const reminder = reminderMail(state, at("2026-11-03T06:17:00Z"), APP);
    assert.equal(reminder?.subject, "Toujours en panne : Parcours abonné : les écrans");
    assert.match(reminder?.text ?? "", /Inbox : lente/);
    assert.match(weeklyMail(state, at("2026-11-09T06:17:00Z"), APP).subject, /— 1 en panne$/);
    // Une étape rouge pas encore alertée (premier échec) n'est pas rappelée.
    state.streaks.pages = { failures: 1, alertedAt: null, lastStatus: "fail", lastAt: "2026-11-03T06:17:00Z" };
    assert.equal(reminderMail(state, at("2026-11-03T06:17:00Z"), APP), null);
  });
  it("captures : nom sans donnée de compte, purge de ce qui a plus de 8 jours", () => {
    assert.equal(captureName("email-link", at("2026-11-02T08:17:42Z")), "20261102-0817-email-link.png");
    const xml =
      "<ListBucketResult><Contents><Key>captures/a.png</Key><LastModified>2026-10-20T08:00:00.000Z</LastModified></Contents>" +
      "<Contents><Key>captures/b.png</Key><LastModified>2026-11-01T08:00:00.000Z</LastModified></Contents></ListBucketResult>";
    assert.deepEqual(staleKeys(xml, at("2026-10-25T00:00:00Z")), ["captures/a.png"]);
  });
  it("un passage gardé dans l'état est compacté : ni phrase d'étape au vert, ni adresse de page", () => {
    const state = emptyState();
    pushRun(state, {
      ...runs[0]!,
      steps: [
        { id: "pages", status: "ok", ms: 1, detail: "tout va bien", url: "https://app/x" },
        { id: "checkout", status: "fail", ms: 1, detail: "Stripe muet", url: "https://app/y" },
      ],
    });
    assert.deepEqual(
      state.runs[0]?.steps.map((s) => [s.detail, "url" in s]),
      [
        ["", false],
        ["Stripe muet", false],
      ],
    );
  });
  it("ce qui part en base n'a ni capture ni adresse de page", () => {
    const payload = runPayload(
      { ...runs[0]!, steps: [{ id: "pages", status: "fail", ms: 1.4, detail: "x".repeat(400), url: "https://app/x" }] },
      "abc",
    );
    const step = (payload.steps as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(Object.keys(step).sort(), ["detail", "id", "label", "metrics", "ms", "status"]);
    assert.equal(step.label, "Parcours abonné : les écrans");
    assert.equal((step.detail as string).length, 300);
    assert.equal(step.ms, 1);
  });
});

describe("scrubUrls", () => {
  it("une erreur de Playwright ne garde jamais le jeton du lien de connexion", async () => {
    const { scrubUrls } = await import("./browser.js");
    const link =
      "https://project-ref.supabase.co/auth/v1/verify?token_hash=pkce_abc123&type=magiclink&redirect_to=https://app.kairocareer.app/auth/confirm?next=/";
    const raw = `page.goto: net::ERR_ABORTED at ${link}\nCall log:\n  - navigating to "${link}", waiting until "domcontentloaded"`;
    const out = scrubUrls(raw);
    assert.doesNotMatch(out, /token_hash|pkce_abc123|magiclink/);
    assert.match(out, /^page\.goto: net::ERR_ABORTED at https:\/\/project-ref\.supabase\.co\/auth\/v1\/verify\n/);
  });
});
