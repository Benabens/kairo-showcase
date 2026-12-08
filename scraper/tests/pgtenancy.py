"""Outils des tests SQL « plusieurs comptes » (migrations 030+, docs/TENANCY.md).

Base de RÉPÉTITION uniquement (tests/pg/embedded.sh, jamais la prod). Chaque test se joue
dans une transaction annulée à la fin. Les rôles et les claims sont ceux que pose
PostgREST : `set local role …` + `request.jwt.claims` (+ `request.headers`).
"""

from __future__ import annotations

import json
import uuid

# Le compte du propriétaire : même identifiant que public.kairo_owner_id() (030), semé par
# tests/pg/auth_stub.sql comme il existe en prod.
OWNER_ID = "00000000-0000-4000-8000-000000000001"
OWNER_EMAIL = "owner@example.com"


def make_user(cur, email: str) -> str:
    """Crée un compte tiers comme le ferait une inscription : par le verrou OUVERT."""
    user_id = str(uuid.uuid4())
    cur.execute("reset role")
    cur.execute("select set_config('request.jwt.claims', '', true)")
    cur.execute("select signup_open from public.kairo_config")
    was_open = cur.fetchone()[0]
    cur.execute("update public.kairo_config set signup_open = true")
    cur.execute("insert into auth.users (id, email) values (%s, %s)", (user_id, email))
    cur.execute("update public.kairo_config set signup_open = %s", (was_open,))
    return user_id


def _become(cur, role: str, claims: dict, headers: dict | None = None) -> None:
    cur.execute("reset role")
    cur.execute("select set_config('request.jwt.claims', %s, true)", (json.dumps(claims),))
    cur.execute(
        "select set_config('request.headers', %s, true)", (json.dumps(headers) if headers else "",)
    )
    cur.execute(f"set local role {role}")


def as_user(cur, user_id: str, email: str = "someone@example.com") -> None:
    """Un compte connecté : rôle authenticated, claims d'un vrai jeton."""
    _become(cur, "authenticated", {"role": "authenticated", "sub": user_id, "email": email})


def as_owner(cur) -> None:
    as_user(cur, OWNER_ID, OWNER_EMAIL)


def as_anon(cur) -> None:
    _become(cur, "anon", {"role": "anon"})


def as_service(cur, acting_for: str | None = None) -> None:
    """Un worker (clé service_role) ; `acting_for` = l'en-tête x-kairo-user."""
    _become(
        cur,
        "service_role",
        {"role": "service_role"},
        {"x-kairo-user": acting_for} if acting_for else None,
    )


def as_admin(cur) -> None:
    """Le superutilisateur de la base de répétition (pose les données d'un test)."""
    cur.execute("reset role")
    cur.execute("select set_config('request.jwt.claims', '', true)")
    cur.execute("select set_config('request.headers', '', true)")


def copilot_run_stub(cur) -> None:
    """Une `copilot_run` vide quand la 234 l'a retirée : les migrations d'avant (191, 210) et
    leurs retours arrière, rejoués par un test, la lisent encore. Dans la transaction du test."""
    cur.execute(
        "create table if not exists public.copilot_run "
        "(id uuid, user_id uuid, application_id uuid, created_at timestamptz)"
    )


def has_legacy_columns(cur) -> bool:
    """Vrai tant que la 036 n'a pas retiré les colonnes personnelles d'`opportunity`."""
    cur.execute(
        "select exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'opportunity' and column_name = 'score')"
    )
    return bool(cur.fetchone()[0])


def has_transition(cur) -> bool:
    """Vrai tant que la 035 n'a pas retiré les replis de transition."""
    cur.execute(
        "select exists (select 1 from pg_trigger "
        "where tgname = 'opportunity_mirror_legacy_personal')"
    )
    return bool(cur.fetchone()[0])


def add_offer(cur, title: str = "Software Engineer Intern", company: str = "Acme", **cols) -> str:
    """Une offre du catalogue (comme l'ingestion : service_role, sans compte)."""
    opp = str(uuid.uuid4())
    row = {
        "id": opp,
        "dedupe_hash": f"t-{opp}",
        "space": "internship",
        "kind": "internship",
        "title": title,
        "company": company,
        "source": "custom:test",
        **cols,
    }
    names = ", ".join(row)
    marks = ", ".join(["%s"] * len(row))
    cur.execute(f"insert into public.opportunity ({names}) values ({marks})", list(row.values()))
    return opp


def note(cur, user_id: str, opportunity_id: str, score: int | None, **cols) -> None:
    """La lecture personnelle d'une offre, écrite comme un worker (service_role)."""
    row = {"user_id": user_id, "opportunity_id": opportunity_id, "score": score, **cols}
    names = ", ".join(row)
    marks = ", ".join(["%s"] * len(row))
    sets = ", ".join(f"{k} = excluded.{k}" for k in row if k not in ("user_id", "opportunity_id"))
    cur.execute(
        f"insert into public.opportunity_user ({names}) values ({marks}) "
        f"on conflict (user_id, opportunity_id) do update set {sets}",
        list(row.values()),
    )
