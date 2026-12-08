/**
 * Paywall en stdio (phase 9) : sans abonnement, chaque appel dit « abonnement requis » (comme en
 * HTTP), au lieu de listes vides ; base muette = on laisse passer (la RLS reste la barrière).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { envelope, modernMeta, TEST_USER, testEngine } from "../../testing/context.js";
import { gateEngine } from "../../transport/http/gate.js";
import type { AuthContext } from "../principal.js";
import { withStdioAccessCheck } from "./access.js";

function stdioAuth(rpc: () => { data: unknown; error: { code?: string; message: string } | null }, calls: { n: number }): AuthContext {
  const db = {
    rpc: async () => {
      calls.n++;
      return rpc();
    },
  } as unknown as SupabaseClient;
  return { principal: { userId: TEST_USER, via: "stdio-session", scopes: [] }, db };
}

describe("stdio — paywall dit en clair", () => {
  it("sans abonnement : tools/call → isError acces_inactif ; tools/list → erreur -32011 ; discover servi", async () => {
    const calls = { n: 0 };
    const auth = withStdioAccessCheck(stdioAuth(() => ({ data: false, error: null }), calls));
    const engine = gateEngine(await testEngine());
    const r = await engine.handle(envelope("tools/call", { name: "suivi", arguments: {}, _meta: modernMeta() }, { auth }));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /pas d'accès actif à Kairo/);
    // Règles des annuaires (ChatGPT) : ni prix, ni abonnement, ni lien de paiement dans le refus.
    assert.doesNotMatch(JSON.stringify(r.content), /abonne|€|\/abonnement|prix|tarif|upgrade/i);
    await assert.rejects(
      engine.handle(envelope("tools/list", { _meta: modernMeta() }, { auth })),
      (e: { code?: number }) => e.code === -32011,
    );
    const d = await engine.handle(envelope("server/discover", { _meta: modernMeta() }, { auth }));
    assert.ok(Array.isArray(d.supportedVersions));
    assert.equal(calls.n, 1, "réponse gardée 5 min : une seule question à la base");
  });

  it("base muette ou fonction absente : on laisse passer, et on redemande au prochain appel", async () => {
    const calls = { n: 0 };
    const auth = withStdioAccessCheck(stdioAuth(() => ({ data: null, error: { code: "PGRST202", message: "absente" } }), calls));
    assert.equal(await auth.hasAccess(), true);
    assert.equal(await auth.hasAccess(), true);
    assert.equal(calls.n, 2);
  });

  it("abonné : réponse gardée 5 min puis relue", async () => {
    const calls = { n: 0 };
    let t = 0;
    const auth = withStdioAccessCheck(
      stdioAuth(() => ({ data: true, error: null }), calls),
      () => t,
    );
    assert.equal(await auth.hasAccess(), true);
    t = 4 * 60_000;
    assert.equal(await auth.hasAccess(), true);
    assert.equal(calls.n, 1);
    t = 6 * 60_000;
    await auth.hasAccess();
    assert.equal(calls.n, 2);
  });
});
