"""Tests SQL du paywall (migration 140) : sans abonnement en cours, un compte n'a plus accès à
rien de Kairo côté serveur — ni lecture, ni écriture, ni RPC qui enfile un travail — dès que
`kairo_config.paywall` est vrai. Le propriétaire et les abonnés passent ; les workers
(service_role) ne sont pas concernés. Drapeau faux (le défaut) : rien ne change.

    cd scraper && ./tests/pg/embedded.sh up
    KAIRO_TEST_DB_URL=postgresql://postgres@127.0.0.1:54329/postgres \
      uv run pytest tests/test_paywall_db.py -q

Deux comptes, rôles et claims comme les pose PostgREST. Ignoré sans KAIRO_TEST_DB_URL.
"""

from __future__ import annotations

import json
import os

import pytest

from tests.pgtenancy import OWNER_ID, as_admin, as_anon, as_owner, as_service, as_user, make_user

DB_URL = os.environ.get("KAIRO_TEST_DB_URL")
pytestmark = pytest.mark.skipif(not DB_URL, reason="KAIRO_TEST_DB_URL non défini")

# Seule table qu'un compte sans abonnement lit encore : la sienne, pour que la page
# d'abonnement sache où il en est.
OPEN_TABLES = {"public.subscription"}
CAPTURE = {"today_iso": "2026-10-19", "today_label": "lundi 19 octobre 2026"}


@pytest.fixture
def db():
    psycopg = pytest.importorskip("psycopg")
    conn = psycopg.connect(DB_URL)
    conn.autocommit = False
    yield conn
    conn.rollback()
    conn.close()


@pytest.fixture
def cur(db):
    cur = db.cursor()
    as_admin(cur)
    cur.execute(
        "select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'kairo_config' and column_name = 'paywall'"
    )
    if not cur.fetchone():
        pytest.fail("migration 140 non appliquée : kairo_config.paywall absente")
    return cur


@pytest.fixture
def people(cur) -> tuple[str, str]:
    """Alice paie, Bob non."""
    alice, bob = make_user(cur, "alice@example.org"), make_user(cur, "bob@example.org")
    subscribe(cur, alice)
    for user in (alice, bob):
        cur.execute("insert into public.todo (user_id, text) values (%s, 'Relancer Léa')", (user,))
    return alice, bob


def subscribe(
    cur, user: str, status: str = "active", period_end: str = "now() + interval '20 days'"
):
    as_admin(cur)
    cur.execute(
        "insert into public.subscription (user_id, plan, status, current_period_end) "
        f"values (%s, %s, %s, {period_end}) on conflict (user_id) do update set "
        "plan = excluded.plan, status = excluded.status, "
        "current_period_end = excluded.current_period_end",
        (user, "pro" if status != "canceled" else "free", status),
    )


def paywall(cur, on: bool) -> None:
    as_admin(cur)
    cur.execute("update public.kairo_config set paywall = %s", (on,))


def access(cur) -> bool:
    cur.execute("select public.kairo_has_access()")
    return bool(cur.fetchone()[0])


def todos(cur) -> int:
    cur.execute("select count(*) from public.todo")
    return int(cur.fetchone()[0])


def refused(db, do, *, why: str) -> None:
    import psycopg

    with pytest.raises(psycopg.Error, match=why), db.transaction():
        do(db.cursor())


def test_drapeau_faux_par_defaut_rien_ne_change(cur, people):
    _alice, bob = people
    cur.execute("select paywall from public.kairo_config")
    assert cur.fetchone()[0] is False
    as_user(cur, bob)
    assert access(cur) is True
    assert todos(cur) == 1
    cur.execute("insert into public.todo (text) values ('Préparer le CV')")


def test_sans_abonnement_tout_est_ferme_mais_l_abonnement_se_lit(db, cur, people):
    _alice, bob = people
    paywall(cur, True)
    as_user(cur, bob)
    assert access(cur) is False
    assert todos(cur) == 0
    cur.execute("select count(*) from public.my_opportunity")
    assert cur.fetchone()[0] == 0
    cur.execute("select count(*) from public.opportunity")
    assert cur.fetchone()[0] == 0
    cur.execute("select count(*) from reseau.person")
    assert cur.fetchone()[0] == 0
    # La ligne d'abonnement reste lisible : la page de paiement en a besoin.
    cur.execute("select count(*) from public.subscription")
    assert cur.fetchone()[0] == 0  # Bob n'en a pas, et ne voit pas celle d'Alice
    refused(
        db,
        lambda c: (as_user(c, bob), c.execute("insert into public.todo (text) values ('x')")),
        why="row-level security",
    )
    refused(
        db,
        lambda c: (
            as_user(c, bob),
            c.execute("insert into reseau.person (slug, first_name) values ('lea-martin', 'Léa')"),
        ),
        why="row-level security",
    )


def test_les_donnees_sont_conservees_et_reviennent_avec_l_abonnement(cur, people):
    _alice, bob = people
    paywall(cur, True)
    as_user(cur, bob)
    assert todos(cur) == 0
    subscribe(cur, bob)
    as_user(cur, bob)
    assert access(cur) is True
    assert todos(cur) == 1


def test_un_abonne_passe_et_ne_voit_que_ses_lignes(cur, people):
    alice, _bob = people
    paywall(cur, True)
    as_user(cur, alice)
    assert access(cur) is True
    assert todos(cur) == 1
    cur.execute("insert into public.todo (text) values ('Préparer le CV')")
    assert todos(cur) == 2
    cur.execute("select plan, status from public.subscription")
    assert cur.fetchall() == [("pro", "active")]


def test_le_proprietaire_passe_sans_abonnement(cur, people):
    paywall(cur, True)
    as_owner(cur)
    assert access(cur) is True
    cur.execute("insert into public.todo (text) values ('Relire le CV')")
    assert todos(cur) == 1


@pytest.mark.parametrize(
    ("status", "period_end", "expected"),
    [
        ("active", "now() + interval '20 days'", True),
        ("trialing", "now() + interval '20 days'", True),
        # Stripe relance la carte : l'accès reste ouvert pendant les relances.
        ("past_due", "now() + interval '20 days'", True),
        # Résilié ou impayé à la fin des relances : fermé, à la fin de la période.
        ("canceled", "now() - interval '1 day'", False),
        ("unpaid", "now() + interval '20 days'", False),
        ("incomplete", "now() + interval '20 days'", False),
        # Webhook de renouvellement en retard : trois jours de grâce, pas plus.
        ("active", "now() - interval '2 days'", True),
        ("active", "now() - interval '4 days'", False),
        ("active", "null", True),
    ],
)
def test_ce_qui_compte_comme_un_abonnement_en_cours(cur, people, status, period_end, expected):
    _alice, bob = people
    paywall(cur, True)
    subscribe(cur, bob, status, period_end)
    as_user(cur, bob)
    assert access(cur) is expected


def test_une_ligne_free_active_n_ouvre_rien(cur, people):
    _alice, bob = people
    paywall(cur, True)
    as_admin(cur)
    cur.execute(
        "insert into public.subscription (user_id, plan, status) values (%s, 'free', 'active')",
        (bob,),
    )
    as_user(cur, bob)
    assert access(cur) is False


def test_les_rpc_qui_enfilent_un_travail_refusent_sans_abonnement(db, cur, people):
    alice, bob = people
    paywall(cur, True)
    calls = [
        ("select public.llm_job_enqueue('rescore', '{}'::jsonb)", ()),
        (
            "select public.capture_job_enqueue('lina, nordlys capital', %s::jsonb)",
            (json.dumps(CAPTURE),),
        ),
    ]
    # Appairage du copilote : jusqu'à la 234, qui le retire.
    cur.execute("select to_regprocedure('public.copilot_pairing_start(text, text)') is not null")
    if cur.fetchone()[0]:
        calls.append(("select * from public.copilot_pairing_start('ABC', %s)", ("0" * 64,)))
    for call, args in calls:
        refused(db, lambda c, q=call, a=args: (as_user(c, bob), c.execute(q, a)), why="Abonnement")
    # L'abonnée, elle, enfile.
    as_user(cur, alice)
    cur.execute("select (public.llm_job_enqueue('rescore', '{}'::jsonb)).status")
    assert cur.fetchone()[0] == "queued"


def test_les_workers_ne_sont_pas_concernes(cur, people):
    _alice, bob = people
    paywall(cur, True)
    as_service(cur)
    cur.execute(
        "insert into public.llm_job (user_id, kind, backend) values (%s, 'rerank', 'none')", (bob,)
    )
    cur.execute("select count(*) from public.llm_job where user_id = %s", (bob,))
    assert cur.fetchone()[0] == 1


def test_un_visiteur_ne_peut_pas_demander_son_acces(db, cur):
    paywall(cur, True)
    refused(db, lambda c: (as_anon(c), access(c)), why="permission denied")


def test_le_drapeau_ne_se_lit_ni_ne_s_ecrit_par_un_compte(db, cur, people):
    alice, _bob = people
    refused(
        db,
        lambda c: (as_user(c, alice), c.execute("update public.kairo_config set paywall = false")),
        why="permission denied",
    )


def test_chaque_table_d_un_compte_porte_le_verrou(cur):
    """Toute table que le rôle authenticated peut toucher porte la politique restrictive
    `paywall` — une table ajoutée plus tard sans elle fait échouer ce test."""
    cur.execute(
        """
        select n.nspname || '.' || c.relname
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname in ('public', 'reseau') and c.relkind in ('r', 'p')
           and (has_table_privilege('authenticated', c.oid, 'select')
                or has_table_privilege('authenticated', c.oid, 'insert')
                or has_table_privilege('authenticated', c.oid, 'update')
                or has_table_privilege('authenticated', c.oid, 'delete')
                or exists (select 1 from information_schema.column_privileges p
                            where p.table_schema = n.nspname and p.table_name = c.relname
                              and p.grantee = 'authenticated'))
           and not exists (select 1 from pg_policies p
                            where p.schemaname = n.nspname and p.tablename = c.relname
                              and p.policyname = 'paywall' and p.permissive = 'RESTRICTIVE'
                              and p.roles @> array['authenticated']::name[] and p.cmd = 'ALL')
        """
    )
    missing = {row[0] for row in cur.fetchall()} - OPEN_TABLES
    assert missing == set()


def test_les_fichiers_du_copilote_ne_se_deposent_plus_mais_se_relisent(cur):
    cur.execute(
        "select policyname, cmd from pg_policies where schemaname = 'storage' "
        "and tablename = 'objects' and policyname like 'paywall%%' and permissive = 'RESTRICTIVE' "
        "order by 1"
    )
    assert cur.fetchall() == [("paywall_insert", "INSERT"), ("paywall_update", "UPDATE")]


def test_le_proprietaire_est_celui_de_la_base(cur):
    """Garde-fou de la fixture : le propriétaire des tests est bien `kairo_owner_id()`."""
    cur.execute("select public.kairo_owner_id()::text")
    assert cur.fetchone()[0] == OWNER_ID
