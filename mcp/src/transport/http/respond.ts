/**
 * Écriture des réponses HTTP du transport : JSON, erreurs JSON-RPC, statuts. Aucune réponse ne
 * porte de contenu de compte en dehors du résultat lui-même, ni un jeton, ni une trace de pile.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpError } from "@modelcontextprotocol/sdk/types.js";
import { JSONRPC } from "../../core/errors.js";

export type Headers = Record<string, string | number | readonly string[]>;

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Headers = {}): void {
  if (res.headersSent || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

export function sendEmpty(res: ServerResponse, status: number, headers: Headers = {}): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { "cache-control": "no-store", ...headers });
  res.end();
}

/** Erreur JSON-RPC « sans id » (spec : réponses 400 / 403 du transport). */
/** `McpError` du SDK → erreur JSON-RPC envoyée (statut HTTP selon le code, message d'origine sans le préfixe « MCP error <code>: »). */
export function sendMcpError(
  res: ServerResponse,
  err: McpError,
  opts: { id?: string | number | null; headers?: Headers; status?: number } = {},
): void {
  sendRpcError(res, opts.status ?? httpStatusFor(err.code), err.code, err.message.replace(/^MCP error -?\d+: /, ""), {
    id: opts.id,
    data: err.data,
    headers: opts.headers,
  });
}

export function sendRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  opts: { id?: string | number | null; data?: unknown; headers?: Headers } = {},
): void {
  sendJson(
    res,
    status,
    { jsonrpc: "2.0", id: opts.id ?? null, error: { code, message, ...(opts.data !== undefined && { data: opts.data }) } },
    opts.headers,
  );
}

/**
 * Statut HTTP d'une erreur JSON-RPC moderne (Streamable HTTP 2026-07-28) : `400` pour une version
 * non servie, des en-têtes incohérents ou une capacité client manquante ; `404` pour une méthode
 * inconnue (le corps la distingue d'un `404` de serveur legacy) ; `401` pour une session refusée ;
 * `200` pour le reste (l'erreur est une réponse JSON-RPC normale).
 */
export function httpStatusFor(code: number): number {
  switch (code) {
    case JSONRPC.UNSUPPORTED_PROTOCOL_VERSION:
    case JSONRPC.HEADER_MISMATCH:
    case JSONRPC.MISSING_CLIENT_CAPABILITY:
    case JSONRPC_PARSE_ERROR:
    case JSONRPC_INVALID_REQUEST:
      return 400;
    case JSONRPC.METHOD_NOT_FOUND:
      return 404;
    case JSONRPC.KAIRO_UNAUTHORIZED:
      return 401;
    default:
      return 200;
  }
}

export class BodyTooLarge extends Error {}

/** Lit le corps en refusant au-delà de `max` octets (annoncé par Content-Length ou observé). */
export async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw new BodyTooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > max) throw new BodyTooLarge();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v.join(", ") : v;
}
