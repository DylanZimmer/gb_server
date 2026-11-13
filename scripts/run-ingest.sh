#!/usr/bin/env bash
# Scheduled import. Runs on the host (the only code outside a container), for example from cron:
#   0 3 * * 0  /opt/gb_server/scripts/run-ingest.sh >> /var/log/gb-ingest.log 2>&1
# Arguments are passed to the ingest container, e.g.  ./scripts/run-ingest.sh --sources rxnorm --limit 20
#
# 1. Start Neo4j and run the ingest container (Compose waits for Neo4j to be healthy first).
# 2. In the API container: assign Concept IDs, fill translation gaps, rebuild packs.
# 3. Stop Neo4j again, even if a step failed.
set -uo pipefail
cd "$(dirname "$0")/.."

compose() { docker compose --profile jobs "$@"; }
trap 'echo "[run-ingest] stopping Neo4j"; compose stop gb-neo4j >/dev/null' EXIT

echo "[run-ingest] $(date -u +%FT%TZ) starting import"
compose run --rm -T ingest "$@"   # -T: no terminal, so cron runs never wait for input
ingest_status=$?
if [ "$ingest_status" -ne 0 ]; then
  # A failed source still leaves the others usable: the linker only reads imports that finished.
  echo "[run-ingest] ingest exited with $ingest_status; linking whatever finished"
fi

echo "[run-ingest] linking concepts and rebuilding packs"
compose exec -T gb-server node src/cli.js after-ingest
after_status=$?

if [ "$ingest_status" -ne 0 ]; then
  # after-ingest failures alert from inside the API; an ingest failure happens out here, so send it.
  compose exec -T gb-server node src/cli.js alert --message "Scheduled import failed (exit $ingest_status). See the ingest log on the host." || true
fi

echo "[run-ingest] done (ingest=$ingest_status, after-ingest=$after_status)"
[ "$ingest_status" -eq 0 ] && [ "$after_status" -eq 0 ]
