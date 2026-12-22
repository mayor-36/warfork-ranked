#!/bin/sh
set -e

case "${1:-}" in
  doctor)
    shift
    exec node apps/clip-renderer/dist/doctor.js "$@"
    ;;
  sync-assets)
    shift
    exec node apps/clip-renderer/dist/doctor.js sync-assets "$@"
    ;;
  "")
    exec node apps/clip-renderer/dist/index.js
    ;;
  --*)
    exec node apps/clip-renderer/dist/index.js "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
