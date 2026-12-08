/**
 * Paywall (décision produit du 19/10/2026 : plus de plan gratuit). Ce que l'app décide seule :
 * quelles adresses restent ouvertes sans abonnement, ce que le middleware fait d'une requête
 * refusée, et ce qui compte comme un abonnement en cours — même règle que la base
 * (`kairo_subscribed`, migration 140) et que le worker (scoring/routing.py).
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

const { PAYWALL_PATH, accessFrom, paywallEnabled, paywallExempt, paywallVerdict, subscriptionRunning } = await import("../paywall");

describe("paywall", () => {
  it("drapeau KAIRO_PAYWALL : éteint par défaut, allumé par 1 / true / yes / on", () => {
    assert.equal(paywallEnabled(undefined), false);
    assert.equal(paywallEnabled(""), false);
    assert.equal(paywallEnabled("0"), false);
    assert.equal(paywallEnabled("false"), false);
    for (const on of ["1", "true", "TRUE", " yes ", "on"]) assert.equal(paywallEnabled(on), true);
  });

  it("restent ouverts sans abonnement : paiement, compte, pages légales, aide, connexion", () => {
    for (const path of [
      "/abonnement",
      "/abonnement?billing=success",
      "/legal/cgv",
      "/aide",
      "/login",
      "/auth/callback",
      "/auth/signout",
      "/api/billing/checkout",
      "/api/billing/webhook",
      "/api/account/export",
      "/api/client-error",
      "/robots.txt",
    ]) {
      assert.equal(paywallExempt(path.split("?")[0]), true, path);
    }
  });

  it("tout le reste est fermé, y compris Réglages, l'accueil et les routes de l'app", () => {
    for (const path of ["/", "/inbox", "/pipeline", "/reseau", "/capture", "/reglages", "/bienvenue", "/api/scan", "/api/reseau/extract", "/abonnements", "/aide-x"]) {
      assert.equal(paywallExempt(path), false, path);
    }
  });

  it("verdict du middleware : une page refusée part vers le paiement, une route répond 402", () => {
    assert.equal(paywallVerdict({ path: "/inbox", method: "GET", hasAccess: true }), "pass");
    assert.equal(paywallVerdict({ path: "/inbox", method: "GET", hasAccess: false }), "redirect");
    assert.equal(paywallVerdict({ path: "/", method: "HEAD", hasAccess: false }), "redirect");
    // Action serveur (POST sur la page) ou route d'API : pas de page HTML à la place d'une réponse.
    assert.equal(paywallVerdict({ path: "/inbox", method: "POST", hasAccess: false }), "refuse");
    assert.equal(paywallVerdict({ path: "/api/scan", method: "GET", hasAccess: false }), "refuse");
    assert.equal(paywallVerdict({ path: PAYWALL_PATH, method: "GET", hasAccess: false }), "pass");
  });

  it("réponse de la base : seul un « non » explicite ferme ; une panne laisse la RLS décider", () => {
    assert.equal(accessFrom({ data: true, error: null }), true);
    assert.equal(accessFrom({ data: false, error: null }), false);
    assert.equal(accessFrom({ data: null, error: { code: "PGRST202" } }), true);
    assert.equal(accessFrom({ data: false, error: { message: "fetch failed" } }), true);
  });

  it("abonnement en cours : la même règle que la base et le worker", () => {
    const now = new Date("2026-10-19T12:00:00Z");
    const days = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString();
    const cases: [string, string, string | null, boolean][] = [
      ["pro", "active", days(20), true],
      ["pro", "trialing", days(20), true],
      ["pro", "past_due", days(20), true], // Stripe relance la carte : accès gardé
      ["pro", "canceled", days(-1), false],
      ["pro", "unpaid", days(20), false],
      ["pro", "incomplete", days(20), false],
      ["pro", "active", days(-2), true], // webhook de renouvellement en retard
      ["pro", "active", days(-4), false], // résiliation perdue : pas d'accès indéfini
      ["pro", "active", null, true],
      ["free", "active", days(20), false], // ancienne valeur de la base : pas un abonnement
    ];
    for (const [plan, status, end, expected] of cases) {
      assert.equal(subscriptionRunning({ plan, status, currentPeriodEnd: end }, now), expected, `${plan} ${status} ${end}`);
    }
    assert.equal(subscriptionRunning(null, now), false);
  });
});
