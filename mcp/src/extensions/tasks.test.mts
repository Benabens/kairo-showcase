/**
 * Extension Tasks 2026 (`io.modelcontextprotocol/tasks`) sur le vrai moteur : création durable,
 * question dans la tâche (`input_required` → `tasks/update`), relecture jusqu'à `completed`,
 * annulation, client sans l'extension, base sans la migration 186. Forme vérifiée contre
 * `ext-tasks` `specification/2026-07-28/tasks.md` (commit b3d28ac).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Engine } from "../core/engine.js";
import { envelope, modernMeta, testAuth, testEngine } from "../testing/context.js";
import { APP_IDS } from "../testing/fixtures.js";
import { NO, type WriteDbOptions, writeDb, YES } from "../testing/write-db.js";

const TODAY = "2026-01-10";
const TASKS = "io.modelcontextprotocol/tasks";
const CAPS = { elicitation: { form: {} }, extensions: { [TASKS]: {} } };
type R = Record<string, unknown>;

async function harness(opts: WriteDbOptions = {}, caps: R = CAPS) {
  const engine: Engine = await testEngine();
  const w = writeDb(TODAY, opts);
  const auth = testAuth(w.client);
  const send = (method: string, params: R = {}, c: R = caps) =>
    engine.handle(envelope(method, { ...params, _meta: modernMeta(c) }, { auth }));
  const start = () => send("tools/call", { name: "preparer_candidature", arguments: { candidature_id: APP_IDS.interview } });
  const job = () => w.db.apply_job[0] as R;
  return { engine, w, send, start, job };
}

const rpcCode = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof McpError) return e.code;
    throw e;
  }
  throw new Error("une erreur JSON-RPC était attendue");
};

describe("extension Tasks — création", () => {
  it("tools/call rend un CreateTaskResult À PLAT, durable, sans rien lancer avant le oui", async () => {
    const { w, start, send } = await harness();
    const created = await start();
    assert.equal(created.resultType, "task");
    assert.equal(created.status, "input_required");
    assert.equal(typeof created.taskId, "string");
    assert.equal(created.task, undefined); // pas d'objet imbriqué (spec 2026-07-28)
    for (const k of ["createdAt", "lastUpdatedAt"]) assert.ok(!Number.isNaN(Date.parse(String(created[k]))), k);
    assert.equal(created.ttlMs, 7 * 24 * 3_600_000);
    assert.equal(typeof created.pollIntervalMs, "number");
    assert.equal(created.cacheScope, undefined); // pas de cache sur un résultat de tâche
    assert.equal(w.db.mcp_task.length, 1);
    assert.equal(w.db.apply_job.length, 0);

    // Durable : tasks/get la trouve aussitôt, avec la question à poser.
    const got = await send("tasks/get", { taskId: created.taskId });
    assert.equal(got.resultType, "complete");
    assert.equal(got.status, "input_required");
    const ask = (got.inputRequests as R).confirmer as { method: string; params: { message: string; mode: string } };
    assert.equal(ask.method, "elicitation/create");
    assert.equal(ask.params.mode, "form");
    assert.match(ask.params.message, /rien n'est envoyé/);
  });

  it("serveur : l'extension est publiée (server/discover), réglages vides", async () => {
    const { send } = await harness();
    const d = await send("server/discover");
    assert.deepEqual(((d.capabilities as R).extensions as R)[TASKS], {});
  });
});

describe("extension Tasks — cycle de vie", () => {
  it("oui → travail lancé → working → completed avec le CallToolResult de l'outil", async () => {
    const { w, start, send, job } = await harness();
    const { taskId } = await start();
    const ack = await send("tasks/update", { taskId, inputResponses: { confirmer: YES } });
    assert.deepEqual(Object.keys(ack).sort(), ["_meta", "resultType"]); // accusé vide
    assert.equal(ack.resultType, "complete");
    assert.equal(job().kind, "plan");
    assert.equal(w.db.application.find((a) => a.id === APP_IDS.interview)?.apply_status, "queued");

    const working = await send("tasks/get", { taskId });
    assert.equal(working.status, "working");
    assert.equal(working.pollIntervalMs, 5_000);

    job().status = "running";
    assert.equal((await send("tasks/get", { taskId })).status, "working");

    // L'exécuteur termine : dossier écrit, travail `done`.
    Object.assign(job(), { status: "done", finished_at: "2099-01-10T12:00:00.000Z" });
    w.db.application.find((a) => a.id === APP_IDS.interview)!.apply_status = "drafted";
    const done = await send("tasks/get", { taskId });
    assert.equal(done.status, "completed");
    assert.equal(done.lastUpdatedAt, "2099-01-10T12:00:00.000Z"); // dernier mouvement du travail
    const result = done.result as R;
    assert.equal(result.isError, undefined);
    assert.equal((result.structuredContent as R).statut, "pret");
    assert.equal((result.structuredContent as R).dossier, "Brouillon prêt");
    assert.match(((result.content as R[])[0] as { text: string }).text, /Acme Corp — Backend Engineer/);

    // Une réponse arrivée après coup (clé plus en attente) est ignorée : rien de relancé.
    await send("tasks/update", { taskId, inputResponses: { confirmer: YES } });
    assert.equal(w.db.apply_job.length, 1);
  });

  it("propriétaire : la tâche suit le job `apply_plan` de son Mac (relecture lente), puis l'état du dossier", async () => {
    const { w, start, send } = await harness({ owner: true });
    const { taskId } = await start();
    await send("tasks/update", { taskId, inputResponses: { confirmer: YES } });
    assert.equal(w.db.apply_job.length, 0);
    const working = await send("tasks/get", { taskId });
    assert.equal(working.status, "working");
    assert.equal(working.pollIntervalMs, 60_000);
    // Passage du Mac qui n'a pas traité cette candidature (job ouvert pour une autre offre) : dit tel quel.
    w.db.llm_job[0].status = "done";
    const skipped = await send("tasks/get", { taskId });
    assert.equal(((skipped.result as R).structuredContent as R).statut, "en_file");
    // Passage qui l'a traitée.
    w.db.application.find((a) => a.id === APP_IDS.interview)!.apply_status = "ready";
    const ready = await send("tasks/get", { taskId });
    assert.equal(ready.status, "completed");
    assert.equal(((ready.result as R).structuredContent as R).statut, "pret");
  });

  it("échec métier du travail : completed + résultat isError (jamais `failed`, réservé aux erreurs JSON-RPC)", async () => {
    const { start, send, job } = await harness();
    const { taskId } = await start();
    await send("tasks/update", { taskId, inputResponses: { confirmer: YES } });
    Object.assign(job(), { status: "failed", message: "Ce formulaire n'est pas encore pris en charge." });
    const got = await send("tasks/get", { taskId });
    assert.equal(got.status, "completed");
    assert.equal((got.result as R).isError, true);
    assert.equal(((got.result as R).structuredContent as R).message, "Ce formulaire n'est pas encore pris en charge.");
    assert.equal(got.error, undefined);
  });

  it("refus dans la tâche : completed avec le résultat « refusee », rien lancé", async () => {
    const { w, start, send } = await harness();
    const { taskId } = await start();
    await send("tasks/update", { taskId, inputResponses: { confirmer: NO } });
    const got = await send("tasks/get", { taskId });
    assert.equal(got.status, "completed");
    assert.equal(((got.result as R).structuredContent as R).statut, "refusee");
    assert.equal(w.db.apply_job.length, 0);
  });

  it("réponse invalide ou clé inconnue : ignorée, la question reste posée", async () => {
    const { w, start, send } = await harness();
    const { taskId } = await start();
    await send("tasks/update", { taskId, inputResponses: { confirmer: { action: "accept", content: { autre: 1 } } } });
    await send("tasks/update", { taskId, inputResponses: { inconnue: YES } });
    assert.equal((await send("tasks/get", { taskId })).status, "input_required");
    assert.equal(w.db.apply_job.length, 0);
  });

  it("abonnement résilié entre la question et le oui : completed isError acces_inactif, rien lancé", async () => {
    const { w, start, send } = await harness();
    const { taskId } = await start();
    w.setAccess(false);
    await send("tasks/update", { taskId, inputResponses: { confirmer: YES } });
    const got = await send("tasks/get", { taskId });
    assert.equal(got.status, "completed");
    assert.equal((got.result as R).isError, true);
    assert.equal((((got.result as R)._meta as R)["app.kairocareer/error"] as R).code, "acces_inactif");
    assert.equal(w.db.apply_job.length, 0);
  });

  it("question sans réponse au-delà de 24 h : annulée, rien lancé", async () => {
    const { w, start, send } = await harness();
    const { taskId } = await start();
    w.db.mcp_task[0].input_expires_at = "2000-01-01T00:00:00Z";
    assert.equal((await send("tasks/get", { taskId })).status, "cancelled");
    await send("tasks/update", { taskId, inputResponses: { confirmer: YES } });
    assert.equal(w.db.apply_job.length, 0);
  });
});

describe("extension Tasks — annulation (coopérative)", () => {
  it("avant le oui : cancelled, rien lancé", async () => {
    const { w, start, send } = await harness();
    const { taskId } = await start();
    const ack = await send("tasks/cancel", { taskId });
    assert.equal(ack.resultType, "complete");
    assert.equal((await send("tasks/get", { taskId })).status, "cancelled");
    assert.equal(w.db.apply_job.length, 0);
  });

  it("travail en file : annulé par apply_job_cancel ; déjà démarré : accusé, il va à son terme", async () => {
    const queued = await harness();
    const a = await queued.start();
    await queued.send("tasks/update", { taskId: a.taskId, inputResponses: { confirmer: YES } });
    await queued.send("tasks/cancel", { taskId: a.taskId });
    assert.equal(queued.job().status, "cancelled");
    assert.equal((await queued.send("tasks/get", { taskId: a.taskId })).status, "cancelled");

    const running = await harness();
    const b = await running.start();
    await running.send("tasks/update", { taskId: b.taskId, inputResponses: { confirmer: YES } });
    running.job().status = "running";
    await running.send("tasks/cancel", { taskId: b.taskId });
    assert.equal(running.job().status, "running");
    assert.equal((await running.send("tasks/get", { taskId: b.taskId })).status, "working");
  });
});

describe("extension Tasks — clients et bases qui ne l'ont pas", () => {
  it("client sans l'extension sur CETTE requête : jamais de tâche (MRTR synchrone à la place)", async () => {
    const { w, send } = await harness({}, { elicitation: { form: {} } });
    const r = await send("tools/call", { name: "preparer_candidature", arguments: { candidature_id: APP_IDS.interview } });
    assert.equal(r.resultType, "input_required");
    assert.equal(typeof r.requestState, "string");
    assert.equal(w.db.mcp_task.length, 0);
  });

  it("tasks/* par un client qui n'a pas déclaré l'extension : -32021 avec requiredCapabilities", async () => {
    const { start, send } = await harness();
    const { taskId } = await start();
    try {
      await send("tasks/get", { taskId }, { elicitation: { form: {} } });
      assert.fail("erreur attendue");
    } catch (e) {
      assert.ok(e instanceof McpError);
      assert.equal(e.code, -32021);
      assert.deepEqual((e.data as R).requiredCapabilities, { extensions: { [TASKS]: {} } });
    }
  });

  it("taskId inconnu ou mal formé : -32602", async () => {
    const { send } = await harness();
    assert.equal(await rpcCode(send("tasks/get", { taskId: "00000000-0000-4000-8000-000000000000" })), -32602);
    assert.equal(await rpcCode(send("tasks/cancel", { taskId: "pas-un-id" })), -32602);
    assert.equal(await rpcCode(send("tasks/update", { taskId: "00000000-0000-4000-8000-000000000000", inputResponses: {} })), -32602);
  });

  it("client sans élicitation : pas de tâche (elle porterait une question) → aperçu synchrone, rien d'écrit", async () => {
    const { w, send } = await harness({}, { extensions: { [TASKS]: {} } });
    const r = await send("tools/call", { name: "preparer_candidature", arguments: { candidature_id: APP_IDS.interview } });
    assert.equal(r.resultType, "complete");
    assert.equal((r.structuredContent as R).statut, "apercu");
    assert.equal(w.db.mcp_task.length, 0);
    assert.equal(w.db.apply_job.length, 0);
  });

  it("base sans la migration 186 (mcp_task absente) : exécution synchrone, rien de cassé", async () => {
    const { w, send } = await harness({ withoutTaskTable: true });
    const params = { name: "preparer_candidature", arguments: { candidature_id: APP_IDS.interview } };
    const first = await send("tools/call", params);
    assert.equal(first.resultType, "input_required");
    const done = await send("tools/call", { ...params, requestState: first.requestState, inputResponses: { confirmer: YES } });
    assert.equal(done.resultType, "complete");
    assert.equal((done.structuredContent as R).statut, "en_file");
    assert.equal(w.db.apply_job.length, 1);
  });

  it("un outil sans adaptateur (ajouter_wishlist) n'est jamais transformé en tâche", async () => {
    const { send } = await harness();
    const r = await send("tools/call", { name: "ajouter_wishlist", arguments: { offre_id: "11111111-1111-4111-8111-111111111111" } });
    assert.equal(r.resultType, "input_required");
  });

  it("tools/list moderne : `execution.taskSupport` publié pour preparer_candidature seulement", async () => {
    const { send } = await harness();
    const { tools } = (await send("tools/list")) as { tools: R[] };
    const withTasks = tools.filter((t) => t.execution).map((t) => [t.name, (t.execution as R).taskSupport]);
    assert.deepEqual(withTasks, [["preparer_candidature", "optional"]]);
  });
});
