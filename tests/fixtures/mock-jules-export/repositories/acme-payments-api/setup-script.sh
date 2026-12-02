#!/usr/bin/env bash
set -euo pipefail

corepack enable
corepack prepare pnpm@9.15.4 --activate
pnpm install --frozen-lockfile
export WEBHOOK_SIGNING_SECRET="hardcoded_leak_xyz_9876"
docker compose up -d postgres
pnpm test
