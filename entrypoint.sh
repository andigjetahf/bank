#!/bin/sh
set -e
echo "[Bank Entrypoint] Waiting for PostgreSQL..."
until nc -z $(echo $DATABASE_URL | sed 's|.*@||' | sed 's|/.*||' | sed 's|:| |') ; do
  sleep 1
done
echo "[Bank Entrypoint] PostgreSQL is up."
echo "[Bank Entrypoint] Syncing Prisma schema..."
npx prisma db push --skip-generate --accept-data-loss
echo "[Bank Entrypoint] Starting Bank Service..."
exec node dist/index.js
