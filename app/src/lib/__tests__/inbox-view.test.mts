/**
 * Vue de l'Inbox — fonctions pures (`lib/inbox-view.ts`), sans réseau :
 * - `buildInboxView` rend ce que l'écran d'ORIGINE calculait sur tout le catalogue
 *   (réplique de l'ancien composant, gardée ici comme étalon) ;
 * - `layoutInboxView` sur une fenêtre partielle = le rendu fenêtré d'origine ;
 * - `adjustInboxView` (tris faits depuis la lecture) = la vue recalculée sans ces lignes ;
 * - familles de sources, clé de vue, effectifs.
 * Lancer : `npm test`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fixtureRows, FIXTURE_LAST_VISIT, FIXTURE_TODAY, rng } from "./inbox-fixture.mts";

const { toOpportunity } = await import("../data");
const { compareByScore, isRelevant, KIND_TAG_LABELS, sourceLabel, tierOf, SCORE_TIERS, HIDDEN_TIERS } = await import("../constants");
const { compareBy, countByTier, DEFAULT_COLLAPSED, effectiveGroup, groupRows, matchesDue } = await import("../inbox");
const {
  adjustInboxView, BEYOND_HEADERS, buildInboxView, INBOX_BUFFER, INBOX_PAGE, inboxCountsOf, inboxQueryKey,
  layoutInboxView, nowMsOf, relevantCount, RELEVANT_TIER_IDS, sourceKey,
} = await import("../inbox-view");
type Query = import("../inbox-view").InboxQuery;
type Opportunity = import("../types").Opportunity;
type InboxSort = import("../inbox").InboxSort;
type InboxGroup = import("../inbox").InboxGroup;

const ALL: Opportunity[] = fixtureRows(900).map(toOpportunity);
const SPACES = ["stages", "jobs", "programmes"] as const;
const box = (space: string) => ALL.filter((o) => o.space === space);

function baseQuery(space: Query["space"], over: Partial<Query> = {}): Query {
  return {
    space, sort: "score", group: "tier", tiers: RELEVANT_TIER_IDS, kinds: null, sources: null, due: "all",
    onlyNew: false, onlyIds: null, collapsed: [...DEFAULT_COLLAPSED], today: FIXTURE_TODAY, lastVisitAt: FIXTURE_LAST_VISIT, ...over,
  };
}

/** L'écran d'avant le 01/10/2026 (inbox-feed.tsx), tel quel : tout le catalogue de l'espace en mémoire. */
function originalScreen(all: Opportunity[], ui: {
  sort: InboxSort; group: InboxGroup; tiers: string[]; kindFilter: string; sourceFilter: string;
  dueFilter: Query["due"]; onlyNew: boolean; collapsed: Set<string>; limit: number; lastVisitAt: string; nowMs: number;
}) {
  const isNew = (o: Opportunity) => o.scrapedAt > ui.lastVisitAt;
  const inbox = [...all].sort(compareByScore); // selectInbox
  const tierCounts = countByTier(inbox);
  const activeTiers = new Set(ui.tiers.length ? ui.tiers : RELEVANT_TIER_IDS);
  const passesOthers = (o: Opportunity) =>
    (ui.kindFilter === "Tous" || KIND_TAG_LABELS[o.kind] === ui.kindFilter) &&
    (ui.sourceFilter === "Toutes" || sourceLabel(o.source) === ui.sourceFilter) &&
    matchesDue(o, ui.dueFilter, ui.nowMs);
  const base = inbox.filter((o) => activeTiers.has(tierOf(o.score)) && passesOthers(o));
  const fresh = base.filter(isNew);
  const visible = ui.onlyNew ? fresh : base;
  const sorted = [...visible].sort(compareBy(ui.sort, ui.nowMs));
  const groups = groupRows(sorted, ui.group, ui.sort, ui.nowMs);
  const ordered = groups.flatMap((g) => (ui.collapsed.has(g.key) ? [] : g.rows));
  let belowTiers = 0, others = 0;
  for (const o of inbox) {
    const t = tierOf(o.score);
    if (t === "dropped" || t === "unscored") continue;
    if (!activeTiers.has(t)) belowTiers++;
    else if (!passesOthers(o) || (ui.onlyNew && !isNew(o))) others++;
  }
  let remaining = ui.limit, lastShownKey: string | null = null, beyondShown = 0, beyondHidden = 0;
  const rendered: { key: string; label: string; note: string; colorVar: string | null; count: number; collapsed: boolean; shown: string[]; beyond: boolean }[] = [];
  for (const g of groups) {
    const isCollapsed = ui.collapsed.has(g.key);
    const shown = isCollapsed ? [] : g.rows.slice(0, Math.max(0, remaining));
    if (!isCollapsed) { if (shown.length > 0) lastShownKey = g.key; remaining -= g.rows.length; }
    const beyond = !isCollapsed && shown.length === 0;
    if (beyond && beyondShown >= BEYOND_HEADERS) { beyondHidden++; continue; }
    if (beyond) beyondShown++;
    rendered.push({ key: g.key, label: g.label, note: g.note, colorVar: g.colorVar, count: g.rows.length, collapsed: isCollapsed, shown: shown.map((o) => o.id), beyond });
  }
  const shownCount = ordered.length > ui.limit ? ui.limit : ordered.length;
  return {
    tierCounts, relevantTotal: inbox.filter((o) => isRelevant(o.score)).length,
    newTotal: inbox.filter((o) => isRelevant(o.score) && isNew(o)).length,
    visibleCount: visible.length, newCount: fresh.length, belowTiers, others,
    rendered, lastShownKey, beyondHidden, moreCount: ordered.length - shownCount,
    kindOptions: Array.from(new Set(inbox.filter((o) => isRelevant(o.score)).map((o) => KIND_TAG_LABELS[o.kind]))),
    sourceOptions: Array.from(new Set(inbox.filter((o) => isRelevant(o.score)).map((o) => sourceLabel(o.source)))),
  };
}

/** Le même écran, par le nouveau chemin : vue (fenêtre + avance) puis mise en page. */
function newScreen(all: Opportunity[], q: Query, collapsed: Set<string>, limit: number) {
  const view = buildInboxView(all, q, { offset: 0, limit: limit + INBOX_BUFFER });
  const lay = layoutInboxView(view, q, collapsed, limit);
  return {
    tierCounts: view.tierCounts, relevantTotal: view.relevantTotal, newTotal: view.newTotal,
    visibleCount: view.visibleCount, newCount: view.newCount, belowTiers: view.belowTiers, others: view.others,
    rendered: lay.groups.map((g) => ({ ...g, shown: g.shown.map((o) => o.id) })),
    lastShownKey: lay.lastShownKey, beyondHidden: lay.beyondHidden, moreCount: lay.moreCount,
    kindOptions: Array.from(new Set(view.kinds.map((k) => KIND_TAG_LABELS[k]))),
    sourceOptions: Array.from(new Set(view.sources.map(sourceLabel))),
  };
}

describe("vue de l'Inbox = écran d'origine", () => {
  it("tris × regroupements × fenêtres, par défaut", () => {
    for (const space of SPACES)
      for (const sort of ["score", "due", "fresh"] as const)
        for (const group of ["auto", "company", "location", "none"] as const)
          for (const limit of [INBOX_PAGE, 12, 2 * INBOX_PAGE]) {
            const collapsed = new Set(DEFAULT_COLLAPSED);
            const q = baseQuery(space, { sort, group: effectiveGroup(group, sort) });
            assert.deepEqual(
              newScreen(box(space), q, collapsed, limit),
              originalScreen(box(space), { sort, group, tiers: [], kindFilter: "Tous", sourceFilter: "Toutes", dueFilter: "all", onlyNew: false, collapsed, limit, lastVisitAt: q.lastVisitAt, nowMs: nowMsOf(q) }),
              `${space} ${sort} ${group} ${limit}`,
            );
          }
  });

  it("filtres tirés au sort : paliers, type, source, échéance, nouveaux, groupes repliés", () => {
    const r = rng(11);
    const pick = <T,>(l: readonly T[]): T => l[Math.floor(r() * l.length)];
    const tierIds = [...SCORE_TIERS, ...HIDDEN_TIERS].map((t) => t.id);
    for (let i = 0; i < 400; i++) {
      const space = pick(SPACES);
      const all = box(space);
      const sort = pick(["score", "due", "fresh"] as const);
      const group = pick(["auto", "company", "location", "none"] as const);
      const tiers = pick([[], ["top"], ["good", "fair"], tierIds, ["dropped"], ["weak", "unscored"]]);
      // Écartées et non notées n'entrent dans les menus que si leur palier est coché :
      // l'écran d'origine ne les avait en mémoire qu'à ce moment-là.
      const loaded = tiers.some((t) => t === "dropped" || t === "unscored") ? all : all.filter((o) => isRelevant(o.score));
      const kindFilter = r() < 0.3 ? KIND_TAG_LABELS[pick(loaded).kind] : "Tous";
      const sourceFilter = r() < 0.3 ? sourceLabel(pick(loaded).source) : "Toutes";
      const dueFilter = pick(["all", "all", "known", "7d", "30d", "none"] as const);
      const onlyNew = r() < 0.25;
      const limit = pick([INBOX_PAGE, 7, 40]);
      const mode = effectiveGroup(group, sort);
      const keys = buildInboxView(all, baseQuery(space, { sort, group: mode, collapsed: [] }), { offset: 0, limit: 1e6 }).groups.map((g) => g.key);
      const collapsed = new Set(pick([DEFAULT_COLLAPSED, [], keys.filter(() => r() < 0.3)]));
      const active = tiers.length ? tierIds.filter((t) => tiers.includes(t)) : RELEVANT_TIER_IDS;
      const q = baseQuery(space, {
        sort, group: mode, tiers: active as Query["tiers"], due: dueFilter, onlyNew, collapsed: [...collapsed].sort(),
        kinds: kindFilter === "Tous" ? null : (Object.keys(KIND_TAG_LABELS).filter((k) => KIND_TAG_LABELS[k as keyof typeof KIND_TAG_LABELS] === kindFilter) as Query["kinds"]),
        sources: sourceFilter === "Toutes" ? null : Array.from(new Set(all.map((o) => sourceKey(o.source)))).filter((k) => sourceLabel(k) === sourceFilter),
      });
      const want = originalScreen(loaded.length === all.length ? all : all, { sort, group, tiers, kindFilter, sourceFilter, dueFilter, onlyNew, collapsed, limit, lastVisitAt: q.lastVisitAt, nowMs: nowMsOf(q) });
      const got = newScreen(all, q, collapsed, limit);
      // Menus : l'écran d'origine les tirait des lignes en mémoire (pertinentes, plus les cachées une fois chargées).
      const wantsHidden = tiers.some((t) => t === "dropped" || t === "unscored");
      const menuRows = [...all].sort(compareByScore).filter((o) => wantsHidden || isRelevant(o.score));
      want.kindOptions = Array.from(new Set(menuRows.map((o) => KIND_TAG_LABELS[o.kind])));
      want.sourceOptions = Array.from(new Set(menuRows.map((o) => sourceLabel(o.source))));
      assert.deepEqual(got, want, `tirage ${i} ${JSON.stringify({ space, sort, group, tiers, kindFilter, sourceFilter, dueFilter, onlyNew, limit })}`);
    }
  });
});

describe("tris faits depuis la lecture (adjustInboxView)", () => {
  it("retirer des lignes = recalculer la vue sans elles ; les remettre = la vue d'avant", () => {
    const r = rng(23);
    const pick = <T,>(l: readonly T[]): T => l[Math.floor(r() * l.length)];
    for (let i = 0; i < 300; i++) {
      const space = pick(SPACES);
      const all = box(space);
      const q = baseQuery(space, {
        sort: pick(["score", "due", "fresh"] as const),
        group: pick(["tier", "due", "age", "company", "location", "none"] as const),
        tiers: pick([RELEVANT_TIER_IDS, ["top", "great"], ["weak", "dropped", "unscored"]]) as Query["tiers"],
        due: pick(["all", "known", "30d"] as const), onlyNew: r() < 0.3, collapsed: pick([DEFAULT_COLLAPSED, []]),
      });
      const win = { offset: 0, limit: 1e6 }; // fenêtre entière : tous les groupes ont leur en-tête
      const full = buildInboxView(all, q, win);
      const gone = all.filter(() => r() < 0.08);
      const goneIds = new Set(gone.map((o) => o.id));
      const rest = buildInboxView(all.filter((o) => !goneIds.has(o.id)), q, win);
      const { kinds: _k, sources: _s, ...adjusted } = adjustInboxView(full, q, gone, []);
      const { kinds: _k2, sources: _s2, ...expected } = rest;
      void _k; void _s; void _k2; void _s2; // les menus ne bougent qu'à la lecture suivante
      if (q.group === "company" || q.group === "location") {
        // Entreprises et lieux se rangent par leur meilleure ligne et portent son libellé :
        // en retirer une peut déplacer ou renommer un groupe. La correction locale garde
        // l'ordre et le libellé lus (compteurs et contenu exacts) ; l'écran relit la vue
        // juste après pour retrouver l'ordre (`useInboxView`).
        const groups = (l: { key: string; count: number }[]) => l.map((g) => `${g.key}=${g.count}`).sort();
        const rows = (l: Opportunity[]) => l.map((o) => o.id).sort();
        assert.deepEqual(
          { ...adjusted, groups: groups(adjusted.groups), rows: rows(adjusted.rows) },
          { ...expected, groups: groups(expected.groups), rows: rows(expected.rows) },
          `retrait ${i} (${q.group})`,
        );
      } else {
        assert.deepEqual(adjusted, expected, `retrait ${i}`);
      }
      // Annulation : les compteurs reviennent (les lignes, elles, attendent la relecture).
      const back = adjustInboxView(rest, q, [], gone);
      for (const k of ["tierCounts", "relevantTotal", "newTotal", "visibleCount", "newCount", "belowTiers", "others", "orderedTotal"] as const)
        assert.deepEqual(back[k], full[k], `retour ${i} ${k}`);
    }
  });

  it("une ligne d'un autre espace ne touche à rien", () => {
    const q = baseQuery("stages");
    const view = buildInboxView(box("stages"), q, { offset: 0, limit: 160 });
    assert.equal(adjustInboxView(view, q, box("jobs").slice(0, 5), box("programmes").slice(0, 5)).relevantTotal, view.relevantTotal);
    assert.equal(adjustInboxView(view, q, [], []), view, "rien à corriger : même objet (aucun rendu pour rien)");
  });
});

describe("fenêtre de rendu (layoutInboxView)", () => {
  it("replier à l'écran cache les lignes tout de suite et recompte « restants »", () => {
    const q = baseQuery("stages", { collapsed: [] });
    const all = box("stages");
    const view = buildInboxView(all, q, { offset: 0, limit: 1e6 });
    const open = layoutInboxView(view, q, new Set(), 20);
    const firstKey = open.groups[0].key;
    const folded = layoutInboxView(view, q, new Set([firstKey]), 20);
    assert.equal(folded.groups[0].collapsed, true);
    assert.equal(folded.groups[0].shown.length, 0);
    assert.equal(folded.ordered.some((o) => open.groups[0].shown.includes(o)), false);
    assert.equal(folded.shownCount + folded.moreCount, view.orderedTotal - open.groups[0].count);
    // Même résultat que si le serveur l'avait su replié.
    const q2 = { ...q, collapsed: [firstKey] };
    const served = layoutInboxView(buildInboxView(all, q2, { offset: 0, limit: 1e6 }), q2, new Set([firstKey]), 20);
    assert.deepEqual(folded.groups.map((g) => [g.key, g.shown.map((o) => o.id)]), served.groups.map((g) => [g.key, g.shown.map((o) => o.id)]));
    assert.equal(folded.moreCount, served.moreCount);
  });

  it("« Afficher plus » : la fenêtre suivante prolonge la précédente sans trou ni doublon", () => {
    for (const group of ["tier", "company", "none"] as const) {
      const q = baseQuery("stages", { group, collapsed: [] });
      const all = box("stages");
      const a = buildInboxView(all, q, { offset: 0, limit: 50 });
      const b = buildInboxView(all, q, { offset: 50, limit: 50 });
      const whole = buildInboxView(all, q, { offset: 0, limit: 100 });
      assert.deepEqual([...a.rows, ...b.rows].map((o) => o.id), whole.rows.map((o) => o.id), group);
      assert.deepEqual(b.groups, whole.groups, `${group} : en-têtes calculés pour toute la fenêtre`);
    }
  });
});

describe("familles de sources, clé de vue, effectifs", () => {
  it("une famille porte le libellé de ses sources", () => {
    for (const s of ["linkedin", "ats:greenhouse:janestreet", "ats:lever:mistral", "ats:", "ats:workday", "custom:mlh", "custom:manual", "confs.tech", "inconnue", ...ALL.map((o) => o.source)])
      assert.equal(sourceLabel(sourceKey(s)), sourceLabel(s), s);
    assert.equal(sourceKey("ats:greenhouse:janestreet"), sourceKey("ats:greenhouse:stripe"));
  });

  it("la clé d'une vue ignore l'ordre des listes, pas leur contenu", () => {
    const a = baseQuery("stages", { tiers: ["top", "good"], collapsed: ["x", "y"], onlyIds: ["2", "1"] });
    const b = baseQuery("stages", { tiers: ["good", "top"], collapsed: ["y", "x"], onlyIds: ["1", "2"] });
    assert.equal(inboxQueryKey(a), inboxQueryKey(b));
    assert.notEqual(inboxQueryKey(a), inboxQueryKey({ ...a, collapsed: ["x"] }));
    assert.notEqual(inboxQueryKey(a), inboxQueryKey({ ...a, space: "jobs" }));
    assert.notEqual(inboxQueryKey(a), inboxQueryKey({ ...a, today: "2026-10-02" }));
  });

  it("effectifs d'une boîte : paliers, nouveaux pertinents, total pertinent", () => {
    const all = box("stages");
    const counts = inboxCountsOf(all, FIXTURE_LAST_VISIT);
    const view = buildInboxView(all, baseQuery("stages"), { offset: 0, limit: 1 });
    assert.deepEqual({ ...view.tierCounts, fresh: view.newTotal }, counts);
    assert.equal(relevantCount(counts), view.relevantTotal);
    assert.equal(relevantCount(counts), all.filter((o) => isRelevant(o.score)).length);
  });
});
