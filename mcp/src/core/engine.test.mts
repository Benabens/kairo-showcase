import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ElicitRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { silentLogger } from "../observability/logger.js";
import type { Tracer } from "../observability/tracing.js";
import { logTracer } from "../observability/tracing.js";
import { connectedClient, envelope, modernMeta, OTHER_USER, registryOf, testAuth, testEngine } from "../testing/context.js";
import { defineApp, definePrompt, defineResource, defineResourceTemplate, defineTool, type ToolAnnotations } from "./capability.js";
import { createEngine } from "./engine.js";
import { JSONRPC, KairoError } from "./errors.js";
import { defineExtension } from "./extension.js";
import { EXTENSIONS, META } from "./protocol.js";
import { tokenBucketQuota, unlimitedQuota } from "./quota.js";
import { createStateSealer } from "./request-state.js";

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const echo = defineTool({
  name: "echo",
  title: "Écho",
  description: "Renvoie son entrée.",
  input: z.object({ texte: z.string() }),
  output: z.object({ texte: z.string() }),
  annotations: READ,
  run: async (_ctx, a) => ({ texte: a.texte }),
  render: (o) => o.texte,
});

const broken = defineTool({
  name: "casse",
  title: "Cassé",
  description: "Rend une sortie hors schéma.",
  input: z.object({}),
  output: z.object({ n: z.number() }),
  annotations: READ,
  run: async () => ({ n: "pas un nombre" }) as never,
  render: () => "",
});

const crash = defineTool({
  name: "plante",
  title: "Plante",
  description: "Jette une exception inattendue.",
  input: z.object({}),
  output: z.object({}),
  annotations: READ,
  run: async () => {
    throw new Error("secret: relation public.x does not exist");
  },
  render: () => "",
});

let writes = 0;
const confirm = defineTool({
  name: "ajouter",
  title: "Ajouter",
  description: "Écrit après confirmation.",
  input: z.object({ quoi: z.string() }),
  output: z.object({ ajoute: z.boolean(), quoi: z.string() }),
  annotations: WRITE,
  async run(ctx, a) {
    const r = await ctx.input.elicit("confirmer", { message: `Ajouter ${a.quoi} ?`, schema: z.object({ ok: z.boolean() }) });
    if (r.action !== "accept" || !r.content.ok) return { ajoute: false, quoi: a.quoi };
    writes++; // effet de bord APRÈS le dernier elicit (règle dure)
    return { ajoute: true, quoi: a.quoi };
  },
  render: (o) => (o.ajoute ? `Ajouté : ${o.quoi}` : "Rien ajouté."),
});

const progress = defineTool({
  name: "progres",
  title: "Progrès",
  description: "Signale sa progression.",
  input: z.object({}),
  output: z.object({}),
  annotations: READ,
  async run(ctx) {
    await ctx.progress(1, 2, "moitié");
    return {};
  },
  render: () => "",
});

const profil = defineResource({
  uri: "kairo://profil",
  name: "profil",
  title: "Profil",
  description: "Profil du compte.",
  mimeType: "application/json",
  cache: { ttlMs: 30_000, scope: "private" },
  read: async (ctx) => [{ uri: "kairo://profil", mimeType: "application/json", text: JSON.stringify({ user: ctx.user.userId }) }],
});

const offreTpl = defineResourceTemplate({
  uriTemplate: "kairo://offres/{id}",
  name: "offre",
  title: "Offre",
  description: "Une offre.",
  mimeType: "text/markdown",
  variables: z.object({ id: z.string().regex(/^\d+$/) }),
  complete: { id: async (_ctx, v) => ["1", "12", "123"].filter((x) => x.startsWith(v)) },
  read: async (_ctx, vars, uri) => [{ uri, mimeType: "text/markdown", text: `# Offre ${vars.id}` }],
});

const lettre = definePrompt({
  name: "lettre",
  title: "Lettre",
  description: "Prépare une lettre.",
  args: z.object({ entreprise: z.string().describe("Entreprise visée."), ton: z.string().optional() }),
  complete: { entreprise: async (_ctx, v) => ["Acme", "Alpha"].filter((x) => x.startsWith(v)) },
  get: async (_ctx, a) => ({ messages: [{ role: "user", content: { type: "text", text: `Lettre pour ${a.entreprise}` } }] }),
});

const vue = defineApp({
  uri: "ui://kairo/echo",
  name: "vue-echo",
  title: "Vue écho",
  description: "Vue HTML.",
  tools: ["echo"],
  html: async () => "<!doctype html><p>écho</p>",
  csp: { connectDomains: [] },
});

const tasks = defineExtension({
  id: EXTENSIONS.tasks,
  settings: {},
  eras: ["modern"],
  methods: { "tasks/get": async (_ctx, p) => ({ taskId: p.taskId, status: "completed" }) },
  async interceptToolCall({ tool }) {
    return tool.name === "echo" ? { resultType: "task", task: { taskId: "t1", status: "working" } } : undefined;
  },
});

const ALL = [echo, broken, crash, confirm, progress, profil, offreTpl, lettre, vue];

async function engine(opts: Parameters<typeof testEngine>[0] = {}) {
  return testEngine({ registry: registryOf(ALL, [tasks]), ...opts });
}

function mcpError(e: unknown, code: number): boolean {
  return e instanceof McpError && e.code === code;
}

describe("moteur : ère moderne (2026-07-28)", () => {
  it("server/discover : versions, capacités, serverInfo en _meta, cache public, sans compte", async () => {
    const r = await (await engine()).handle(envelope("server/discover", { _meta: modernMeta() }, { auth: null }));
    assert.equal(r.resultType, "complete");
    assert.ok((r.supportedVersions as string[]).includes("2026-07-28"));
    assert.ok((r.supportedVersions as string[]).includes("2025-11-25"));
    const caps = r.capabilities as Record<string, Record<string, unknown>>;
    assert.ok(caps.tools && caps.resources && caps.prompts && caps.completions);
    assert.deepEqual(Object.keys(caps.extensions).sort(), [EXTENSIONS.tasks, EXTENSIONS.ui].sort());
    const info = (r._meta as Record<string, unknown>)[META.serverInfo] as Record<string, unknown>;
    assert.deepEqual([info.name, info.version, info.title], ["kairo", "0.3.0", "Kairo"]);
    assert.equal(info.websiteUrl, "https://app.kairocareer.app/mcp");
    assert.deepEqual(
      (info.icons as { src: string }[]).map((i) => i.src),
      ["https://mcp.kairocareer.app/icon.svg", "https://mcp.kairocareer.app/icon-512.png"],
    );
    assert.equal(r.cacheScope, "public");
    assert.ok(typeof r.instructions === "string");
  });

  it("une version inconnue rend UnsupportedProtocolVersionError (-32022) avec les versions servies", async () => {
    const e = await engine();
    await assert.rejects(e.handle(envelope("tools/list", { _meta: { [META.protocolVersion]: "1900-01-01" } })), (err: unknown) => {
      assert.ok(mcpError(err, JSONRPC.UNSUPPORTED_PROTOCOL_VERSION));
      const data = (err as McpError).data as { supported: string[]; requested: string };
      assert.equal(data.requested, "1900-01-01");
      assert.ok(data.supported.includes("2026-07-28"));
      return true;
    });
  });

  it("tools/list : ordre stable, cache privé, resultType, _meta.ui posé par l'app", async () => {
    const r = await (await engine()).handle(envelope("tools/list", { _meta: modernMeta() }));
    const tools = r.tools as { name: string; _meta?: Record<string, unknown>; annotations: Record<string, unknown> }[];
    assert.deepEqual(
      tools.map((t) => t.name),
      ["ajouter", "casse", "echo", "plante", "progres"],
    );
    assert.equal(r.resultType, "complete");
    assert.equal(r.cacheScope, "private");
    assert.ok((r.ttlMs as number) > 0);
    assert.deepEqual(tools.find((t) => t.name === "echo")?._meta, { ui: { resourceUri: "ui://kairo/echo" } });
    assert.equal(tools.find((t) => t.name === "ajouter")?.annotations.readOnlyHint, false);
  });

  it("sans compte, tout sauf server/discover est refusé (-32010)", async () => {
    await assert.rejects((await engine()).handle(envelope("tools/list", { _meta: modernMeta() }, { auth: null })), (e: unknown) =>
      mcpError(e, JSONRPC.KAIRO_UNAUTHORIZED),
    );
  });

  it("méthode inconnue → -32601 ; outil inconnu → -32602 (erreur de protocole, pas isError)", async () => {
    const e = await engine();
    await assert.rejects(e.handle(envelope("ping/quoi", { _meta: modernMeta() })), (x: unknown) => mcpError(x, JSONRPC.METHOD_NOT_FOUND));
    await assert.rejects(e.handle(envelope("tools/call", { name: "nope", _meta: modernMeta() })), (x: unknown) =>
      mcpError(x, JSONRPC.INVALID_PARAMS),
    );
  });
});

describe("moteur : appel d'outil", () => {
  it("valide la sortie : un structuredContent hors schéma n'est jamais envoyé (isError sortie_invalide)", async () => {
    const r = (await (await engine()).handle(envelope("tools/call", { name: "casse", arguments: {} }))) as CallToolResult;
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent, undefined);
    assert.equal((r._meta?.["app.kairocareer/error"] as { code: string }).code, "sortie_invalide");
  });

  it("une exception inattendue devient « interne » sans fuite de son texte", async () => {
    const r = (await (await engine()).handle(envelope("tools/call", { name: "plante", arguments: {} }))) as CallToolResult;
    assert.equal(r.isError, true);
    assert.ok(!JSON.stringify(r).includes("relation public.x"));
    assert.equal((r._meta?.["app.kairocareer/error"] as { code: string }).code, "interne");
  });

  it("arguments refusés par le schéma → isError entree_invalide lisible", async () => {
    const r = (await (await engine()).handle(envelope("tools/call", { name: "echo", arguments: { texte: 3 } }))) as CallToolResult;
    assert.equal(r.isError, true);
    assert.match((r.content[0] as { text: string }).text, /texte/);
  });

  it("quota dépassé → isError quota_depasse, réessayable, avec délai", async () => {
    const e = await engine({ quota: tokenBucketQuota({ capacity: 1, refillPerSecond: 0.5, now: () => 0 }) });
    await e.handle(envelope("tools/call", { name: "echo", arguments: { texte: "a" } }));
    const r = (await e.handle(envelope("tools/call", { name: "echo", arguments: { texte: "a" } }))) as CallToolResult;
    const err = r._meta?.["app.kairocareer/error"] as { code: string; retryable: boolean; retryAfterMs: number };
    assert.equal(err.code, "quota_depasse");
    assert.equal(err.retryable, true);
    assert.equal(err.retryAfterMs, 2000);
  });

  it("notifications/progress seulement si le client a donné un progressToken", async () => {
    const e = await engine();
    const sent: unknown[] = [];
    const notify = async (n: unknown) => {
      sent.push(n);
    };
    await e.handle(envelope("tools/call", { name: "progres", arguments: {} }, { notify }));
    assert.equal(sent.length, 0);
    await e.handle(envelope("tools/call", { name: "progres", arguments: {}, _meta: { progressToken: "p1" } }, { notify }));
    assert.deepEqual(sent, [
      { method: "notifications/progress", params: { progressToken: "p1", progress: 1, total: 2, message: "moitié" } },
    ]);
  });

  it("propage le traceparent reçu en _meta : le span de la requête est son enfant", async () => {
    const seen: { traceId: string }[] = [];
    const base = logTracer(silentLogger);
    const spy: Tracer = {
      startSpan(name, attrs, parent) {
        const s = base.startSpan(name, attrs, parent);
        seen.push(s);
        return s;
      },
    };
    const e = createEngine({
      registry: registryOf(ALL),
      server: { name: "kairo", version: "t" },
      sealer: createStateSealer(new Uint8Array(32)),
      quota: unlimitedQuota,
      log: silentLogger,
      tracer: spy,
    });
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    await e.handle(envelope("tools/call", { name: "echo", arguments: { texte: "x" }, _meta: { ...modernMeta(), traceparent } }));
    assert.equal(seen[0]?.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  });
});

describe("moteur : élicitation MRTR (2026-07-28)", () => {
  const caps = { elicitation: { form: {} } };

  it("pose la question (input_required + requestState scellé), puis termine au retour du client", async () => {
    const e = await engine();
    const before = writes;
    const first = await e.handle(envelope("tools/call", { name: "ajouter", arguments: { quoi: "Acme" }, _meta: modernMeta(caps) }));
    assert.equal(first.resultType, "input_required");
    const req = (first.inputRequests as Record<string, { method: string; params: { requestedSchema: object } }>).confirmer;
    assert.equal(req.method, "elicitation/create");
    assert.deepEqual(req.params.requestedSchema, { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] });
    assert.equal(writes, before, "aucune écriture avant la réponse");

    const second = (await e.handle(
      envelope("tools/call", {
        name: "ajouter",
        arguments: { quoi: "Acme" },
        requestState: first.requestState,
        inputResponses: { confirmer: { action: "accept", content: { ok: true } } },
        _meta: modernMeta(caps),
      }),
    )) as CallToolResult & { resultType: string };
    assert.equal(second.resultType, "complete");
    assert.deepEqual(second.structuredContent, { ajoute: true, quoi: "Acme" });
    assert.equal(writes, before + 1);
  });

  it("refuse un requestState rejoué par un autre compte, ou sur d'autres arguments", async () => {
    const e = await engine();
    const first = await e.handle(envelope("tools/call", { name: "ajouter", arguments: { quoi: "Acme" }, _meta: modernMeta(caps) }));
    const replay = (args: object, auth = testAuth()) =>
      e.handle(
        envelope(
          "tools/call",
          {
            name: "ajouter",
            arguments: args,
            requestState: first.requestState,
            inputResponses: { confirmer: { action: "accept", content: { ok: true } } },
            _meta: modernMeta(caps),
          },
          { auth },
        ),
      );
    // Rejet par une erreur JSON-RPC -32602 (MRTR « MUST reject »), pas un résultat `isError`.
    await assert.rejects(replay({ quoi: "Acme" }, testAuth(undefined, OTHER_USER)), (err: { code: number }) => err.code === -32602);
    await assert.rejects(replay({ quoi: "Autre" }), (err: { code: number }) => err.code === -32602);
  });

  it("un requestState ne sert qu'une fois : la confirmation rejouée ne ré-écrit pas (audit S2)", async () => {
    const e = await engine();
    const before = writes;
    const first = await e.handle(envelope("tools/call", { name: "ajouter", arguments: { quoi: "Rejeu" }, _meta: modernMeta(caps) }));
    const back = () =>
      e.handle(
        envelope("tools/call", {
          name: "ajouter",
          arguments: { quoi: "Rejeu" },
          requestState: first.requestState,
          inputResponses: { confirmer: { action: "accept", content: { ok: true } } },
          _meta: modernMeta(caps),
        }),
      );
    assert.equal((await back()).resultType, "complete");
    await assert.rejects(back(), (err: { code: number; message: string }) => err.code === -32602 && /déjà utilisé/.test(err.message));
    assert.equal(writes, before + 1, "une seule écriture");
  });

  it("quota : un requestState factice ne dispense plus de payer ; seul un vrai retour MRTR est gratuit (audit S1)", async () => {
    let taken = 0;
    const counting = { take: async () => void taken++ };
    const e = await engine({ quota: counting });
    // Faux états : absent du chiffrement, non-chaîne, ou en legacy → l'appel paie.
    await e
      .handle(envelope("tools/call", { name: "echo", arguments: { texte: "x" }, requestState: "faux", _meta: modernMeta() }))
      .catch(() => {});
    assert.equal(taken, 1, "état illisible : prélevé (puis rejeté)");
    await assert.rejects(
      e.handle(envelope("tools/call", { name: "echo", arguments: { texte: "x" }, requestState: true, _meta: modernMeta() })),
      (err: { code: number }) => err.code === -32602,
    );
    await e.handle(envelope("tools/call", { name: "echo", arguments: { texte: "x" }, requestState: "legacy-ignore" }));
    assert.equal(taken, 2, "legacy : prélevé");
    // Vrai aller-retour : la question paie, le retour non.
    const first = await e.handle(envelope("tools/call", { name: "ajouter", arguments: { quoi: "Q" }, _meta: modernMeta(caps) }));
    assert.equal(taken, 3);
    await e.handle(
      envelope("tools/call", {
        name: "ajouter",
        arguments: { quoi: "Q" },
        requestState: first.requestState,
        inputResponses: { confirmer: { action: "accept", content: { ok: false } } },
        _meta: modernMeta(caps),
      }),
    );
    assert.equal(taken, 3, "retour MRTR valide : gratuit");
  });

  it("une réponse manquante ou invalide est redemandée, pas une erreur", async () => {
    const e = await engine();
    const first = await e.handle(envelope("tools/call", { name: "ajouter", arguments: { quoi: "A" }, _meta: modernMeta(caps) }));
    const again = await e.handle(
      envelope("tools/call", {
        name: "ajouter",
        arguments: { quoi: "A" },
        requestState: first.requestState,
        inputResponses: { confirmer: { action: "accept", content: { ok: "oui" } } },
        _meta: modernMeta(caps),
      }),
    );
    assert.equal(again.resultType, "input_required");
  });

  it("client sans élicitation → -32021 avec requiredCapabilities (jamais une question qu'il ne peut pas afficher)", async () => {
    await assert.rejects(
      (await engine()).handle(envelope("tools/call", { name: "ajouter", arguments: { quoi: "A" }, _meta: modernMeta({}) })),
      (e: { code: number; data: { requiredCapabilities: unknown } }) =>
        e.code === -32021 && JSON.stringify(e.data.requiredCapabilities) === JSON.stringify({ elicitation: { form: {} } }),
    );
  });

  it("_meta sans clientCapabilities (champ requis) → -32602", async () => {
    const meta = modernMeta();
    delete meta["io.modelcontextprotocol/clientCapabilities"];
    await assert.rejects((await engine()).handle(envelope("tools/list", { _meta: meta })), (e: { code: number }) => e.code === -32602);
  });
});

describe("moteur : ère legacy (2025-11-25) via le vrai client du SDK", () => {
  it("pas de champs modernes dans les réponses legacy", async () => {
    const r = await (await engine()).handle(envelope("tools/list", {}));
    assert.equal(r.resultType, undefined);
    assert.equal(r.ttlMs, undefined);
  });

  it("élicitation legacy : le moteur pose elicitation/create au client puis termine", async () => {
    const before = writes;
    const client = await connectedClient(await engine(), { capabilities: { elicitation: {} } });
    let asked = "";
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked = req.params.message;
      return { action: "accept", content: { ok: true } };
    });
    const r = (await client.callTool({ name: "ajouter", arguments: { quoi: "Acme" } })) as CallToolResult;
    assert.equal(asked, "Ajouter Acme ?");
    assert.deepEqual(r.structuredContent, { ajoute: true, quoi: "Acme" });
    assert.equal(writes, before + 1);
  });

  it("refus de la personne : l'outil le voit et n'écrit rien", async () => {
    const before = writes;
    const client = await connectedClient(await engine(), { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "decline" }));
    const r = (await client.callTool({ name: "ajouter", arguments: { quoi: "Acme" } })) as CallToolResult;
    assert.deepEqual(r.structuredContent, { ajoute: false, quoi: "Acme" });
    assert.equal(writes, before);
  });

  it("le client legacy voit resources / prompts / completions annoncés à l'initialize", async () => {
    const client = await connectedClient(await engine());
    const caps = client.getServerCapabilities();
    assert.ok(caps?.tools && caps.resources && caps.prompts && caps.completions);
    const { resources } = await client.listResources();
    assert.deepEqual(
      resources.map((r) => r.uri),
      ["kairo://profil", "ui://kairo/echo"],
    );
  });
});

describe("moteur : ressources, apps, prompts, complétions", () => {
  it("lit une ressource fixe et un modèle ; cache de la définition en moderne", async () => {
    const e = await engine();
    const fixed = await e.handle(envelope("resources/read", { uri: "kairo://profil", _meta: modernMeta() }));
    assert.equal(fixed.ttlMs, 30_000);
    const tpl = await e.handle(envelope("resources/read", { uri: "kairo://offres/42", _meta: modernMeta() }));
    assert.equal((tpl.contents as { text: string }[])[0].text, "# Offre 42");
  });

  it("ressource introuvable : -32602 en moderne, -32002 en legacy", async () => {
    const e = await engine();
    await assert.rejects(e.handle(envelope("resources/read", { uri: "kairo://nope", _meta: modernMeta() })), (x: unknown) =>
      mcpError(x, JSONRPC.INVALID_PARAMS),
    );
    await assert.rejects(e.handle(envelope("resources/read", { uri: "kairo://offres/abc" })), (x: unknown) =>
      mcpError(x, JSONRPC.LEGACY_RESOURCE_NOT_FOUND),
    );
  });

  it("une app se lit en text/html;profile=mcp-app avec sa CSP", async () => {
    const r = await (await engine()).handle(envelope("resources/read", { uri: "ui://kairo/echo", _meta: modernMeta() }));
    const c = (r.contents as { mimeType: string; _meta: unknown }[])[0];
    assert.equal(c.mimeType, "text/html;profile=mcp-app");
    assert.deepEqual(c._meta, { ui: { csp: { connectDomains: [] } } });
  });

  it("prompts/list dérive les arguments du schéma ; prompts/get valide et rend les messages", async () => {
    const e = await engine();
    const list = await e.handle(envelope("prompts/list", {}));
    assert.deepEqual((list.prompts as { arguments: unknown }[])[0].arguments, [
      { name: "entreprise", description: "Entreprise visée.", required: true },
      { name: "ton", required: false },
    ]);
    const got = await e.handle(envelope("prompts/get", { name: "lettre", arguments: { entreprise: "Acme" } }));
    assert.equal((got.messages as { content: { text: string } }[])[0].content.text, "Lettre pour Acme");
    await assert.rejects(e.handle(envelope("prompts/get", { name: "lettre", arguments: {} })), (x: unknown) =>
      mcpError(x, JSONRPC.INVALID_PARAMS),
    );
  });

  it("completion/complete route vers le complèteur du prompt ou du modèle", async () => {
    const e = await engine();
    const p = await e.handle(
      envelope("completion/complete", { ref: { type: "ref/prompt", name: "lettre" }, argument: { name: "entreprise", value: "Al" } }),
    );
    assert.deepEqual((p.completion as { values: string[] }).values, ["Alpha"]);
    const t = await e.handle(
      envelope("completion/complete", { ref: { type: "ref/resource", uri: "kairo://offres/{id}" }, argument: { name: "id", value: "12" } }),
    );
    assert.deepEqual((t.completion as { values: string[] }).values, ["12", "123"]);
  });
});

describe("moteur : extensions", () => {
  it("une extension ne prend la main que si le client l'a déclarée, et seulement dans ses ères", async () => {
    const e = await engine();
    const plain = (await e.handle(
      envelope("tools/call", { name: "echo", arguments: { texte: "x" }, _meta: modernMeta() }),
    )) as CallToolResult;
    assert.deepEqual(plain.structuredContent, { texte: "x" });
    const withTasks = await e.handle(
      envelope("tools/call", { name: "echo", arguments: { texte: "x" }, _meta: modernMeta({ extensions: { [EXTENSIONS.tasks]: {} } }) }),
    );
    assert.equal(withTasks.resultType, "task");
    const got = await e.handle(envelope("tasks/get", { taskId: "t1", _meta: modernMeta() }));
    assert.equal(got.status, "completed");
    await assert.rejects(e.handle(envelope("tasks/get", { taskId: "t1" })), (x: unknown) => mcpError(x, JSONRPC.METHOD_NOT_FOUND));
  });
});

describe("erreurs typées", () => {
  it("KairoError porte un code stable et dit si l'on peut réessayer", () => {
    assert.equal(new KairoError("indisponible", "x").retryable, true);
    assert.equal(new KairoError("entree_invalide", "x").retryable, false);
  });
});
