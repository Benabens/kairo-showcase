import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalJson, createStateSealer, requestFingerprint } from "./request-state.js";

const key = new Uint8Array(32).fill(1);
const sealer = createStateSealer(key, 1000);
const expect = { sub: "u1", req: requestFingerprint("tools/call", { name: "x", arguments: { a: 1 } }) };

describe("requestState scellé (MRTR)", () => {
  it("aller-retour : ce qui est scellé se relit à l'identique", () => {
    const token = sealer.seal({ ...expect, answers: { ok: { action: "accept", content: { ok: true } } }, pending: ["ok"] }, 0);
    const back = sealer.open(token, expect, 500);
    assert.deepEqual(back.answers, { ok: { action: "accept", content: { ok: true } } });
    assert.deepEqual(back.pending, ["ok"]);
  });

  it("refuse un état modifié d'un seul octet, expiré, d'un autre compte ou d'une autre requête", () => {
    const token = sealer.seal({ ...expect, answers: {}, pending: [] }, 0);
    const raw = Buffer.from(token, "base64url");
    raw[raw.length - 1] ^= 1;
    assert.throws(() => sealer.open(raw.toString("base64url"), expect, 0), /requestState invalide/);
    assert.throws(() => sealer.open(token, expect, 5000), /requestState invalide/);
    assert.throws(() => sealer.open(token, { ...expect, sub: "u2" }, 0), /requestState invalide/);
    assert.throws(() => sealer.open(token, { ...expect, req: requestFingerprint("tools/call", { name: "x", arguments: { a: 2 } }) }, 0));
    assert.throws(() => sealer.open("pas-du-base64", expect, 0));
  });

  it("refuse un état scellé par une autre clé (une autre instance mal configurée)", () => {
    const token = createStateSealer(new Uint8Array(32).fill(2)).seal({ ...expect, answers: {}, pending: [] });
    assert.throws(() => sealer.open(token, expect));
  });

  it("l'empreinte ne dépend pas de l'ordre des clés", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});
