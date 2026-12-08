#!/bin/zsh
# Postgres LOCAL de répétition (jamais la prod) : stub `auth` + migrations 001→N.
#
#   ./tests/pg/embedded.sh up   [DIR]   # initdb si besoin, démarre, applique stub + migrations
#   ./tests/pg/embedded.sh down [DIR]   # arrête
#   ./tests/pg/embedded.sh reset [DIR]  # efface et recommence
#   KAIRO_PG_UPTO=034 ./tests/pg/embedded.sh reset   # s'arrête après la migration 034
#
# `up` n'applique que les migrations PAS ENCORE appliquées à cette base (registre
# kairo_test.applied) : depuis la 036, qui retire des colonnes, on ne peut plus tout
# rejouer sur une base existante. Migration modifiée en cours de travail → `reset`.
#   KAIRO_TEST_DB_URL=postgresql://postgres@127.0.0.1:54329/postgres uv run pytest tests/test_*_db.py -q
#
# Binaires : Homebrew postgresql (initdb, pg_ctl, psql dans le PATH). Port 54329,
# superutilisateur `postgres` en `trust` sur localhost (aucun mot de passe).
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
CMD=${1:-up}
DIR=${2:-${KAIRO_PG_DIR:-${TMPDIR:-/tmp}/kairo-pg}}
PORT=${KAIRO_PG_PORT:-54329}
DATA="$DIR/data"
# Socket Unix : chemin court obligatoire (macOS : 103 octets max) — jamais le dossier de données.
SOCK=${KAIRO_PG_SOCK:-/tmp/kairo-pg-sock}
URL="postgresql://postgres@127.0.0.1:$PORT/postgres"

case "$CMD" in
  down)
    [[ -d "$DATA" ]] && pg_ctl -D "$DATA" stop -m fast >/dev/null 2>&1 || true
    exit 0 ;;
  reset)
    [[ -d "$DATA" ]] && pg_ctl -D "$DATA" stop -m fast >/dev/null 2>&1 || true
    rm -rf "$DIR"
    ;;
  up) ;;
  *) echo "usage : $0 up|down|reset [DIR]" >&2; exit 2 ;;
esac

mkdir -p "$DIR" "$SOCK"
if [[ ! -f "$DATA/PG_VERSION" ]]; then
  initdb -D "$DATA" -U postgres --auth=trust --encoding=UTF8 --locale=C >"$DIR/initdb.log" 2>&1
fi
if ! pg_ctl -D "$DATA" status >/dev/null 2>&1; then
  pg_ctl -D "$DATA" -o "-p $PORT -k $SOCK -c listen_addresses=127.0.0.1" -l "$DIR/pg.log" start >/dev/null
fi
for _ in $(seq 1 30); do
  psql "$URL" -c 'select 1' >/dev/null 2>&1 && break
  sleep 0.3
done
# Un autre Postgres sur ce port (celui d'une autre session) : ne jamais y toucher.
SERVED="$(psql -Atq "$URL" -c 'show data_directory' 2>/dev/null)"
if [[ "${SERVED:A}" != "${DATA:A}" ]]; then
  echo "ÉCHEC : le serveur du port $PORT n'est pas celui de $DATA — choisis un autre KAIRO_PG_PORT" >&2
  exit 1
fi
psql -q -v ON_ERROR_STOP=1 "$URL" -c "create schema if not exists kairo_test" \
  -c "create table if not exists kairo_test.applied (name text primary key, at timestamptz not null default now())" >/dev/null 2>&1
# Le stub pose les droits par défaut de Supabase (tout à anon / authenticated) : une seule
# fois, AVANT les migrations — rejoué après, il rendrait ce qu'elles ont retiré.
if [[ "$(psql -Atq "$URL" -c 'select count(*) from kairo_test.applied')" == "0" ]]; then
  psql -q -v ON_ERROR_STOP=1 "$URL" -f "$HERE/auth_stub.sql"
  psql -q -v ON_ERROR_STOP=1 "$URL" -f "$HERE/storage_stub.sql"
fi
for f in "$ROOT"/supabase/migrations/*.sql; do
  name="${f:t}"
  [[ -n "${KAIRO_PG_UPTO:-}" && "${name%%_*}" > "$KAIRO_PG_UPTO" ]] && continue
  [[ "$(psql -Atq "$URL" -c "select 1 from kairo_test.applied where name = '$name'")" == "1" ]] && continue
  psql -q -v ON_ERROR_STOP=1 "$URL" -f "$f" >/dev/null || { echo "ÉCHEC : $f" >&2; exit 1; }
  psql -q -v ON_ERROR_STOP=1 "$URL" -c "insert into kairo_test.applied (name) values ('$name')"
done
echo "KAIRO_TEST_DB_URL=$URL"
