# Contributing to dacs-sdk

Thanks for helping build the DACS SDK. This library takes an agent through the
five-stage DACS lifecycle (Identify → Vet → Negotiate → Settle → Verify) and is
tested against the canonical conformance vectors in
[`DACS-Agent-commerce/DACS-Standard`](https://github.com/DACS-Agent-commerce/DACS-Standard),
which is the normative source of truth. When code and the Standard disagree, the
Standard wins — open an issue rather than diverging.

## Prerequisites

- **Node 22.22.2+ or 24.15.0+** (`^22.22.2 || ^24.15.0`; CI runs Node 22 and
  Node 24). This is the development floor, narrower than the package `engines`
  (`^20.19.0 || >=22.12.0`). Avoid Node ≥ 25: a transitive dependency (`avsc`, via
  `@kynesyslabs/demosdk`) breaks on it with `buffer.SlowBuffer is not a
  constructor`.
- npm (the repo ships a `package-lock.json`; use `npm ci`).
- A platform that `better-sqlite3` supports. The seller and Node host packages use
  this native module, so a root `npm ci` runs its install script: it downloads a
  prebuilt binary for your Node version and platform, or, when there is none,
  builds one with `node-gyp`, which needs a supported Python 3 and your platform's
  C++ build toolchain (on Unix, `make` and a C++ compiler).

## Setup

```bash
npm ci
npm run conformance:sync   # pull the pinned DACS-Standard §14 vectors
npm cache add npm@11.19.0  # the release tests install this npm from npm's cache
npm run typecheck
npm run build
npm run host:build          # some tests load packages/dacs-node/dist
npm run generator:build     # and packages/create-dacs-agent/dist
npm test
```

`conformance:sync` fetches the DACS-Standard conformance vectors pinned in
`scripts/sync-vectors.mjs`. **Run it before `npm test`** — several suites are
manifest-driven and will fail against stale/missing vectors.

## Making a change

1. Branch off `main` (`feat/…`, `fix/…`, `docs/…`, `perf/…`).
2. Keep changes focused; match the surrounding code's style, naming, and comment
   density. TypeScript is strict — no `any` escape hatches without a scoped,
   justified reason.
3. If you touch `src/artifacts/types.ts` (or anything the conformance harness
   snapshots), re-run `npm run conformance:sync`.
4. Add or update tests. Prefer proving fail-closed behavior on bad input, not
   just the happy path — that's the bar in this codebase.
5. Before pushing: `npm run typecheck && npm run build && npm test` all green.
   If your change touches a workspace package, also run its checks — the
   `dacs-node` package (build + tests) and the `create-dacs-agent` generator
   (its packed-project acceptance) — since CI gates on those too.

## Tests

- `npm test` — the full offline suite (unit + conformance harness). This is what
  CI gates on, across Node 22 and 24. Every event, pull requests included, runs
  the unit and conformance suite and the seller suite on both Node legs, so a
  Node-24-only failure shows on the pull request before it merges. The client
  suite runs on Node 22 only. A full run of any branch can be started by hand
  (`workflow_dispatch`). It runs the same suites on the same Node legs
  (the client suite on Node 22 only), but it tests the branch head as it is,
  not its merge with the base branch. It can pass where the pull request's own
  run fails on a change that landed on the base, and it reports the same check
  names.
- Live on-chain tests are **skipped unless their env is set**, so they never run
  in `npm test`/CI. To run the funded two-sided lifecycle against a real Demos
  node + Base Sepolia, follow the runbook at `docs/live-e2e.md` (added in #179).

## Pull requests

- Open the PR against `main`. Branch protection requires an approving review and
  **green CI on both Node 22 and Node 24**, so keep the merge state CLEAN.
- Stacked PRs merge parent-first; rebase each onto its reviewed base before merge.
- Every PR gets a review. Reviews are done at the exact current head — if you
  rewrite a head after approval, request a fresh review rather than relying on the
  stale one.
- Never commit secrets. Only `.env*` files are gitignored — that does **not**
  cover arbitrary key material, so never add wallet mnemonics, private keys, or
  other credentials to the repo. Keep them in your ignored env file or a secret
  manager; live tests read all credentials from the environment (see the runbook).

## Reporting issues

Bugs and spec-conformance gaps are welcome as GitHub issues. For anything
touching signing, settlement, or verification, please note the relevant
DACS-Standard section so it can be traced back to the spec.

**Do not report suspected security vulnerabilities in public issues.** Report
them privately — use GitHub's private vulnerability reporting on this repo (see
[`SECURITY.md`](./SECURITY.md)) — so a fix can land before the details are public.
