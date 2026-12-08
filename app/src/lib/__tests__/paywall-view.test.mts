/**
 * Page d'abonnement : ce qu'elle dit selon où en est le compte. Aucun « Gratuit », aucun essai.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

const { paywallView, yearlyPerMonth } = await import("../paywall-view");

const base = { status: "none", hasCustomer: false, closed: true, billing: null, checkoutOpen: true } as const;

describe("page d'abonnement", () => {
  it("compte neuf : s'abonner pour entrer, sans texte d'ancien compte", () => {
    const v = paywallView(base);
    assert.equal(v.kind, "subscribe");
    assert.equal(v.title, "Abonne-toi pour entrer dans Kairo");
    assert.equal(v.note, null);
    assert.equal(v.action, "checkout");
  });

  it("paywall éteint côté app : la page se visite, sans dire que Kairo est fermé", () => {
    const v = paywallView({ ...base, closed: false });
    assert.equal(v.title, "Passe à Kairo Pro");
    assert.equal(v.backToApp, true);
  });

  it("abonnement résilié ou expiré : réabonnement, rien n'est perdu", () => {
    const v = paywallView({ ...base, status: "canceled", hasCustomer: true });
    assert.equal(v.kind, "ended");
    assert.equal(v.title, "Ton abonnement a pris fin");
    assert.match(v.lede, /données sont conservées/);
    assert.equal(v.action, "checkout");
    // Premier paiement abandonné : jamais abonné, pas « ton abonnement a pris fin ».
    assert.equal(paywallView({ ...base, status: "incomplete_expired", hasCustomer: true }).kind, "subscribe");
  });

  it("paiement en échec (impayé, en relance trop longue, suspendu) : le portail, pas un second abonnement", () => {
    for (const status of ["unpaid", "past_due", "paused", "incomplete"]) {
      const v = paywallView({ ...base, status, hasCustomer: true });
      assert.equal(v.kind, "payment_issue", status);
      assert.equal(v.action, "portal");
      assert.equal(v.title, "Ton paiement n'est pas passé");
    }
  });

  it("retour du paiement : on attend l'abonnement, sans reproposer de payer", () => {
    const v = paywallView({ ...base, billing: "success" });
    assert.equal(v.kind, "confirming");
    assert.equal(v.action, "none");
    assert.equal(paywallView({ ...base, billing: "cancel" }).notice, "Paiement annulé\u00a0: rien n'a été prélevé.");
  });

  it("paiement pas encore ouvert : le dire, bouton éteint", () => {
    const v = paywallView({ ...base, checkoutOpen: false });
    assert.equal(v.action, "closed");
    assert.match(v.notice ?? "", /pas encore ouvert/);
  });

  it("jamais « gratuit », jamais d'essai, le prix en clair", () => {
    const all = [
      paywallView(base),
      paywallView({ ...base, closed: false }),
      paywallView({ ...base, status: "canceled" }),
      paywallView({ ...base, status: "unpaid", hasCustomer: true }),
      paywallView({ ...base, billing: "success" }),
    ];
    for (const v of all) assert.doesNotMatch(JSON.stringify(v), /gratuit|free|essai/i);
    assert.equal(yearlyPerMonth, "6,58");
  });
});

describe("page d'abonnement d'un compte suspendu (241)", () => {
  it("sans abonnement : la suspension est dite, rien à acheter, pas d'attente de paiement", () => {
    const v = paywallView({ ...base, blocked: true });
    assert.equal(v.kind, "suspended");
    assert.equal(v.title, "Ton accès est suspendu");
    assert.match(v.lede, /données sont conservées/);
    assert.equal(v.action, "contact");
    assert.equal(v.backToApp, false);
  });

  it("abonné : l'abonnement reste gérable (le résilier) dans le portail", () => {
    const v = paywallView({ ...base, blocked: true, status: "active", hasCustomer: true, billing: "success" });
    assert.equal(v.kind, "suspended");
    assert.equal(v.action, "portal");
    assert.match(v.note ?? "", /résilier/);
  });
});
