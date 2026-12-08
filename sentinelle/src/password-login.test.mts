import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { loginByPassword } from "./login.js";

const execFileAsync = promisify(execFile);
const fixture = JSON.parse(await readFile(new URL("./fixtures/password-token-success.json", import.meta.url), "utf8"));

describe("connexion interne par mot de passe", () => {
  it("échange le mot de passe avec la clé anon et pose les cookies SSR de l'app", async () => {
    const calls: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json(fixture);
    };
    const browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    try {
      const result = await loginByPassword(
        {
          supabaseUrl: "https://project.supabase.co",
          supabaseAnonKey: "public-anon-key",
          appUrl: "https://app.kairocareer.app",
        },
        ctx,
        "sentinelle-libre@kairocareer.app",
        "correct horse battery staple",
      );
      assert.equal(result, null);
      assert.deepEqual(calls, [
        {
          url: "https://project.supabase.co/auth/v1/token?grant_type=password",
          authorization: "Bearer public-anon-key",
          body: { email: "sentinelle-libre@kairocareer.app", password: "correct horse battery staple", gotrue_meta_security: {} },
        },
      ]);
      const cookies = await ctx.cookies("https://app.kairocareer.app");
      assert.ok(cookies.some((cookie) => /^sb-project-auth-token(?:\.\d+)?$/.test(cookie.name)));
      assert.ok(cookies.every((cookie) => cookie.domain === "app.kairocareer.app" && cookie.secure));
    } finally {
      globalThis.fetch = originalFetch;
      await ctx.close();
      await browser.close();
    }
  });
});

describe("setup-password-accounts.sh", () => {
  it("--dry-run décrit les mutations sans réseau et sans afficher les secrets", async () => {
    const marker = "service-role-must-not-leak";
    const { stdout, stderr } = await execFileAsync("bash", ["../scripts/sentinelle/setup-password-accounts.sh", "--dry-run"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, SUPABASE_SERVICE_ROLE_KEY: marker },
    });
    assert.match(stdout, /DRY-RUN/);
    assert.match(stdout, /deux comptes internes/i);
    assert.match(stdout, /Railway.*kairo-sentinelle/i);
    assert.doesNotMatch(`${stdout}${stderr}`, new RegExp(marker));
    assert.doesNotMatch(`${stdout}${stderr}`, /sentinelle_[a-z_]*=(?!\[masqué\])/i);
  });
});
