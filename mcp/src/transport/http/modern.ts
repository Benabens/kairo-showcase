/**
 * Chemin moderne (2026-07-28) : une requête = un POST = une `Envelope`, servie directement par le
 * moteur, **sans état** (ni session, ni `initialize` : tout est dans `_meta`). L'élicitation est
 * MRTR (`InputRequiredResult` + `requestState` scellé par la clé partagée `KAIRO_MCP_STATE_KEY`),
 * donc n'importe quelle instance peut servir le tour suivant.
 *
 * Réponse : JSON. SSE seulement si le client l'accepte ET que le moteur émet une notification liée
 * à la requête (`notifications/progress`, qui n'existe qu'avec un `progressToken`) : le flux
 * s'ouvre à la première notification, la réponse finale le termine (`X-Accel-Buffering: no`).
 * Fermer la connexion avant la réponse = annulation (spec : « Closing the SSE response stream MUST
 * be treated by the server as cancellation ») → `AbortSignal` de l'enveloppe.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { AuthContext } from "../../auth/principal.js";
import type { Engine } from "../../core/engine.js";
import { JSONRPC } from "../../core/errors.js";
import { META, MODERN_VERSIONS, missingMetaField } from "../../core/protocol.js";
import type { Logger } from "../../observability/logger.js";
import { checkModernHeaders } from "./headers.js";
import {
  type Headers,
  header,
  httpStatusFor,
  JSONRPC_INVALID_REQUEST,
  sendEmpty,
  sendJson,
  sendMcpError,
  sendRpcError,
} from "./respond.js";

export interface JsonRpcIncoming {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validation des en-têtes AVANT l'authentification (rien de coûteux, rien du compte). Rend `false` si une réponse est partie. */
export function precheckModern(req: IncomingMessage, res: ServerResponse, msg: JsonRpcIncoming, extra: Headers): boolean {
  if ("result" in msg || "error" in msg) {
    sendRpcError(res, 400, JSONRPC_INVALID_REQUEST, "Clients must not send JSON-RPC responses to a 2026-07-28 server.", { headers: extra });
    return false;
  }
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || (msg.params !== undefined && !isRecord(msg.params))) {
    sendRpcError(res, 400, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request.", { headers: extra });
    return false;
  }
  const id = msg.id;
  if (id !== undefined && typeof id !== "string" && typeof id !== "number") {
    sendRpcError(res, 400, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC id.", { headers: extra });
    return false;
  }
  try {
    checkModernHeaders(req, { method: msg.method, params: msg.params as Record<string, unknown> | undefined });
    // Champs `_meta` requis (version inconnue = -32022, laissée au moteur) : -32602 et HTTP 400
    // (basic › Per-request protocol fields), avant l'authentification.
    const meta = (msg.params as Record<string, unknown>)._meta as Record<string, unknown>;
    const known = (MODERN_VERSIONS as readonly unknown[]).includes(meta[META.protocolVersion]);
    if (known && !isRecord(meta[META.clientCapabilities])) throw missingMetaField(META.clientCapabilities);
  } catch (err) {
    sendMcpError(res, err as McpError, { id: (id as string | number | undefined) ?? null, headers: extra, status: 400 });
    return false;
  }
  return true;
}

export async function serveModern(
  engine: Engine,
  req: IncomingMessage,
  res: ServerResponse,
  msg: JsonRpcIncoming,
  auth: AuthContext | null,
  log: Logger,
  extra: Headers,
): Promise<void> {
  // Notification : acceptée sans effet (le cœur 2026-07-28 n'en définit aucune côté client en HTTP).
  if (msg.id === undefined) return sendEmpty(res, 202, extra);
  const id = msg.id as string | number;
  const method = msg.method as string;

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  const wantsSse = (header(req, "accept") ?? "").includes("text/event-stream");
  let streaming = false;

  const writeEvent = (payload: unknown) => {
    res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  const notify = async (n: { method: string; params?: Record<string, unknown> }) => {
    if (!wantsSse || abort.signal.aborted || res.destroyed) return;
    if (!streaming) {
      streaming = true;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
        ...extra,
      });
    }
    writeEvent({ jsonrpc: "2.0", ...n });
  };

  let response: Record<string, unknown>;
  let status = 200;
  try {
    const result = await engine.handle({
      id,
      method,
      params: msg.params as Record<string, unknown> | undefined,
      signal: abort.signal,
      legacy: null,
      auth,
      notify,
    });
    response = { jsonrpc: "2.0", id, result };
  } catch (err) {
    const e = err instanceof McpError ? err : new McpError(JSONRPC.INTERNAL, "Erreur interne du serveur Kairo.", undefined);
    if (!(err instanceof McpError))
      log.error("transport http : exception hors moteur", { detail: err instanceof Error ? err.message : String(err) });
    status = httpStatusFor(e.code);
    // McpError préfixe son message par « MCP error <code>: » : on renvoie le message d'origine.
    const message = e.message.replace(/^MCP error -?\d+: /, "");
    response = { jsonrpc: "2.0", id, error: { code: e.code, message, ...(e.data !== undefined && { data: e.data }) } };
  }
  // Annulée par le client : plus rien ne part pour cette requête (spec Cancellation).
  if (abort.signal.aborted || res.destroyed) return;
  if (streaming) {
    writeEvent(response);
    res.end();
    return;
  }
  sendJson(res, status, response, extra);
}
