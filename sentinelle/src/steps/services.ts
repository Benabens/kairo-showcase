/**
 * Étapes « services » et « crons » (docs/OBSERVABILITY.md) : sans navigateur, à chaque passage.
 * Deux étapes, donc deux séries d'échecs : un cron en retard qui dure ne masque pas une panne
 * nouvelle de l'app ou du MCP (l'e-mail part au 2e échec de suite D'UNE étape).
 *
 * 1. `services` : `/api/health` de l'app et `/healthz` du MCP répondent 200 (aucune lecture de base).
 * 2. `crons`, si `RAILWAY_API_TOKEN` est posé (jeton de projet, environnement production) :
 *    - chaque cron attendu a un horaire (kairo-models-watch l'avait perdu, 09/11 → 05/12) ;
 *    - chaque cron a tourné à son dernier créneau (marge `CRON_GRACE_MS`) ;
 *    - aucun service continu n'est resté sur un déploiement planté ou raté.
 *    Les plantages eux-mêmes arrivent déjà par le webhook Railway → Sentry ; ici on voit ce que
 *    le webhook ne peut pas voir : ce qui ne s'est PAS produit.
 *
 * Sans jeton : `crons` est « non vérifiée » (warn).
 */

import type { RunContext } from "../context.js";
import { previousRun } from "../cron.js";
import type { StepResult } from "../types.js";

const RAILWAY_API = "https://backboard.railway.com/graphql/v2";
/** Un cron peut démarrer en retard (file Railway, passage précédent encore en cours). */
export const CRON_GRACE_MS = 90 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;

export interface RailwayService {
  name: string;
  cronSchedule: string | null;
  latestStatus: string | null;
  lastRunAt: Date | null;
}

type Fetch = typeof fetch;

async function probe(fetchFn: Fetch, url: string): Promise<string | null> {
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "manual" });
    return res.status === 200 ? null : `${new URL(url).host}${new URL(url).pathname} répond ${res.status}`;
  } catch (err) {
    return `${new URL(url).host}${new URL(url).pathname} injoignable (${err instanceof Error ? err.name : "erreur"})`;
  }
}

/** Ce qui ne va pas dans l'état Railway (fonction pure, testée dans logic.test.mts). */
export function railwayProblems(services: RailwayService[], expectedCrons: string[], now: Date): string[] {
  const problems: string[] = [];
  const byName = new Map(services.map((s) => [s.name, s]));
  for (const name of expectedCrons) {
    const s = byName.get(name);
    if (!s) problems.push(`${name} absent du projet Railway`);
    else if (!s.cronSchedule) problems.push(`${name} n'a plus d'horaire cron (il ne tourne plus)`);
  }
  for (const s of services) {
    if (s.cronSchedule) {
      const due = previousRun(s.cronSchedule, new Date(now.getTime() - CRON_GRACE_MS));
      if (due && (!s.lastRunAt || s.lastRunAt.getTime() < due.getTime() - 5 * 60_000)) {
        const last = s.lastRunAt ? s.lastRunAt.toISOString().slice(0, 16).replace("T", " ") : "jamais";
        problems.push(
          `${s.name} n'a pas tourné au créneau du ${due.toISOString().slice(0, 16).replace("T", " ")} UTC (dernier passage : ${last})`,
        );
      }
    } else if (s.latestStatus === "CRASHED" || s.latestStatus === "FAILED") {
      problems.push(`${s.name} : dernier déploiement ${s.latestStatus === "CRASHED" ? "planté" : "raté"}`);
    }
  }
  return problems;
}

async function gql<T>(fetchFn: Fetch, token: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetchFn(RAILWAY_API, {
    method: "POST",
    headers: { "content-type": "application/json", "project-access-token": token },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as { data?: T; errors?: Array<{ message?: string }> } | null;
  if (!res.ok || !body?.data) {
    throw new Error(`API Railway : ${res.status} ${body?.errors?.[0]?.message?.slice(0, 80) ?? ""}`.trim());
  }
  return body.data;
}

const SERVICES_QUERY = `query($projectId: String!) {
  project(id: $projectId) { services { edges { node { id name
    serviceInstances { edges { node { environmentId cronSchedule latestDeployment { status } } } }
  } } } }
}`;
const EXECUTIONS_QUERY = `query($input: DeploymentInstanceExecutionListInput!) {
  deploymentInstanceExecutions(first: 1, input: $input) { edges { node { createdAt } } }
}`;

type ServicesData = {
  project: {
    services: {
      edges: Array<{
        node: {
          id: string;
          name: string;
          serviceInstances: {
            edges: Array<{
              node: { environmentId: string; cronSchedule: string | null; latestDeployment: { status: string } | null };
            }>;
          };
        };
      }>;
    };
  };
};
type ExecutionsData = { deploymentInstanceExecutions: { edges: Array<{ node: { createdAt: string } }> } };

export async function readRailway(
  fetchFn: Fetch,
  railway: { token: string; projectId: string; environmentId: string },
): Promise<RailwayService[]> {
  const data = await gql<ServicesData>(fetchFn, railway.token, SERVICES_QUERY, { projectId: railway.projectId });
  const out: RailwayService[] = [];
  for (const { node } of data.project.services.edges) {
    const inst = node.serviceInstances.edges.find((e) => e.node.environmentId === railway.environmentId)?.node;
    if (!inst) continue;
    let lastRunAt: Date | null = null;
    if (inst.cronSchedule) {
      const ex = await gql<ExecutionsData>(fetchFn, railway.token, EXECUTIONS_QUERY, {
        input: { serviceId: node.id, environmentId: railway.environmentId },
      });
      const at = ex.deploymentInstanceExecutions.edges[0]?.node.createdAt;
      lastRunAt = at ? new Date(at) : null;
    }
    out.push({
      name: node.name,
      cronSchedule: inst.cronSchedule,
      latestStatus: inst.latestDeployment?.status ?? null,
      lastRunAt,
    });
  }
  return out;
}

export async function services(run: RunContext, fetchFn: Fetch = fetch): Promise<StepResult> {
  const { cfg } = run;
  const t0 = Date.now();
  const problems = (await Promise.all([probe(fetchFn, `${cfg.appUrl}/api/health`), probe(fetchFn, `${cfg.mcpUrl}/healthz`)])).filter(
    (p): p is string => p !== null,
  );
  const ms = Date.now() - t0;
  if (problems.length) return { id: "services", status: "fail", ms, detail: problems.join(" ; ") };
  return { id: "services", status: "ok", ms, detail: "app et MCP répondent." };
}

export async function crons(run: RunContext, fetchFn: Fetch = fetch): Promise<StepResult> {
  const { cfg } = run;
  const t0 = Date.now();
  if (!cfg.railway) {
    return { id: "crons", status: "warn", ms: 0, detail: "crons Railway non vérifiés (RAILWAY_API_TOKEN absent)." };
  }
  try {
    const list = await readRailway(fetchFn, cfg.railway);
    const problems = railwayProblems(list, cfg.expectedCrons, new Date());
    const ms = Date.now() - t0;
    if (problems.length) return { id: "crons", status: "fail", ms, detail: problems.join(" ; ") };
    const n = list.filter((s) => s.cronSchedule).length;
    return { id: "crons", status: "ok", ms, detail: `${list.length} services, ${n} crons à l'heure.` };
  } catch (err) {
    // API Railway muette ou jeton refusé : à regarder, pas une panne de Kairo.
    return {
      id: "crons",
      status: "warn",
      ms: Date.now() - t0,
      detail: `Railway non lu (${err instanceof Error ? err.message : "erreur"}).`,
    };
  }
}
