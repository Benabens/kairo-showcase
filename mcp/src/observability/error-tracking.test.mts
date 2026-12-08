import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as Sentry from "@sentry/node";
import { closeErrorTracking, flushErrors, initErrorTracking, reportLogLine, scrubText, underCeiling } from "./error-tracking.js";
import { createLogger } from "./logger.js";

describe("suivi des erreurs : rien de personnel ne part", () => {
  it("efface adresses, jetons et paramètres d'URL", () => {
    const out = scrubText(
      "ada@example.org https://mcp.kairocareer.app/oauth?code=abc Bearer abcdefghijklmnop eyJhbGciOiJI.eyJzdWIiOiIx.sig",
    );
    for (const leak of ["ada@example.org", "code=abc", "abcdefghijklmnop", "eyJhbGciOiJI"]) {
      assert.ok(!out.includes(leak), leak);
    }
    assert.ok(out.includes("https://mcp.kairocareer.app/oauth"));
  });

  it("efface les valeurs recopiées par Postgres", () => {
    const out = scrubText('violates check constraint "x" Failing row contains (42, Ada Lovelace, CV (complet)).');
    assert.ok(!out.includes("Lovelace"));
    assert.ok(out.includes("check constraint"));
    assert.ok(!scrubText("duplicate key\nDETAIL:  Key (email)=(ada) exists.").includes("ada"));
  });

  it("plafonne les envois d'un message en boucle (quota partagé)", () => {
    const t0 = 10 * 3_600_000;
    let sent = 0;
    for (let i = 0; i < 40; i++) if (underCeiling("boucle", t0 + i)) sent++;
    assert.equal(sent, 25);
    assert.equal(underCeiling("boucle", t0 + 3_600_000), true, "une heure plus tard, ça repart");
  });

  it("sans SENTRY_DSN, inerte", () => {
    assert.equal(initErrorTracking("kairo-mcp", {}), false);
    reportLogLine(JSON.stringify({ level: "error", msg: "x" }));
  });

  describe("de bout en bout, par le vrai SDK", () => {
    const sent: string[] = [];
    before(() => {
      const transport = (options: Parameters<typeof Sentry.createTransport>[0]) =>
        Sentry.createTransport(options, async (request) => {
          sent.push(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body));
          return { statusCode: 200 };
        });
      const env = { SENTRY_DSN: "https://k@o1.ingest.de.sentry.io/1", RAILWAY_GIT_COMMIT_SHA: "abc123" };
      assert.equal(initErrorTracking("kairo-mcp", env, { transport }), true);
    });
    after(() => closeErrorTracking());

    it("une ligne error du journal part, groupée par message, sans l'adresse", async () => {
      const log = createLogger({ sink: (line) => reportLogLine(line) });
      log.error("transport http : requête en échec", { detail: "refus pour ada@example.org" });
      log.info("rien à signaler");
      await flushErrors();
      const all = sent.join("\n");
      assert.ok(all.includes("transport http : requête en échec"));
      assert.ok(!all.includes("ada@example.org"));
      assert.ok(!all.includes("rien à signaler"));
      assert.ok(all.includes("abc123"), "release = SHA git");
    });

    it("une exception part sans ses lignes de source", async () => {
      sent.length = 0;
      const cv = "Ada Lovelace — CV complet";
      Sentry.captureException(new Error(`échec pour ada@example.org (${cv.length})`));
      await flushErrors();
      const all = sent.join("\n");
      assert.ok(all.includes("échec pour [e-mail]"));
      assert.ok(!all.includes("Lovelace"));
    });
  });
});
