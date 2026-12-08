"""Garde-fou pg-safeupdate (bug de prod du 22/10/2026, migration 178).

Supabase charge pg-safeupdate pour les requêtes venues de l'API : un UPDATE ou un DELETE sans
WHERE y est refusé (code 21000, « UPDATE requires a WHERE clause »), même exécuté DANS une
fonction `security definer` ou un déclencheur. La 177 l'a fait dans `mail_gmail_save` : « Connecter
Gmail » échouait en prod. Les migrations elles-mêmes (rôle postgres) n'y sont pas soumises : ce
sont les FONCTIONS qui comptent.

1. Balayage : aucune fonction des schémas public / reseau, telle qu'elle est en base après
   toutes les migrations, n'a d'UPDATE ou de DELETE sans WHERE à son niveau (un WHERE de
   sous-requête ne compte pas). `where true` dit « toutes les lignes » explicitement : accepté.
2. Avec le vrai safeupdate (`KAIRO_SAFEUPDATE_LIB` = chemin de safeupdate.so / .dylib, compilé
   depuis https://github.com/eradman/pg-safeupdate) : « Connecter Gmail » passe sous lui.

Ignoré sans KAIRO_TEST_DB_URL.
"""

from __future__ import annotations

import json
import os
import re
import uuid

import pytest

from tests.pgtenancy import as_admin, make_user

DB_URL = os.environ.get("KAIRO_TEST_DB_URL")
SAFEUPDATE_LIB = os.environ.get("KAIRO_SAFEUPDATE_LIB")
pytestmark = pytest.mark.skipif(not DB_URL, reason="KAIRO_TEST_DB_URL non défini")

# Un UPDATE (pas le « do update » d'un INSERT … ON CONFLICT, ni un « for update ») et un DELETE.
_UPDATE = re.compile(
    r"(?<!\bdo\s)\bupdate\s+(?:only\s+)?[\w.\"]+(?:\s+(?:as\s+)?(?!set\b)\w+)?\s+set\b", re.I
)
_DELETE = re.compile(r"\bdelete\s+from\s+(?:only\s+)?[\w.\"]+", re.I)
_TOKENS = re.compile(r"[()]|\bwhere\b", re.I)


def _has_own_where(rest: str) -> bool:
    """Un WHERE au niveau de l'instruction (pas dans une sous-requête), avant sa fin."""
    depth = 0
    for m in _TOKENS.finditer(rest):
        token = m.group(0)
        if token == "(":
            depth += 1
        elif token == ")":
            depth -= 1
            if depth < 0:
                return False  # la parenthèse qui contenait l'instruction se ferme
        elif depth == 0:
            return True
    return False


def unbounded(src: str) -> list[str]:
    """Les UPDATE / DELETE sans WHERE d'un corps de fonction (commentaires retirés)."""
    found: list[str] = []
    for stmt in re.sub(r"--[^\n]*", " ", src).split(";"):
        for rx in (_UPDATE, _DELETE):
            for m in rx.finditer(stmt):
                if not _has_own_where(stmt[m.end() :]):
                    found.append(" ".join(stmt[m.start() : m.start() + 100].split()))
    return found


@pytest.fixture
def db():
    psycopg = pytest.importorskip("psycopg")
    conn = psycopg.connect(DB_URL)
    conn.autocommit = False
    yield conn
    conn.rollback()
    conn.close()


def offenders(cur) -> list[str]:
    cur.execute(
        "select n.nspname || '.' || p.proname, p.prosrc from pg_proc p "
        "join pg_namespace n on n.oid = p.pronamespace "
        "join pg_language l on l.oid = p.prolang "
        "where n.nspname in ('public', 'reseau') and l.lanname in ('plpgsql', 'sql')"
    )
    return [f"{name} : {s}" for name, src in cur.fetchall() for s in unbounded(src)]


def test_aucune_fonction_n_ecrit_sans_where(db):
    cur = db.cursor()
    as_admin(cur)
    assert offenders(cur) == []


def test_le_balayage_voit_bien_une_fonction_fautive(db):
    cur = db.cursor()
    as_admin(cur)
    cur.execute(
        "create function public.zz_safeupdate_probe() returns void language sql as $$ "
        "update public.kairo_config set signup_open = signup_open; "
        "delete from public.todo t where t.id in (select id from public.todo); "
        "update public.kairo_config set paywall = paywall where true $$"
    )
    found = offenders(cur)
    assert found == [
        "public.zz_safeupdate_probe : update public.kairo_config set signup_open = signup_open"
    ]
    # Ce qui n'est pas un UPDATE / DELETE nu n'est pas compté.
    assert unbounded("insert into t (a) values (1) on conflict (a) do update set a = 2") == []
    assert unbounded("select * from t where id = 1 for update") == []
    assert unbounded("update t set a = (select b from u where u.id = 1)") != []


@pytest.mark.skipif(not SAFEUPDATE_LIB, reason="KAIRO_SAFEUPDATE_LIB non défini (pg-safeupdate)")
def test_connecter_gmail_passe_sous_safeupdate(db):
    cur = db.cursor()
    as_admin(cur)
    cur.execute("update public.kairo_config set paywall = false where true")
    user = make_user(cur, f"safe-{uuid.uuid4().hex[:8]}@example.org")
    cur.execute(f"load '{SAFEUPDATE_LIB}'")
    cur.execute(
        "select set_config('request.jwt.claims', %s, true)",
        (json.dumps({"role": "authenticated", "sub": user}),),
    )
    cur.execute("set local role authenticated")
    cur.execute(
        "select public.mail_gmail_save('safe@gmail.com', %s)", ("v1.AAAAAAAAAAAAAAAA." + "B" * 60,)
    )
    cur.execute("select public.mail_gmail_forget()")
    assert cur.fetchone() == (True,)
