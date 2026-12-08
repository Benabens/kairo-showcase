/**
 * Paywall en stdio (phase 9) : la même garde qu'en HTTP (`transport/http/gate.ts`), pour qu'un
 * compte sans abonnement lise « abonnement requis » au lieu de listes vides en silence (la politique
 * RESTRICTIVE `paywall` cache aussi les lignes en lecture). `kairo_has_access()` (140) répond vrai
 * pour le propriétaire.
 *
 * Différence assumée avec le HTTP : une base muette (réseau coupé, fonction absente) laisse passer.
 * En stdio, un seul compte, sur sa machine : la RLS et le paywall de la base restent la vraie barrière,
 * et un incident réseau ne doit pas bloquer tout le MCP local.
 */
import type { AuthContext } from "../principal.js";

const TTL_MS = 5 * 60_000;

export function withStdioAccessCheck<A extends AuthContext>(auth: A, now: () => number = Date.now): A & { hasAccess(): Promise<boolean> } {
  let cached: { allowed: boolean; until: number } | null = null;
  async function hasAccess(): Promise<boolean> {
    const t = now();
    if (cached && cached.until > t) return cached.allowed;
    try {
      const { data, error } = await auth.db.rpc("kairo_has_access");
      if (error) return true;
      cached = { allowed: data !== false, until: t + TTL_MS };
      return cached.allowed;
    } catch {
      return true;
    }
  }
  // Ajouté à l'objet lui-même : `db` peut être un accesseur (session renouvelée), on ne le copie pas.
  return Object.assign(auth, { hasAccess });
}
