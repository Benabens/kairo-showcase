import os from "node:os";
import path from "node:path";
import { isPrivilegedSupabaseKey } from "./transport/http/config.js";

export interface KairoEnv {
  supabaseUrl: string;
  supabaseAnonKey: string;
  /** Fichier local où `login.ts` écrit la session (access + refresh token), jamais commité. */
  sessionFile: string;
}

function defaultSessionFile(): string {
  return path.join(os.homedir(), ".kairo", "mcp-session.json");
}

/** Lit et valide les variables d'env requises. Jette un message clair si absentes (cf. .env.example). */
export function loadEnv(): KairoEnv {
  const supabaseUrl = process.env.KAIRO_SUPABASE_URL;
  const supabaseAnonKey = process.env.KAIRO_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("KAIRO_SUPABASE_URL et KAIRO_SUPABASE_ANON_KEY sont requises (copier mcp/.env.example en mcp/.env).");
  }
  // Jamais service_role, même en local (audit S17) : la RLS et le paywall du compte doivent s'appliquer.
  if (isPrivilegedSupabaseKey(supabaseAnonKey)) {
    throw new Error("KAIRO_SUPABASE_ANON_KEY est une clé secrète (service_role / sb_secret_) : mets la clé anon (publique).");
  }
  return {
    supabaseUrl,
    supabaseAnonKey,
    sessionFile: process.env.KAIRO_MCP_SESSION_FILE || defaultSessionFile(),
  };
}
