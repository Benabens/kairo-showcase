/**
 * Transport HTTP de bout en bout, sur un vrai serveur Node (port libre, 127.0.0.1) et de vrais
 * clients : `fetch` pour le chemin moderne, `Client` + `StreamableHTTPClientTransport` du SDK pour
 * le chemin legacy. Aucun réseau extérieur : JWKS local, faux Supabase.
 * Critères « Fini quand » d'ARCHITECTURE.md § 13 A.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { OTHER_USER, TEST_USER } from "../testing/context.js";
import {
  confirmWrites,
  httpTestEngine,
  makeKeys,
  modernBody,
  modernHeaders,
  post,
  signToken,
  startTestServer,
  type TestServer,
} from "./http/testkit.mjs";

type Json = Record<string, unknown>;

async function json(r: Response): Promise<Json> {
  return (await r.json()) as Json;
}

function legacyClient(srv: TestServer, token: string, caps: Json = {}) {
  const client = new Client({ name: "legacy-http", version: "0" }, { capabilities: caps as never });
  const transport = new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  return { client, transport };
}

describe("transport HTTP — authentification et garde-fous", () => {
  let srv: TestServer;
  before(async () => {
    srv = await startTestServer();
  });
  after(() => srv.close());

  it("métadonnées RFC 9728 publiques sur /.well-known/oauth-protected-resource/mcp", async () => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/.well-known/oauth-protected-resource/mcp`, {
      headers: { origin: "https://ailleurs.example" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    const doc = await json(r);
    assert.equal(doc.resource, "https://mcp.test/mcp");
    assert.deepEqual(doc.authorization_servers, ["https://ref-test.supabase.co/auth/v1"]);
    assert.equal((await fetch(`http://127.0.0.1:${srv.port}/.well-known/oauth-protected-resource`)).status, 200);
  });

  it("vérification du domaine OpenAI : 404 sans jeton configuré", async () => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/.well-known/openai-apps-challenge`);
    assert.equal(r.status, 404);
  });

  it("vérification du domaine OpenAI : le jeton seul, en text/plain, même depuis une origine tierce", async () => {
    const withToken = await startTestServer({ over: { openaiAppsChallenge: "  jeton-public-123  " } });
    try {
      const url = `http://127.0.0.1:${withToken.port}/.well-known/openai-apps-challenge`;
      const r = await fetch(url, { headers: { origin: "https://platform.openai.com" } });
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /^text\/plain/);
      assert.equal(await r.text(), "jeton-public-123");
      const head = await fetch(url, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal((await fetch(url, { method: "POST" })).status, 405);
    } finally {
      await withToken.close();
    }
  });

  it("sans jeton : 401 + WWW-Authenticate resource_metadata (initialize legacy compris)", async () => {
    const r = await post(
      srv.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "0" } },
      },
      { "content-type": "application/json", accept: "application/json, text/event-stream" },
    );
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), 'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp"');
    assert.equal(((await json(r)).error as Json).code, -32010);
  });

  it("jeton refusé (sans client_id, expiré, autre ressource) : 401 error=invalid_token", async () => {
    const expired = await signToken(srv.keys, {}, { iat: Math.floor(Date.now() / 1000) - 4000, expiresIn: 3600 });
    for (const token of [await srv.token({ client_id: undefined }), expired, await srv.token({ aud: "https://autre.example/mcp" })]) {
      const body = modernBody(1, "tools/list");
      const r = await post(srv.url, body, modernHeaders(body, token));
      assert.equal(r.status, 401);
      assert.match(r.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
      assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/mcp\.test\//);
    }
  });

  it("Origin hors liste : 403 ; Origin admise : servie avec CORS", async () => {
    const body = modernBody(1, "server/discover");
    const bad = await post(srv.url, body, { ...modernHeaders(body), origin: "https://evil.example" });
    assert.equal(bad.status, 403);
    const good = await post(srv.url, body, { ...modernHeaders(body), origin: "https://app.kairocareer.app" });
    assert.equal(good.status, 200);
    assert.equal(good.headers.get("access-control-allow-origin"), "https://app.kairocareer.app");
    const pre = await fetch(srv.url, {
      method: "OPTIONS",
      headers: { origin: "https://app.kairocareer.app", "access-control-request-method": "POST" },
    });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Mcp-Method/);
  });

  it("Host hors liste : 403 (DNS rebinding) ; /healthz répond sans contrôle de Host", async () => {
    const other = await startTestServer({ over: { allowedHosts: ["mcp.test"] } });
    try {
      const body = modernBody(1, "server/discover");
      const refused = await post(other.url, body, modernHeaders(body));
      assert.equal(refused.status, 403);
      // En-têtes de sécurité sur toute réponse, refus compris (audit S14).
      assert.equal(refused.headers.get("x-content-type-options"), "nosniff");
      assert.match(refused.headers.get("strict-transport-security") ?? "", /max-age=\d+/);
      assert.equal((await fetch(`http://127.0.0.1:${other.port}/healthz`)).status, 200);
    } finally {
      await other.close();
    }
  });

  it("corps > 1 Mo : 413 ; JSON illisible : 400 -32700 ; mauvais Content-Type : 415", async () => {
    // Le serveur refuse sur la longueur annoncée, sans lire le corps : on n'envoie que les en-têtes
    // (un `fetch` du corps entier fait la course avec la fermeture → EPIPE en suite complète).
    const bigStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(1024 * 1024 + 10) },
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode);
        req.destroy();
      });
      req.on("error", reject);
      req.flushHeaders();
    });
    assert.equal(bigStatus, 413);
    const bad = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    assert.equal(bad.status, 400);
    assert.equal(((await json(bad)).error as Json).code, -32700);
    assert.equal((await fetch(srv.url, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415);
  });

  it("GET / DELETE sans session : 405 ; autre chemin : 404", async () => {
    const g = await fetch(srv.url, { headers: { accept: "text/event-stream" } });
    assert.equal(g.status, 405);
    assert.equal(g.headers.get("allow"), "POST");
    assert.equal((await fetch(srv.url, { method: "DELETE" })).status, 405);
    assert.equal((await fetch(`http://127.0.0.1:${srv.port}/autre`)).status, 404);
  });
});

describe("transport HTTP — requêtes modernes (2026-07-28), sans état", () => {
  let srv: TestServer;
  before(async () => {
    srv = await startTestServer();
  });
  after(() => srv.close());

  it("server/discover anonyme ; tools/call avec jeton : JSON, aucune session", async () => {
    const d = modernBody(1, "server/discover");
    const disc = await post(srv.url, d, modernHeaders(d));
    assert.equal(disc.status, 200);
    assert.equal(((await json(disc)).result as Json).resultType, "complete");

    const body = modernBody(2, "tools/call", { name: "echo", arguments: { texte: "salut" } });
    const r = await post(srv.url, body, modernHeaders(body, await srv.token()));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(r.headers.get("mcp-session-id"), null);
    const res = (await json(r)).result as Json;
    assert.equal(res.resultType, "complete");
    assert.deepEqual(res.structuredContent, { texte: "salut", compte: TEST_USER });
  });

  it("le compte vient du jeton (sub), pas d'une session", async () => {
    const body = modernBody(3, "tools/call", { name: "echo", arguments: { texte: "x" } });
    const r = await post(srv.url, body, modernHeaders(body, await srv.token({ sub: OTHER_USER })));
    assert.equal((((await json(r)).result as Json).structuredContent as Json).compte, OTHER_USER);
  });

  it("en-têtes incohérents avec le corps : 400 HeaderMismatch -32020", async () => {
    const token = await srv.token();
    const body = modernBody(4, "tools/call", { name: "echo", arguments: { texte: "x" } });
    for (const headers of [
      { ...modernHeaders(body, token), "mcp-name": "ajouter" },
      { ...modernHeaders(body, token), "mcp-method": "tools/list" },
      (({ "mcp-protocol-version": _v, ...h }) => h)(modernHeaders(body, token)),
    ]) {
      const r = await post(srv.url, body, headers as Record<string, string>);
      assert.equal(r.status, 400);
      const err = (await json(r)).error as Json;
      assert.equal(err.code, -32020);
    }
    // En-tête 2026 sur un corps sans `_meta` moderne : requête 2026 malformée (champ requis absent),
    // -32602 + 400 (basic › Per-request protocol fields ; suite officielle sep-2575-request-meta-invalid-*).
    const legacyBody = { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} };
    const r = await post(srv.url, legacyBody, {
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      authorization: `Bearer ${token}`,
    });
    assert.equal(r.status, 400);
    assert.equal(((await json(r)).error as Json).code, -32602);
  });

  it("version inconnue : 400 -32022 avec les versions servies ; méthode inconnue : 404 -32601", async () => {
    const token = await srv.token();
    const body = modernBody(6, "tools/list");
    (body.params._meta as Json)["io.modelcontextprotocol/protocolVersion"] = "2099-01-01";
    const r = await post(srv.url, body, { ...modernHeaders(body, token), "mcp-protocol-version": "2099-01-01" });
    assert.equal(r.status, 400);
    const err = (await json(r)).error as Json;
    assert.equal(err.code, -32022);
    assert.ok(((err.data as Json).supported as string[]).includes("2026-07-28"));

    const unknown = modernBody(7, "nimporte/quoi");
    const u = await post(srv.url, unknown, modernHeaders(unknown, token));
    assert.equal(u.status, 404);
    assert.equal(((await json(u)).error as Json).code, -32601);
  });

  it("notification : 202 sans corps ; réponse JSON-RPC envoyée par le client : 400", async () => {
    const n = { jsonrpc: "2.0", method: "notifications/initialized", params: modernBody(0, "x").params };
    const r = await post(srv.url, n, { ...modernHeaders({ ...modernBody(0, "notifications/initialized") }, await srv.token()) });
    assert.equal(r.status, 202);
    assert.equal(await r.text(), "");
    const resp = { jsonrpc: "2.0", id: 3, result: {}, params: modernBody(0, "x").params };
    const bad = await post(srv.url, resp, { ...modernHeaders(modernBody(0, "x")), authorization: `Bearer ${await srv.token()}` });
    assert.equal(bad.status, 400);
    assert.equal(((await json(bad)).error as Json).code, -32600);
  });

  it("progression : flux SSE lié à la requête (progress puis réponse finale)", async () => {
    const body = modernBody(8, "tools/call", { name: "progres", arguments: {}, _meta: { progressToken: "p1" } });
    const r = await post(srv.url, body, modernHeaders(body, await srv.token()));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "text/event-stream");
    assert.equal(r.headers.get("x-accel-buffering"), "no");
    const events = (await r.text())
      .split("\n\n")
      .filter((e) => e.startsWith("event: message"))
      .map((e) => JSON.parse(e.split("data: ")[1]) as Json);
    assert.deepEqual(
      events.map((e) => e.method ?? "réponse"),
      ["notifications/progress", "notifications/progress", "réponse"],
    );
    assert.equal(((events[2].result as Json).structuredContent as Json).fini, true);
  });

  it("requestState d'une instance ouvert par une autre (même KAIRO_MCP_STATE_KEY) ; refusé avec une autre clé", async () => {
    const stateKey = new Uint8Array(32).fill(42);
    const keys = await makeKeys();
    const a = await startTestServer({ stateKey, keys });
    const b = await startTestServer({ stateKey, keys });
    const c = await startTestServer({ stateKey: new Uint8Array(32).fill(1), keys });
    try {
      const token = await a.token();
      const caps = { elicitation: { form: {} } };
      const first = modernBody(10, "tools/call", { name: "ajouter", arguments: { quoi: "Jane Street" } }, caps);
      const r1 = (await json(await post(a.url, first, modernHeaders(first, token)))).result as Json;
      assert.equal(r1.resultType, "input_required");
      assert.ok((r1.inputRequests as Json).confirmer);
      const before = confirmWrites;

      const retry = modernBody(
        11,
        "tools/call",
        {
          name: "ajouter",
          arguments: { quoi: "Jane Street" },
          requestState: r1.requestState,
          inputResponses: { confirmer: { action: "accept", content: { ok: true } } },
        },
        caps,
      );
      const r2 = (await json(await post(b.url, retry, modernHeaders(retry, token)))).result as Json;
      assert.equal(r2.resultType, "complete");
      assert.deepEqual(r2.structuredContent, { ajoute: true, quoi: "Jane Street" });
      assert.equal(confirmWrites, before + 1);

      const r3 = (await json(await post(c.url, retry, modernHeaders(retry, token)))).error as Json;
      assert.equal(r3.code, -32602); // rejet par erreur JSON-RPC (MRTR « MUST reject »)
      assert.equal(((r3.data as Json).kairo as Json).code, "entree_invalide");
      assert.equal(confirmWrites, before + 1);
    } finally {
      await Promise.all([a.close(), b.close(), c.close()]);
    }
  });
});

describe("transport HTTP — paywall (§ 7.2.5)", () => {
  it("sans abonnement : tools/call isError acces_inactif, tools/list -32011, server/discover servi", async () => {
    const srv = await startTestServer({ access: false });
    try {
      const token = await srv.token();
      const call = modernBody(1, "tools/call", { name: "echo", arguments: { texte: "x" } });
      const r = (await json(await post(srv.url, call, modernHeaders(call, token)))).result as Json;
      assert.equal(r.isError, true);
      assert.equal(r.resultType, "complete");
      assert.equal(((r._meta as Json)["app.kairocareer/error"] as Json).code, "acces_inactif");

      const list = modernBody(2, "tools/list");
      const l = await post(srv.url, list, modernHeaders(list, token));
      assert.equal(((await json(l)).error as Json).code, -32011);

      const disc = modernBody(3, "server/discover");
      assert.equal((await post(srv.url, disc, modernHeaders(disc, token))).status, 200);
      // Une seule question à la base pour ce jeton (cache jusqu'à exp).
      assert.equal(srv.rpcCalls.filter((n) => n === "kairo_has_access").length, 1);
    } finally {
      await srv.close();
    }
  });

  it("legacy : sans abonnement, aucune session ne s'ouvre (initialize refusé 403 -32011, audit S10)", async () => {
    const srv = await startTestServer({ access: false });
    const { client, transport } = legacyClient(srv, await srv.token());
    try {
      await assert.rejects(client.connect(transport), (e: Error) => /-32011|Abonnement|abonnement|403/.test(String(e.message ?? e)));
    } finally {
      await client.close();
      await srv.close();
    }
  });
});

describe("transport HTTP — legacy (2025-11-25) avec sessions", () => {
  let srv: TestServer;
  before(async () => {
    srv = await startTestServer();
  });
  after(() => srv.close());

  it("client SDK StreamableHTTPClientTransport : session, liste, appel, élicitation de bout en bout", async () => {
    const { client, transport } = legacyClient(srv, await srv.token(), { elicitation: {} });
    const asked: string[] = [];
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params.message);
      return { action: "accept", content: { ok: true } };
    });
    try {
      await client.connect(transport);
      assert.ok(transport.sessionId, "le serveur a ouvert une session");
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), ["ajouter", "echo", "progres"]);
      const before = confirmWrites;
      const r = (await client.callTool({ name: "ajouter", arguments: { quoi: "Optiver" } })) as CallToolResult;
      assert.notEqual(r.isError, true);
      assert.deepEqual(r.structuredContent, { ajoute: true, quoi: "Optiver" });
      assert.deepEqual(asked, ["Ajouter Optiver ?"]);
      assert.equal(confirmWrites, before + 1);
      assert.equal("resultType" in r, false, "champs 2026 retirés en legacy");
    } finally {
      await client.close();
    }
  });

  it("refus de la personne : rien d'écrit", async () => {
    const { client, transport } = legacyClient(srv, await srv.token(), { elicitation: {} });
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "decline" }));
    try {
      await client.connect(transport);
      const before = confirmWrites;
      const r = (await client.callTool({ name: "ajouter", arguments: { quoi: "HRT" } })) as CallToolResult;
      assert.deepEqual(r.structuredContent, { ajoute: false, quoi: "HRT" });
      assert.equal(confirmWrites, before);
    } finally {
      await client.close();
    }
  });

  it("session d'un autre compte (même Mcp-Session-Id, autre jeton) : 404 ; DELETE ferme la session", async () => {
    const { client, transport } = legacyClient(srv, await srv.token(), {});
    await client.connect(transport);
    const sid = transport.sessionId as string;
    try {
      const other = await srv.token({ sub: OTHER_USER });
      const r = await post(
        srv.url,
        { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} },
        {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sid,
          "mcp-protocol-version": "2025-11-25",
          authorization: `Bearer ${other}`,
        },
      );
      assert.equal(r.status, 404);

      await transport.terminateSession();
      const after = await post(
        srv.url,
        { jsonrpc: "2.0", id: 10, method: "tools/list", params: {} },
        {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sid,
          "mcp-protocol-version": "2025-11-25",
          authorization: `Bearer ${await srv.token()}`,
        },
      );
      assert.equal(after.status, 404);
    } finally {
      await client.close();
    }
  });

  it("requête legacy sans session ni initialize : 400", async () => {
    const r = await post(
      srv.url,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await srv.token()}` },
    );
    assert.equal(r.status, 400);
  });
});

describe("transport HTTP — moteur réel (registre découvert)", () => {
  it("le registre découvert est servi tel quel en HTTP", async () => {
    const { testEngine } = await import("../testing/context.js");
    const engine = await testEngine();
    const srv = await startTestServer({ engine });
    try {
      const body = modernBody(1, "tools/list");
      const r = (await json(await post(srv.url, body, modernHeaders(body, await srv.token())))).result as Json;
      const names = (r.tools as { name: string }[]).map((t) => t.name);
      for (const v1 of ["chercher", "echeances", "meilleures_offres", "offre", "suivi"]) assert.ok(names.includes(v1), v1);
      assert.deepEqual(names, [...names].sort());
    } finally {
      await srv.close();
    }
  });

  it("httpTestEngine reste importable (garde contre un testkit cassé)", async () => {
    assert.ok(await httpTestEngine());
  });
});
