-- =============================================================================
-- 033 — Plusieurs comptes, étape A4 : chaque compte ne voit que ses lignes
--       (06/10/2026). Contrat : docs/TENANCY.md § 2 et § 3.
--
-- Compatible avec le code en prod : pour le propriétaire, seul compte existant, le résultat est
-- identique (toutes ses lignes portent son user_id depuis la 030). Chaque table
-- change de politique dans UN bloc : à aucun instant elle n'est sans politique.
-- Toutes les conditions sont en `(select …)` (InitPlan, une évaluation par requête).
-- Ré-exécutable. Retour arrière : supabase/rollback/033_tenancy_rls_down.sql.
--
--   application, activity, application_event, profile   tout, sur ses lignes ;
--   opportunity                 lire le catalogue (hors offres réservées au
--                               propriétaire) et ses offres privées ; écrire ses
--                               offres privées seulement ;
--   llm_job                     lire ses lignes (enfilement : llm_job_enqueue) ;
--   llm_usage, llm_quota, subscription   lire ses lignes ;
--   scrape_run                  inchangé : propriétaire seulement.
-- =============================================================================

do $$
begin
  -- Profil : une ligne par compte.
  drop policy if exists profile_authenticated_all on public.profile;
  drop policy if exists profile_own on public.profile;
  create policy profile_own on public.profile for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
end $$;

do $$
begin
  -- Candidature : la sienne. À la création, vers une offre qu'il voit (catalogue ou
  -- offre privée à lui) — jamais vers l'offre privée d'un autre compte. La condition
  -- ne porte que sur l'insertion : une carte existante reste modifiable même si son
  -- offre devient réservée au propriétaire par la suite.
  drop policy if exists application_authenticated_all on public.application;
  drop policy if exists application_own on public.application;
  drop policy if exists application_visible_offer on public.application;
  create policy application_own on public.application for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
  create policy application_visible_offer on public.application as restrictive for insert to authenticated
    with check (exists (select 1 from public.opportunity o where o.id = application.opportunity_id));
end $$;

do $$
begin
  drop policy if exists activity_authenticated_all on public.activity;
  drop policy if exists activity_own on public.activity;
  create policy activity_own on public.activity for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
end $$;

do $$
begin
  drop policy if exists application_event_owner on public.application_event;
  drop policy if exists application_event_own on public.application_event;
  create policy application_event_own on public.application_event for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
end $$;

do $$
begin
  -- Offres : la visibilité se décide ICI et nulle part ailleurs (vue et RPC en héritent).
  drop policy if exists opportunity_authenticated_all on public.opportunity;
  drop policy if exists opportunity_read on public.opportunity;
  drop policy if exists opportunity_private_insert on public.opportunity;
  drop policy if exists opportunity_private_update on public.opportunity;
  drop policy if exists opportunity_private_delete on public.opportunity;
  create policy opportunity_read on public.opportunity for select to authenticated
    using (added_by = (select auth.uid())
           or (added_by is null and (not owner_only or (select public.kairo_is_owner()))));
  create policy opportunity_private_insert on public.opportunity for insert to authenticated
    with check (added_by = (select auth.uid()));
  create policy opportunity_private_update on public.opportunity for update to authenticated
    using (added_by = (select auth.uid())) with check (added_by = (select auth.uid()));
  create policy opportunity_private_delete on public.opportunity for delete to authenticated
    using (added_by = (select auth.uid()));
end $$;

do $$
begin
  -- File LLM : lecture seule. Un compte qui écrirait la ligne choisirait son backend.
  drop policy if exists llm_job_owner on public.llm_job;
  drop policy if exists llm_job_own_read on public.llm_job;
  create policy llm_job_own_read on public.llm_job for select to authenticated
    using (user_id = (select auth.uid()));
end $$;
revoke insert, update, delete on public.llm_job from anon, authenticated;

do $$
begin
  drop policy if exists llm_usage_owner on public.llm_usage;
  drop policy if exists llm_usage_own_read on public.llm_usage;
  create policy llm_usage_own_read on public.llm_usage for select to authenticated
    using (user_id = (select auth.uid()));

  drop policy if exists llm_quota_owner on public.llm_quota;
  drop policy if exists llm_quota_own_read on public.llm_quota;
  create policy llm_quota_own_read on public.llm_quota for select to authenticated
    using (user_id = (select auth.uid()));

  drop policy if exists subscription_owner on public.subscription;
  drop policy if exists subscription_own_read on public.subscription;
  create policy subscription_own_read on public.subscription for select to authenticated
    using (user_id = (select auth.uid()));
end $$;
revoke insert, update, delete on public.llm_usage, public.llm_quota, public.subscription from anon, authenticated;

notify pgrst, 'reload schema';
