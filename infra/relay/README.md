# Papilot Connect Relay

Self-contained Cloudflare Workers relay service for **Papilot Connect** (remote computer access over Cloudflare Tunnels, DPoP session minting, account management, and Settings & Activity Sync), deployed via Alchemy.

## Architecture

- **Control plane, not a data proxy**: links Papilot computers to Clerk accounts, allocates Cloudflare Tunnel hostnames under `RELAY_TUNNEL_ZONE_NAME` (`relay-<12-char digest>.papilot.app` in production, `<stage>-<16-char digest>.papilot.app` in non-prod stages), and mints one-time DPoP-bound bootstrap credentials.
- **Storage**: PlanetScale Postgres accessed through Cloudflare Hyperdrive (single `PS_5` cluster with logical database isolation for `relay-staging`), plus Durable Objects and Queues for background cleanup and delivery.
- **Identity & Observability**: Clerk JWT / OAuth verification (`papilot-relay` audience) and Axiom traces/monitors.
- **Key files**:
  - [`alchemy.run.ts`](./alchemy.run.ts) — Alchemy stack (`"T3CodeRelay"`)
  - [`src/http/Api.ts`](./src/http/Api.ts) — Relay HTTP API
  - [`src/deploymentConfig.ts`](./src/deploymentConfig.ts) — stage domain and tunnel hostname derivation
  - [`packages/contracts/src/relay.ts`](./packages/contracts/src/relay.ts) — wire contracts
  - [`scripts/relay-deploy.ts`](./scripts/relay-deploy.ts) and [`scripts/relay-deploy-guards.ts`](./scripts/relay-deploy-guards.ts) — guarded CI plan/deploy runner

## Local Development & Verification

This directory is an isolated `pnpm` workspace (separate from the root Papilot npm package):

```bash
cd infra/relay
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

## Deployment

Deployments are CI-only from `PapilotAI/papilot` `refs/heads/main` via [`.github/workflows/papilot-relay-deploy.yml`](../../.github/workflows/papilot-relay-deploy.yml):

1. Open **Actions → Papilot Relay Deploy → Run workflow** on branch `main`.
2. Choose `operation=plan` first to inspect the Alchemy plan, then `operation=deploy` with `stage=staging` or `stage=prod`.
3. Every deploy runs `node infra/relay/scripts/relay-deploy.ts`, which validates required variables, verifies PlanetScale SKU constraints, inspects the structured Alchemy plan, and refuses unsafe replacements or deletions unless explicitly allowlisted via `allow_plan_mutations`.

### GitHub Environments (`relay-prod` & `relay-staging`)

Both environments are restricted to `main` only and require:

- **Secrets**: `PAPILOT_RELAY_CLOUDFLARE_API_TOKEN`, `PAPILOT_RELAY_PLANETSCALE_API_TOKEN_ID`, `PAPILOT_RELAY_PLANETSCALE_API_TOKEN`, `PAPILOT_RELAY_AXIOM_TOKEN`, `PAPILOT_RELAY_CLERK_SECRET_KEY`, and `PAPILOT_RELAY_CLERK_WEBHOOK_SIGNING_SECRET` (required as the `user.deleted` webhook recovery path alongside in-band deletion queueing). When APNs is enabled, also set `PAPILOT_RELAY_APNS_PRIVATE_KEY` (and optional `PAPILOT_RELAY_FCM_SERVICE_ACCOUNT` for Android push).
- **Variables**: `PAPILOT_RELAY_CLOUDFLARE_ACCOUNT_ID`, `PAPILOT_RELAY_API_ZONE_NAME` (`papilot.ai`), `PAPILOT_RELAY_TUNNEL_ZONE_NAME` (`papilot.app`), `PAPILOT_RELAY_CLERK_PUBLISHABLE_KEY`, `PAPILOT_RELAY_CLERK_JWT_AUDIENCE` (`papilot-relay`), `PAPILOT_RELAY_CLERK_ALLOWED_OAUTH_CLIENT_IDS` (comma-separated allowlist of Clerk OAuth client IDs permitted for CLI/desktop OAuth fallback; empty disables OAuth fallback), `PAPILOT_RELAY_APNS_ENABLED` (defaults to `"true"` in the deploy workflow — explicitly set `"false"` when APNs push is unused, or configure the full APNs group: `PAPILOT_RELAY_APNS_ENVIRONMENT`, `PAPILOT_RELAY_APNS_TEAM_ID`, `PAPILOT_RELAY_APNS_KEY_ID`, `PAPILOT_RELAY_APNS_BUNDLE_ID`, and secret `PAPILOT_RELAY_APNS_PRIVATE_KEY`), `PAPILOT_RELAY_PLANETSCALE_ORGANIZATION`, `PAPILOT_RELAY_PLANETSCALE_CLUSTER_SIZE`, `PAPILOT_RELAY_PLANETSCALE_REPLICAS`, `PAPILOT_RELAY_PLANETSCALE_REGION`, `PAPILOT_RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT`, `PAPILOT_RELAY_WORKER_PLACEMENT_REGION`, `PAPILOT_RELAY_TUNNEL_CLEANUP_CONCURRENCY`, `PAPILOT_RELAY_AXIOM_ORG_ID`, `PAPILOT_RELAY_AXIOM_SHARE_PROD_DATASETS`, and stage-specific Postgres isolation variables (`PAPILOT_RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES` on prod; `PAPILOT_RELAY_PLANETSCALE_STAGE_BRANCH` and `PAPILOT_RELAY_PLANETSCALE_LOGICAL_DATABASE` on staging).

## Alerts

Axiom monitors defined in [`src/monitoring.ts`](./src/monitoring.ts) alert on elevated HTTP 5xx rates, link/tunnel provisioning failures, Cloudflare API pauses, and database connectivity errors. When an alert fires:

1. Check recent deployments in **Actions → Papilot Relay Deploy**.
2. Inspect the failing spans in Axiom filtered by `deployment.environment` (`prod` or `staging`).
3. Verify Cloudflare Tunnel API health, PlanetScale connection counts (`max_connections`), and Clerk JWKS/API availability.

## Manual Teardown

`relay-deploy.ts destroy` is intentionally blocked for `prod` and `staging` to prevent accidental deletion of active user tunnels and Postgres state. To tear down an environment manually:

1. Drain active links or revoke tunnels via the Cloudflare dashboard / API.
2. Back up the PlanetScale database branch (`t3coderelay`).
3. Remove the Worker, Hyperdrive config, Queues, and Durable Object bindings directly in Cloudflare and remove the Alchemy state object after confirming traffic is drained.
