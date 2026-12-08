"use client";

/**
 * La vue de l'Inbox pour les réglages de l'écran — lue au serveur, jamais le
 * catalogue. Le crochet tient trois choses ensemble :
 *
 * 1. la LECTURE : nouveaux réglages (tri, filtres, espace, groupe replié) → une
 *    vue complète ; fenêtre qui s'agrandit (« Afficher plus », « j » en butée) ou
 *    qui se vide (signaux triés) → seulement la suite des lignes ;
 * 2. l'INSTANTANÉ : Wishlist / Ignorer / Annuler bougent compteurs et lignes tout
 *    de suite (`adjustInboxView`), sans attendre le serveur ;
 * 3. la COHÉRENCE : une lecture ne part qu'une fois les écritures en file
 *    parties (`whenPersisted`), et retient quelles offres étaient suivies à cet
 *    instant — ce qui est trié ensuite se déduit de là.
 *
 * Mode fixtures (sans Supabase) : la vue se calcule sur place, sur les offres du store.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { read } from "@/lib/read";
import type { InboxSeed } from "@/lib/data-server";
import {
  adjustInboxView,
  buildInboxView,
  INBOX_BUFFER,
  inboxQueryKey,
  type InboxQuery,
  type InboxView,
} from "@/lib/inbox-view";
import { localApplyStanding, MOCK_APPLY_POLICIES } from "@/lib/apply-standing-local";
import { selectInboxDelta, useAppState, useAppStore } from "@/lib/store";
import { supabaseConfigured } from "@/lib/supabase-env";

interface Loaded {
  key: string;
  query: InboxQuery;
  /** Dernière réponse du serveur ; `rows` = toutes les lignes lues depuis le début de la suite. */
  view: InboxView;
  /** Offres suivies quand la vue a été demandée. */
  tracked: Record<string, true>;
}

export interface InboxViewState {
  /** Vue à jour des tris locaux, ou null tant que rien n'est affichable pour cet espace. */
  view: InboxView | null;
  /** Réglages de la vue AFFICHÉE (ceux de l'écran une fois la lecture arrivée). */
  query: InboxQuery;
  /** Une lecture est en cours pour les réglages de l'écran. */
  loading: boolean;
  /** La dernière lecture a échoué : l'écran garde ce qu'il a et propose de réessayer. */
  failed: boolean;
  retry: () => void;
}

/** Délai avant de relire la suite après un tri : plusieurs « s » / « e » d'affilée font une seule lecture. */
const REFILL_DELAY_MS = 250;
/**
 * Vues gardées pour des réglages déjà vus (un groupe replié puis redéplié, un filtre posé puis
 * retiré) : six au plus, une minute au plus — au-delà, une règle d'entreprise, une offre expirée ou
 * une nouvelle note ont pu changer les lignes, et la relecture les ferait sauter.
 */
const RECENT_VIEWS = 6;
const RECENT_TTL_MS = 60_000;

/**
 * `ready` : faux tant que l'écran n'a pas lu ses réglages (navigateur) — aucune lecture ne part,
 * la vue servie avec la page reste affichée.
 */
export function useInboxView(query: InboxQuery, limit: number, seed: InboxSeed | null, ready = true): InboxViewState {
  const store = useAppStore();
  const state = useAppState();
  const key = inboxQueryKey(query);

  const [loaded, setLoaded] = useState<Loaded | null>(() =>
    seed
      ? { key: inboxQueryKey(seed.query), query: seed.query, view: seed.view, tracked: store.getState().inbox[seed.query.space].tracked }
      : null,
  );
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [recent, setRecent] = useState<ReadonlyMap<string, { loaded: Loaded; at: number }>>(() => new Map());
  useEffect(() => {
    if (!loaded) return;
    setRecent((prev) => {
      if (prev.get(loaded.key)?.loaded === loaded) return prev;
      const next = new Map(prev);
      next.delete(loaded.key);
      next.set(loaded.key, { loaded, at: Date.now() });
      for (const k of next.keys()) if (next.size > RECENT_VIEWS) next.delete(k);
      return next;
    });
  }, [loaded]);
  // La plus ancienne expire : retirée à son heure.
  useEffect(() => {
    if (!recent.size) return;
    const oldest = Math.min(...[...recent.values()].map((r) => r.at));
    const t = window.setTimeout(() => {
      setRecent((prev) => new Map([...prev].filter(([, r]) => Date.now() - r.at < RECENT_TTL_MS)));
    }, Math.max(0, oldest + RECENT_TTL_MS - Date.now()));
    return () => window.clearTimeout(t);
  }, [recent]);
  const seq = useRef(0);
  // Une lecture lourde à la fois : cette chaîne évite qu'un second agrandissement
  // lance une requête avant la fin du premier.
  const pending = useRef<Promise<void>>(Promise.resolve());

  // Les lignes servies avec la page entrent dans le store (fiche, tri).
  useEffect(() => {
    if (seed) store.absorb(seed.view.rows);
  }, [seed, store]);

  /* ---------------- Fixtures : tout est dans le store ---------------- */
  const local = useMemo(() => {
    if (supabaseConfigured) return null;
    const rows = Object.values(state.opportunities).filter((o) => o.space === query.space && !state.applications[o.id]);
    const view = buildInboxView(rows, query, { offset: 0, limit: limit + INBOX_BUFFER });
    // La file à candidater, par la même référence que la base (lib/apply-standing-local.ts).
    const standing = localApplyStanding({
      ids: view.rows.map((o) => o.id), opportunities: state.opportunities, applications: Object.values(state.applications),
      events: Object.values(state.events).flat(), aliasGroups: state.companyAliasGroups, policies: MOCK_APPLY_POLICIES,
      reapplies: state.companyReapplies, today: query.today,
    });
    return { ...view, standing };
    // `key` résume `query` ; la vue suit le store et la fenêtre.
  }, [state.opportunities, state.applications, state.events, state.companyAliasGroups, state.companyReapplies, key, limit]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------------- Vue affichée, à jour des tris locaux ---------------- */
  const current = loaded?.key === key ? loaded : null;
  // Réglages déjà vus il y a peu : leur vue s'affiche tout de suite (un groupe se redéplie sans
  // attendre), à jour des tris faits depuis (`delta` part de ce qui était suivi alors), et se
  // relit derrière. Sinon, tant que la lecture des nouveaux réglages n'est pas là, on garde la vue
  // précédente — sauf si elle est d'un autre espace (ses lignes n'ont rien à faire là).
  const seen = current ? null : (recent.get(key)?.loaded ?? null);
  const shown = current ?? seen ?? (loaded && loaded.query.space === query.space ? loaded : null);
  const delta = useMemo(
    () => (shown ? selectInboxDelta(state, shown.query.space, shown.tracked) : null),
    [state, shown],
  );
  const adjusted = useMemo(
    () => (shown && delta ? adjustInboxView(shown.view, shown.query, delta.removed, delta.added) : null),
    [shown, delta],
  );

  /* ---------------- Faut-il relire ? ---------------- */
  // « full » : pas de vue pour ces réglages ; ou une ligne est revenue dans la
  // boîte (annulation) et n'est dans aucune fenêtre ; ou un tri vient de retirer
  // une ligne d'un regroupement par entreprise ou par lieu — ces groupes se
  // rangent par leur meilleure ligne, l'ordre exact se relit. « more » : la
  // fenêtre a grandi ou s'est vidée — il manque des lignes à la suite.
  const rankedGroups = query.group === "company" || query.group === "location";
  const liveRows = current && adjusted ? adjusted.rows.length : 0;
  const target = current && adjusted ? Math.min(limit + INBOX_BUFFER, adjusted.orderedTotal) : 0;
  const threshold = current && adjusted ? Math.min(limit + INBOX_BUFFER / 2, adjusted.orderedTotal) : 0;
  const mode: "idle" | "full" | "more" = !supabaseConfigured || !ready
    ? "idle"
    : !current || (delta?.added.length ?? 0) > 0 || (rankedGroups && (delta?.removed.length ?? 0) > 0)
      ? "full"
      : liveRows < threshold
        ? "more"
        : "idle";
  const offset = mode === "more" ? liveRows : 0;

  useEffect(() => {
    if (mode === "idle") return;
    const id = ++seq.current;
    let cancelled = false;
    const run = async () => {
      try {
        // Tout ce qui a été trié ici doit être en base avant de demander la vue.
        await store.whenPersisted();
        if (cancelled) return;
        const tracked = Object.fromEntries(Object.keys(store.getState().applications).map((a) => [a, true as const]));
        const want = mode === "more" ? Math.max(1, target - offset) : limit + INBOX_BUFFER;
        const view = await read("inbox-view", query, { offset, limit: want });
        if (cancelled || id !== seq.current) return;
        store.absorb(view.rows);
        store.setInboxBase(query.space, { ...view.tierCounts, fresh: view.newTotal }, Object.keys(tracked));
        setLoaded((prev) => {
          if (mode !== "more" || !prev || prev.key !== key) return { key, query, view, tracked };
          // Suite : les lignes déjà lues et toujours dans la boîte, puis les nouvelles.
          const apps = store.getState().applications;
          const kept = prev.view.rows.filter((o) => !apps[o.id]);
          const known = new Set(kept.map((o) => o.id));
          return {
            key, query, tracked,
            // 218 : une page profonde ne rend que `offset`, `rows` et `standing` ; les
            // métadonnées de la vue complète restent celles de la première page.
            view: { ...prev.view, offset: 0, rows: [...kept, ...view.rows.filter((o) => !known.has(o.id))], standing: { ...prev.view.standing, ...view.standing } },
          };
        });
        setFailed(false);
      } catch (err) {
        if (cancelled || id !== seq.current) return;
        console.error("[inbox] lecture de la vue échouée", err);
        setFailed(true);
        toast.error("Signaux non chargés — la base ne répond pas.", {
          action: { label: "Réessayer", onClick: () => setAttempt((n) => n + 1) },
        });
      }
    };
    // Nouveaux réglages : tout de suite. Relecture après un tri : un court délai.
    const timer = setTimeout(() => {
      pending.current = pending.current.catch(() => {}).then(run);
    }, current ? REFILL_DELAY_MS : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `key` résume `query` ; `offset` et `target` portent la fenêtre.
  }, [key, mode, offset, target, attempt, store]); // eslint-disable-line react-hooks/exhaustive-deps

  if (local) return { view: local, query, loading: false, failed: false, retry: () => {} };
  return {
    view: adjusted,
    query: shown?.query ?? query,
    // Réglages pas encore lus et rien à montrer : c'est un chargement, pas une Inbox vide.
    loading: (mode !== "idle" && !failed) || (!ready && !adjusted),
    failed,
    retry: () => setAttempt((n) => n + 1),
  };
}
