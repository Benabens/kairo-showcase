-- 215 — Vitesse des RPC du compte : inbox_queue réécrite, inbox_counts lue par bitmap.
-- (shell_bundle et inbox_view mesurées aussi : rien de sûr à gagner ici, voir docs/perf-rpc-1511.md.)
--
-- Rien ne change dans ce qu'elles renvoient (mêmes clés, mêmes valeurs, même ordre) ni dans la
-- RLS : seuls les plans changent. Preuve (prod, deux comptes, transaction annulée, avant / après
-- comparés dans le même instantané) : docs/perf-rpc-1511.md.
--
-- 1. inbox_queue. Le plan générique d'une fonction SQL ne connaît pas ses paramètres : il estimait
--    la boîte à 2 lignes (filtres « p_x is null or … »), et en tirait deux boucles imbriquées —
--    36 000 sondes d'index dans opportunity_user, puis l'anti-jointure aux offres suivies refaite
--    ligne par ligne (8 millions de comparaisons). 1,6 à 7,7 s en prod. Les notes du compte et les
--    offres vivantes sont maintenant lues chacune une fois (CTE matérialisées, sans index : seule
--    une jointure par hachage reste possible), et l'anti-jointure devient un `not in` haché.
--    Équivalent : `coalesce(duplicate_of, id)` et `mine.opportunity_id` ne sont jamais NULL.
--
-- 2. inbox_counts. opportunity_user.user_id a une corrélation de 0,99 (presque toutes les lignes
--    sont celles du propriétaire) : le planificateur croit un parcours d'index (user_id, score)
--    séquentiel, alors qu'il saute de page en page dans l'ordre des notes — 36 000 accès au cache
--    pour 3 200 pages. Sans parcours d'index simple, il lit les mêmes lignes par bitmap, dans
--    l'ordre des pages : 7 300 accès. Réservé à inbox_counts, qui ne rend que des compteurs : sur
--    shell_bundle, le même réglage change l'ordre de tableaux agrégés sans ORDER BY.

-- ─── 1. inbox_queue (corps de 205, seuls `mine` / `base` changent) ───────────────────────────
create or replace function public.inbox_queue(
  p_today date,
  p_limit integer default 20,
  p_cursor text default null,
  p_space text default null,
  p_kind text default null,
  p_company text default null,
  p_score_min integer default 1,
  p_include_applied boolean default true,
  p_locations text[] default null
)
returns jsonb
language sql
stable
set search_path = pg_catalog, public, reseau, extensions
set work_mem = '16MB'
as $function$
with
cur as (
  select nullif(split_part(p_cursor, '|', 1), '')::int as score,
         nullif(split_part(p_cursor, '|', 2), '')::boolean as prov,
         nullif(split_part(p_cursor, '|', 3), '')::timestamptz as scraped,
         nullif(split_part(p_cursor, '|', 4), '')::uuid as id
  where p_cursor is not null and p_cursor ~ '^-?[0-9]+\|(true|false)\|[^|]+\|[0-9a-f-]{36}$'
),
grp as materialized (
  select g.match_key, g.group_key from public.kairo_company_groups() g
  where p_company is not null or not p_include_applied
),
wanted as (
  select coalesce((select g.group_key from grp g where g.match_key = k.key), k.key) as gk
  from (select reseau.organization_match_key(coalesce(p_company, '')) as key) k
  where p_company is not null and k.key <> ''
),
-- Les firmes où une candidature du compte est partie (seulement si on les écarte).
applied_firms as materialized (
  select distinct coalesce(g.group_key, k.key) as gk
  from public.application a
  join public.opportunity o on o.id = a.opportunity_id
  cross join lateral (select reseau.organization_match_key(coalesce(o.company, '')) as key) k
  left join grp g on g.match_key = k.key
  where not p_include_applied
    and a.user_id = (select public.kairo_uid())
    and (coalesce(nullif(a.current_step, ''), a.status) not in ('wishlist', 'saved', 'ignored')
         or a.apply_status = 'submitted' or a.applied_at is not null or a.submitted_at is not null)
    and k.key <> ''
),
-- Les offres suivies par le compte (racines de leurs groupes de doublons).
mine as materialized (
  select distinct coalesce(o.duplicate_of, o.id) as opportunity_id
  from public.application a
  join public.opportunity o on o.id = a.opportunity_id
  where a.user_id = (select public.kairo_uid())
),
-- 215 : les notes du compte et les offres vivantes, lues chacune une fois, puis jointes par
-- hachage (le plan générique, qui croyait la boîte presque vide, les joignait offre par offre).
scored as materialized (
  select ou.opportunity_id, ou.score,
         (ou.score_reason is not null and starts_with(ou.score_reason, '[heuristique]')) as prov
  from public.opportunity_user ou
  where ou.user_id = (select public.kairo_uid())
    and ou.score is not null and ou.score >= coalesce(p_score_min, 1)
),
live as materialized (
  select o.id, o.company, o.scraped_at
  from public.opportunity o
  where o.expired_at is null
    and (p_space is null or o.space = p_space)
    and (p_kind is null or o.kind = p_kind)
    and (p_locations is null or o.location ilike any (p_locations))
    -- Anti-jointure hachée : jamais de NULL d'un côté ni de l'autre, donc `not in` = `not exists`.
    and coalesce(o.duplicate_of, o.id) not in (select m.opportunity_id from mine m)
),
-- La boîte : vivante, notée, sans candidature du compte, aux filtres simples.
base as materialized (
  select l.id, l.company, s.score, l.scraped_at, s.prov
  from live l
  join scored s on s.opportunity_id = l.id
),
-- La firme de chaque NOM d'entreprise de la boîte, calculée une fois par nom (et seulement si
-- un filtre la demande) : la clé normalisée, puis son groupe d'alias explicites.
firms as materialized (
  select d.company, coalesce(g.group_key, d.key) as gk
  from (select n.company, reseau.organization_match_key(coalesce(n.company, '')) as key
        from (select distinct b.company from base b where p_company is not null or not p_include_applied) n) d
  left join grp g on g.match_key = d.key
),
box as (
  select b.*
  from base b
  left join firms f on f.company = b.company
  where case when p_company is null then true
             else b.company ilike '%' || replace(replace(replace(p_company, '\', '\\'), '%', '\%'), '_', '\_') || '%'
                  or f.gk in (select w.gk from wanted w)
        end
    and case when p_include_applied then true
             else f.gk is null or f.gk = '' or f.gk not in (select af.gk from applied_firms af)
        end
),
page as (
  select b.*
  from box b
  left join cur c on true
  where c.id is null
     or b.score < c.score
     or (b.score = c.score and (b.prov and not c.prov
         or (b.prov = c.prov and (b.scraped_at < c.scraped
             or (b.scraped_at = c.scraped and b.id > c.id)))))
  order by b.score desc, b.prov, b.scraped_at desc, b.id
  limit greatest(1, least(coalesce(p_limit, 20), 200)) + 1
),
numbered as (
  select p.*, row_number() over (order by p.score desc, p.prov, p.scraped_at desc, p.id) as rn
  from page p
),
shown as (select * from numbered where rn <= greatest(1, least(coalesce(p_limit, 20), 200))),
-- Matérialisé : calculé UNE fois pour la page (sinon une fois par ligne rendue).
standing as materialized (select public.inbox_standing(array(select id from shown), p_today) as s)
select jsonb_build_object(
  'rows', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', o.id, 'space', o.space, 'kind', o.kind, 'title', o.title, 'company', o.company,
             'location', o.location, 'remote', o.remote, 'url', o.url,
             'salary_min', o.salary_min, 'salary_max', o.salary_max, 'currency', o.currency,
             'source', o.source, 'posted_at', o.posted_at, 'deadline', o.deadline,
             'starts_at', o.starts_at, 'ends_at', o.ends_at,
             'score', ou.score, 'score_reason', ou.score_reason, 'scraped_at', o.scraped_at,
             'expired_at', o.expired_at,
             'standing', (select st.s -> o.id::text from standing st)
           ) order by sh.rn)
    from shown sh
    join public.opportunity o on o.id = sh.id
    join public.opportunity_user ou on ou.opportunity_id = o.id and ou.user_id = (select public.kairo_uid())), '[]'::jsonb),
  'next_cursor', (
    select sh.score || '|' || sh.prov || '|' || sh.scraped_at::text || '|' || sh.id
    from shown sh
    where exists (select 1 from numbered n where n.rn > (select max(rn) from shown))
    order by sh.rn desc limit 1)
)
$function$;

-- ─── 2. inbox_counts : opportunity_user lue par bitmap ───────────────────────────────────────
alter function public.inbox_counts(timestamptz) set enable_indexscan = off;
