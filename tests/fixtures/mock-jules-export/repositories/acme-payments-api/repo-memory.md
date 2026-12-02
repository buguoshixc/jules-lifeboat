# Acme Payments API — Repository Memory

## Architecture

- The service is a Node 22 + TypeScript API built with Fastify and deployed as a single container behind the API gateway.
- Package management is pnpm through Corepack. The lockfile is authoritative; CI runs `pnpm install --frozen-lockfile`.
- Tests use Vitest with one integration lane that requires PostgreSQL 16.
- Payment writes flow through `src/payments/`, while provider callbacks enter through `src/webhooks/`.
- Drizzle owns the schema under `src/db/schema.ts`; migrations are generated, reviewed, and committed with the feature.
- The ledger is append-only. Never update or delete a ledger row in application code; post a compensating entry instead.

## Conventions

- Keep HTTP handlers thin. Validation belongs in Zod schemas under `src/schemas/`, and side effects belong in a service module.
- Every webhook handler must be idempotent. Deduplicate on the provider event id inside the same transaction that writes the payment state.
- Retries are safe only after the idempotency key has been recorded. The webhook retry policy lives in `src/webhooks/retry.ts`.
- Use typed domain errors rather than raw strings. Public responses must not expose provider payloads.
- Prefer narrow integration tests for database behavior and unit tests for pure retry/backoff logic.
- Run `pnpm lint`, `pnpm test`, and `pnpm build` before opening a pull request.
- Draft PRs are preferred for automated patrol work; never auto-merge.

## Webhook idempotency rules

1. Read the provider event id and reject requests with a missing signature.
2. Verify the signature using `WEBHOOK_SIGNING_SECRET` from the local environment.
3. Insert the event id into `processed_webhook_events` with a unique constraint.
4. Apply payment and ledger changes in the same transaction.
5. On duplicate events, return the previous success response without reapplying side effects.

## Migration caveats

- The Jules environment pinned Node 22 and pnpm 9. Re-check the current repository before changing tool versions.
- PostgreSQL must be ready before integration tests; the local setup uses Docker Compose.
- The Stripe test key in the old environment was disposable, but any reused value must be rotated.
- Historical webhook retry work landed in two small commits; review the archived patch context instead of replaying a stale branch.
