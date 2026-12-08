import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { describe, it } from "node:test";
import { KairoError } from "../../core/errors.js";
import { tokenBucketQuota } from "../../core/quota.js";
import { silentLogger } from "../../observability/logger.js";
import { registryOf, testAuth } from "../../testing/context.js";
import { ConfigError, decodeStateKey, isPrivilegedSupabaseKey, loadHttpConfig } from "./config.js";
import { currentAuth } from "./gate.js";
import { hostAllowed } from "./handler.js";
import { checkModernHeaders, decodeHeaderValue } from "./headers.js";
import { sharedRateLimitQuota } from "./quota.js";
import { confirm, dbWithRpc, echo, type RpcImpl } from "./testkit.mjs";

const KEY = Buffer.alloc(32, 9).toString("base64");

function req(headers: Record<string, string | string[]>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };

describe("en-têtes de métadonnées 2026-07-28", () => {
  it("valeur base64 sentinelle décodée ; caractères interdits refusés", () => {
    assert.equal(decodeHeaderValue("get_weather"), "get_weather");
    assert.equal(decodeHeaderValue("=?base64?SGVsbG8sIOS4lueVjA==?="), "Hello, 世界");
    assert.equal(decodeHeaderValue("=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?="), "=?base64?literal?=");
    assert.equal(decodeHeaderValue("=?base64?***?="), null);
    assert.equal(decodeHeaderValue("a\u0001b"), null);
    assert.equal(decodeHeaderValue("=?base64?/w==?="), null); // octet 0xFF : pas de l'UTF-8
  });

  it("cohérents : rien n'est jeté (Mcp-Name base64 pour une URI non ASCII)", () => {
    const uri = "kairo://entreprises/Société Générale";
    checkModernHeaders(
      req({
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "resources/read",
        "mcp-name": `=?base64?${Buffer.from(uri).toString("base64")}?=`,
      }),
      { method: "resources/read", params: { uri, _meta: meta } },
    );
    checkModernHeaders(req({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }), {
      method: "tools/list",
      params: { _meta: meta },
    });
  });

  for (const [what, headers, method, params] of [
    ["MCP-Protocol-Version absent", { "mcp-method": "tools/list" }, "tools/list", {}],
    ["MCP-Protocol-Version différent", { "mcp-protocol-version": "2025-11-25", "mcp-method": "tools/list" }, "tools/list", {}],
    ["Mcp-Method absent", { "mcp-protocol-version": "2026-07-28" }, "tools/list", {}],
    ["Mcp-Method différent", { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }, "tools/call", { name: "echo" }],
    ["Mcp-Name absent", { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" }, "tools/call", { name: "echo" }],
    [
      "Mcp-Name différent",
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "autre" },
      "tools/call",
      { name: "echo" },
    ],
    ["Mcp-Method en double", { "mcp-protocol-version": "2026-07-28", "mcp-method": ["tools/list", "tools/list"] }, "tools/list", {}],
  ] as const) {
    it(`${what} → HeaderMismatch -32020`, () => {
      assert.throws(
        () => checkModernHeaders(req(headers as never), { method, params: { ...params, _meta: meta } }),
        (e: { code: number }) => e.code === -32020,
      );
    });
  }
});

describe("hôtes admis (DNS rebinding)", () => {
  const allowed = new Set(["mcp.kairocareer.app", "127.0.0.1", "localhost:8080"]);
  it("hôte sans port = tout port ; avec port = ce port", () => {
    assert.equal(hostAllowed(allowed, "mcp.kairocareer.app"), true);
    assert.equal(hostAllowed(allowed, "MCP.kairocareer.app:443"), true);
    assert.equal(hostAllowed(allowed, "127.0.0.1:5555"), true);
    assert.equal(hostAllowed(allowed, "localhost:8080"), true);
    assert.equal(hostAllowed(allowed, "localhost:9090"), false);
    assert.equal(hostAllowed(allowed, "evil.example"), false);
    assert.equal(hostAllowed(allowed, undefined), false);
  });
});

describe("configuration du service HTTP", () => {
  const base = {
    KAIRO_SUPABASE_URL: "https://ref.supabase.co",
    KAIRO_SUPABASE_ANON_KEY: "sb_publishable_abc",
    KAIRO_MCP_STATE_KEY: KEY,
    KAIRO_MCP_DB_PROOF: Buffer.alloc(32, 7).toString("base64"),
    KAIRO_MCP_PUBLIC_URL: "https://mcp.kairocareer.app/mcp",
  };

  it("valeurs par défaut", () => {
    const c = loadHttpConfig(base);
    assert.equal(c.issuer, "https://ref.supabase.co/auth/v1");
    assert.deepEqual(c.allowedHosts, ["mcp.kairocareer.app"]);
    assert.deepEqual(c.allowedOrigins, []);
    assert.equal(c.port, 8080);
    assert.equal(c.host, "127.0.0.1");
    assert.equal(c.audience, "client-id");
    assert.equal(c.stateKey.length, 32);
  });

  it("refuse de démarrer sans clé de requestState de 32 octets", () => {
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_STATE_KEY: undefined }), ConfigError);
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_STATE_KEY: Buffer.alloc(16).toString("base64") }), ConfigError);
    assert.throws(() => decodeStateKey("pas de la base64 !!"), ConfigError);
    assert.equal(decodeStateKey(Buffer.alloc(32, 1).toString("base64url")).length, 32);
  });

  it("jeton de domaine OpenAI : optionnel, rogné, vide = absent", () => {
    assert.equal(loadHttpConfig(base).openaiAppsChallenge, undefined);
    assert.equal(loadHttpConfig({ ...base, OPENAI_APPS_CHALLENGE: "   " }).openaiAppsChallenge, undefined);
    assert.equal(loadHttpConfig({ ...base, OPENAI_APPS_CHALLENGE: " abc \n" }).openaiAppsChallenge, "abc");
  });

  it("S3 : refuse de démarrer sans preuve pour la base, trop courte, ou égale à la clé d'état", () => {
    assert.equal(loadHttpConfig(base).dbProof, base.KAIRO_MCP_DB_PROOF);
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_DB_PROOF: undefined }), /KAIRO_MCP_DB_PROOF/);
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_DB_PROOF: "courte" }), ConfigError);
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_DB_PROOF: `${"a".repeat(40)} espace` }), ConfigError);
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_DB_PROOF: KEY }), /différente/);
  });

  it("refuse une clé service_role ou secrète", () => {
    const jwt = (role: string) => `x.${Buffer.from(JSON.stringify({ role, iss: "supabase" })).toString("base64url")}.sig`;
    assert.equal(isPrivilegedSupabaseKey(jwt("service_role")), true);
    assert.equal(isPrivilegedSupabaseKey(jwt("anon")), false);
    assert.equal(isPrivilegedSupabaseKey("sb_secret_123"), true);
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_SUPABASE_ANON_KEY: jwt("service_role") }), /service_role/);
  });

  it("URL publique en https (http seulement pour localhost), sans fragment", () => {
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_PUBLIC_URL: "http://mcp.kairocareer.app/mcp" }), ConfigError);
    assert.throws(() => loadHttpConfig({ ...base, KAIRO_MCP_PUBLIC_URL: "https://mcp.kairocareer.app/mcp#x" }), ConfigError);
    assert.equal(loadHttpConfig({ ...base, KAIRO_MCP_PUBLIC_URL: "http://localhost:8080/mcp" }).publicUrl.port, "8080");
  });
});

describe("quota partagé (rate_limit_hit)", () => {
  const registry = registryOf([echo, confirm]);

  function setup(rpc: RpcImpl) {
    const calls: string[] = [];
    const scopes: unknown[] = [];
    const db = dbWithRpc((name, args) => {
      scopes.push((args as { p_scope: string }).p_scope);
      return rpc(name, args);
    }, calls);
    const auth = testAuth(db);
    const quota = sharedRateLimitQuota({ registry, local: tokenBucketQuota({ capacity: 100, refillPerSecond: 1 }), log: silentLogger });
    const take = (action: string) => currentAuth.run(auth, () => quota.take(auth.principal.userId, action, 1));
    return { take, calls, scopes, auth, quota };
  }

  const ok: RpcImpl = () => ({ data: [{ allowed: true, remaining: 5, retry_after_seconds: 0 }], error: null });

  it("lecture : mcp_call ; outil d'écriture : mcp_call puis mcp_write", async () => {
    const s = setup(ok);
    await s.take("tool:echo");
    await s.take("resource");
    await s.take("tool:ajouter");
    assert.deepEqual(s.scopes, ["mcp_call", "mcp_call", "mcp_call", "mcp_write"]);
  });

  it("plafond atteint : quota_depasse avec retryAfterMs", async () => {
    const s = setup(() => ({ data: [{ allowed: false, remaining: 0, retry_after_seconds: 42 }], error: null }));
    await assert.rejects(s.take("tool:echo"), (e: KairoError) => e.code === "quota_depasse" && e.retryAfterMs === 42_000);
  });

  it("migration non appliquée (22023) : action ignorée ensuite, seau local seul", async () => {
    const s = setup(() => ({ data: null, error: { code: "22023", message: "action inconnue" } }));
    await s.take("tool:echo");
    await s.take("tool:echo");
    assert.deepEqual(s.scopes, ["mcp_call"]);
  });

  it("base muette : l'appel passe ; hors requête HTTP : seau local seulement", async () => {
    const s = setup(() => ({ data: null, error: { code: "", message: "fetch failed" } }));
    await s.take("tool:echo");
    await s.quota.take(s.auth.principal.userId, "tool:echo", 1); // pas de compte courant
    assert.equal(s.calls.length, 1);
  });

  it("le seau local passe d'abord (aucun appel en base au-delà)", async () => {
    const calls: string[] = [];
    const auth = testAuth(dbWithRpc(ok, calls));
    const quota = sharedRateLimitQuota({ registry, local: tokenBucketQuota({ capacity: 1, refillPerSecond: 0.001 }), log: silentLogger });
    await currentAuth.run(auth, () => quota.take(auth.principal.userId, "tool:echo", 1));
    await assert.rejects(
      currentAuth.run(auth, () => quota.take(auth.principal.userId, "tool:echo", 1)),
      (e) => e instanceof KairoError && e.code === "quota_depasse",
    );
    assert.equal(calls.length, 1);
  });
});
