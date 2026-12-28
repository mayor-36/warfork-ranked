#!/bin/sh
set -e

case "${1:-}" in
  db:migrate)
    shift
    exec node packages/db/dist/migrate.js "$@"
    ;;
  db:seed)
    shift
    exec node packages/db/dist/seed.js "$@"
    ;;
  db:ensure-ro-role)
    shift
    exec node packages/db/dist/ensureReadOnlyRole.js "$@"
    ;;
  db:ensure-admin-role)
    shift
    exec node packages/db/dist/ensureAdminRole.js "$@"
    ;;
  db:ensure-player-role)
    shift
    exec node packages/db/dist/ensurePlayerRole.js "$@"
    ;;
  db:ensure-bot-role)
    shift
    exec node packages/db/dist/ensureBotRole.js "$@"
    ;;
  db:ensure-worker-role)
    shift
    exec node packages/db/dist/ensureWorkerRole.js "$@"
    ;;
  db:ensure-clip-renderer-role)
    shift
    exec node packages/db/dist/ensureClipRendererRole.js "$@"
    ;;
  rating:recalculate)
    shift
    exec node apps/worker/dist/cli/recalculate.js "$@"
    ;;
  achievements:recalculate)
    shift
    exec node apps/worker/dist/cli/recalculateAchievements.js "$@"
    ;;
  xp:recalculate)
    shift
    exec node apps/worker/dist/cli/recalculateXp.js "$@"
    ;;
  worker:poll-udp)
    shift
    exec node apps/worker/dist/cli/pollUdp.js "$@"
    ;;
  worker:sftp-dry-run)
    shift
    exec node apps/worker/dist/cli/sftpDryRun.js "$@"
    ;;
  servers)
    shift
    exec node apps/worker/dist/cli/servers.js "$@"
    ;;
  maps:sync-r2)
    shift
    exec node apps/worker/dist/cli/syncMapsR2.js "$@"
    ;;
  "")
    exec node apps/worker/dist/index.js
    ;;
  --*)
    exec node apps/worker/dist/index.js "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
