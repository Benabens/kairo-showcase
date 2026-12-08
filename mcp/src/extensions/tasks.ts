/**
 * Extension Tasks 2026 — `io.modelcontextprotocol/tasks` (ère moderne seulement).
 *
 * Source suivie : github.com/modelcontextprotocol/ext-tasks, `specification/2026-07-28/tasks.md`
 * et `schema/2026-07-28/schema.ts`, commit b3d28ac (20/10/2026). Points normatifs appliqués :
 * - `CreateTaskResult` = `Result & Task` À PLAT : `{ resultType: "task", taskId, status, createdAt,
 *   lastUpdatedAt, ttlMs, pollIntervalMs? }` (pas d'objet `task` imbriqué) ;
 * - jamais de tâche pour un client qui n'a pas déclaré l'extension SUR CETTE REQUÊTE (le moteur
 *   n'appelle `interceptToolCall` qu'à cette condition) ; `tasks/*` d'un tel client → -32021 ;
 * - la tâche est DURABLE avant d'être rendue (`tasks/get` la trouve aussitôt) : ligne `mcp_task` ;
 * - `tasks/get` rend `resultType: "complete"` (posé par le moteur) + le `DetailedTask` : `result` à
 *   `completed` (y compris un résultat d'outil `isError`), `inputRequests` à `input_required`,
 *   `error` à `failed` (réservé aux erreurs JSON-RPC : jamais utilisé pour un échec métier) ;
 * - `tasks/update` / `tasks/cancel` : accusé vide ; réponses à une clé non en attente ignorées ;
 *   annulation coopérative ; id inconnu → -32602 ; une clé de question n'est jamais réutilisée.
 *
 * La confirmation de la personne est une question DANS la tâche (`input_required` → `tasks/update`),
 * car le moteur appelle `interceptToolCall` avant l'élicitation MRTR et sans ses réponses (demande au
 * socle, docs/ecriture.md). Aucun état en mémoire : tout est en base, sous la RLS du compte.
 */
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { CONFIRMATION } from "../capabilities/tools/_ecriture.js";
import type { ToolDefinition } from "../core/capability.js";
import type { Ctx } from "../core/context.js";
import { JSONRPC, KairoError } from "../core/errors.js";
import { defineExtension, type JsonObject } from "../core/extension.js";
import type { ElicitRequest } from "../core/interaction.js";
import { clientHasExtension, clientSupportsFormElicitation, EXTENSIONS, KAIRO_META } from "../core/protocol.js";
import { toElicitationSchema } from "../core/schema.js";
import { TASK_ADAPTERS, type TaskAdapter } from "../tasks/adapters.js";
import type { Observation } from "../tasks/preparation.js";
import { createTask, getTask, type TaskRow, TaskStoreUnavailable, transition } from "../tasks/store.js";

/** Durée de vie annoncée (`ttlMs`) : la ligne reste lisible une semaine. */
export const TASK_TTL_MS = 7 * 24 * 3_600_000;
/** Délai pour répondre à la question de confirmation ; au-delà, la tâche est annulée sans rien lancer. */
export const CONFIRM_WINDOW_MS = 24 * 3_600_000;
const INPUT_KEY = "confirmer";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

function iso(t: string | null | undefined, fallback: string): string {
  const ms = t ? Date.parse(t) : Number.NaN;
  return Number.isNaN(ms) ? fallback : new Date(ms).toISOString();
}

function latest(...ts: (string | null | undefined)[]): string | null {
  let best: number | null = null;
  for (const t of ts) {
    const ms = t ? Date.parse(t) : Number.NaN;
    if (!Number.isNaN(ms) && (best === null || ms > best)) best = ms;
  }
  return best === null ? null : new Date(best).toISOString();
}

function missingCapability(): McpError {
  return new McpError(JSONRPC.MISSING_CLIENT_CAPABILITY, "Missing required client capability", {
    requiredCapabilities: { extensions: { [EXTENSIONS.tasks]: {} } },
  });
}

function requireTasksClient(ctx: Ctx): void {
  if (!clientHasExtension(ctx.request.client, EXTENSIONS.tasks)) throw missingCapability();
}

const notFound = () => new KairoError("introuvable", "Tâche introuvable : inconnue, expirée ou d'un autre compte.");

function taskIdOf(params: JsonObject): string {
  const id = params.taskId;
  if (typeof id !== "string" || !UUID.test(id)) throw notFound();
  return id.toLowerCase();
}

/** Sortie validée d'un outil → `CallToolResult` (même forme que l'appel synchrone). */
function toolResult(tool: ToolDefinition, output: unknown, isError = false): JsonObject {
  const parsed = tool.output.safeParse(output);
  if (!parsed.success) return errorResult({ code: "sortie_invalide", message: "La réponse de Kairo n'a pas la forme attendue." });
  return {
    content: [{ type: "text", text: tool.render(parsed.data as never) }],
    structuredContent: parsed.data as JsonObject,
    ...(isError && { isError: true }),
  };
}

/** Erreur métier figée (lancement refusé…) → `CallToolResult` `isError`, comme le moteur (`toolError`). */
function errorResult(e: { code: string; message: string }): JsonObject {
  const retryable = e.code === "indisponible" || e.code === "quota_depasse" || e.code === "conflit";
  return { content: [{ type: "text", text: e.message }], isError: true, _meta: { [KAIRO_META.error]: { code: e.code, retryable } } };
}

function adapterOf(row: TaskRow): TaskAdapter {
  const adapter = TASK_ADAPTERS[row.tool];
  if (!adapter) throw new KairoError("interne", "Tâche d'un outil inconnu.", { logDetail: `mcp_task.tool=${row.tool}` });
  return adapter;
}

function fields(row: TaskRow, status: TaskStatus, adapter: TaskAdapter, extra: { at?: string | null; message?: string | null } = {}) {
  const created = iso(row.created_at, new Date(0).toISOString());
  return {
    taskId: row.id,
    status,
    ...((extra.message ?? row.status_message) && { statusMessage: extra.message ?? row.status_message }),
    createdAt: created,
    lastUpdatedAt: latest(row.updated_at, extra.at) ?? created,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: status === "input_required" ? 5_000 : adapter.pollIntervalMs(row.job_table),
  };
}

function expired(ctx: Ctx, row: TaskRow): boolean {
  const deadline = Date.parse(row.input_expires_at);
  return !Number.isNaN(deadline) && ctx.clock.now().getTime() > deadline;
}

/** `DetailedTask` d'une ligne, en relisant le travail quand il existe (le travail fait foi). */
async function detailed(ctx: Ctx, row: TaskRow): Promise<JsonObject> {
  const adapter = adapterOf(row);
  switch (row.state) {
    case "input_required": {
      if (expired(ctx, row)) {
        const closed = await transition(ctx.db, row.id, "input_required", {
          state: "cancelled",
          status_message: "Annulée : pas de réponse à la question de confirmation dans les 24 h. Rien n'a été lancé.",
        });
        return detailed(ctx, closed ?? ((await getTask(ctx.db, row.id)) as TaskRow));
      }
      return {
        ...fields(row, "input_required", adapter, { message: "En attente de ta confirmation." }),
        inputRequests: { [row.input_key ?? INPUT_KEY]: row.input_request },
      };
    }
    case "declined":
      return { ...fields(row, "completed", adapter), result: toolResult(adapter.tool, row.outcome) };
    case "errored":
      return { ...fields(row, "completed", adapter), result: errorResult(row.outcome as { code: string; message: string }) };
    case "cancelled":
      return fields(row, "cancelled", adapter);
    case "started": {
      if (!row.job_table || !row.job_id) throw new KairoError("interne", "Tâche lancée sans travail.", { logDetail: row.id });
      let seen: Observation;
      try {
        seen = await adapter.observe(ctx, row.args, row.job_table, row.job_id);
      } catch (err) {
        if (!(err instanceof KairoError) || err.code === "interne") throw err;
        return { ...fields(row, "completed", adapter), result: errorResult(err) };
      }
      if (seen.status === "cancelled") return fields(row, "cancelled", adapter, { at: seen.at, message: seen.message });
      if (seen.status === "working") return fields(row, "working", adapter, { at: seen.at, message: seen.message });
      return {
        ...fields(row, "completed", adapter, { at: seen.at, message: seen.output.message }),
        result: toolResult(adapter.tool, seen.output, seen.isError),
      };
    }
  }
}

export default defineExtension({
  id: EXTENSIONS.tasks,
  // Aucun réglage défini par l'extension (spec : objet vide = support).
  settings: {},
  eras: ["modern"],

  async interceptToolCall({ ctx, tool, args }) {
    const adapter = TASK_ADAPTERS[tool.name];
    if (!adapter || !tool.taskSupport || tool.taskSupport === "forbidden") return undefined;
    // La question vit dans la tâche : un client qui ne sait pas afficher un formulaire n'en reçoit pas (spec
    // élicitation). L'appel normal prend le relais (et dira `client_incompatible` s'il doit demander).
    if (!clientSupportsFormElicitation(ctx.request.client)) return undefined;
    const input = args as Record<string, unknown>;
    const { message } = await adapter.confirmation(ctx, input);
    const request: ElicitRequest = {
      method: "elicitation/create",
      params: { mode: "form", message, requestedSchema: toElicitationSchema(CONFIRMATION) },
    };
    let row: TaskRow;
    try {
      row = await createTask(ctx.db, {
        id: globalThis.crypto.randomUUID(), // 122 bits d'aléa : un id de tâche ne se devine pas (spec, sécurité)
        tool: tool.name,
        args: input,
        inputKey: INPUT_KEY,
        inputRequest: request,
        inputExpiresAt: new Date(ctx.clock.now().getTime() + CONFIRM_WINDOW_MS).toISOString(),
      });
    } catch (err) {
      if (!(err instanceof TaskStoreUnavailable)) throw err;
      ctx.log.warn("tâches indisponibles : exécution synchrone", { reason: "mcp_task absente (migration 186)" });
      return undefined;
    }
    ctx.log.info("tâche créée", { tool: tool.name });
    return { resultType: "task", ...fields(row, "input_required", adapter, { message: "En attente de ta confirmation." }) };
  },

  methods: {
    async "tasks/get"(ctx, params) {
      requireTasksClient(ctx);
      await ctx.charge("tasks", 1);
      const row = await getTask(ctx.db, taskIdOf(params));
      if (!row) throw notFound();
      return detailed(ctx, row);
    },

    async "tasks/update"(ctx, params) {
      requireTasksClient(ctx);
      await ctx.charge("tasks", 1);
      const id = taskIdOf(params);
      const responses = params.inputResponses;
      if (!responses || typeof responses !== "object" || Array.isArray(responses)) {
        throw new KairoError("entree_invalide", "inputResponses manquant ou mal formé.");
      }
      const row = await getTask(ctx.db, id);
      if (!row) throw notFound();
      const key = row.input_key ?? INPUT_KEY;
      // Clé non en attente (jamais posée, déjà répondue, tâche close) : ignorée (spec).
      if (row.state !== "input_required" || !(key in responses)) return {};
      if (expired(ctx, row)) {
        await transition(ctx.db, id, "input_required", { state: "cancelled", status_message: "Annulée : réponse arrivée après 24 h." });
        return {};
      }
      const adapter = adapterOf(row);
      const answer = (responses as JsonObject)[key] as { action?: unknown; content?: unknown } | null;
      const parsed = answer?.action === "accept" ? CONFIRMATION.safeParse(answer.content ?? {}) : null;
      if (parsed && !parsed.success) return {}; // réponse invalide : la question reste posée (spec élicitation)
      if (parsed?.data.confirmer === true) {
        await ctx.writesOn?.(); // interrupteur coupé : refus lisible, la question reste posée
        try {
          const { table, jobId } = await adapter.start(ctx, row.args);
          await transition(ctx.db, id, "input_required", { state: "started", job_table: table, job_id: jobId, status_message: null });
          ctx.log.info("tâche lancée", { tool: row.tool, backend: table });
        } catch (err) {
          if (!(err instanceof KairoError) || err.code === "interne") throw err;
          await transition(ctx.db, id, "input_required", {
            state: "errored",
            outcome: { code: err.code, message: err.message },
            status_message: err.message,
          });
        }
        return {};
      }
      if (answer?.action === "accept" || answer?.action === "decline" || answer?.action === "cancel") {
        let outcome: Record<string, unknown> | null = null;
        try {
          outcome = await adapter.declined(ctx, row.args);
        } catch (err) {
          if (!(err instanceof KairoError)) throw err; // objet disparu entre-temps : refus quand même, sans résultat
        }
        await transition(
          ctx.db,
          id,
          "input_required",
          outcome
            ? { state: "declined", outcome, status_message: "Tu as refusé : rien n'a été lancé." }
            : { state: "cancelled", status_message: "Tu as refusé : rien n'a été lancé." },
        );
        ctx.log.info("tâche refusée", { tool: row.tool });
      }
      return {};
    },

    async "tasks/cancel"(ctx, params) {
      requireTasksClient(ctx);
      await ctx.charge("tasks", 1);
      const id = taskIdOf(params);
      const row = await getTask(ctx.db, id);
      if (!row) throw notFound();
      if (row.state === "input_required") {
        await transition(ctx.db, id, "input_required", {
          state: "cancelled",
          status_message: "Annulée avant ta confirmation : rien n'a été lancé.",
        });
      } else if (row.state === "started" && row.job_table && row.job_id) {
        // Coopératif : seul un travail pas encore pris s'annule ; sinon il ira à son terme (spec).
        if (await adapterOf(row).cancel(ctx, row.job_table, row.job_id)) {
          await transition(ctx.db, id, "started", { state: "cancelled", status_message: "Annulée avant de démarrer." });
        }
      }
      return {};
    },
  },
});
