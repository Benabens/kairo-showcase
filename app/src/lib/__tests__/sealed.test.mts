/** Chiffrement des réponses sensibles du profil candidat (lib/sealed.ts) — même format que
 * l'exécuteur (scraper/apply/sealed.py) : le vecteur ci-dessous a été chiffré en Python. `npm test`. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { seal, unseal, loadKey, SealError } = await import("../sealed");

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const ANSWERS = { eeo: { gender: "Decline to self-identify" }, work_authorization: { CH: { authorized: "yes" } } };
// scraper/tests/test_apply_sealed.py : clé 00..1f, nonce 12 × 0x07, user_id ALICE.
const PYTHON_VECTOR = "v1.BwcHBwcHBwcHBwcH.dEjDOQAt7dS9v3Tl7jWR6YNmrVHOkux4kt58h3lYOGCYvhQO4we2EgsP5oRp";

describe("réponses sensibles : chiffrées hors de la base", () => {
  it("se relisent pour leur compte, et pas pour un autre", () => {
    const token = seal(ANSWERS, ALICE, KEY);
    assert.deepEqual(unseal(token, ALICE, KEY), ANSWERS);
    assert.throws(() => unseal(token, BOB, KEY), SealError);
  });

  it("le chiffré ne montre rien, et change à chaque écriture", () => {
    const token = seal(ANSWERS, ALICE, KEY);
    assert.match(token, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal(Buffer.from(token.split(".")[2], "base64url").toString("latin1").includes("Decline"), false);
    assert.notEqual(seal(ANSWERS, ALICE, KEY), token);
  });

  it("une mauvaise clé ou un chiffré altéré ne s'ouvre pas, et l'erreur ne cite rien", () => {
    const token = seal(ANSWERS, ALICE, KEY);
    assert.throws(() => unseal(token, ALICE, Buffer.alloc(32)), SealError);
    const [v, nonce, body] = token.split(".");
    const altered = `${v}.${nonce}.${body.slice(0, -2)}${body.endsWith("AA") ? "BB" : "AA"}`;
    assert.throws(() => unseal(altered, ALICE, KEY), (e: Error) => e instanceof SealError && !e.message.includes(body));
    assert.throws(() => unseal("v2.a.b", ALICE, KEY), SealError);
  });

  it("lit ce que l'exécuteur Python a chiffré, et l'inverse tient au même format", () => {
    assert.deepEqual(unseal(PYTHON_VECTOR, ALICE, KEY), { eeo: { gender: "Female" } });
  });

  it("la clé fait 32 octets de base64", () => {
    assert.deepEqual(loadKey(KEY.toString("base64")), KEY);
    assert.deepEqual(loadKey(KEY.toString("base64url")), KEY);
    for (const bad of ["", "pas du base64 !", Buffer.from("trop court").toString("base64")]) {
      assert.throws(() => loadKey(bad), SealError);
    }
  });
});
