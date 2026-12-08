/**
 * POST /api/account/export → le manifeste de l'export du compte (RGPD : droits d'accès et de
 * portabilité) : chaque section et son nombre de lignes, ce qui ne sort pas et pourquoi, et un lien
 * signé pour chaque fichier déposé. Ouvert à tout compte connecté, abonné ou non (lib/paywall.ts :
 * `/api/account` reste ouvert) : c'est la base qui lit, pour ce seul compte (`kairo_account_export`,
 * migration 223), trois fois par jour au plus. Les lignes, elles, se lisent ensuite par pages en
 * direct de Supabase (`lib/account-export.ts`) : un export entier dépasse vite les 4,5 Mo d'une
 * réponse de Vercel. Rien du contenu n'est journalisé. POST, pas GET : une page d'un autre site ne
 * peut pas, par un simple lien, consommer les exports du jour d'un compte connecté.
 */
import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CONTACT_EMAIL } from "@/lib/legal";
import { errorSummary, logEvent } from "@/lib/log";
import { createServerSupabase } from "@/lib/supabase-server";

export const dynamic = "force-dynamic";

const pgCode = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? "");

/** Durée des liens des fichiers dans l'export : de quoi les télécharger, pas de les partager. */
const FILE_LINK_SECONDS = 3600;

type StoredFile = { bucket: string; name: string; created_at?: string };

/**
 * Les fichiers déposés par le compte (CV, captures, CV adaptés, images…), listés par la base dans
 * tous les buckets : un lien signé chacun, sous sa propre session (le stockage les lui ouvre, abonné
 * ou non). Un fichier que le stockage refuse de signer reste listé, sans lien ; l'export part quand même.
 */
async function signedFiles(sb: SupabaseClient, files: StoredFile[]): Promise<(StoredFile & { url: string | null })[]> {
  const byBucket = new Map<string, StoredFile[]>();
  for (const f of files) byBucket.set(f.bucket, [...(byBucket.get(f.bucket) ?? []), f]);
  const urls = new Map<string, string>();
  for (const [bucket, list] of byBucket) {
    const { data } = await sb.storage.from(bucket).createSignedUrls(list.map((f) => f.name), FILE_LINK_SECONDS);
    for (const s of data ?? []) if (s.path && s.signedUrl) urls.set(`${bucket}/${s.path}`, s.signedUrl);
  }
  return files.map((f) => ({ ...f, url: urls.get(`${f.bucket}/${f.name}`) ?? null }));
}

export async function POST(): Promise<Response> {
  const sb = await createServerSupabase();
  const { data: auth, error: authError } = await sb.auth.getClaims();
  const userId = (auth?.claims as { sub?: unknown } | undefined)?.sub;
  if (authError || typeof userId !== "string") return NextResponse.json({ error: "Connecte-toi pour exporter tes données." }, { status: 401 });

  const { data, error } = await sb.rpc("kairo_account_export");
  if (error) {
    const code = pgCode(error);
    if (code === "54000") return NextResponse.json({ error: "Trois exports par jour au plus\u00a0: réessaie demain." }, { status: 429 });
    if (code === "PGRST202" || code === "42883") {
      return NextResponse.json({ error: `L'export n'est pas encore disponible\u00a0: écris à ${CONTACT_EMAIL} pour recevoir tes données.` }, { status: 503 });
    }
    logEvent("error", "account_export_failed", { userId, error: errorSummary(error) });
    return NextResponse.json({ error: "L'export n'a pas abouti. Réessaie dans un moment." }, { status: 500 });
  }
  logEvent("info", "account_export", { userId });
  const manifest = data as { files?: StoredFile[] } & Record<string, unknown>;
  const stored = Array.isArray(manifest.files) ? manifest.files : [];
  const files = await signedFiles(sb, stored).catch(() => stored.map((f) => ({ ...f, url: null })));
  return NextResponse.json(
    { ...manifest, files, files_note: `Liens valables ${FILE_LINK_SECONDS / 60} minutes.` },
    { headers: { "cache-control": "no-store" } },
  );
}
