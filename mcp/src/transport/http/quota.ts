/**
 * Quota HTTP partagé entre instances (ARCHITECTURE.md § 10) : la cadence par compte tenue EN
 * BASE par `rate_limit_hit('<action>')` (migration 071, `docs/ABUSE-LIMITS.md`), appelée avec le
 * jeton du compte (la clé du compteur est `auth.uid()`, jamais un argument).
 *
 * - `mcp_call` : chaque appel payant (`tools/call`, `resources/read`, `prompts/get`) ;
 * - `mcp_write` : en plus, un outil qui écrit (`readOnlyHint: false`, module B).
 * Règles posées par la migration `181_mcp_rate_limit.sql` (écrite et testée ici, appliquée par
 * en prod seulement). Tant qu'elle n'est pas en prod, la base répond « action inconnue » (22023) :
 * l'action est alors tenue pour absente (journalisé une fois), et seul le seau local joue.
 *
 * Le seau en mémoire (`local`) passe TOUJOURS d'abord : garde-fou de boucle d'agent, gratuit, qui
 * pondère le coût (`cost`). La base compte des appels. Base muette (panne réseau) : l'appel passe et
 * `rate_limit.unavailable` est journalisé — même règle que l'app (`docs/ABUSE-LIMITS.md` § 2).
 */
import { KairoError } from "../../core/errors.js";
import type { Quota } from "../../core/quota.js";
import type { Registry } from "../../core/registry.js";
import type { Logger } from "../../observability/logger.js";
import { currentAuth } from "./gate.js";

export const RATE_SCOPES = { call: "mcp_call", write: "mcp_write" } as const;

interface HitRow {
  allowed: boolean;
  remaining: number;
  retry_after_seconds: number;
}

export function sharedRateLimitQuota(opts: { registry: Registry; local: Quota; log: Logger }): Quota {
  const missing = new Set<string>();

  function scopesFor(action: string): string[] {
    const scopes: string[] = [RATE_SCOPES.call];
    if (action.startsWith("tool:")) {
      const tool = opts.registry.tool(action.slice(5));
      if (tool && tool.annotations.readOnlyHint === false) scopes.push(RATE_SCOPES.write);
    }
    return scopes;
  }

  return {
    async take(userId, action, cost) {
      await opts.local.take(userId, action, cost);
      const auth = currentAuth.getStore();
      // Sans client du compte (appel hors requête HTTP) : seau local seulement.
      if (!auth || auth.principal.userId !== userId) return;
      for (const scope of scopesFor(action)) {
        if (missing.has(scope)) continue;
        const { data, error } = await auth.db.rpc("rate_limit_hit", { p_scope: scope });
        if (error) {
          if (error.code === "22023") {
            missing.add(scope);
            opts.log.warn("rate_limit.scope_absent", { scope });
          } else {
            opts.log.warn("rate_limit.unavailable", { scope, code: error.code ?? null });
          }
          continue;
        }
        const row = (Array.isArray(data) ? data[0] : data) as HitRow | undefined;
        if (row && row.allowed === false) {
          const seconds = Math.max(1, Number(row.retry_after_seconds) || 1);
          throw new KairoError(
            "quota_depasse",
            scope === RATE_SCOPES.write
              ? `Trop de modifications demandées à Kairo en peu de temps : réessaie dans ${seconds} s.`
              : `Trop d'appels à Kairo en peu de temps : réessaie dans ${seconds} s.`,
            { retryAfterMs: seconds * 1000, logDetail: scope },
          );
        }
      }
    },
  };
}
