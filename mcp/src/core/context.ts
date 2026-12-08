/**
 * `Ctx` : tout ce qu'une capacité reçoit, et rien d'autre. Une capacité n'importe jamais un
 * transport, le SDK MCP, `process.env` ni `Date` : elle lit `ctx`. C'est ce qui la rend testable
 * avec `testCtx()` (src/testing/context.ts) et indifférente à stdio / HTTP / ère du protocole.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Principal } from "../auth/principal.js";
import type { Logger } from "../observability/logger.js";
import type { Span, Tracer } from "../observability/tracing.js";
import type { Clock } from "./clock.js";
import type { InputBroker } from "./interaction.js";
import type { ClientView } from "./protocol.js";

export interface RequestInfo {
  id: string | number;
  method: string;
  client: ClientView;
  /** `_meta` brut de la requête (clés normatives déjà lues par le moteur). */
  meta: Readonly<Record<string, unknown>>;
}

export interface Ctx {
  /** Le compte au nom duquel on agit. */
  readonly user: Principal;
  /** Client Supabase du compte (RLS). Jamais service_role. */
  readonly db: SupabaseClient;
  /** Journal déjà marqué (trace_id, méthode, capacité, compte haché). Jamais de contenu. */
  readonly log: Logger;
  /** Traceur, et le span de la requête en cours (parent des sous-spans). */
  readonly trace: Tracer;
  readonly span: Span;
  readonly clock: Clock;
  /** Annulé si le client annule (`notifications/cancelled`) ou coupe la connexion. */
  readonly signal: AbortSignal;
  readonly request: RequestInfo;
  /** Élicitation, quelle que soit l'ère (core/interaction.ts). */
  readonly input: InputBroker;
  /** Prélève un coût de quota supplémentaire (le coût de base est déjà prélevé par le moteur). */
  charge(action: string, cost: number): Promise<void>;
  /** `notifications/progress` si le client a fourni un `progressToken` ; sinon ne fait rien. */
  progress(progress: number, total?: number, message?: string): Promise<void>;
  /**
   * Jette `indisponible` si l'interrupteur « mcp_write » est coupé (migration 236). À appeler avant
   * toute écriture lancée HORS de `tools/call` (confirmation d'une tâche) : `tools/call` le fait déjà.
   */
  writesOn?(): Promise<void>;
}
