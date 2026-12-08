/**
 * Vue de l'Inbox — ce que l'écran affiche, et rien d'autre.
 *
 * L'Inbox ne garde plus le catalogue (17 000 offres, 11 Mo) dans le navigateur :
 * elle demande au serveur la VUE de ses réglages (espace, tri, regroupement,
 * filtres, groupes repliés, fenêtre) et reçoit les compteurs, les en-têtes de
 * groupes et les seules lignes de la fenêtre.
 *
 * Ce module est la RÉFÉRENCE de cette vue, en fonctions pures :
 * - `buildInboxView` : la vue à partir de toutes les lignes d'un espace. C'est la
 *   logique d'origine de l'écran (mêmes fonctions de `inbox.ts`), utilisée telle
 *   quelle en mode fixtures et en repli ; la RPC SQL `inbox_view` (migration 025)
 *   doit rendre exactement la même chose — vérifié par un test différentiel ;
 * - `adjustInboxView` : la vue corrigée des tris faits depuis (Wishlist, Ignorer,
 *   annulation), pour que compteurs et lignes bougent sans attendre le serveur ;
 * - `layoutInboxView` : la fenêtre de rendu par groupe (« Afficher plus »).
 */
import { compareByScore, HIDDEN_TIERS, isRelevant, SCORE_TIERS, tierOf, type TierId } from "./constants";
import {
  compareBy,
  countByTier,
  DEFAULT_COLLAPSED,
  DEFAULT_SCORE_FILTER,
  effectiveGroup,
  groupMeta,
  groupRowsByMode,
  groupSpecOf,
  matchesDue,
  tiersOfScoreFilter,
  type DueFilter,
  type GroupMode,
  type InboxGroup,
  type InboxPrefs,
  type InboxSort,
  type ScoreFilter,
} from "./inbox";
import type { ApplyStanding } from "./apply-standing";
import type { Kind, Opportunity, Space } from "./types";

/** En-têtes de groupes entièrement au-delà de la fenêtre encore affichés. */
export const BEYOND_HEADERS = 6;

/**
 * Rendu fenêtré : ~7 000 signaux montés d'un coup, c'est 45 000 nœuds DOM et un
 * onglet qui fige. On monte `INBOX_PAGE` lignes (tous groupes dépliés confondus),
 * puis « Afficher plus ». `INBOX_BUFFER` lignes d'avance sont chargées sans être
 * montées : un signal trié est remplacé tout de suite, « j » en butée avance sans attendre.
 */
export const INBOX_PAGE = 120;
export const INBOX_BUFFER = 40;

/** Effectif de chaque palier d'une boîte, plus les pertinents arrivés depuis le dernier passage. */
export type InboxCounts = Record<TierId, number> & { fresh: number };

export function emptyInboxCounts(): InboxCounts {
  return { ...countByTier([]), fresh: 0 };
}

/** Effectifs d'une liste de signaux — même règle que la RPC `inbox_counts`. */
export function inboxCountsOf(rows: Pick<Opportunity, "score" | "scrapedAt">[], lastVisitAt: string): InboxCounts {
  return {
    ...countByTier(rows),
    fresh: rows.filter((o) => isRelevant(o.score) && o.scrapedAt > lastVisitAt).length,
  };
}

/** Signaux pertinents (score > 0) d'une boîte : le badge de la sidebar, le chapeau d'Aujourd'hui. */
export function relevantCount(counts: InboxCounts): number {
  return RELEVANT_TIER_IDS.reduce((n, id) => n + counts[id], 0);
}

/** Paliers pertinents (1-100) : la vue par défaut quand aucun palier n'est coché. */
export const RELEVANT_TIER_IDS: TierId[] = SCORE_TIERS.map((t) => t.id);
const HIDDEN_TIER_IDS: TierId[] = HIDDEN_TIERS.map((t) => t.id);

/**
 * Famille d'une source pour le filtre « Source » : `ats:<fournisseur>:<société>`
 * se range sous `ats:<fournisseur>` (un seul libellé, « Greenhouse »), le reste
 * est sa propre famille. Invariant testé : même libellé que la source d'origine.
 */
export function sourceKey(source: string): string {
  return source.startsWith("ats:") ? `ats:${source.split(":")[1] ?? ""}` : source;
}

/** Ce qui définit une vue, fenêtre mise à part. */
export interface InboxQuery {
  space: Space;
  sort: InboxSort;
  /** Mode de regroupement EFFECTIF (`effectiveGroup`). */
  group: GroupMode;
  /** Paliers affichés — jamais vide (les cinq pertinents par défaut). */
  tiers: TierId[];
  /** Types gardés (null = tous). */
  kinds: Kind[] | null;
  /** Familles de sources gardées (`sourceKey`, null = toutes). */
  sources: string[] | null;
  due: DueFilter;
  onlyNew: boolean;
  /** Filtre « Avec un contact » : ids des offres liées au Réseau (null = sans filtre). */
  onlyIds: string[] | null;
  /** Clés des groupes repliés : leurs lignes ne consomment pas la fenêtre. */
  collapsed: string[];
  /** Jour de référence, date de Paris (AAAA-MM-JJ) — `referenceNowMs`. */
  today: string;
  /** Seuil de « nouveau » : scrapé après cet instant. */
  lastVisitAt: string;
}

/** Réglages de l'écran de l'Inbox, tels qu'il les tient (regroupement brut, filtre de score). */
export interface InboxScreen {
  space: Space;
  sort: InboxSort;
  group: InboxGroup;
  scoreFilter: ScoreFilter;
  kinds: Kind[] | null;
  sources: string[] | null;
  due: DueFilter;
  onlyNew: boolean;
  onlyIds: string[] | null;
  collapsed: Iterable<string>;
  today: string;
  lastVisitAt: string;
}

const TIER_IDS: TierId[] = [...SCORE_TIERS, ...HIDDEN_TIERS].map((t) => t.id);

/** La requête de la vue pour des réglages d'écran — la SEULE façon de la construire (écran et serveur). */
export function inboxQueryOf(s: InboxScreen): InboxQuery {
  const tiers = new Set<TierId>(tiersOfScoreFilter(s.scoreFilter));
  return {
    space: s.space,
    sort: s.sort,
    group: effectiveGroup(s.group, s.sort),
    tiers: TIER_IDS.filter((id) => tiers.has(id)),
    kinds: s.kinds,
    sources: s.sources,
    due: s.due,
    onlyNew: s.onlyNew,
    onlyIds: s.onlyIds,
    collapsed: Array.from(s.collapsed).sort(),
    today: s.today,
    lastVisitAt: s.lastVisitAt,
  };
}

/**
 * La première vue que l'écran demandera : ses réglages gardés (cookie), le reste par défaut
 * (score 70+, aucun autre filtre). Le serveur la sert avec la page ; l'écran la reprend telle quelle.
 */
export function initialInboxQuery(space: Space, prefs: Partial<InboxPrefs>, clock: { today: string; lastVisitAt: string }): InboxQuery {
  return inboxQueryOf({
    space,
    sort: prefs.sort ?? "score",
    group: prefs.group ?? "auto",
    scoreFilter: DEFAULT_SCORE_FILTER,
    kinds: null,
    sources: null,
    due: "all",
    onlyNew: false,
    onlyIds: null,
    collapsed: prefs.collapsed ?? DEFAULT_COLLAPSED,
    ...clock,
  });
}

/** Fenêtre demandée dans la suite des lignes des groupes dépliés. */
export interface InboxWindow {
  offset: number;
  limit: number;
}

export interface InboxViewGroup {
  key: string;
  /** Libellé de repli (entreprise, lieu) ; les groupes fixes tirent le leur de la clé. */
  label: string;
  count: number;
}

export interface InboxView {
  /** Effectif de chaque palier dans l'espace (signaux sans candidature). */
  tierCounts: Record<TierId, number>;
  relevantTotal: number;
  /** Pertinents arrivés depuis le dernier passage. */
  newTotal: number;
  /** Facettes des menus Type et Source, dans l'ordre de première apparition (tri par score). */
  kinds: Kind[];
  sources: string[];
  /** Lignes après filtres (dont « Nouveaux »). */
  visibleCount: number;
  /** Nouveaux parmi les lignes filtrées, avant « Nouveaux ». */
  newCount: number;
  /** Pertinents hors des paliers cochés. */
  belowTiers: number;
  /** Pertinents des paliers cochés retirés par type, source, échéance ou nouveauté. */
  others: number;
  /** Lignes des groupes dépliés (ce que « Afficher plus » peut encore montrer). */
  orderedTotal: number;
  /** Groupes à afficher : ceux qui ont des lignes dans la fenêtre, les repliés, puis `BEYOND_HEADERS` au-delà. */
  groups: InboxViewGroup[];
  /** Groupes dépliés au-delà de la fenêtre dont l'en-tête n'est pas renvoyé. */
  beyondHidden: number;
  offset: number;
  /** Lignes `offset … offset + limit` de la suite des groupes dépliés. */
  rows: Opportunity[];
  /**
   * La file à candidater (migration 199, `lib/apply-standing.ts`) pour les lignes lues : déjà
   * candidaté dans la firme, drapeau sourcé, adresse directe. Absente : base sans la 199 (rien
   * n'est dit). Hors de cette vue de référence (`buildInboxView` ne la calcule pas) : la base la
   * rend, prouvée par `apply-standing-sql.test.mts`.
   */
  standing?: Record<string, ApplyStanding>;
}

export function nowMsOf(query: Pick<InboxQuery, "today">): number {
  return Date.parse(`${query.today}T00:00:00Z`);
}

/** Identité d'une vue (hors fenêtre) : deux requêtes de même clé sont la même liste. */
export function inboxQueryKey(q: InboxQuery): string {
  return JSON.stringify([
    q.space, q.sort, q.group, [...q.tiers].sort(), q.kinds ? [...q.kinds].sort() : null,
    q.sources ? [...q.sources].sort() : null, q.due, q.onlyNew, q.onlyIds ? [...q.onlyIds].sort() : null,
    [...q.collapsed].sort(), q.today, q.lastVisitAt,
  ]);
}

/** Ce qu'une ligne pèse dans les compteurs d'une vue. */
interface RowFacts {
  tier: TierId;
  relevant: boolean;
  fresh: boolean;
  /** Dans un palier coché. */
  inTiers: boolean;
  /** Passe type, source, contact et échéance. */
  passesOthers: boolean;
  /** Affichée : palier coché, autres filtres, et « Nouveaux » s'il est actif. */
  visible: boolean;
}

function factsOf(o: Opportunity, q: InboxQuery, nowMs: number): RowFacts {
  const tier = tierOf(o.score);
  const fresh = o.scrapedAt > q.lastVisitAt;
  const inTiers = q.tiers.includes(tier);
  const passesOthers =
    (q.kinds === null || q.kinds.includes(o.kind)) &&
    (q.sources === null || q.sources.includes(sourceKey(o.source))) &&
    (q.onlyIds === null || q.onlyIds.includes(o.id)) &&
    matchesDue(o, q.due, nowMs);
  return {
    tier,
    relevant: isRelevant(o.score),
    fresh,
    inTiers,
    passesOthers,
    visible: inTiers && passesOthers && (!q.onlyNew || fresh),
  };
}

function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

/**
 * La vue, à partir de TOUTES les lignes de l'espace sans candidature (tous
 * scores). Même enchaînement que l'écran d'origine : paliers, filtres, tri,
 * regroupement, puis fenêtre sur les groupes dépliés.
 */
export function buildInboxView(all: Opportunity[], q: InboxQuery, win: InboxWindow): InboxView {
  const nowMs = nowMsOf(q);
  const byScore = [...all].sort(compareByScore);
  const facts = new Map(byScore.map((o) => [o.id, factsOf(o, q, nowMs)]));
  const f = (o: Opportunity) => facts.get(o.id)!;

  // Les menus Type et Source listent ce que la boîte contient : les pertinents,
  // plus les écartés et non notés quand un de leurs paliers est coché.
  const wantsHidden = HIDDEN_TIER_IDS.some((id) => q.tiers.includes(id));
  const facetRows = wantsHidden ? byScore : byScore.filter((o) => f(o).relevant);

  const base = byScore.filter((o) => f(o).inTiers && f(o).passesOthers);
  const visible = base.filter((o) => f(o).visible);
  const sorted = [...visible].sort(compareBy(q.sort, nowMs));
  const groups = groupRowsByMode(sorted, q.group, nowMs);

  let belowTiers = 0;
  let others = 0;
  for (const o of byScore) {
    const x = f(o);
    if (!x.relevant) continue; // écartées et non notées : comptées par leur palier
    if (!x.inTiers) belowTiers++;
    else if (!x.visible) others++;
  }

  // Fenêtre : chaque groupe déplié la consomme dans l'ordre ; au-delà, quelques
  // en-têtes seulement (par entreprise il y a des milliers de groupes).
  const collapsed = new Set(q.collapsed);
  const end = win.offset + win.limit;
  let before = 0;
  let beyondShown = 0;
  let beyondHidden = 0;
  const outGroups: InboxViewGroup[] = [];
  const sequence: Opportunity[] = [];
  for (const g of groups) {
    const isCollapsed = collapsed.has(g.key);
    const beyond = !isCollapsed && end - before <= 0;
    if (!isCollapsed) {
      before += g.rows.length;
      sequence.push(...g.rows);
    }
    if (beyond && beyondShown >= BEYOND_HEADERS) {
      beyondHidden++;
      continue;
    }
    if (beyond) beyondShown++;
    // Entreprise et lieu portent le libellé de leur première ligne ; les groupes
    // fixes (paliers, horizons, âges) tirent le leur de la clé (`groupMeta`).
    const named = q.group === "company" || q.group === "location";
    outGroups.push({ key: g.key, label: named ? g.label : g.key, count: g.rows.length });
  }

  return {
    tierCounts: countByTier(byScore),
    relevantTotal: byScore.filter((o) => f(o).relevant).length,
    newTotal: byScore.filter((o) => f(o).relevant && f(o).fresh).length,
    kinds: unique(facetRows.map((o) => o.kind)),
    sources: unique(facetRows.map((o) => sourceKey(o.source))),
    visibleCount: visible.length,
    newCount: base.filter((o) => f(o).fresh).length,
    belowTiers,
    others,
    orderedTotal: sequence.length,
    groups: outGroups,
    beyondHidden,
    offset: win.offset,
    rows: sequence.slice(win.offset, end),
  };
}

/**
 * La vue corrigée de ce qui a été trié depuis qu'elle a été calculée : `removed`
 * a quitté la boîte (Wishlist, Ignorer), `added` y est revenu (annulation).
 * Compteurs et effectifs de groupes bougent tout de suite ; les lignes parties
 * disparaissent, les lignes revenues attendent la prochaine lecture du serveur.
 */
export function adjustInboxView(view: InboxView, q: InboxQuery, removed: Opportunity[], added: Opportunity[]): InboxView {
  if (removed.length === 0 && added.length === 0) return view;
  const nowMs = nowMsOf(q);
  const collapsed = new Set(q.collapsed);
  const out: InboxView = {
    ...view,
    tierCounts: { ...view.tierCounts },
    groups: view.groups.map((g) => ({ ...g })),
  };
  const apply = (o: Opportunity, d: 1 | -1) => {
    if (o.space !== q.space) return;
    const x = factsOf(o, q, nowMs);
    out.tierCounts[x.tier] += d;
    if (x.relevant) {
      out.relevantTotal += d;
      if (x.fresh) out.newTotal += d;
      if (!x.inTiers) out.belowTiers += d;
      else if (!x.visible) out.others += d;
    }
    if (x.inTiers && x.passesOthers && x.fresh) out.newCount += d;
    if (!x.visible) return;
    out.visibleCount += d;
    const key = groupSpecOf(o, q.group, nowMs).key;
    if (!collapsed.has(key)) out.orderedTotal += d;
    const g = out.groups.find((x) => x.key === key);
    if (g) g.count += d;
  };
  for (const o of removed) apply(o, -1);
  for (const o of added) apply(o, 1);
  const gone = new Set(removed.map((o) => o.id));
  out.rows = view.rows.filter((o) => !gone.has(o.id));
  out.groups = out.groups.filter((g) => g.count > 0);
  return out;
}

export interface InboxLayoutGroup {
  key: string;
  label: string;
  note: string;
  colorVar: string | null;
  count: number;
  collapsed: boolean;
  /** Lignes montées dans la fenêtre. */
  shown: Opportunity[];
  /** Déplié mais entièrement au-delà de la fenêtre : en-tête seul. */
  beyond: boolean;
}

export interface InboxLayout {
  groups: InboxLayoutGroup[];
  /** Dernier groupe à avoir des lignes montées : c'est lui qui porte « Afficher plus ». */
  lastShownKey: string | null;
  beyondHidden: number;
  /** Lignes chargées des groupes dépliés, dans l'ordre d'affichage (navigation j / k). */
  ordered: Opportunity[];
  shownCount: number;
  /** Lignes encore à montrer (« N restants »). */
  moreCount: number;
}

/**
 * Fenêtre de rendu : `limit` lignes montées (tous groupes dépliés confondus), le
 * reste derrière « Afficher plus ». `collapsed` est l'état de l'ÉCRAN : un groupe
 * replié à l'instant cache ses lignes sans attendre le serveur.
 */
export function layoutInboxView(view: InboxView, q: InboxQuery, collapsed: Set<string>, limit: number): InboxLayout {
  const nowMs = nowMsOf(q);
  const byGroup = new Map<string, Opportunity[]>();
  for (const o of view.rows) {
    const key = groupSpecOf(o, q.group, nowMs).key;
    const list = byGroup.get(key);
    if (list) list.push(o);
    else byGroup.set(key, [o]);
  }
  let remaining = limit;
  let lastShownKey: string | null = null;
  let beyondShown = 0;
  let beyondHidden = view.beyondHidden;
  const groups: InboxLayoutGroup[] = [];
  const ordered: Opportunity[] = [];
  for (const g of view.groups) {
    const isCollapsed = collapsed.has(g.key);
    const loaded = isCollapsed ? [] : (byGroup.get(g.key) ?? []);
    const shown = loaded.slice(0, Math.max(0, remaining));
    if (!isCollapsed) {
      if (shown.length > 0) lastShownKey = g.key;
      remaining -= g.count;
      ordered.push(...loaded);
    }
    const beyond = !isCollapsed && shown.length === 0;
    if (beyond && beyondShown >= BEYOND_HEADERS) {
      beyondHidden++;
      continue;
    }
    if (beyond) beyondShown++;
    groups.push({ ...groupMeta(g.key, g.label), key: g.key, count: g.count, collapsed: isCollapsed, shown, beyond });
  }
  // Les groupes dont l'en-tête n'a pas été renvoyé comptent dans le total déplié
  // du serveur ; ceux que l'écran vient de replier n'y comptent plus.
  const serverCollapsed = new Set(q.collapsed);
  let total = view.orderedTotal;
  for (const g of view.groups) {
    if (collapsed.has(g.key) && !serverCollapsed.has(g.key)) total -= g.count;
    else if (!collapsed.has(g.key) && serverCollapsed.has(g.key)) total += g.count;
  }
  const shownCount = groups.reduce((n, g) => n + g.shown.length, 0);
  return { groups, lastShownKey, beyondHidden, ordered, shownCount, moreCount: Math.max(0, total - shownCount) };
}
