/**
 * Versions du protocole et lecture du `_meta` d'une requête : le seul endroit qui sait distinguer
 * une requête « moderne » (2026-07-28, sans état, tout est dans `_meta`) d'une requête « legacy »
 * (2025-11-25 et avant, après une poignée de main `initialize`). Voir ARCHITECTURE.md § Compat.
 */
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { JSONRPC } from "./errors.js";

export const MODERN_VERSIONS = ["2026-07-28"] as const;
/** Versions legacy servies (celles que le SDK 1.32 sait négocier). */
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const SUPPORTED_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

export type Era = "modern" | "legacy";

/** Clés `_meta` normatives de la spec 2026-07-28. */
export const META = {
  protocolVersion: "io.modelcontextprotocol/protocolVersion",
  clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
  clientInfo: "io.modelcontextprotocol/clientInfo",
  serverInfo: "io.modelcontextprotocol/serverInfo",
  logLevel: "io.modelcontextprotocol/logLevel",
  subscriptionId: "io.modelcontextprotocol/subscriptionId",
  /** Contexte de trace W3C (SEP-414) : clés nues, sans préfixe. */
  traceparent: "traceparent",
  tracestate: "tracestate",
  baggage: "baggage",
} as const;

/** Préfixe des clés `_meta` propres à Kairo (nom de domaine inversé, règle de nommage de la spec). */
export const KAIRO_META_PREFIX = "app.kairocareer/";
export const KAIRO_META = {
  error: `${KAIRO_META_PREFIX}error`,
  traceId: `${KAIRO_META_PREFIX}traceId`,
  /** Résultat d'une écriture faite sans confirmation (réglage du compte) : `"aucune"`. */
  confirmation: `${KAIRO_META_PREFIX}confirmation`,
} as const;

export const EXTENSIONS = {
  tasks: "io.modelcontextprotocol/tasks",
  ui: "io.modelcontextprotocol/ui",
} as const;

export interface ClientInfo {
  name: string;
  version: string;
  [k: string]: unknown;
}

/** Capacités du client, au format MCP (`elicitation`, `sampling`, `roots`, `extensions`…). */
export type ClientCapabilities = Record<string, unknown> & {
  elicitation?: { form?: object; url?: object } & Record<string, unknown>;
  extensions?: Record<string, unknown>;
};

export interface TraceContext {
  traceparent?: string;
  tracestate?: string;
  baggage?: string;
}

/** Ce que le moteur sait du client pour UNE requête, quelle que soit l'ère. */
export interface ClientView {
  era: Era;
  protocolVersion: string;
  capabilities: ClientCapabilities;
  info?: ClientInfo;
}

/** Session legacy vue par le transport (après `initialize`) ; `null` côté moderne. */
export interface LegacySession {
  protocolVersion?: string;
  capabilities?: ClientCapabilities;
  info?: ClientInfo;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function metaOf(params: unknown): Record<string, unknown> {
  if (!isRecord(params)) return {};
  return isRecord(params._meta) ? params._meta : {};
}

export function unsupportedVersion(requested: string): McpError {
  return new McpError(JSONRPC.UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
    supported: [...SUPPORTED_VERSIONS],
    requested,
  });
}

/** Champ `_meta` requis absent ou mal formé (2026-07-28) : requête malformée, -32602 (HTTP 400). */
export function missingMetaField(key: string): McpError {
  return new McpError(JSONRPC.INVALID_PARAMS, `Invalid params: missing or malformed required _meta field ${key}`, {
    missingMeta: [key],
  });
}

/**
 * Capacités client requises et non déclarées (2026-07-28) → `MissingRequiredClientCapabilityError`
 * -32021 avec `data.requiredCapabilities` (HTTP 400, posé par le transport).
 */
export function missingClientCapability(required: Record<string, unknown>, message = "Missing required client capability"): McpError {
  return new McpError(JSONRPC.MISSING_CLIENT_CAPABILITY, message, { requiredCapabilities: required });
}

/**
 * Ère et client d'une requête. Moderne = `_meta` porte `io.modelcontextprotocol/protocolVersion`
 * (version inconnue → `UnsupportedProtocolVersionError`, -32022). Sinon legacy : on prend ce que le
 * transport a retenu de `initialize`, ou 2025-11-25 sans capacité si le client n'en a pas fait.
 */
export function resolveClient(params: unknown, legacy: LegacySession | null): ClientView {
  const meta = metaOf(params);
  const version = meta[META.protocolVersion];
  if (typeof version === "string") {
    if (!(MODERN_VERSIONS as readonly string[]).includes(version)) {
      // Une version legacy annoncée en `_meta` n'a pas de sens (legacy = initialize) : refusée aussi.
      throw unsupportedVersion(version);
    }
    const caps = meta[META.clientCapabilities];
    // 2026-07-28 (basic › Per-request protocol fields) : `clientCapabilities` est requis sur CHAQUE
    // requête ; sans lui la requête est malformée → -32602 (HTTP : 400, posé par le transport).
    if (!isRecord(caps)) throw missingMetaField(META.clientCapabilities);
    const info = meta[META.clientInfo];
    return {
      era: "modern",
      protocolVersion: version,
      capabilities: caps as ClientCapabilities,
      info: isRecord(info) && typeof info.name === "string" ? (info as ClientInfo) : undefined,
    };
  }
  return {
    era: "legacy",
    protocolVersion: legacy?.protocolVersion ?? LEGACY_VERSIONS[0],
    capabilities: legacy?.capabilities ?? {},
    info: legacy?.info,
  };
}

export function traceContextOf(params: unknown): TraceContext {
  const meta = metaOf(params);
  const pick = (k: string) => (typeof meta[k] === "string" ? (meta[k] as string) : undefined);
  return { traceparent: pick(META.traceparent), tracestate: pick(META.tracestate), baggage: pick(META.baggage) };
}

/** Le client a-t-il déclaré l'extension `id` (moderne : `extensions` des capacités ; legacy : idem ou `experimental`). */
export function clientHasExtension(client: ClientView, id: string): boolean {
  const ext = client.capabilities.extensions;
  if (isRecord(ext) && id in ext) return true;
  const experimental = client.capabilities.experimental;
  return isRecord(experimental) && id in experimental;
}

/**
 * Clients dont le formulaire d'élicitation ne répond pas (16/11 : ChatGPT affiche le formulaire
 * mais ni « Accepter » ni « Refuser » ne renvoient de réponse ; booléen rendu en radio "true").
 * Ils passent par l'argument `confirme` + aperçu, qui marche partout.
 */
const ELICITATION_BROKEN = /openai|chatgpt/i;

export function clientSupportsFormElicitation(client: ClientView): boolean {
  if (client.info && ELICITATION_BROKEN.test(client.info.name)) return false;
  const e = client.capabilities.elicitation;
  if (!isRecord(e)) return false;
  // 2025-06-18 : `elicitation: {}` = formulaire ; 2025-11-25+ : `form` explicite, ou objet vide.
  return Object.keys(e).length === 0 || isRecord(e.form);
}
