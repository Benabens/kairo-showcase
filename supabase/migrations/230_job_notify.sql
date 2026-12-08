-- =============================================================================
-- 230 — Réveil des workers par NOTIFY (30/11/2026, réduction de l'egress).
--
-- Le projet a dépassé le quota d'egress du plan gratuit (5,55 Go / 5 Go, cycle 13/11 → 13/12) :
-- les workers sondaient leurs files en boucle (~20 000 GET llm_job, ~17 000 GET copilot_run,
-- ~4 300 apply_job_claim par jour, et autant de lignes de journal). Désormais un job qui entre
-- en file le dit sur le canal `kairo_jobs` ; les workers l'écoutent (LISTEN, scraper/wakeup.py)
-- et ne regardent plus la file d'eux-mêmes qu'une fois toutes les 5 minutes (filet).
--
--   kairo_job_notify()   trigger AFTER sur llm_job, copilot_task, apply_job : un job inséré en
--                        file, ou qui y revient (statut → queued / waiting), ou dont l'heure
--                        (`run_after`) bouge, envoie {"t": table, "k": kind, "b": backend,
--                        "due": epoch s | null}. `due` seulement si le job attend une heure à
--                        venir (plus d'une seconde) : le worker se réveille à cette heure-là.
--
-- CONFIDENTIALITÉ : la charge utile ne porte ni compte, ni identifiant de job, ni contenu — la
-- table, le genre de travail et le backend, rien d'autre. Seule une connexion Postgres peut
-- écouter (LISTEN) : ni l'API (PostgREST) ni Realtime ne relaient ce canal.
-- NOTIFY est transactionnel : envoyé au COMMIT, jamais pour une transaction annulée ; deux
-- charges identiques dans la même transaction n'en font qu'une (une rafale d'insertions par
-- une RPC réveille une fois).
--
-- Suppose : 016 (llm_job), 051 (apply_job), 081 (copilot_task ; `run_after` absent de ces
-- deux-là, lu par to_jsonb). ADDITIVE : aucune colonne, aucune donnée touchée.
-- Sans elle, les workers tournent comme avant : le filet de 5 minutes, ou l'ancien sondage si
-- aucune connexion d'écoute n'est configurée (KAIRO_LISTEN_DB_URL).
-- Retour arrière : supabase/rollback/230_job_notify_down.sql.
-- =============================================================================

create or replace function public.kairo_job_notify()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_row jsonb := to_jsonb(new);
  v_at timestamptz := (v_row ->> 'run_after')::timestamptz;
begin
  perform pg_notify(
    'kairo_jobs',
    json_build_object(
      't', tg_table_name,
      'k', v_row ->> 'kind',
      'b', coalesce(v_row ->> 'backend', ''),
      'due', case when v_at > now() + interval '1 second'
                  then floor(extract(epoch from v_at))::bigint end
    )::text
  );
  return null;
end;
$$;

-- Ni l'API ni les comptes n'appellent cette fonction : seuls les triggers.
revoke all on function public.kairo_job_notify() from public, anon, authenticated;

-- llm_job : insertion en file, retour en file, heure déplacée.
drop trigger if exists llm_job_notify_insert on public.llm_job;
create trigger llm_job_notify_insert after insert on public.llm_job
  for each row when (new.status in ('queued', 'waiting'))
  execute function public.kairo_job_notify();
drop trigger if exists llm_job_notify_update on public.llm_job;
create trigger llm_job_notify_update after update of status, run_after on public.llm_job
  for each row when (
    new.status in ('queued', 'waiting')
    and (old.status is distinct from new.status or old.run_after is distinct from new.run_after)
  )
  execute function public.kairo_job_notify();

-- copilot_task : une tâche naît d'un remplissage vivant ; la personne attend devant son onglet.
drop trigger if exists copilot_task_notify_insert on public.copilot_task;
create trigger copilot_task_notify_insert after insert on public.copilot_task
  for each row when (new.status in ('queued', 'waiting'))
  execute function public.kairo_job_notify();
drop trigger if exists copilot_task_notify_update on public.copilot_task;
create trigger copilot_task_notify_update after update of status on public.copilot_task
  for each row when (
    new.status in ('queued', 'waiting') and old.status is distinct from new.status
  )
  execute function public.kairo_job_notify();

-- apply_job : préparé à l'avance, mais le dossier d'essai à blanc est attendu dans la minute.
drop trigger if exists apply_job_notify_insert on public.apply_job;
create trigger apply_job_notify_insert after insert on public.apply_job
  for each row when (new.status = 'queued')
  execute function public.kairo_job_notify();
drop trigger if exists apply_job_notify_update on public.apply_job;
create trigger apply_job_notify_update after update of status on public.apply_job
  for each row when (new.status = 'queued' and old.status is distinct from new.status)
  execute function public.kairo_job_notify();
