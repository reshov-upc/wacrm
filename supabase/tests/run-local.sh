#!/bin/bash
# Runs supabase/tests/embed_agents.sql against a throwaway Supabase Postgres in Docker.
# Nothing touches your real project. Usage: bash supabase/tests/run-local.sh
set -u
cd "$(dirname "$0")/../.."
C=embedtest
docker rm -f $C >/dev/null 2>&1
docker run -d --name $C -e POSTGRES_PASSWORD=pg supabase/postgres:15.8.1.060 >/dev/null || exit 1
trap 'docker rm -f $C >/dev/null 2>&1' EXIT
until docker exec $C pg_isready -U postgres -q 2>/dev/null; do sleep 1; done
sleep 15 # the image restarts once while initialising
psql_() { docker exec -i $C psql -U postgres "$@"; }
psql_ -q <<'SQL'
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim', true), ''), nullif(current_setting('request.jwt.claims', true), ''))::jsonb $$;
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif((auth.jwt() ->> 'sub'), '')::uuid $$;
SQL
for f in supabase/migrations/*.sql; do
  out=$(psql_ -v ON_ERROR_STOP=1 -q < "$f" 2>&1) || {
    # the image's older storage schema rejects the bucket migrations; they are not under test
    echo "$out" | grep -q 'relation "buckets"' || { echo "migration failed: $f"; echo "$out" | head -3; exit 1; }
  }
done
psql_ -v ON_ERROR_STOP=1 < supabase/tests/embed_agents.sql 2>&1 | grep -E "ok:|ERROR|FAILED|PASSED"
