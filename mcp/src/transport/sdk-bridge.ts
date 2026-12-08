/**
 * Pont SDK MCP ↔ moteur. Le `Server` bas niveau du SDK 1.32 ne garde que ce qu'il fait bien :
 * le cadrage JSON-RPC, la poignée de main legacy (`initialize`, `ping`), l'annulation
 * (`notifications/cancelled` → `AbortSignal`) et les requêtes serveur → client (élicitation legacy).
 * AUCUN handler standard n'y est enregistré : tout passe par `fallbackRequestHandler` vers le
 * moteur, qui sert aussi les requêtes modernes (2026-07-28, sans `initialize`) arrivant sur le
 * même canal — un serveur « dual-era » au sens de la spec.
 *
 * Utilisé par stdio (aujourd'hui), par les tests (InMemoryTransport) et par le chemin legacy du
 * transport HTTP (phase 2A, une instance par requête en mode sans état).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ElicitResultSchema, type Result } from "@modelcontextprotocol/sdk/types.js";
import type { AuthContext, AuthResolver } from "../auth/principal.js";
import type { Engine } from "../core/engine.js";
import type { ClientCapabilities, LegacySession } from "../core/protocol.js";

export interface SdkBridgeOptions {
  engine: Engine;
  /** Compte de chaque requête : fixe en stdio, par jeton en HTTP. `null` = anonyme. */
  resolveAuth: AuthResolver | (() => Promise<AuthContext | null>);
}

export function createSdkServer(opts: SdkBridgeOptions): Server {
  const { engine } = opts;
  const server = new Server(engine.serverInfo, {
    capabilities: engine.capabilities() as never,
    ...(engine.instructions && { instructions: engine.instructions }),
  });

  server.fallbackRequestHandler = async (request, extra) => {
    const caps = server.getClientCapabilities();
    const legacy: LegacySession | null = caps
      ? { capabilities: caps as ClientCapabilities, info: server.getClientVersion() as LegacySession["info"] }
      : null;
    const auth = await opts.resolveAuth({ authInfo: extra.authInfo, headers: extra.requestInfo?.headers as never });
    const result = await engine.handle({
      id: request.id,
      method: request.method,
      params: request.params as Record<string, unknown> | undefined,
      signal: extra.signal,
      legacy,
      auth,
      notify: (n) => extra.sendNotification(n as never),
      ask: legacy ? async (r) => (await extra.sendRequest(r as never, ElicitResultSchema)) as Record<string, unknown> : undefined,
    });
    return result as Result;
  };
  return server;
}

/** Branche le moteur sur un transport du SDK (stdio, mémoire…). */
export async function connectEngine(transport: Transport, opts: SdkBridgeOptions): Promise<Server> {
  const server = createSdkServer(opts);
  await server.connect(transport);
  return server;
}
