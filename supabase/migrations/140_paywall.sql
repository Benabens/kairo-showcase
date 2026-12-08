-- 140 — Paywall : Kairo sans plan gratuit (décision produit du 19/10/2026, docs/BILLING.md § Paywall).
--
-- Drapeau `kairo_config.paywall` (faux par défaut : rien ne change à l'application de cette
-- migration). Vrai : un compte connecté sans abonnement en cours n'a plus accès à RIEN côté
-- serveur — ni lecture, ni écriture, ni RPC qui enfile un travail — sauf sa propre ligne
-- `subscription` (la page de paiement en a besoin) et l'export de ses données (141).
-- Le propriétaire (`kairo_is_owner()`, jamais une adresse) et les abonnés passent ; les
-- workers (service_role, BYPASSRLS) ne sont pas concernés. Les données ne sont jamais
-- effacées : elles reviennent telles quelles avec l'abonnement.
--
-- Le verrou est une politique RESTRICTIVE `paywall` sur chaque table qu'un compte peut toucher
-- (les siennes, et le catalogue partagé : offres, sources, journal des scans) : elle
-- s'ajoute (ET) aux politiques existantes sans les réécrire. Une table ajoutée plus tard doit
-- la porter aussi (scraper/tests/test_paywall_db.py le vérifie). Les RPC `security definer`
-- qui enfilent un travail passent outre la RLS : un déclencheur les arrête à l'insertion.
--
-- Activer (en prod, après `KAIRO_PAYWALL=1` dans Vercel, docs/BILLING.md § Paywall) :
--     update public.kairo_config set paywall = true;
-- Désactiver : la même avec false (effet immédiat, sans déploiement).
-- Retour arrière : supabase/rollback/140_paywall_down.sql. Additive.

alter table public.kairo_config add column if not exists paywall boolean not null default false;
comment on column public.kairo_config.paywall is
  'Paywall actif (migration 140) : sans abonnement en cours, un compte non propriétaire n''accède plus qu''à sa ligne subscription et à l''export de ses données. Faux par défaut.';

-- Un abonnement EN COURS : plan Pro, statut actif / en essai / en relance de paiement
-- (Stripe relance la carte, l'accès reste ouvert), et une période qui n'est pas finie depuis
-- plus de trois jours (un webhook de résiliation perdu n'ouvre pas l'accès indéfiniment ;
-- Stripe retente un webhook pendant trois jours). Même règle : app/src/lib/paywall.ts,
-- scraper/scoring/routing.py (`ACTIVE_STATUSES`, `PERIOD_GRACE`).
create or replace function public.kairo_subscribed(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user is not null and exists (
    select 1 from public.subscription s
     where s.user_id = p_user
       and s.plan = 'pro'
       and s.status in ('active', 'trialing', 'past_due')
       and (s.current_period_end is null or s.current_period_end > now() - interval '3 days')
  )
$$;
revoke all on function public.kairo_subscribed(uuid) from public, anon, authenticated;
grant execute on function public.kairo_subscribed(uuid) to service_role;

create or replace function public.kairo_paywall_on()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select c.paywall from public.kairo_config c limit 1), false)
$$;
revoke all on function public.kairo_paywall_on() from public, anon, authenticated;
grant execute on function public.kairo_paywall_on() to service_role;

-- « Ce compte a-t-il accès à Kairo ? » — la question que posent la RLS, le middleware et
-- les routes de l'app. Vrai sans paywall, pour le propriétaire, et pour un abonné en cours.
create or replace function public.kairo_has_access()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not public.kairo_paywall_on()
      or public.kairo_is_owner()
      or public.kairo_subscribed(auth.uid())
$$;
revoke all on function public.kairo_has_access() from public, anon;
grant execute on function public.kairo_has_access() to authenticated, service_role;

-- Le verrou de chaque table d'un compte. `(select …)` : évalué une fois par requête.
do $$
declare
  t text;
begin
  foreach t in array array[
    'public.activity', 'public.application', 'public.application_event',
    'public.application_official_form', 'public.apply_job', 'public.apply_profile',
    'public.apply_profile_secret', 'public.attestation_choice', 'public.attestation_wording',
    'public.billing_event', 'public.company_follow', 'public.company_process',
    'public.copilot_answer', 'public.copilot_batch', 'public.copilot_dossier',
    'public.copilot_field_outcome', 'public.copilot_pairing', 'public.copilot_run',
    'public.copilot_task', 'public.llm_job', 'public.llm_quota', 'public.llm_usage',
    'public.opportunity', 'public.opportunity_user', 'public.pipeline_pref', 'public.profile',
    'public.scrape_run', 'public.source_registry', 'public.source_request', 'public.todo',
    'reseau.fact', 'reseau.interaction', 'reseau.organization', 'reseau.organization_alias',
    'reseau.person', 'reseau.person_group', 'reseau.person_group_member', 'reseau.person_link',
    'reseau.person_organization', 'reseau.reminder'
  ] loop
    execute format('drop policy if exists paywall on %s', t);
    execute format(
      'create policy paywall on %s as restrictive for all to authenticated '
      'using ((select public.kairo_has_access())) with check ((select public.kairo_has_access()))',
      t);
  end loop;
end
$$;

-- Les fichiers du copilote (CV, relevé, captures), sur leurs deux espaces seulement : sans
-- abonnement, plus rien ne s'y dépose ni ne s'y remplace. Les relire (et les effacer) reste
-- permis : ce sont les fichiers de la personne, que l'export du compte (141) lui rend.
drop policy if exists paywall on storage.objects;
drop policy if exists paywall_insert on storage.objects;
drop policy if exists paywall_update on storage.objects;
create policy paywall_insert on storage.objects as restrictive for insert to authenticated
  with check (bucket_id not in ('apply-documents', 'apply-captures') or (select public.kairo_has_access()));
create policy paywall_update on storage.objects as restrictive for update to authenticated
  using (bucket_id not in ('apply-documents', 'apply-captures') or (select public.kairo_has_access()))
  with check (bucket_id not in ('apply-documents', 'apply-captures') or (select public.kairo_has_access()));

-- Les RPC `security definer` qui enfilent un travail (llm_job_enqueue, capture_job_enqueue,
-- copilot_task_enqueue, copilot_pairing_start) écrivent hors RLS : refus à l'insertion quand
-- c'est un COMPTE (jeton avec `sub`) sans accès qui les appelle. Les workers (service_role,
-- sans `sub`) passent.
create or replace function public.kairo_paywall_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is not null and not public.kairo_has_access() then
    raise exception using errcode = '42501',
      message = 'Abonnement Kairo requis : abonne-toi pour continuer.';
  end if;
  return new;
end
$$;
revoke all on function public.kairo_paywall_guard() from public, anon, authenticated;

drop trigger if exists paywall_guard on public.llm_job;
create trigger paywall_guard before insert on public.llm_job
  for each row execute function public.kairo_paywall_guard();
drop trigger if exists paywall_guard on public.copilot_task;
create trigger paywall_guard before insert on public.copilot_task
  for each row execute function public.kairo_paywall_guard();
drop trigger if exists paywall_guard on public.copilot_pairing;
create trigger paywall_guard before insert on public.copilot_pairing
  for each row execute function public.kairo_paywall_guard();
