-- Stub MINIMAL du schéma `auth` de Supabase pour rejouer les migrations Kairo
-- (001→016) sur un Postgres local — jamais la prod. Ce que les migrations
-- touchent : auth.users (trigger d'inscription 003/005), auth.uid() / auth.jwt()
-- (RLS 014, RPC 013 et 016), les rôles anon / authenticated / service_role, et
-- l'extension unaccent dans le schéma `extensions` (013).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
end $$;

create schema if not exists auth;
create schema if not exists extensions;
create extension if not exists unaccent with schema extensions;

create table if not exists auth.users (
  id                 uuid primary key default gen_random_uuid(),
  email              text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
alter table auth.users add column if not exists last_sign_in_at timestamptz;
-- app_metadata (posé par l'API Admin seulement) : drapeau des comptes de relecture (226).
alter table auth.users add column if not exists raw_app_meta_data jsonb not null default '{}'::jsonb;

-- Les sessions de Supabase Auth, réduites à ce que la migration 087 en touche : fermer la
-- session d'une extension déconnectée depuis l'app (`delete from auth.sessions`) ; la 241 lit
-- `updated_at` / `refreshed_at` (dernière activité d'un compte) — mêmes types qu'en prod.
create table if not exists auth.sessions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz,
  refreshed_at timestamp
);
alter table auth.sessions add column if not exists updated_at timestamptz;
alter table auth.sessions add column if not exists refreshed_at timestamp;

-- Consentements du serveur OAuth de Supabase (clients MCP), réduits à ce que lit l'entonnoir (237).
create table if not exists auth.oauth_consents (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  client_id  uuid not null default gen_random_uuid(),
  scopes     text not null default '',
  granted_at timestamptz not null default now(),
  revoked_at timestamptz
);

-- Les claims du JWT sont posés par les tests via set_config('request.jwt.claims', …, true).
create or replace function auth.jwt() returns jsonb
language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;
create or replace function auth.role() returns text
language sql stable as $$
  select auth.jwt() ->> 'role'
$$;

-- Droits par défaut de Supabase sur `public`.
grant usage on schema public, auth, extensions to anon, authenticated, service_role;
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
grant execute on all functions in schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
grant execute on all functions in schema auth to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

-- Comme en prod, le compte du propriétaire existe (même identifiant que
-- public.kairo_owner_id(), migration 030) : ses lignes s'y rattachent.
insert into auth.users (id, email)
values ('00000000-0000-4000-8000-000000000001', 'owner@example.com')
on conflict (id) do nothing;
