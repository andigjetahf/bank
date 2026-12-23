#!/bin/sh
set -e
echo "[Bank Entrypoint] Waiting for PostgreSQL..."
until nc -z $(echo $DATABASE_URL | sed 's|.*@||' | sed 's|/.*||' | sed 's|:| |') ; do
  sleep 1
done
echo "[Bank Entrypoint] PostgreSQL is up."
if [ -d "./prisma/migrations" ] && [ -n "$(ls -A ./prisma/migrations 2>/dev/null)" ]; then
  echo "[Bank Entrypoint] Applying Prisma migrations (migrate deploy)..."
  ./node_modules/.bin/prisma migrate deploy
else
  echo "[Bank Entrypoint] Syncing Prisma schema (safe db push)..."
  ./node_modules/.bin/prisma db push --skip-generate
fi
echo "[Bank Entrypoint] Starting Bank Service..."
exec node dist/index.js
