/**
 * Test DIFFÉRENTIEL : la RPC SQL `inbox_view` / `inbox_counts` (migrations 025 puis
 * 032) rend exactement ce que rend la référence TypeScript (`buildInboxView`), sur les
 * mêmes lignes — pour une grille de réglages et un tirage aléatoire à graine.
 *
 * Depuis la 032 la note est celle DU COMPTE (`opportunity_user`) : la RPC est appelée
 * sous le rôle `authenticated` avec les claims de deux comptes qui notent le même
 * catalogue différemment et ne suivent pas les mêmes offres. Chacun doit obtenir SA vue.
 *
 * Base de RÉPÉTITION uniquement (jamais la prod) :
 *   cd scraper && ./tests/pg/embedded.sh up
 *   cd app && KAIRO_TEST_DB_URL=postgresql://postgres@127.0.0.1:54329/postgres npm test
 * Sans KAIRO_TEST_DB_URL le test est sauté. Table `opportunity` vide → le jeu
 * synthétique y est semé (et retiré à la fin) ; sinon les lignes présentes servent
 * (une copie de vraies données, par exemple) et seul le propriétaire est comparé.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it, before, after } from "node:test";
import { fixtureRows, FIXTURE_LAST_VISIT, FIXTURE_TODAY, rng } from "./inbox-fixture.mts";

const { toOpportunity } = await import("../data");
const { buildInboxView, RELEVANT_TIER_IDS, sourceKey } = await import("../inbox-view");
const { DEFAULT_COLLAPSED } = await import("../inbox");
const { countByTier } = await import("../inbox");
type Query = import("../inbox-view").InboxQuery;
type Win = import("../inbox-view").InboxWindow;
type Row = import("../data").OpportunityRow;
type Opportunity = import("../types").Opportunity;

const URL = process.env.KAIRO_TEST_DB_URL;
const DB_SPACE = { stages: "internship", jobs: "job", programmes: "program" } as const;
const COLUMNS =
  "id,space,kind,title,company,location,remote,url,salary_min,salary_max,currency,source,posted_at,deadline,starts_at,ends_at,score,score_reason,scraped_at";

/** Le propriétaire (semé par le stub, comme en prod) et un second compte créé pour le test. */
const OWNER = "00000000-0000-4000-8000-000000000001";
const OTHER = "0b0b0b0b-0000-4000-8000-00000000000b";

/**
 * `as` = le compte qui fait la requête : rôle `authenticated` + claims d'un jeton, comme
 * les pose PostgREST. Sans lui, superutilisateur de la base de répétition (semis).
 */
function psql(sql: string, as?: string): string {
  const session = as
    ? `set request.jwt.claims to '${JSON.stringify({ sub: as, role: "authenticated" })}'; set role authenticated;\n`
    : "";
  // Le SQL passe par l'entrée standard : en argument, le jeu d'essai dépasse la
  // taille maximale d'un argument sous Linux (E2BIG en CI).
  return execFileSync("psql", [URL!, "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: session + sql,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    // Comme en production (base et PostgREST en UTC) : les horodatages sortent en
    // « +00:00 », le format que l'app compare et trie comme des chaînes.
    env: { ...process.env, PGTZ: "UTC" },
  }).trim();
}
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const arr = (list: string[] | null, type: string) => (list === null ? "null" : `array[${list.map(lit).join(",")}]::${type}[]`);

function sqlView(q: Query, win: Win, as: string) {
  const out = JSON.parse(
    psql(`select public.inbox_view(
      p_space => ${lit(DB_SPACE[q.space])}, p_today => ${lit(q.today)}::date, p_last_visit => ${lit(q.lastVisitAt)}::timestamptz,
      p_sort => ${lit(q.sort)}, p_group => ${lit(q.group)}, p_tiers => ${arr(q.tiers, "text")},
      p_kinds => ${arr(q.kinds, "text")}, p_sources => ${arr(q.sources, "text")}, p_due => ${lit(q.due)},
      p_only_new => ${q.onlyNew}, p_only_ids => ${arr(q.onlyIds, "uuid")}, p_collapsed => ${arr(q.collapsed, "text")},
      p_offset => ${win.offset}, p_limit => ${win.limit})`, as),
  );
  // 199 : `standing` (la file à candidater) se prouve à part (apply-standing-sql.test.mts) ; ici,
  // elle couvre exactement les lignes de la fenêtre, et rien d'autre.
  const { standing, ...rest } = out as { standing?: Record<string, unknown>; rows: Row[] };
  if (standing !== undefined) {
    assert.deepEqual(Object.keys(standing).sort(), (out.rows as Row[]).map((r) => r.id).sort(), "standing = lignes de la fenêtre");
  }
  return { ...rest, rows: (out.rows as Row[]).map(toOpportunity) };
}

/** 218 : la page profonde rend les mêmes lignes que la vue complète, sans ses métadonnées. */
function sqlPage(q: Query, win: Win, as: string): Opportunity[] {
  const out = JSON.parse(psql(`select public.inbox_page(
    p_space => ${lit(DB_SPACE[q.space])}, p_today => ${lit(q.today)}::date, p_last_visit => ${lit(q.lastVisitAt)}::timestamptz,
    p_sort => ${lit(q.sort)}, p_group => ${lit(q.group)}, p_tiers => ${arr(q.tiers, "text")},
    p_kinds => ${arr(q.kinds, "text")}, p_sources => ${arr(q.sources, "text")}, p_due => ${lit(q.due)},
    p_only_new => ${q.onlyNew}, p_only_ids => ${arr(q.onlyIds, "uuid")}, p_collapsed => ${arr(q.collapsed, "text")},
    p_offset => ${win.offset}, p_limit => ${win.limit})`, as)) as { rows: Row[]; standing?: Record<string, unknown> };
  assert.deepEqual(Object.keys(out.standing ?? {}).sort(), out.rows.map((row) => row.id).sort(), "standing = lignes de la page");
  return out.rows.map(toOpportunity);
}

/** Compare en disant OÙ ça diverge (une égalité profonde sur 120 lignes est illisible). */
function assertSameView(actual: ReturnType<typeof sqlView>, expected: ReturnType<typeof buildInboxView>, label: string) {
  const { rows: aRows, groups: aGroups, ...aRest } = actual;
  const { rows: eRows, groups: eGroups, ...eRest } = expected;
  assert.deepEqual(aRest, eRest, `${label} — compteurs`);
  assert.deepEqual(aGroups, eGroups, `${label} — groupes`);
  assert.deepEqual(aRows.map((o: Opportunity) => o.id), eRows.map((o) => o.id), `${label} — ordre des lignes`);
  assert.deepEqual(aRows, eRows, `${label} — contenu des lignes`);
}

describe("inbox_view (SQL) = buildInboxView (TypeScript)", { skip: URL ? false : "KAIRO_TEST_DB_URL absent" }, () => {
  let seeded = false;
  let accounts = [OWNER];
  const boxes = new Map<string, Map<string, Opportunity[]>>();
  const CATALOGUE = COLUMNS.split(",").filter((c) => c !== "score" && c !== "score_reason");

  before(() => {
    if (psql("select count(*) from public.opportunity") === "0") {
      const rows = fixtureRows();
      const doc = JSON.stringify(rows).replace(/'/g, "''");
      const recordset = `jsonb_to_recordset('${doc}'::jsonb) as r(id uuid, space text, kind text, title text, company text, location text,
              remote boolean, url text, salary_min int, salary_max int, currency text, source text, posted_at date, deadline date,
              starts_at date, ends_at date, score int, score_reason text, scraped_at timestamptz)`;
      psql(`update public.kairo_config set signup_open = true;
            insert into auth.users (id, email) values ('${OTHER}', 'other@example.com') on conflict (id) do nothing;
            update public.kairo_config set signup_open = false;
            insert into public.opportunity (${CATALOGUE.join(", ")}, dedupe_hash)
            select ${CATALOGUE.map((c) => `r.${c}`).join(", ")}, r.id::text from ${recordset};
            -- Le propriétaire : les notes du jeu d'essai, telles quelles.
            insert into public.opportunity_user (user_id, opportunity_id, score, score_reason)
            select '${OWNER}', r.id, r.score, r.score_reason from ${recordset}
            where r.score is not null or r.score_reason is not null;
            -- Le second compte : le MÊME catalogue, noté autrement (une offre sur cinq pas
            -- encore lue, une note sur sept provisoire) — rien de commun avec le premier.
            insert into public.opportunity_user (user_id, opportunity_id, score, score_reason)
            select '${OTHER}', n.id, (n.rn * 37 + 11) % 101,
                   case when n.rn % 7 = 0 then '[heuristique] autre compte' when n.rn % 3 = 0 then 'raison de l''autre compte' end
            from (select r.id, row_number() over (order by r.id) as rn from ${recordset}) n
            where n.rn % 5 <> 0;
            -- Quelques candidatures par compte, pas sur les mêmes offres : elles sortent de SA boîte.
            insert into public.application (user_id, opportunity_id, status)
            select '${OWNER}', id, case when row_number() over (order by id) % 2 = 0 then 'saved' else 'ignored' end
            from public.opportunity order by id limit 25;
            insert into public.application (user_id, opportunity_id, status)
            select '${OTHER}', id, 'saved' from public.opportunity order by id offset 15 limit 30;
            -- Une offre sur onze retirée par l'employeur (125) : elle sort de la boîte de TOUS.
            update public.opportunity o set expired_at = now(), expired_reason = 'http_gone'
            from (select id, row_number() over (order by id) as rn from public.opportunity) n
            where o.id = n.id and n.rn % 11 = 0;`);
      seeded = true;
      accounts = [OWNER, OTHER];
      // Des offres retirées tombent bien dans les boîtes (sinon la preuve ne prouverait rien).
      const expiredInBox = psql(`select count(*) from public.my_opportunity o where o.expired_at is not null
        and not exists (select 1 from public.application a where a.opportunity_id = o.id)`, OWNER);
      assert.ok(Number(expiredInBox) > 30, `offres retirées dans la boîte : ${expiredInBox}`);
      // Le jeu d'essai est bien celui qu'on croit : le propriétaire lit SES notes d'origine.
      const mine = JSON.parse(psql("select coalesce(json_object_agg(id, score), '{}') from public.my_opportunity where score is not null", OWNER));
      assert.deepEqual(mine, Object.fromEntries(rows.filter((r) => r.score !== null).map((r) => [r.id, r.score])), "notes du propriétaire");
    }
    for (const account of accounts) {
      const bySpace = new Map<string, Opportunity[]>();
      for (const space of Object.values(DB_SPACE)) {
        // La boîte de référence : ce que CE compte lit (vue my_opportunity), hors SES candidatures
        // et hors annonces retirées (125).
        const json = psql(`select coalesce(json_agg(t), '[]') from (
          select ${COLUMNS} from public.my_opportunity o
          where o.space = ${lit(space)} and o.expired_at is null
            and not exists (select 1 from public.application a where a.opportunity_id = o.id)) t`, account);
        bySpace.set(space, (JSON.parse(json) as Row[]).map(toOpportunity));
      }
      boxes.set(account, bySpace);
    }
  });

  after(() => {
    if (seeded) psql(`truncate public.opportunity cascade; delete from auth.users where id = '${OTHER}'`);
  });

  const spaces = ["stages", "jobs", "programmes"] as const;
  const sorts = ["score", "due", "fresh"] as const;
  const groups = ["tier", "due", "age", "company", "location", "none"] as const;
  const base = (space: Query["space"]): Query => ({
    space, sort: "score", group: "tier", tiers: RELEVANT_TIER_IDS, kinds: null, sources: null, due: "all",
    onlyNew: false, onlyIds: null, collapsed: DEFAULT_COLLAPSED, today: FIXTURE_TODAY, lastVisitAt: FIXTURE_LAST_VISIT,
  });
  const check = (q: Query, win: Win, label: string, account = OWNER) => {
    const all = boxes.get(account)!.get(DB_SPACE[q.space])!;
    assertSameView(sqlView(q, win, account), buildInboxView(all, q, win), `${label} ${account === OWNER ? "propriétaire" : "second compte"} ${JSON.stringify({ ...q, onlyIds: q.onlyIds?.length ?? null })} ${JSON.stringify(win)}`);
  };

  it("grille : comptes × espaces × tris × regroupements × repli × fenêtres", () => {
    for (const account of accounts)
      for (const space of spaces)
        for (const sort of sorts)
          for (const group of groups)
            for (const collapsed of [DEFAULT_COLLAPSED, []])
              for (const win of [{ offset: 0, limit: 160 }, { offset: 160, limit: 120 }, { offset: 0, limit: 4 }])
                check({ ...base(space), sort, group, collapsed }, win, "grille", account);
  });

  it("deux comptes, un catalogue : chacun sa boîte, ses notes, ses candidatures", { skip: !URL }, () => {
    if (accounts.length < 2) return; // données réelles : un seul compte à comparer
    const [mine, theirs] = accounts.map((a) => boxes.get(a)!.get("internship")!);
    const scores = (list: Opportunity[]) => new Map(list.map((o) => [o.id, o.score]));
    const common = mine.filter((o) => scores(theirs).has(o.id));
    assert.ok(common.length > 20, "les deux boîtes partagent le catalogue");
    assert.ok(common.filter((o) => scores(theirs).get(o.id) !== o.score).length > common.length / 2, "notes différentes sur les mêmes offres");
    assert.ok(mine.some((o) => !scores(theirs).has(o.id)) && theirs.some((o) => !scores(mine).has(o.id)), "candidatures différentes : boîtes différentes");
  });

  it("218 : pages profondes identiques à la référence, tous tris et regroupements", () => {
    for (const account of accounts)
      for (const sort of sorts)
        for (const group of groups) {
          const q = { ...base("stages"), sort, group };
          const win = { offset: 40, limit: 60 };
          assert.deepEqual(sqlPage(q, win, account), buildInboxView(boxes.get(account)!.get("internship")!, q, win).rows,
            `page ${sort}/${group} ${account}`);
        }
  });

  it("tirage aléatoire : paliers, type, source, échéance, nouveaux, contacts, groupes repliés, jour de référence", () => {
    const r = rng(7);
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(r() * list.length)];
    const tierSets = [RELEVANT_TIER_IDS, ["top"], ["good", "fair"], ["top", "great", "good", "fair", "weak", "dropped", "unscored"], ["dropped"], ["unscored", "weak"]] as Query["tiers"][];
    for (let i = 0; i < 260; i++) {
      const space = pick(spaces);
      const account = pick(accounts);
      const all = boxes.get(account)!.get(DB_SPACE[space])!;
      const group = pick(groups);
      const sort = pick(sorts);
      const today = pick([FIXTURE_TODAY, FIXTURE_TODAY, "2026-09-20", "2026-10-12"]);
      const lastVisitAt = pick([FIXTURE_LAST_VISIT, "2026-09-24T00:00:00.000Z", "2026-09-01T00:00:00.000Z", "2026-10-02T00:00:00.000Z"]);
      const q: Query = { ...base(space), sort, group, today, lastVisitAt, tiers: pick(tierSets), due: pick(["all", "all", "known", "7d", "30d", "none"] as const), onlyNew: r() < 0.25 };
      if (all.length && r() < 0.3) q.kinds = [pick(all).kind];
      if (all.length && r() < 0.3) q.sources = Array.from(new Set([sourceKey(pick(all).source), sourceKey(pick(all).source)]));
      if (all.length && r() < 0.2) q.onlyIds = Array.from({ length: 40 }, () => pick(all).id);
      // Groupes repliés : les défauts, aucun, ou des groupes réellement présents (entreprise, lieu…).
      const present = buildInboxView(all, { ...q, collapsed: [] }, { offset: 0, limit: 100000 }).groups.map((g) => g.key);
      q.collapsed = pick([DEFAULT_COLLAPSED, [], present.filter(() => r() < 0.3), present.slice(0, 2)]);
      check(q, pick([{ offset: 0, limit: 160 }, { offset: 0, limit: 1 }, { offset: 40, limit: 60 }, { offset: 0, limit: 100000 }, { offset: 5000, limit: 50 }]), `tirage ${i}`, account);
    }
  });

  it("inbox_counts : effectifs par espace et par palier, nouveaux pertinents", () => {
    for (const account of accounts)
      for (const lastVisitAt of [FIXTURE_LAST_VISIT, "2026-09-01T00:00:00.000Z"]) {
        const counts = JSON.parse(psql(`select public.inbox_counts(${lit(lastVisitAt)}::timestamptz)`, account));
        for (const space of Object.values(DB_SPACE)) {
          const all = boxes.get(account)!.get(space)!;
          if (all.length === 0) continue;
          const expected = { ...countByTier(all), fresh: all.filter((o) => o.score !== null && o.score > 0 && o.scrapedAt > lastVisitAt).length };
          assert.deepEqual(counts[space], expected, `inbox_counts ${space} ${lastVisitAt} ${account}`);
        }
      }
  });
});
