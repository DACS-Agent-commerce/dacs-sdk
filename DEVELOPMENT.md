# Development

`dacs-sdk` implements the full five-stage DACS lifecycle (Identify → Vet →
Negotiate → Settle → Verify). For *what's implemented*, see the
**"What's implemented"** table in [`README.md`](./README.md) — that's the source
of truth for scope. This file covers how to build, test, and lay out the code.

## Setup

```bash
npm install
npm run conformance:sync   # pull DACS-Standard §14 vectors into vendor/ (pinned)
npm cache add npm@11.19.0  # the release tests install this npm from npm's cache
```

The install also fetches or builds the native `better-sqlite3` module; see the
prerequisites in [`CONTRIBUTING.md`](./CONTRIBUTING.md#prerequisites).

## Commands

| Command | What it does |
|---|---|
| `npm run typecheck` | `tsc --noEmit` over `src` + `test` |
| `npm run build` | emit ESM + types to `dist/` (`tsconfig.build.json`) |
| `npm run host:build`, `npm run generator:build` | emit `packages/dacs-node/dist` and `packages/create-dacs-agent/dist`, which `npm run build` does not; some tests load them and fail with `ERR_MODULE_NOT_FOUND` without them |
| `npm test` | vitest — unit tests + the conformance harness |
| `npm run test:live` | funded two-agent live e2e, see [`docs/live-e2e.md`](docs/live-e2e.md) (gated on a funded node + creds; skipped otherwise) |
| `npm run conformance:sync` | sync the §14 vectors from `DACS-Standard` at the pinned ref |

The `dacs doctor` CLI is read-only by default. Its offline and JSON modes are
unit-tested; live RPC checks are opt-in through CLI flags and must not fund,
transfer, anchor, or broadcast.

Doctor CLI rules:

- never require secret material as a direct flag value; use file/stdin/env
  indirection for wallet secrets and authenticated RPC URLs
- test the built executable through a symlinked/package-style path, not only the
  imported parser
- `blocked` required checks exit non-zero until the implementation can evaluate
  them truthfully

## Layout

Which folders may import which is set out in [ARCHITECTURE.md](./ARCHITECTURE.md).

```
src/
  agent/             createAgent, the Agent lifecycle (vet, negotiate, settle, fulfil, verify) and reputation
  artifacts/         spine artifact types, validators, separator registry
  canonical/         JCS + sha256 content hashing, stor- addressing, raw JSON admission
  commerce/          fixed-price protocols (x402, pay-dem, offline), x402 coordinator
  crypto/            signing seam + domain separators
  discovery/         Listing binding resolution and indexes
  filesystem/        private-permission file store helper
  identity/          Demos CCI identity records and claims
  negotiate/         RFQ channel messages and admission
  rails/             settlement rails: x402 (buyer and seller paywall), evm-erc20, pay-dem,
                     pay-d402, AP2 (with Stripe), Solana SPL, alternative payment,
                     wallet spend authority, idempotency stores
  registry/          recipe / rail steward registries
  seller/            seller side: agreement responses, payment intake, receipts,
                     bundle finalization
  wire/              dacs-seller-http/v1 wire definitions and the TP-1 profile
  cli/               read-only doctor/preflight helpers
  bin/               executable entrypoints
  substrate/         the SubstrateAdapter seam + the single DemosAdapter
  errors.ts          DacsError and its fault categories
  index.ts           public entry point (subpaths: see "exports" in package.json)
packages/
  dacs-node/         Node.js host contracts, stores (SQLite, Postgres, filesystem),
                     the HTTP envelope transport, commerce and agreement runtimes,
                     Demos and EVM adapters, and fixed-price flows
  dacs-client/       buyer purchase services (not yet published)
  dacs-seller/       self-hosted seller kit with test authorities (not yet published)
  create-dacs-agent/ project generator
  dev-workspace-links/ private member that only links the core into the workspace
test/                one folder per src/ area, plus conformance/, integration/,
                     e2e/, package-consumer/ and scripts/
scripts/
  sync-vectors.mjs   clone/checkout DACS-Standard at the pinned ref into vendor/
```

## Conformance vectors

The §14 vectors are the **test oracle**; the source of truth lives in
[`DACS-Agent-commerce/DACS-Standard`](https://github.com/DACS-Agent-commerce/DACS-Standard).
They are synced (not vendored into git) at a pinned commit by
`scripts/sync-vectors.mjs`. Override the ref with `DACS_STANDARD_REF=<sha>` to
test against a newer spec build. A few §14 areas remain `it.todo` and are
tracked in the open conformance issues.
