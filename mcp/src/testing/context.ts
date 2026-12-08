/**
 * Aides de test partagées : un `Ctx` complet sans réseau, un moteur branché sur le faux Supabase,
 * et un client MCP du SDK relié en mémoire (chemin legacy réel, `initialize` compris).
 * Chaque module de phase 2 teste ses capacités avec `testCtx()` et son câblage avec `testEngine()`.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AuthContext } from "../auth/principal.js";
import { createKairoEngine } from "../bootstrap.js";
import type { AnyCapability } from "../core/capability.js";
import { type Clock, systemClock } from "../core/clock.js";
import type { Ctx } from "../core/context.js";
import type { Engine, Envelope } from "../core/engine.js";
import type { ProtocolExtension } from "../core/extension.js";
import { answersBroker } from "../core/interaction.js";
import { META, MODERN_VERSIONS } from "../core/protocol.js";
import { type Quota, unlimitedQuota } from "../core/quota.js";
import { buildRegistry, discoverRegistry, type Registry } from "../core/registry.js";
import { silentLogger } from "../observability/logger.js";
import { logTracer } from "../observability/tracing.js";
import { connectEngine } from "../transport/sdk-bridge.js";
import { createFakeClient, type FakeDb } from "./fake-supabase.js";
import { buildFixtures } from "./fixtures.js";

export const TEST_USER = "00000000-0000-4000-8000-0000000000aa";
export const OTHER_USER = "00000000-0000-4000-8000-0000000000bb";

export function fakeDb(db: FakeDb | string = systemClock.today()): SupabaseClient {
  return createFakeClient(typeof db === "string" ? buildFixtures(db) : db) as unknown as SupabaseClient;
}

export function testAuth(db: SupabaseClient = fakeDb(), userId = TEST_USER): AuthContext {
  return { principal: { userId, via: "stdio-session", scopes: [] }, db };
}

/** `Ctx` d'appel direct d'une capacité (sans moteur) — `answers` = réponses d'élicitation déjà données. */
export function testCtx(opts: { db?: SupabaseClient; clock?: Clock; answers?: Record<string, unknown>; userId?: string } = {}): Ctx {
  const tracer = logTracer(silentLogger);
  return {
    user: { userId: opts.userId ?? TEST_USER, via: "stdio-session", scopes: [] },
    db: opts.db ?? fakeDb(),
    log: silentLogger,
    trace: tracer,
    span: tracer.startSpan("test"),
    clock: opts.clock ?? systemClock,
    signal: new AbortController().signal,
    request: { id: 1, method: "tools/call", client: { era: "modern", protocolVersion: MODERN_VERSIONS[0], capabilities: {} }, meta: {} },
    input: answersBroker(opts.answers ?? {}),
    charge: async () => {},
    progress: async () => {},
  };
}

export function registryOf(caps: AnyCapability[], exts: ProtocolExtension[] = []): Registry {
  return buildRegistry(
    caps.map((def, i) => ({ def, source: `test#${i}` })),
    exts.map((def, i) => ({ def, source: `test-ext#${i}` })),
  );
}

export async function testEngine(
  opts: {
    registry?: Registry;
    quota?: Quota;
    clock?: Clock;
    stateKey?: Uint8Array;
    /** Réglage « écritures sans confirmation » : `false` = mode `aucune`. Défaut : lu dans la base (absent = confirmer). */
    confirmWrites?: boolean | ((auth: AuthContext) => Promise<boolean>);
    /** Interrupteur « mcp_write » : défaut permis (les tests n'ont pas de `kairo_switches`). */
    /** Interrupteur « mcp_write » : valeur fixe, ou lue à chaque appel (bascule en cours de test). */
    writesEnabled?: boolean | (() => boolean);
  } = {},
): Promise<Engine> {
  const cw = opts.confirmWrites;
  return createKairoEngine({
    registry: opts.registry ?? (await discoverRegistry()),
    log: silentLogger,
    quota: opts.quota ?? unlimitedQuota,
    clock: opts.clock,
    stateKey: opts.stateKey ?? new Uint8Array(32).fill(7),
    ...(cw !== undefined && { confirmWrites: typeof cw === "boolean" ? async () => cw : cw }),
    writesEnabled: async () => (typeof opts.writesEnabled === "function" ? opts.writesEnabled() : (opts.writesEnabled ?? true)),
  });
}

/** `_meta` d'une requête moderne (2026-07-28). */
export function modernMeta(caps: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [META.protocolVersion]: MODERN_VERSIONS[0],
    [META.clientCapabilities]: caps,
    [META.clientInfo]: { name: "test-client", version: "0.0.0" },
    ...extra,
  };
}

let nextId = 1;
/** Envoie une requête au moteur comme le ferait un transport (moderne si `_meta` moderne, sinon legacy). */
export function envelope(method: string, params: Record<string, unknown> = {}, over: Partial<Envelope> = {}): Envelope {
  return {
    id: nextId++,
    method,
    params,
    signal: new AbortController().signal,
    legacy: null,
    auth: testAuth(),
    notify: async () => {},
    ...over,
  };
}

/** Client MCP du SDK (legacy, `initialize` réel) relié au moteur en mémoire. */
export async function connectedClient(
  engine: Engine,
  opts: { auth?: AuthContext; capabilities?: Record<string, unknown> } = {},
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: (opts.capabilities ?? {}) as never });
  const auth = opts.auth ?? testAuth();
  await Promise.all([client.connect(clientTransport), connectEngine(serverTransport, { engine, resolveAuth: async () => auth })]);
  return client;
}
