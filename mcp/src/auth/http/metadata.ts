/**
 * Métadonnées de ressource protégée (RFC 9728) et défi `WWW-Authenticate` (RFC 6750 § 3).
 *
 * Spec MCP 2026-07-28, Authorization : « MCP servers MUST implement OAuth 2.0 Protected Resource
 * Metadata » ; un `401` porte `WWW-Authenticate: Bearer resource_metadata="…"` pour que le client
 * découvre le serveur d'autorisation (ici Supabase Auth). Le document vit à l'URL « bien connue »
 * obtenue en insérant `/.well-known/oauth-protected-resource` entre l'hôte et le chemin de la
 * ressource (RFC 9728 § 3.1) : `https://mcp.kairocareer.app/mcp` →
 * `https://mcp.kairocareer.app/.well-known/oauth-protected-resource/mcp`.
 */
import { canonicalResource } from "./verify.js";

export const WELL_KNOWN_PRM = "/.well-known/oauth-protected-resource";

export interface ResourceMetadataOptions {
  /** URL publique du point MCP. */
  resource: URL;
  /** Émetteurs (serveurs d'autorisation) acceptés : `https://<ref>.supabase.co/auth/v1`. */
  authorizationServers: string[];
  /** Portées à demander ; omis si vide (le client n'envoie alors pas de `scope`, spec § Scope Selection). */
  scopes?: string[];
  documentation?: string;
}

/** Chemin du document pour cette ressource (`/.well-known/oauth-protected-resource/mcp`). */
export function metadataPath(resource: URL): string {
  const path = resource.pathname.replace(/\/+$/, "");
  return `${WELL_KNOWN_PRM}${path}`;
}

export function metadataUrl(resource: URL): string {
  return `${resource.origin}${metadataPath(resource)}`;
}

export function resourceMetadata(opts: ResourceMetadataOptions): Record<string, unknown> {
  return {
    resource: canonicalResource(opts.resource),
    authorization_servers: opts.authorizationServers,
    ...(opts.scopes && opts.scopes.length > 0 && { scopes_supported: opts.scopes }),
    bearer_methods_supported: ["header"],
    resource_name: "Kairo",
    ...(opts.documentation && { resource_documentation: opts.documentation }),
  };
}

function quoted(v: string): string {
  // Valeur d'en-tête : ASCII visible seulement (RFC 9110), ni guillemet ni barre oblique inverse.
  return `"${v.replace(/[^\x20-\x7E]/g, "").replace(/["\\]/g, "")}"`;
}

/**
 * Défi `Bearer` d'un `401` (ou `403 insufficient_scope`). `error` / `error_description` seulement
 * quand un jeton a été présenté (RFC 6750 § 3.1 : pas de code d'erreur si la requête n'en portait pas).
 */
export function bearerChallenge(opts: {
  resource: URL;
  error?: "invalid_token" | "insufficient_scope";
  description?: string;
  scopes?: string[];
}): string {
  const parts = [`resource_metadata=${quoted(metadataUrl(opts.resource))}`];
  if (opts.scopes && opts.scopes.length > 0) parts.push(`scope=${quoted(opts.scopes.join(" "))}`);
  if (opts.error) parts.push(`error=${quoted(opts.error)}`);
  if (opts.error && opts.description) parts.push(`error_description=${quoted(opts.description)}`);
  return `Bearer ${parts.join(", ")}`;
}
