/**
 * En-têtes de métadonnées d'une requête moderne (Streamable HTTP 2026-07-28, « Request
 * Metadata ») : `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` recopient des champs du corps
 * pour les intermédiaires. Le serveur qui lit le corps DOIT rejeter toute incohérence
 * (`400` + `HeaderMismatch` -32020) : un répartiteur qui route sur l'en-tête et un serveur qui
 * exécute le corps ne doivent jamais diverger.
 *
 * `Mcp-Param-*` : ce serveur ne publie aucun `x-mcp-header` dans ses `inputSchema`, il n'en
 * « reconnaît » donc aucun (spec : un intermédiaire ou serveur ignore ceux qu'il ne reconnaît pas).
 */
import type { IncomingMessage } from "node:http";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { JSONRPC } from "../../core/errors.js";
import { META } from "../../core/protocol.js";

/** Méthodes dont `Mcp-Name` est obligatoire, et le champ du corps qu'il recopie. */
const NAME_SOURCE: Record<string, "name" | "uri" | "taskId"> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
  // Extension Tasks 2026 (ext-tasks, « Streamable HTTP: Routing Headers ») : Mcp-Name = params.taskId.
  "tasks/get": "taskId",
  "tasks/update": "taskId",
  "tasks/cancel": "taskId",
};

const SENTINEL = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;
/** RFC 9110 : ASCII visible, espace, tabulation. */
const SAFE_VALUE = /^[\t\x20-\x7E]*$/;

function mismatch(message: string): McpError {
  return new McpError(JSONRPC.HEADER_MISMATCH, `Header mismatch: ${message}`);
}

/** Valeur d'en-tête, décodée si elle suit la forme `=?base64?…?=` ; `null` si caractères interdits ou base64 invalide. */
export function decodeHeaderValue(raw: string): string | null {
  if (!SAFE_VALUE.test(raw)) return null;
  const m = SENTINEL.exec(raw);
  // Forme sentinelle mais base64 invalide : un client conforme l'aurait encodée, donc malformée.
  if (!m) return raw.startsWith("=?base64?") && raw.endsWith("?=") ? null : raw;
  const bytes = Buffer.from(m[1], "base64");
  if (bytes.toString("base64").replace(/=+$/, "") !== m[1].replace(/=+$/, "")) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function single(req: IncomingMessage, name: string): string | undefined | null {
  const v = req.headers[name];
  if (Array.isArray(v)) return null; // en double : malformé
  return v;
}

export interface ModernMessage {
  method: string;
  params?: Record<string, unknown>;
}

/** Jette `HeaderMismatch` si un en-tête requis manque, est malformé ou contredit le corps. */
export function checkModernHeaders(req: IncomingMessage, msg: ModernMessage): void {
  const bodyVersion = (msg.params?._meta as Record<string, unknown> | undefined)?.[META.protocolVersion];
  const version = single(req, "mcp-protocol-version");
  if (version === null) throw mismatch("MCP-Protocol-Version header is duplicated");
  if (version === undefined) throw mismatch("MCP-Protocol-Version header is required");
  if (version !== bodyVersion) throw mismatch(`MCP-Protocol-Version header value '${clip(version)}' does not match body value`);

  const method = single(req, "mcp-method");
  if (method === null) throw mismatch("Mcp-Method header is duplicated");
  if (method === undefined) throw mismatch("Mcp-Method header is required");
  if (method !== msg.method) throw mismatch(`Mcp-Method header value '${clip(method)}' does not match body value`);

  const source = NAME_SOURCE[msg.method];
  if (!source) return;
  const rawName = single(req, "mcp-name");
  if (rawName === null) throw mismatch("Mcp-Name header is duplicated");
  if (rawName === undefined) throw mismatch(`Mcp-Name header is required for ${msg.method}`);
  const name = decodeHeaderValue(rawName);
  if (name === null) throw mismatch("Mcp-Name header contains invalid characters");
  const body = msg.params?.[source];
  if (typeof body !== "string" || name !== body) throw mismatch(`Mcp-Name header does not match body params.${source}`);
}

/** Pas de valeur d'en-tête entière dans un message d'erreur (longueur bornée, ASCII). */
function clip(v: string): string {
  return v.replace(/[^\x20-\x7E]/g, "?").slice(0, 40);
}
