/**
 * Outil `inbox` (file à candidater, migration 199) : la base calcule (`inbox_queue`), l'outil
 * rend, pagine par curseur, et dit les mots de l'app. Ici `inbox_queue` est SIMULÉE sur les
 * fixtures (même boîte et même ordre que la fonction SQL : offres vivantes, notées, sans
 * candidature du compte ; note ↓, provisoire, collecte ↓, id) — la fonction SQL elle-même est
 * prouvée contre la référence de l'app (`app/src/lib/__tests__/apply-standing-sql.test.mts`).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decodeCursor, encodeCursor } from "../../kairo/file.js";
import { testCtx } from "../../testing/context.js";
import { createFakeClient, type FakeDb } from "../../testing/fake-supabase.js";
import { buildFixtures, IDS } from "../../testing/fixtures.js";
import tool from "./inbox.js";
import best from "./meilleures-offres.js";

const TODAY = "2026-01-10";
const MCP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const APP_LIB = path.resolve(MCP, "..", "app", "src", "lib");
const OUT = path.join(MCP, "src", "kairo", "generated", "apply-standing.ts");

type Row = Record<string, unknown> & { id: string; score: number | null; scraped_at: string; score_reason: string | null };

/** Ce que rend `inbox_standing` pour l'offre Google (déjà candidaté, limite atteinte, Workday). */
const STANDING: Record<string, unknown> = {
  [IDS.googleStage]: {
    appliedCompany: { count: 1, lastOn: "2025-10-14", lastStep: "oa", lastTitle: "SWE Intern" },
    flag: {
      kind: "limit",
      count: 1,
      max: 1,
      until: null,
      months: null,
      quote: "We do not allow multiple applications.",
      url: "https://boards.greenhouse.io/google/jobs/1",
      source: "posting",
    },
    apply: { url: "https://google.wd5.myworkdayjobs.com/x/job/1", via: "catalogue", platform: "workday", accountRequired: true },
  },
};

/** `inbox_queue`, simulée : la boîte, l'ordre et le curseur de la fonction SQL. */
function queue(args: Record<string, unknown>, db: FakeDb) {
  const tracked = new Set((db.application ?? []).map((a) => String(a.opportunity_id)));
  const prov = (r: Row) => (r.score_reason ?? "").startsWith("[heuristique]");
  const box = ((db.my_opportunity ?? []) as Row[])
    .filter((r) => r.expired_at == null && r.score !== null && r.score >= Number(args.p_score_min ?? 1) && !tracked.has(r.id))
    .filter((r) => !args.p_kind || r.kind === args.p_kind)
    .sort(
      (a, b) =>
        b.score! - a.score! || Number(prov(a)) - Number(prov(b)) || b.scraped_at.localeCompare(a.scraped_at) || a.id.localeCompare(b.id),
    );
  let start = 0;
  if (typeof args.p_cursor === "string") {
    const id = args.p_cursor.split("|")[3];
    start = box.findIndex((r) => r.id === id) + 1;
  }
  const limit = Number(args.p_limit ?? 20);
  const page = box.slice(start, start + limit);
  const more = box.length > start + limit;
  const last = page[page.length - 1];
  return {
    rows: page.map((r) => ({
      ...r,
      standing: STANDING[r.id] ?? {
        appliedCompany: null,
        flag: null,
        apply: { url: r.url, via: "direct", platform: null, accountRequired: false },
      },
    })),
    next_cursor: more && last ? `${last.score}|${prov(last)}|${last.scraped_at}|${last.id}` : null,
  };
}

const client = (withQueue = true) =>
  createFakeClient(buildFixtures(TODAY), withQueue ? { rpc: { inbox_queue: queue } } : {}) as unknown as SupabaseClient;
const run = (db: SupabaseClient, args: Parameters<typeof tool.run>[1]) => tool.run(testCtx({ db }), args);

describe("outil inbox", () => {
  it("exclut les ignorées", async () => {
    const normal = await run(client(), { score_min: 0, limite: 100 });
    assert.ok(!normal.offres.some((o) => o.id === IDS.dropped));
  });

  it("rend la file triée par note, sans les offres déjà candidatées, et pagine par curseur sans trou ni doublon", async () => {
    const db = client();
    const all = await run(db, { limite: 100 });
    assert.ok(all.disponible);
    assert.equal(all.curseur_suivant, null);
    assert.ok(!all.offres.some((o) => o.id === IDS.acmeJob), "l'offre où le compte a candidaté sort de la file");
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const out = await run(db, { limite: 3, curseur: cursor });
      ids.push(...out.offres.map((o) => o.id));
      if (!out.curseur_suivant) break;
      cursor = out.curseur_suivant;
    }
    assert.deepEqual(
      ids,
      all.offres.map((o) => o.id),
    );
    assert.equal(new Set(ids).size, ids.length);
  });

  it("chaque offre dit l'adresse directe, la plateforme, le compte requis, la marque et le drapeau avec sa phrase", async () => {
    const out = await run(client(), { limite: 100 });
    const google = out.offres.find((o) => o.id === IDS.googleStage)!;
    assert.equal(google.apply_url, "https://google.wd5.myworkdayjobs.com/x/job/1");
    assert.equal(google.ats, "workday");
    assert.equal(google.compte_requis, true);
    assert.deepEqual(google.deja_candidate_entreprise, {
      nb: 1,
      date: "2025-10-14",
      statut: "test en attente",
      dernier_poste: "SWE Intern",
    });
    assert.deepEqual(google.drapeau, {
      type: "limite_atteinte",
      texte: "Limite atteinte 1/1",
      phrase_source: "We do not allow multiple applications.",
      source_url: "https://boards.greenhouse.io/google/jobs/1",
      jusqu_au: null,
    });
    const text = tool.render(out);
    const line = text.split("\n").find((l) => l.includes(IDS.googleStage)) ?? "";
    assert.match(line, /déjà candidaté chez Google \(1, 2025-10-14, test en attente\)/);
    assert.match(line, /Limite atteinte 1\/1 — « We do not allow multiple applications\. »/);
    assert.ok(line.endsWith(` · id ${IDS.googleStage}`), line);
    // Sans règle : aucun drapeau, l'offre est candidatable.
    assert.ok(out.offres.filter((o) => o.id !== IDS.googleStage).every((o) => o.drapeau === null));
  });

  it("refuse un curseur trafiqué et un type inconnu ; une base sans la 199 le dit", async () => {
    await assert.rejects(run(client(), { curseur: encodeCursor("x|y|z|w")! }), /Curseur illisible/);
    await assert.rejects(run(client(), { type: "licorne" }), /Type d'offre inconnu/);
    const out = await run(client(false), {});
    assert.equal(out.disponible, false);
    assert.match(tool.render(out), /pas encore disponible/);
  });

  it("le curseur est opaque et se relit tel quel", () => {
    const raw = "92|false|2026-01-05T08:00:00Z|11111111-1111-4111-8111-111111111111";
    assert.equal(decodeCursor(encodeCursor(raw)!), raw);
  });

  it("meilleures_offres lit la même file (et l'ancienne lecture sans la 199)", async () => {
    const viaQueue = await best.run(testCtx({ db: client() }), { limite: 5 });
    const viaInbox = await run(client(), { limite: 5 });
    assert.deepEqual(
      viaQueue.offres.map((o) => o.id),
      viaInbox.offres.map((o) => o.id),
    );
    assert.equal(viaQueue.offres.find((o) => o.id === IDS.googleStage)?.apply_url, "https://google.wd5.myworkdayjobs.com/x/job/1");
    const legacy = await best.run(testCtx({ db: client(false) }), { limite: 5 });
    assert.ok(legacy.offres.length > 0);
  });
});

const absent = !existsSync(path.join(APP_LIB, "apply-standing.ts")) && "source de l'app absente";

describe("file à candidater — copie des mots de l'app", () => {
  it("la copie est à jour (sinon : npm run sync:standing)", { skip: absent }, async () => {
    const sync = (await import(pathToFileURL(path.join(MCP, "scripts", "sync-standing.mts")).href)) as {
      bundleStanding: () => Promise<string>;
    };
    const { fingerprint } = (await import(pathToFileURL(path.join(MCP, "scripts", "sync-link.mts")).href)) as {
      fingerprint: (s: string) => string;
    };
    const header = /^\/\/ Empreinte du regroupement : ([0-9a-f]{64})$/m.exec(readFileSync(OUT, "utf8"))?.[1];
    assert.equal(header, fingerprint(await sync.bundleStanding()), "generated/apply-standing.ts est périmé : npm run sync:standing");
  });

  it("dit ce que dit l'app", { skip: absent }, async () => {
    type Fn = (...a: unknown[]) => unknown;
    const app = (await import(pathToFileURL(path.join(APP_LIB, "apply-standing.ts")).href)) as Record<string, Fn>;
    const copy = (await import("../../kairo/generated/apply-standing.js")) as unknown as Record<string, Fn>;
    for (const raw of Object.values(STANDING)) {
      const parsed = app.parseApplyStanding(raw);
      assert.deepEqual(copy.parseApplyStanding(raw), parsed);
      assert.deepEqual(copy.inboxMarkOf(parsed, "Google", TODAY), app.inboxMarkOf(parsed, "Google", TODAY));
    }
  });
});
