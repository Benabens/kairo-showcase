-- =============================================================================
-- 025 — Vue de l'Inbox calculée en base (chantier vitesse du 01/10/2026).
--
-- ADDITIVE : deux fonctions de LECTURE, aucune table, colonne, politique ni
-- donnée touchée. Retour arrière : supabase/rollback/025_inbox_view_down.sql.
--
-- Pourquoi : le shell chargeait à chaque rendu toutes les offres pertinentes
-- (17 174 lignes, 31 requêtes, ~10 Mo) pour que le navigateur les trie, les
-- groupe et les compte. Ces deux fonctions rendent ce que l'écran affiche :
--   inbox_counts(p_last_visit)  effectifs par espace et par palier (badge de la
--                               sidebar, chapeau d'Aujourd'hui) ;
--   inbox_view(...)             la vue de l'Inbox pour un jeu de réglages :
--                               compteurs, en-têtes de groupes, lignes de la fenêtre.
--
-- RÉFÉRENCE : app/src/lib/inbox-view.ts (`buildInboxView`), elle-même bâtie sur
-- app/src/lib/inbox.ts et constants.ts. Toute règle ci-dessous en est la copie
-- (paliers, score provisoire, échéance, âge, ville, famille de source) ; le test
-- différentiel app/src/lib/__tests__/inbox-view-sql.test.mts compare les deux.
--
-- Sécurité : security invoker — la RLS d'opportunity et d'application (014,
-- propriétaire seulement) s'applique telle quelle ; exécution refusée à anon.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Effectifs par espace : signaux SANS candidature, par palier, et nouveaux
-- pertinents depuis p_last_visit. Une seule lecture groupée.
-- ---------------------------------------------------------------------------
create or replace function public.inbox_counts(p_last_visit timestamptz)
returns jsonb
language sql stable security invoker
set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_object_agg(space, counts), '{}'::jsonb)
  from (
    select o.space,
           jsonb_build_object(
             'top',      count(*) filter (where o.score >= 90),
             'great',    count(*) filter (where o.score between 80 and 89),
             'good',     count(*) filter (where o.score between 70 and 79),
             'fair',     count(*) filter (where o.score between 60 and 69),
             'weak',     count(*) filter (where o.score between 1 and 59),
             'dropped',  count(*) filter (where o.score <= 0),
             'unscored', count(*) filter (where o.score is null),
             'fresh',    count(*) filter (where o.score > 0 and o.scraped_at > p_last_visit)
           ) as counts
    from public.opportunity o
    where not exists (select 1 from public.application a where a.opportunity_id = o.id)
    group by o.space
  ) s
$$;

revoke all on function public.inbox_counts(timestamptz) from public, anon;
grant execute on function public.inbox_counts(timestamptz) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Vue de l'Inbox.
--   p_space      'internship' | 'job' | 'program'
--   p_today      jour de référence (date de Paris) : échéances et âges s'y mesurent
--   p_last_visit seuil de « nouveau » (scrapé après)
--   p_sort       'score' | 'due' | 'fresh'
--   p_group      'tier' | 'due' | 'age' | 'company' | 'location' | 'none'
--   p_tiers      paliers affichés
--   p_kinds      types gardés (null = tous) — valeurs de l'UI, après repli
--   p_sources    familles de sources gardées (null = toutes)
--   p_due        'all' | 'known' | '7d' | '30d' | 'none'
--   p_only_new   seulement les nouveaux
--   p_only_ids   seulement ces offres (filtre « Avec un contact ») ; null = sans filtre
--   p_collapsed  clés des groupes repliés (leurs lignes ne consomment pas la fenêtre)
--   p_offset, p_limit  fenêtre dans la suite des lignes des groupes dépliés
-- ---------------------------------------------------------------------------
create or replace function public.inbox_view(
  p_space      text,
  p_today      date,
  p_last_visit timestamptz,
  p_sort       text    default 'score',
  p_group      text    default 'tier',
  p_tiers      text[]  default array['top', 'great', 'good', 'fair', 'weak'],
  p_kinds      text[]  default null,
  p_sources    text[]  default null,
  p_due        text    default 'all',
  p_only_new   boolean default false,
  p_only_ids   uuid[]  default null,
  p_collapsed  text[]  default '{}',
  p_offset     integer default 0,
  p_limit      integer default 120
)
returns jsonb
language sql stable security invoker
set search_path = pg_catalog, public
as $$
with
-- Boîte de l'espace : tout ce qui n'a pas de candidature, avec les valeurs dérivées.
box as materialized (
  select
    o.id, o.score, o.scraped_at, o.company,
    -- kind de l'UI : hors nomenclature → kind par défaut de l'espace (data.ts `toOpportunity`)
    case when o.kind in ('internship', 'job', 'scholarship', 'hackathon', 'excellence_program', 'api_credits', 'conference')
         then o.kind
         else case p_space when 'job' then 'job' when 'program' then 'excellence_program' else 'internship' end
    end as ui_kind,
    -- famille de source (inbox-view.ts `sourceKey`)
    case when starts_with(o.source, 'ats:') then 'ats:' || split_part(o.source, ':', 2) else o.source end as source_key,
    -- score provisoire : repli heuristique (constants.ts `isProvisionalScore`)
    (o.score is not null and o.score_reason is not null and starts_with(o.score_reason, '[heuristique]')) as provisional,
    -- palier (constants.ts `tierOf`)
    case when o.score is null then 'unscored'
         when o.score <= 0   then 'dropped'
         when o.score >= 90  then 'top'
         when o.score >= 80  then 'great'
         when o.score >= 70  then 'good'
         when o.score >= 60  then 'fair'
         else 'weak'
    end as tier,
    (o.scraped_at > p_last_visit) as fresh,
    -- jours avant l'échéance (inbox.ts `dueOf`) : date limite de candidature d'abord ;
    -- sinon début de l'événement, 0 tant qu'il est en cours ; null = inconnue ; < 0 = dépassée
    case when o.deadline is not null then o.deadline - p_today
         when o.starts_at is not null then
           case when o.starts_at - p_today >= 0 then o.starts_at - p_today
                when coalesce(o.ends_at, o.starts_at) - p_today >= 0 then 0
                else coalesce(o.ends_at, o.starts_at) - p_today
           end
    end as due_days,
    -- jours entiers depuis le scrape (format.ts `daysSince`, référence = minuit UTC du jour)
    floor(extract(epoch from ((p_today::timestamp at time zone 'UTC') - o.scraped_at)) / 86400)::int as age_days,
    -- ville seule, « Remote » si télétravail (inbox.ts `cityOf`) — calculée pour le seul regroupement par lieu
    case when p_group <> 'location' then null
         when o.remote then 'Remote'
         else coalesce(nullif(regexp_replace(split_part(o.location, ',', 1), '^[\s ﻿]+|[\s ﻿]+$', '', 'g'), ''), 'Non précisé')
    end as city
  from public.opportunity o
  where o.space = p_space
    and not exists (select 1 from public.application a where a.opportunity_id = o.id)
),
-- Filtres : palier coché, puis type, source, contact et échéance (inbox.ts `matchesDue`).
-- Les drapeaux ne sont jamais NULL (une échéance inconnue vaut « non »), sinon `not (…)` perdrait la ligne.
flagged as materialized (
  select b.*,
    (b.tier = any(p_tiers)) as in_tiers,
    (    (p_kinds is null or b.ui_kind = any(p_kinds))
     and (p_sources is null or b.source_key = any(p_sources))
     and (p_only_ids is null or b.id = any(p_only_ids))
     and case p_due
           when 'known' then b.due_days is not null
           when 'none'  then b.due_days is null
           when '7d'    then b.due_days is not null and b.due_days between 0 and 7
           when '30d'   then b.due_days is not null and b.due_days between 0 and 30
           else true
         end
    ) as passes_others,
    -- rang dans le tri de référence (constants.ts `compareByScore`) : ordre des facettes
    row_number() over (order by (b.score is null), b.score desc, b.provisional, b.scraped_at desc, b.id) as score_rn
  from box b
),
-- Lignes affichées, rangées selon le tri choisi (inbox.ts `compareBy`), avec leur groupe.
ranked as materialized (
  select v.*,
    row_number() over (
      order by
        -- « Échéance » : à venir (la plus proche), puis inconnues, puis dépassées (la moins ancienne)
        case when p_sort = 'due' then case when v.due_days is null then 1 when v.due_days < 0 then 2 else 0 end end,
        case when p_sort = 'due' then case when v.due_days is null then 0 when v.due_days < 0 then -v.due_days else v.due_days end end,
        -- « Fraîcheur » : dernier scan d'abord
        case when p_sort = 'fresh' then v.scraped_at end desc nulls last,
        (v.score is null), v.score desc, v.provisional, v.scraped_at desc, v.id
    ) as rn,
    case p_group
      when 'tier' then 'tier:' || v.tier
      when 'due' then 'due:' || case when v.due_days is null then 'none'
                                     when v.due_days < 0   then 'past'
                                     when v.due_days <= 7  then 'week'
                                     when v.due_days <= 30 then 'month'
                                     else 'later' end
      when 'age' then 'age:' || case when v.age_days <= 0 then 'today'
                                     when v.age_days < 7  then 'week'
                                     when v.age_days < 30 then 'month'
                                     else 'older' end
      when 'company'  then 'co:'  || lower(v.company collate "und-x-icu")
      when 'location' then 'loc:' || lower(v.city collate "und-x-icu")
      else 'all'
    end as gkey
  from flagged v
  where v.in_tiers and v.passes_others and (not p_only_new or v.fresh)
),
-- Groupes : paliers, horizons et âges dans leur ordre fixe ; entreprises et lieux
-- dans l'ordre d'apparition (leur meilleure ligne au sens du tri).
grouped as (
  select g.gkey, g.n, g.first_rn,
         case p_group when 'company' then f.company when 'location' then f.city else g.gkey end as label,
         row_number() over (
           order by coalesce(array_position(array[
             'tier:top', 'tier:great', 'tier:good', 'tier:fair', 'tier:weak', 'tier:dropped', 'tier:unscored',
             'due:week', 'due:month', 'due:later', 'due:none', 'due:past',
             'age:today', 'age:week', 'age:month', 'age:older'], g.gkey), 0), g.first_rn
         ) as ord
  from (select gkey, count(*) as n, min(rn) as first_rn from ranked group by gkey) g
  join ranked f on f.rn = g.first_rn
),
-- Fenêtre : chaque groupe déplié la consomme dans l'ordre.
windowed as (
  select g.*,
         (g.gkey = any(p_collapsed)) as collapsed,
         coalesce(sum(case when g.gkey = any(p_collapsed) then 0 else g.n end)
                    over (order by g.ord rows between unbounded preceding and 1 preceding), 0) as before
  from grouped g
),
headers as (
  select w.*,
         (not w.collapsed and p_offset + p_limit - w.before <= 0) as beyond,
         sum(case when not w.collapsed and p_offset + p_limit - w.before <= 0 then 1 else 0 end) over (order by w.ord) as beyond_rank
  from windowed w
),
-- Suite des lignes des groupes dépliés, dans l'ordre d'affichage.
sequence as (
  select r.id, row_number() over (order by w.ord, r.rn) as idx
  from ranked r
  join windowed w on w.gkey = r.gkey
  where not w.collapsed
),
-- Compteurs de la boîte, en une passe.
stats as (
  select
    count(*) filter (where tier = 'top')      as top,
    count(*) filter (where tier = 'great')    as great,
    count(*) filter (where tier = 'good')     as good,
    count(*) filter (where tier = 'fair')     as fair,
    count(*) filter (where tier = 'weak')     as weak,
    count(*) filter (where tier = 'dropped')  as dropped,
    count(*) filter (where tier = 'unscored') as unscored,
    count(*) filter (where score > 0)                 as relevant_total,
    count(*) filter (where score > 0 and fresh)       as new_total,
    count(*) filter (where in_tiers and passes_others and fresh) as new_count,
    count(*) filter (where score > 0 and not in_tiers) as below_tiers,
    count(*) filter (where score > 0 and in_tiers and not (passes_others and (not p_only_new or fresh))) as others
  from flagged
)
select jsonb_build_object(
  'tierCounts', (
    select jsonb_build_object('top', top, 'great', great, 'good', good, 'fair', fair, 'weak', weak,
                              'dropped', dropped, 'unscored', unscored) from stats),
  'relevantTotal', (select relevant_total from stats),
  'newTotal',      (select new_total from stats),
  -- Facettes : les pertinents, plus écartés et non notés quand un de leurs paliers est coché.
  'kinds', (
    select coalesce(jsonb_agg(ui_kind order by first), '[]'::jsonb)
    from (select ui_kind, min(score_rn) as first from flagged
          where score > 0 or p_tiers && array['dropped', 'unscored'] group by ui_kind) k),
  'sources', (
    select coalesce(jsonb_agg(source_key order by first), '[]'::jsonb)
    from (select source_key, min(score_rn) as first from flagged
          where score > 0 or p_tiers && array['dropped', 'unscored'] group by source_key) s),
  'visibleCount', (select count(*) from ranked),
  'newCount',     (select new_count from stats),
  'belowTiers',   (select below_tiers from stats),
  'others',       (select others from stats),
  'orderedTotal', (select count(*) from sequence),
  -- En-têtes : groupes avec des lignes dans la fenêtre, groupes repliés, puis 6 au-delà.
  'groups', (
    select coalesce(jsonb_agg(jsonb_build_object('key', gkey, 'label', label, 'count', n) order by ord), '[]'::jsonb)
    from headers where not beyond or beyond_rank <= 6),
  'beyondHidden', (select count(*) from headers where beyond and beyond_rank > 6),
  'offset', p_offset,
  -- Lignes de la fenêtre : mêmes colonnes que le reste de l'app (data.ts OPPORTUNITY_COLUMNS).
  'rows', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', o.id, 'space', o.space, 'kind', o.kind, 'title', o.title, 'company', o.company,
             'location', o.location, 'remote', o.remote, 'url', o.url,
             'salary_min', o.salary_min, 'salary_max', o.salary_max, 'currency', o.currency,
             'source', o.source, 'posted_at', o.posted_at, 'deadline', o.deadline,
             'starts_at', o.starts_at, 'ends_at', o.ends_at,
             'score', o.score, 'score_reason', o.score_reason, 'scraped_at', o.scraped_at
           ) order by s.idx), '[]'::jsonb)
    from sequence s
    join public.opportunity o on o.id = s.id
    where s.idx > p_offset and s.idx <= p_offset + p_limit)
)
$$;

revoke all on function public.inbox_view(text, date, timestamptz, text, text, text[], text[], text[], text, boolean, uuid[], text[], integer, integer) from public, anon;
grant execute on function public.inbox_view(text, date, timestamptz, text, text, text[], text[], text[], text, boolean, uuid[], text[], integer, integer) to authenticated, service_role;

-- PostgREST relit son cache de schéma : les deux RPC sont appelables tout de suite.
notify pgrst, 'reload schema';
