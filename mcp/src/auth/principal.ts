import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Le compte au nom duquel une requête MCP agit. Il n'existe que deux façons d'en obtenir un :
 * la session locale de `npm run login` (stdio) ou un jeton porteur vérifié (HTTP, phase 2A).
 * Jamais une adresse e-mail, jamais un drapeau « propriétaire » posé ici : être propriétaire se
 * lit en base (`kairo_is_owner()`), comme dans l'app.
 */
export interface Principal {
  /** `auth.uid()` du compte Supabase. */
  userId: string;
  via: "stdio-session" | "http-bearer";
  /** Client OAuth qui a obtenu le jeton (HTTP), pour le journal et les quotas par client. */
  clientId?: string;
  scopes: readonly string[];
}

/**
 * Ce qu'un transport fournit au moteur pour chaque requête : le compte, et un client Supabase qui
 * agit EN SON NOM (clé anon + son jeton → la RLS du compte s'applique). Jamais de service_role.
 */
export interface AuthContext {
  principal: Principal;
  db: SupabaseClient;
}

/** Résolution du compte par le transport : fixe en stdio, par jeton en HTTP. */
export type AuthResolver = (hint: { authInfo?: unknown; headers?: Record<string, string | string[] | undefined> }) => Promise<AuthContext>;
