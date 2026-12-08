/**
 * GET /api/health — l'app répond (sentinelle, sondes). Aucune lecture de la base : une sonde ne
 * doit coûter ni trafic Supabase ni réveil du plan gratuit. La version est le SHA déployé.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Response {
  const version = (process.env.VERCEL_GIT_COMMIT_SHA || process.env.KAIRO_RELEASE || "local").slice(0, 7);
  return Response.json(
    { ok: true, version },
    { headers: { "cache-control": "no-store" } },
  );
}

export const HEAD = GET;
