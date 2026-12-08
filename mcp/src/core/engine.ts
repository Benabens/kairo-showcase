/**
 * Le moteur : reçoit UNE requête JSON-RPC déjà décodée (une « enveloppe ») et rend son résultat,
 * quelles que soient l'ère du client (2026-07-28 / 2025-11-25) et le transport (stdio / HTTP).
 * Il ne dépend pas du SDK MCP pour le dispatch : le SDK ne sert plus qu'au cadrage JSON-RPC et à
 * la poignée de main legacy (transport/sdk-bridge.ts). Flux détaillé : ARCHITECTURE.md § Flux.
 *
 * Pour chaque requête : ère + client (`resolveClient`, -32022 si version inconnue) → span enfant
 * du `traceparent` reçu → `Ctx` → méthode → quota → capacité (avec élicitation MRTR / legacy) →
 * validation de la sortie → mise en forme selon l'ère (`resultType`, `serverInfo`, cache).
 */
import { createHash } from "node:crypto";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { AuthContext } from "../auth/principal.js";
import type { Logger } from "../observability/logger.js";
import { userTag } from "../observability/logger.js";
import { logTracer, type Span, type Tracer } from "../observability/tracing.js";
import { type CachePolicy, type Completer, MCP_APP_MIME, type ResourceContents, type ToolDefinition } from "./capability.js";
import { type Clock, systemClock } from "./clock.js";
import {
  type AutoConfirmed,
  aucuneNote,
  autoConfirmBroker,
  confirmationMode,
  isConfirmedWrite,
  isWriteTool,
  previewResult,
  publishedDescription,
  publishedInputSchema,
  publishedOutputSchema,
  splitConfirme,
} from "./confirmation.js";
import type { Ctx } from "./context.js";
import { asKairoError, JSONRPC, KairoError, toMcpError } from "./errors.js";
import type { JsonObject } from "./extension.js";
import { answersBroker, argumentBroker, type InputBroker, InputRequiredSignal, PreviewSignal } from "./interaction.js";
import {
  type ClientView,
  clientHasExtension,
  clientSupportsFormElicitation,
  EXTENSIONS,
  KAIRO_META,
  type LegacySession,
  META,
  metaOf,
  missingClientCapability,
  resolveClient,
  SUPPORTED_VERSIONS,
  traceContextOf,
} from "./protocol.js";
import type { Quota } from "./quota.js";
import type { Registry } from "./registry.js";
import { requestFingerprint, type StateSealer } from "./request-state.js";

/** Une requête telle que le transport la remet au moteur. */
export interface Envelope {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
  signal: AbortSignal;
  /** Ce que le transport a retenu d'un `initialize` (legacy) ; `null` sinon. */
  legacy: LegacySession | null;
  /** Compte résolu par le transport ; `null` = anonyme (seul `server/discover` l'accepte). */
  auth: AuthContext | null;
  notify(notification: { method: string; params?: Record<string, unknown> }): Promise<void>;
  /** Legacy seulement : requête serveur → client (`elicitation/create`). Absente en moderne (MRTR). */
  ask?(request: { method: string; params: Record<string, unknown> }): Promise<Record<string, unknown>>;
}

/** `Implementation` (spec 2025-11-25) : ce que le client affiche du serveur. */
export interface ServerInfo {
  name: string;
  version: string;
  title?: string;
  description?: string;
  websiteUrl?: string;
  icons?: { src: string; mimeType?: string; sizes?: string[] }[];
}

export interface EngineOptions {
  registry: Registry;
  server: ServerInfo & { instructions?: string };
  sealer: StateSealer;
  quota: Quota;
  log: Logger;
  tracer?: Tracer;
  clock?: Clock;
  /** Fraîcheur des listes (`tools/list`…) : privées, la liste peut dépendre du compte. */
  listCache?: CachePolicy;
  /**
   * Réglage du compte : confirmer chaque écriture (vrai) ou exécuter directement les écritures
   * annulables (faux, mode `aucune`, core/confirmation.ts). Défaut : toujours confirmer. Ne doit
   * jamais jeter (doute = vrai) ; mis en cache par l'appelant (≤ 60 s).
   */
  confirmWrites?: (auth: AuthContext) => Promise<boolean>;
  /**
   * Interrupteur global des écritures (kairo/switches.ts) : faux = tout outil d'écriture est refusé
   * avant d'être exécuté, avec `writesOffMessage`. Défaut : permis. Ne doit jamais jeter (doute = permis).
   */
  writesEnabled?: (auth: AuthContext) => Promise<boolean>;
  writesOffMessage?: string;
}

export interface Engine {
  readonly registry: Registry;
  readonly serverInfo: ServerInfo;
  readonly instructions?: string;
  /** Capacités serveur (identiques pour les deux ères ; `extensions` ignoré par les vieux clients). */
  capabilities(): JsonObject;
  /** Traite une requête ; jette `McpError` pour une erreur de protocole. */
  handle(env: Envelope): Promise<JsonObject>;
}

/** Tours d'élicitation legacy au plus, par requête (garde-fou contre un outil qui redemande sans fin). */
const MAX_LEGACY_ROUNDS = 8;
const DEFAULT_LIST_CACHE: CachePolicy = { ttlMs: 5 * 60_000, scope: "private" };
/** `tools/list` dépend du réglage du compte (mode `aucune`), lu avec un cache de 60 s : pas plus ici. */
const TOOLS_LIST_MAX_TTL_MS = 60_000;
const CACHEABLE = new Set([
  "server/discover",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
]);
/** Méthodes qui peuvent rendre un `InputRequiredResult` (spec MRTR). */
const MRTR_METHODS = new Set(["tools/call", "prompts/get", "resources/read"]);

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length === 0) throw new McpError(JSONRPC.INVALID_PARAMS, `Paramètre « ${what} » manquant.`);
  return v;
}

function zodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join(".") : "(racine)"} : ${i.message}`)
    .join(" ; ");
}

function toolError(err: KairoError): JsonObject {
  return {
    content: [{ type: "text", text: err.message }],
    isError: true,
    _meta: {
      [KAIRO_META.error]: {
        code: err.code,
        retryable: err.retryable,
        ...(err.retryAfterMs !== undefined && { retryAfterMs: err.retryAfterMs }),
      },
    },
  };
}

export function createEngine(opts: EngineOptions): Engine {
  const { registry, sealer, quota } = opts;
  const tracer = opts.tracer ?? logTracer(opts.log);
  const clock = opts.clock ?? systemClock;
  const listCache = opts.listCache ?? DEFAULT_LIST_CACHE;
  const toolsListCache: CachePolicy = { ...listCache, ttlMs: Math.min(listCache.ttlMs, TOOLS_LIST_MAX_TTL_MS) };
  const confirmWritesOf = async (auth: AuthContext): Promise<boolean> => {
    if (!opts.confirmWrites) return true;
    try {
      return (await opts.confirmWrites(auth)) !== false;
    } catch {
      return true;
    }
  };
  const writesEnabledFor = async (auth: AuthContext): Promise<boolean> => {
    if (!opts.writesEnabled) return true;
    try {
      return (await opts.writesEnabled(auth)) !== false;
    } catch {
      return true;
    }
  };
  const { instructions: _i, ...serverInfo } = opts.server;
  const shortInfo = { name: serverInfo.name, version: serverInfo.version, ...(serverInfo.title && { title: serverInfo.title }) };

  const hasCompleter = registry.prompts.some((p) => p.complete) || registry.templates.some((t) => t.complete);
  const extensionsCap: JsonObject = {};
  for (const ext of registry.extensions) extensionsCap[ext.id] = ext.settings;
  if (registry.apps.length > 0 && !(EXTENSIONS.ui in extensionsCap)) extensionsCap[EXTENSIONS.ui] = { mimeTypes: [MCP_APP_MIME] };

  const capabilities = (): JsonObject => ({
    ...(registry.tools.length > 0 && { tools: { listChanged: false } }),
    ...((registry.resources.length > 0 || registry.templates.length > 0 || registry.apps.length > 0) && {
      resources: { listChanged: false, subscribe: false },
    }),
    ...(registry.prompts.length > 0 && { prompts: { listChanged: false } }),
    ...(hasCompleter && { completions: {} }),
    ...(Object.keys(extensionsCap).length > 0 && { extensions: extensionsCap }),
  });

  // ------------------------------------------------------------ mise en forme par ère

  function shape(method: string, client: ClientView, result: JsonObject, cache?: CachePolicy): JsonObject {
    if (client.era === "legacy") {
      const { resultType: _r, ttlMs: _t, cacheScope: _c, ...rest } = result;
      return rest;
    }
    const out: JsonObject = {
      ...result,
      resultType: result.resultType ?? "complete",
      // Complet (icônes, site) sur `server/discover` ; nom + version + titre sur les autres résultats.
      _meta: { ...(result._meta as JsonObject | undefined), [META.serverInfo]: method === "server/discover" ? serverInfo : shortInfo },
    };
    if (CACHEABLE.has(method) && out.resultType === "complete") {
      const c = cache ?? listCache;
      out.ttlMs = c.ttlMs;
      out.cacheScope = c.scope;
    }
    return out;
  }

  // ------------------------------------------------------------ contexte

  function makeCtx(
    env: Envelope,
    auth: AuthContext,
    client: ClientView,
    span: Span,
    log: Logger,
    answers: Record<string, unknown>,
    broker: InputBroker = answersBroker(answers),
  ): Ctx {
    const meta = metaOf(env.params);
    return {
      user: auth.principal,
      db: auth.db,
      log,
      trace: tracer,
      span,
      clock,
      signal: env.signal,
      request: { id: env.id, method: env.method, client, meta },
      input: broker,
      charge: (action, cost) => quota.take(auth.principal.userId, action, cost),
      async writesOn() {
        if (!(await writesEnabledFor(auth))) {
          throw new KairoError("indisponible", opts.writesOffMessage ?? "Les écritures sont momentanément en pause.");
        }
      },
      async progress(progress, total, message) {
        const token = meta.progressToken;
        if (token === undefined || env.signal.aborted) return;
        await env.notify({
          method: "notifications/progress",
          params: { progressToken: token, progress, ...(total !== undefined && { total }), ...(message && { message }) },
        });
      },
    };
  }

  type Interactive<T> = { done: T } | { inputRequired: JsonObject };

  // requestState déjà ouverts (empreinte → échéance) : un état ne sert qu'UNE fois (audit S2 : une
  // confirmation d'écriture rejouée 10 min durant ré-exécutait l'écriture). En mémoire, par processus :
  // suffit en stdio et avec l'instance HTTP unique (railway.json) ; plusieurs instances → table en base.
  const consumed = new Map<string, number>();
  const CONSUMED_MAX = 50_000;
  function consume(token: string, exp: number): boolean {
    const now = Date.now();
    if (consumed.size > CONSUMED_MAX / 2) for (const [k, e] of consumed) if (e < now) consumed.delete(k);
    const key = createHash("sha256").update(token).digest("base64url");
    if (consumed.has(key)) return false;
    if (consumed.size >= CONSUMED_MAX) consumed.delete(consumed.keys().next().value as string);
    consumed.set(key, exp);
    return true;
  }

  /**
   * Quota d'une méthode payante (tools/call, resources/read, prompts/get) : prélevé à chaque demande,
   * SAUF au retour MRTR d'une demande déjà payée — c.-à-d. un `requestState` qui s'ouvre vraiment
   * (ère moderne, scellé valide, même compte, mêmes arguments, pas encore utilisé). Avant, la seule
   * PRÉSENCE du champ suffisait à ne rien prélever, quelle que soit sa valeur (audit S1).
   */
  async function chargeFirstRound(env: Envelope, auth: AuthContext, client: ClientView, salient: unknown, action: string, cost: number) {
    const rs = (env.params ?? {}).requestState;
    if (rs !== undefined && typeof rs !== "string") throw new McpError(JSONRPC.INVALID_PARAMS, "requestState invalide : chaîne attendue.");
    if (client.era === "modern" && typeof rs === "string") {
      try {
        sealer.open(rs, { sub: auth.principal.userId, req: requestFingerprint(env.method, salient) });
        if (!consumed.has(createHash("sha256").update(rs).digest("base64url"))) return;
      } catch {
        // état invalide : on prélève, `interactive` le rejettera ensuite
      }
    }
    await quota.take(auth.principal.userId, action, cost);
  }

  /**
   * Exécute `runner` avec l'élicitation : MRTR en moderne (état scellé, ré-exécution au retour
   * du client), `elicitation/create` en legacy (le moteur pose la question et ré-exécute).
   */
  async function interactive<T>(
    env: Envelope,
    auth: AuthContext,
    client: ClientView,
    span: Span,
    log: Logger,
    salient: unknown,
    runner: (ctx: Ctx) => Promise<T>,
    /** Habille le broker de chaque tour (mode `aucune` : confirmations tenues pour données). */
    wrap: (broker: InputBroker) => InputBroker = (b) => b,
  ): Promise<Interactive<T>> {
    const req = requestFingerprint(env.method, salient);
    const sub = auth.principal.userId;
    let answers: Record<string, unknown> = {};
    const params = env.params ?? {};
    if (client.era === "modern" && typeof params.requestState === "string") {
      let state: ReturnType<StateSealer["open"]>;
      try {
        state = sealer.open(params.requestState, { sub, req });
      } catch (err) {
        // requestState altéré, expiré, d'un autre compte ou d'autres arguments : REJETÉ par une erreur
        // JSON-RPC (MRTR « MUST reject » ; suite officielle sep-2322-reject-tampered-state), même sur
        // tools/call — jamais un `isError` que le client pourrait prendre pour une réponse de l'outil.
        const e = asKairoError(err);
        throw new McpError(JSONRPC.INVALID_PARAMS, e.message, { kairo: { code: e.code } });
      }
      if (!consume(params.requestState, state.exp)) {
        throw new McpError(JSONRPC.INVALID_PARAMS, "requestState déjà utilisé : relance la demande depuis le début.", {
          kairo: { code: "entree_invalide" },
        });
      }
      answers = { ...state.answers };
      const responses = params.inputResponses;
      if (responses && typeof responses === "object") {
        for (const key of state.pending) {
          if (key in (responses as JsonObject)) answers[key] = (responses as JsonObject)[key];
        }
      }
    }
    for (let round = 0; ; round++) {
      try {
        return { done: await runner(makeCtx(env, auth, client, span, log, answers, wrap(answersBroker(answers)))) };
      } catch (err) {
        if (!(err instanceof InputRequiredSignal)) throw err;
        if (!clientSupportsFormElicitation(client)) {
          // 2026-07-28 : capacité requise non déclarée → -32021 (erreur JSON-RPC, jamais un `isError`).
          // 2025-11-25 n'a pas ce code : résultat lisible `client_incompatible`.
          if (client.era === "modern") {
            throw missingClientCapability(
              { elicitation: { form: {} } },
              "Kairo a besoin d'une réponse de ta part, mais ce client MCP n'a pas déclaré l'élicitation (formulaire).",
            );
          }
          throw new KairoError(
            "client_incompatible",
            "Kairo a besoin d'une réponse de ta part, mais ce client MCP ne sait pas poser de question (élicitation).",
          );
        }
        span.setAttribute("mcp.input_required", err.key);
        if (client.era === "modern") {
          return {
            inputRequired: {
              resultType: "input_required",
              inputRequests: { [err.key]: err.request },
              requestState: sealer.seal({ sub, req, answers, pending: [err.key] }),
            },
          };
        }
        if (!env.ask || round >= MAX_LEGACY_ROUNDS) {
          throw new KairoError("client_incompatible", "Trop de questions pour une seule demande : relance-la.");
        }
        answers = { ...answers, [err.key]: await env.ask({ method: err.request.method, params: err.request.params }) };
      }
    }
  }

  // ------------------------------------------------------------ outils

  function servedOver(t: ToolDefinition, via: AuthContext["principal"]["via"]): boolean {
    return !t.transports || t.transports.includes(via);
  }

  function publishTool(t: ToolDefinition, client: ClientView, confirmWrites: boolean): JsonObject {
    const mode = confirmationMode(client, confirmWrites, t);
    return {
      name: t.name,
      title: t.title,
      description: publishedDescription(t, mode),
      inputSchema: publishedInputSchema(t, mode),
      outputSchema: publishedOutputSchema(t, mode, mode === "argument" || (mode === "aucune" && !clientSupportsFormElicitation(client))),
      annotations: { title: t.title, ...t.annotations },
      ...(t.icons && { icons: t.icons }),
      ...(t.taskSupport && client.era === "modern" && { execution: { taskSupport: t.taskSupport } }),
      ...(t.meta && { _meta: t.meta }),
    };
  }

  /** Exécution validée d'un outil (sans quota ni élicitation) → `CallToolResult`. */
  async function executeTool(ctx: Ctx, tool: ToolDefinition, args: unknown): Promise<JsonObject> {
    const raw = await tool.run(ctx, args as never);
    const checked = tool.output.safeParse(raw);
    if (!checked.success) {
      ctx.log.error("sortie invalide", { tool: tool.name, issues: zodIssues(checked.error) });
      throw new KairoError("sortie_invalide", "La réponse de Kairo n'a pas la forme attendue (bug signalé, réessaie plus tard).");
    }
    return {
      content: [{ type: "text", text: tool.render(checked.data as never) }],
      structuredContent: checked.data as JsonObject,
    };
  }

  async function callTool(env: Envelope, auth: AuthContext, client: ClientView, span: Span, log: Logger): Promise<JsonObject> {
    const params = env.params ?? {};
    const name = str(params.name, "name");
    const tool = registry.tool(name);
    // Outil inconnu = erreur de protocole (spec) ; tout le reste = résultat `isError` lisible.
    if (!tool) throw new McpError(JSONRPC.INVALID_PARAMS, `Outil inconnu : ${name}`);
    span.setAttribute("gen_ai.tool.name", name);
    // Outil absent de ce transport (pas dans sa `tools/list`) : refus lisible, ni validation ni quota.
    if (!servedOver(tool, auth.principal.via)) {
      return toolError(new KairoError("indisponible", tool.unavailable ?? "Cet outil n'est pas disponible avec ce client Kairo."));
    }
    const toolLog = log.child({ tool: name });
    // Outil d'écriture : `confirme` est retiré des arguments quel que soit le mode (ignoré quand le
    // client sait éliciter : la question reste obligatoire). core/confirmation.ts.
    const write = isWriteTool(tool);
    if (write && !(await writesEnabledFor(auth))) {
      toolLog.info("écriture refusée : interrupteur mcp_write coupé");
      return toolError(new KairoError("indisponible", opts.writesOffMessage ?? "Les écritures sont momentanément en pause."));
    }
    const split = splitConfirme(params.arguments ?? {});
    const parsed = tool.input.safeParse(write ? split.args : (params.arguments ?? {}));
    if (!parsed.success) return toolError(new KairoError("entree_invalide", `Arguments refusés — ${zodIssues(parsed.error)}`));
    try {
      await chargeFirstRound(env, auth, client, { name, arguments: params.arguments ?? {} }, `tool:${name}`, tool.cost ?? 1);
      for (const ext of registry.extensions) {
        if (!ext.interceptToolCall || !ext.eras.includes(client.era) || !clientHasExtension(client, ext.id)) continue;
        const ctx = makeCtx(env, auth, client, span, toolLog, {});
        const replaced = await ext.interceptToolCall({
          ctx,
          tool,
          args: parsed.data,
          execute: (signal) => executeTool(signal ? { ...ctx, signal } : ctx, tool, parsed.data),
        });
        if (replaced) return replaced;
      }
      // Mode lu à l'APPEL (jamais celui de la liste publiée) : core/confirmation.ts. Une écriture
      // « solo » (`ToolDefinition.solo`) ne se confirme jamais : elle suit le chemin d'une lecture.
      const mode = isConfirmedWrite(tool) ? confirmationMode(client, await confirmWritesOf(auth), tool) : "elicitation";
      // Mode `aucune` : la confirmation d'une écriture annulable est tenue pour donnée (retenue dans
      // `confirmed` pour le résultat) ; une question à choix reste posée.
      const confirmed: AutoConfirmed[] = [];
      const wrap = (b: InputBroker) => (mode === "aucune" ? autoConfirmBroker(b, confirmed) : b);
      const finish = (r: JsonObject) => {
        if (mode !== "aucune") return r;
        if (confirmed.length > 0) toolLog.info("écriture sans confirmation", { mode });
        return aucuneNote(r, confirmed, KAIRO_META.confirmation);
      };
      if (mode === "argument" || (mode === "aucune" && !clientSupportsFormElicitation(client))) {
        // Client sans élicitation : `confirme: true` vaut l'accord donné dans la conversation ; sans
        // lui, l'outil s'arrête à sa question (aucune écriture avant elle) et on rend l'aperçu.
        const ctx = makeCtx(env, auth, client, span, toolLog, {}, wrap(argumentBroker(mode === "argument" && split.confirmed)));
        try {
          return finish(await executeTool(ctx, tool, parsed.data));
        } catch (err) {
          if (!(err instanceof PreviewSignal)) throw err;
          span.setAttribute("mcp.preview", err.kind);
          if (err.kind === "question" && err.choix.length === 0) {
            // Question qu'aucun argument ne peut remplacer : même refus qu'avant (-32021 en 2026-07-28).
            if (client.era === "modern") {
              throw missingClientCapability(
                { elicitation: { form: {} } },
                "Kairo a besoin d'une réponse de ta part, mais ce client MCP n'a pas déclaré l'élicitation (formulaire).",
              );
            }
            throw new KairoError(
              "client_incompatible",
              "Kairo a besoin d'une réponse de ta part, mais ce client MCP ne sait pas poser de question (élicitation).",
            );
          }
          toolLog.info("aperçu", { kind: err.kind });
          return previewResult(tool, err);
        }
      }
      const r = await interactive(
        env,
        auth,
        client,
        span,
        toolLog,
        { name, arguments: params.arguments ?? {} },
        (ctx) => {
          confirmed.length = 0; // ré-exécution depuis le début à chaque tour d'élicitation
          return executeTool(ctx, tool, parsed.data);
        },
        wrap,
      );
      return "done" in r ? finish(r.done) : r.inputRequired;
    } catch (err) {
      // Erreur de protocole (capacité client manquante -32021, requestState d'une autre version…) : JSON-RPC.
      if (err instanceof McpError) throw err;
      const e = asKairoError(err);
      span.fail(e.code);
      (e.code === "interne" || e.code === "sortie_invalide" ? toolLog.error : toolLog.warn)("outil en erreur", {
        code: e.code,
        detail: e.logDetail,
      });
      return toolError(e);
    }
  }

  // ------------------------------------------------------------ ressources

  function listedResources(): JsonObject[] {
    const out: JsonObject[] = registry.resources.map((r) => ({
      uri: r.uri,
      name: r.name,
      title: r.title,
      description: r.description,
      mimeType: r.mimeType,
      ...(r.icons && { icons: r.icons }),
      ...(r.annotations && { annotations: r.annotations }),
      ...(r.meta && { _meta: r.meta }),
    }));
    for (const a of registry.apps) {
      out.push({ uri: a.uri, name: a.name, title: a.title, description: a.description, mimeType: MCP_APP_MIME });
    }
    return out;
  }

  async function readResource(ctx: Ctx, uri: string): Promise<{ contents: ResourceContents[]; cache?: CachePolicy }> {
    const fixed = registry.resource(uri);
    if (fixed) return { contents: await fixed.read(ctx), cache: fixed.cache };
    const app = registry.app(uri);
    if (app) {
      const ui = { ...(app.csp && { csp: app.csp }), ...(app.prefersBorder !== undefined && { prefersBorder: app.prefersBorder }) };
      const meta = { ...(Object.keys(ui).length > 0 && { ui }), ...app.resourceMeta };
      return {
        contents: [{ uri, mimeType: MCP_APP_MIME, text: await app.html(ctx), ...(Object.keys(meta).length > 0 && { _meta: meta }) }],
        cache: app.cache,
      };
    }
    const match = registry.matchTemplate(uri);
    if (match) {
      const vars = match.def.variables.safeParse(match.vars);
      if (!vars.success) throw new KairoError("introuvable", `Ressource introuvable : ${uri}`);
      return { contents: await match.def.read(ctx, vars.data, uri), cache: match.def.cache };
    }
    throw new KairoError("introuvable", `Ressource introuvable : ${uri}`);
  }

  // ------------------------------------------------------------ prompts & complétions

  function promptArguments(schema: z.ZodObject): JsonObject[] {
    return Object.entries(schema.shape).map(([name, s]) => {
      const field = s as z.ZodType;
      return { name, ...(field.description && { description: field.description }), required: !field.safeParse(undefined).success };
    });
  }

  async function complete(ctx: Ctx, params: JsonObject): Promise<JsonObject> {
    const ref = (params.ref ?? {}) as JsonObject;
    const argument = (params.argument ?? {}) as JsonObject;
    const argName = str(argument.name, "argument.name");
    const value = typeof argument.value === "string" ? argument.value : "";
    const context = (((params.context ?? {}) as JsonObject).arguments ?? {}) as Record<string, string>;
    let completer: Completer | undefined;
    if (ref.type === "ref/prompt") completer = registry.prompt(str(ref.name, "ref.name"))?.complete?.[argName];
    else if (ref.type === "ref/resource") completer = registry.template(str(ref.uri, "ref.uri"))?.complete?.[argName];
    else throw new McpError(JSONRPC.INVALID_PARAMS, "ref.type doit valoir ref/prompt ou ref/resource.");
    const values = completer ? await completer(ctx, value, context) : [];
    return { completion: { values: values.slice(0, 100), total: values.length, hasMore: values.length > 100 } };
  }

  // ------------------------------------------------------------ dispatch

  function requireAuth(env: Envelope): AuthContext {
    if (!env.auth) throw toMcpError(new KairoError("non_autorise", "Connexion à Kairo requise."), "modern");
    return env.auth;
  }

  async function dispatch(
    env: Envelope,
    client: ClientView,
    span: Span,
    log: Logger,
  ): Promise<{ result: JsonObject; cache?: CachePolicy }> {
    const params = env.params ?? {};
    switch (env.method) {
      case "server/discover":
        return {
          result: {
            supportedVersions: [...SUPPORTED_VERSIONS],
            capabilities: capabilities(),
            ...(opts.server.instructions && { instructions: opts.server.instructions }),
          },
          cache: { ttlMs: 60 * 60_000, scope: "public" },
        };
      case "tools/list": {
        const auth = requireAuth(env);
        const confirmWrites = await confirmWritesOf(auth);
        return {
          result: {
            tools: registry.tools.filter((t) => servedOver(t, auth.principal.via)).map((t) => publishTool(t, client, confirmWrites)),
          },
          cache: toolsListCache,
        };
      }
      case "tools/call":
        return { result: await callTool(env, requireAuth(env), client, span, log) };
      case "resources/list": {
        const auth = requireAuth(env);
        const listed = listedResources();
        for (const t of registry.templates) {
          if (!t.list) continue;
          const ctx = makeCtx(env, auth, client, span, log, {});
          for (const r of await t.list(ctx)) listed.push({ ...r, mimeType: t.mimeType });
        }
        return { result: { resources: listed } };
      }
      case "resources/templates/list":
        requireAuth(env);
        return {
          result: {
            resourceTemplates: registry.templates.map((t) => ({
              uriTemplate: t.uriTemplate,
              name: t.name,
              title: t.title,
              description: t.description,
              mimeType: t.mimeType,
              ...(t.icons && { icons: t.icons }),
              ...(t.annotations && { annotations: t.annotations }),
            })),
          },
        };
      case "resources/read": {
        const auth = requireAuth(env);
        const uri = str(params.uri, "uri");
        span.setAttribute("mcp.resource.uri", uri);
        await chargeFirstRound(env, auth, client, { uri }, "resource", 1);
        let cache: CachePolicy | undefined;
        const r = await interactive(env, auth, client, span, log, { uri }, async (ctx) => {
          const out = await readResource(ctx, uri);
          cache = out.cache;
          return { contents: out.contents };
        });
        return "done" in r ? { result: r.done, cache: cache ?? { ttlMs: 0, scope: "private" } } : { result: r.inputRequired };
      }
      case "prompts/list":
        requireAuth(env);
        return {
          result: {
            prompts: registry.prompts.map((p) => ({
              name: p.name,
              title: p.title,
              description: p.description,
              arguments: promptArguments(p.args),
              ...(p.icons && { icons: p.icons }),
            })),
          },
        };
      case "prompts/get": {
        const auth = requireAuth(env);
        const name = str(params.name, "name");
        const prompt = registry.prompt(name);
        if (!prompt) throw new McpError(JSONRPC.INVALID_PARAMS, `Prompt inconnu : ${name}`);
        const args = prompt.args.safeParse(params.arguments ?? {});
        if (!args.success) throw new McpError(JSONRPC.INVALID_PARAMS, `Arguments refusés — ${zodIssues(args.error)}`);
        await chargeFirstRound(env, auth, client, { name, arguments: params.arguments ?? {} }, `prompt:${name}`, 1);
        const r = await interactive(env, auth, client, span, log, { name, arguments: params.arguments ?? {} }, (ctx) =>
          prompt.get(ctx, args.data),
        );
        return { result: "done" in r ? (r.done as unknown as JsonObject) : r.inputRequired };
      }
      case "completion/complete": {
        const auth = requireAuth(env);
        return { result: await complete(makeCtx(env, auth, client, span, log, {}), params) };
      }
      default: {
        for (const ext of registry.extensions) {
          const handler = ext.methods?.[env.method];
          if (!handler) continue;
          if (!ext.eras.includes(client.era)) break;
          const auth = requireAuth(env);
          return { result: await handler(makeCtx(env, auth, client, span, log, {}), params) };
        }
        throw new McpError(JSONRPC.METHOD_NOT_FOUND, `Method not found: ${env.method}`);
      }
    }
  }

  return {
    registry,
    serverInfo,
    instructions: opts.server.instructions,
    capabilities,
    async handle(env) {
      const client = resolveClient(env.params, env.legacy);
      const span = tracer.startSpan(
        `${env.method}`,
        {
          "mcp.method.name": env.method,
          "mcp.protocol.version": client.protocolVersion,
          "jsonrpc.request.id": String(env.id),
          ...(client.info && { "mcp.client.name": client.info.name }),
        },
        traceContextOf(env.params),
      );
      const log = opts.log.child({
        trace_id: span.traceId,
        span_id: span.spanId,
        method: env.method,
        era: client.era,
        ...(env.auth && { user: userTag(env.auth.principal.userId) }),
      });
      const started = performance.now();
      try {
        const { result, cache } = await dispatch(env, client, span, log);
        if (result.resultType === "input_required" && !MRTR_METHODS.has(env.method)) {
          throw new Error(`InputRequiredResult interdit sur ${env.method}`);
        }
        return shape(env.method, client, result, cache);
      } catch (err) {
        if (err instanceof McpError) {
          span.fail(String(err.code));
          throw err;
        }
        const e = asKairoError(err);
        span.fail(e.code);
        log[e.code === "interne" ? "error" : "warn"]("requête en erreur", { code: e.code, detail: e.logDetail });
        if (env.method === "resources/read") {
          // Ressource introuvable : `data.uri` (SHOULD, 2025-11-25 § Resources › Error Handling ; SEP-2164).
          const uri = typeof env.params?.uri === "string" ? env.params.uri : undefined;
          throw toMcpError(e, client.era, "resource", e.code === "introuvable" && uri ? { uri } : undefined);
        }
        throw toMcpError(e, client.era);
      } finally {
        log.info("requête", { duration_ms: Math.round(performance.now() - started), client: client.info?.name ?? "?" });
        span.end();
      }
    },
  };
}
