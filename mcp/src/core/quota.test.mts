import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KairoError } from "./errors.js";
import { tokenBucketQuota } from "./quota.js";

describe("quota : seau à jetons", () => {
  it("laisse passer la rafale, refuse au-delà avec un délai, puis se recharge", async () => {
    let t = 0;
    const q = tokenBucketQuota({ capacity: 2, refillPerSecond: 1, now: () => t });
    await q.take("u", "tool:x", 1);
    await q.take("u", "tool:x", 1);
    await assert.rejects(
      q.take("u", "tool:x", 1),
      (e: unknown) => e instanceof KairoError && e.code === "quota_depasse" && e.retryAfterMs === 1000,
    );
    t = 1000;
    await q.take("u", "tool:x", 1);
  });

  it("un compte n'épuise pas le seau d'un autre", async () => {
    const q = tokenBucketQuota({ capacity: 1, refillPerSecond: 0.001, now: () => 0 });
    await q.take("a", "x", 1);
    await q.take("b", "x", 1);
    await assert.rejects(q.take("a", "x", 1));
  });
});
