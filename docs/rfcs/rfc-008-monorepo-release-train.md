# RFC 008: Monorepo release train, changeset policy, and provenance verification

Status: Proposed. This document is not a release approval.

Date: 2026-12-01.

## Why

`@kynesyslabs/dacs`, `@kynesyslabs/dacs-node`, `@kynesyslabs/dacs-client`, `@kynesyslabs/dacs-seller`, and `create-dacs-agent` already move as one publish set. The publisher accepts one version, one order, and the `next` dist-tag. Two of those packages are still private. The client declares a stricter Node range than the other four. Nothing in the tree records the six pre-publish checks, and nothing in the tree moves `latest` or deprecates a bad canary.

The publisher already refuses a version mismatch and a private package. It does not record the six pre-publish checks on one manifest, it does not require the secret scan, and it has no step that moves `latest` or deprecates a bad canary. This RFC names the rules those scripts already enforce, and the checks they do not record yet.

## Decision

The release train is lockstep. One `plannedVersion` is the version of every package and the exact spec of every internal dependency, peer dependency, and optional dependency. The changeset is the release note for that version. This repository does not use Changesets.

The train floor for `engines.node` is the root range. A package may declare a stricter range only with an exception reason on the release manifest.

A publishable manifest is `dacs-release-train/v1`. Its admission is `strict-five`. Its six gates are `passed`. npm provenance and the SLSA builder fields are present. Canary publication writes the `next` dist-tag for a prerelease version. Stable publication writes `latest` only for a version with no prerelease identifier, and only when each package sha256 matches the canary receipt named by `promotedFrom`.

Rollback points the dist-tag at the last good version and deprecates the bad version. It does not unpublish, and it does not reuse the bad version.

This RFC does not change manifests, workflows, or `scripts/release-policy.json`.

## What this checkout fails

`loadCheckoutTrain` builds a canary manifest from `scripts/release-policy.json` and the five `package.json` files. `verifyReleaseTrain` returns 26 findings. The publish scripts would also refuse this tree under `--strict`.

- Every manifest is `0.1.0-alpha.0` (`package.json:3` and the same field in each workspace package). `plannedVersion` is `0.1.0-alpha.1` (`scripts/release-policy.json:2`). Internal pins still say `0.1.0-alpha.0`, so the host, client, and seller fail the exact-pin check as well.
- `@kynesyslabs/dacs-client` and `@kynesyslabs/dacs-seller` are `private` (`packages/dacs-client/package.json:68`, `packages/dacs-seller/package.json:36`). The policy already records `private package is not releasable` (`scripts/release-policy.json:35`, `scripts/release-policy.json:44`). Neither manifest sets `publishConfig.provenance`.
- `@kynesyslabs/dacs-node` depends on `file:../..` in `devDependencies` (`packages/dacs-node/package.json:85`). The policy records that as a preparation blocker (`scripts/release-policy.json:29`).
- The client Node range is `^22.13.0 || >=23.4.0` (`packages/dacs-client/package.json:47-49`). The train floor is `^20.19.0 || >=22.12.0` (`package.json:15-17`). No exception reason is recorded.
- The tree has no gate receipt. The loader marks all six gates `missing`, sets admission to `preparation` while any package is private, and sets `sourceClean` and `npmProvenance` to false because no `release-provenance.json` receipt is checked in.

The other three packages already set `publishConfig.access` to `public` and `publishConfig.provenance` to `true` (`package.json:142-145`, `packages/dacs-node/package.json:74-77`, `packages/create-dacs-agent/package.json:51-54`). Their versions and the host peer still have to catch the plan before a strict publish.

## Lockstep versions

`validateArtifactSet` takes one version for the set. In a planned check that version is `plannedVersion`. A manifest that differs fails with `release versions differ` (`scripts/release-checks.mjs:142`, `scripts/release-checks.mjs:148`). The same function requires each internal dependency, peer dependency, and optional dependency on a train package to be that exact version (`scripts/release-checks.mjs:127-131`). `release("check")` adds a not-ready row when a packed version is not `plannedVersion` (`scripts/release-checks.mjs:533-534`).

`verify-release-set.mjs` packs the releasable packages and refuses the set unless every packed version is the same, every `dacs` compatibility object is the same, and the host peer on `@kynesyslabs/dacs` equals the core version (`scripts/verify-release-set.mjs:247-255`).

The publish workflow repeats the check on the tagged commit. The dispatched version must equal the root version, the ref must be `v<version>`, the version must contain `-`, and every policy manifest must share that version with `publishConfig.access` of `public` and `publishConfig.provenance` of `true` (`.github/workflows/publish-prerelease-gated.yml:143-150`).

Independent package versions are out of policy. A package that moves alone breaks the exact pin, the single `next` tag, and the one-version provenance file. The spike finding for `versioning: "independent"` is `versioning-policy`.

Publish order stays the policy order (`scripts/release-policy.json:3-53`):

1. `@kynesyslabs/dacs`
2. `@kynesyslabs/dacs-node`
3. `@kynesyslabs/dacs-client`
4. `@kynesyslabs/dacs-seller`
5. `create-dacs-agent`

`docs/npm-prerelease-release.md:52-58` is the same order. An internal dependency must name a package earlier in that list. The publisher refuses a missing, extra, or reordered provenance map before it reads the registry (`scripts/publish-release-set.mjs:51-64`).

Workspace membership is `packages/*` (`package.json:18-20`). The root package is the core package and is not a workspace member. Its policy directory is `.` (`scripts/release-policy.json:4-5`). Every other policy directory must match that workspace pattern. A directory under `packages/` with a `package.json` that the policy does not name is `workspace-untracked`.

`file:`, `workspace:`, `link:`, and git or HTTP specs are invalid in `dependencies`, `peerDependencies`, and `optionalDependencies`. The same specs in `devDependencies` are `non-registry-dev-dependency`. That matches the host blocker already written in the policy. External registry ranges stay allowed. They are not train pins.

## Changeset record

There is no `.changeset` directory. Version movement is a change to `plannedVersion` plus the five manifest versions in the same commit. The human record is `docs/releases/<version>.md`.

`docs/releases/0.1.0-alpha.1.md:1-6` says that plan is unreleased. The table at `docs/releases/0.1.0-alpha.1.md:9-13` still describes the client as a private `0.0.0` snapshot and the seller as absent from `main`. This commit has both packages, both private, both at `0.1.0-alpha.0`. The verifier reads the manifests. It does not read that table. Update the release note in the commit that bumps `plannedVersion`.

## Engine alignment

The train floor is the root `engines.node`, `^20.19.0 || >=22.12.0` (`package.json:15-17`). CI runs that floor and a current 22 line (`.github/workflows/ci.yml:30-32`). The host, the seller, and `create-dacs-agent` copy the floor (`packages/dacs-node/package.json:16-18`, `packages/dacs-seller/package.json:16-18`, `packages/create-dacs-agent/package.json:16-18`).

The client range is `^22.13.0 || >=23.4.0`. `assertPurchaseRuntime` throws `runtime_unsupported` outside `^22.13.0 || >=23.4.0` (`packages/dacs-client/src/public-admission.mjs:23-32`). That range is a stricter subset of the floor. Node 20.19.0 and Node 22.12 satisfy the floor and do not satisfy the client. The packed buyer smoke on Node 20.19.0 expects the purchase factories to throw `runtime_unsupported` (`.github/workflows/ci.yml:126-156`). A separate job imports the packed client at 22.13.0 and 23.4.0 (`.github/workflows/ci.yml:585-606`).

A stricter range passes the verifier only when `enginesExceptions[<package>].reason` is a non-empty string. The reason must name the smoke that proves the floor refusal. The spike checks that the reason is present. It does not parse the workflow. An equal range passes with no exception. A wider range, or a range the spike cannot parse, is `engine-misaligned`.

`expectedNode20Rejection` still has a branch for a seller range of `>=22.13.0` (`scripts/release-checks.mjs:270-273`). The seller manifest on this commit uses the shared floor, so that branch does not describe the current seller package.

## Pre-publish gate

All six gates are `passed` on a publishable manifest. A missing or other value is `gate-missing`.

1. `typecheck`. Run `npm run typecheck`, `npm run host:typecheck`, and `npm run generator:typecheck`. The publish verify job runs those three commands (`.github/workflows/publish-prerelease-gated.yml:90-95`). CI runs the same three (`.github/workflows/ci.yml:54-61`).
2. `offlineTests`. The publish verify job runs `npm test`, the host tests, the generator tests, the client workspace tests, the seller tests, and `npm run release:test` (`.github/workflows/publish-prerelease-gated.yml:96-112`). Live scripts are `test:live` and `test:live:pay-dem` (`package.json:123-124`). They are not part of this gate. The offline publish dry-run sets `npm_config_offline` to `true` and passes `--provenance=false` (`scripts/release-checks.mjs:509-511`). That dry-run is not the provenance gate.
3. `packedTarballEsmSmoke`. CI packs the tarballs and imports the ESM entry points from the installed archives (`.github/workflows/ci.yml:94-135`, `.github/workflows/ci.yml:158-173`). The publish job then runs `npm run package:lifecycle:verify` and `npm run release:set:verify -- --output-dir package-artifacts/release-set --strict` (`.github/workflows/publish-prerelease-gated.yml:167-171`). `scripts/verify-package-lifecycle.mjs` packs core, host, and generator. It does not import them. The import smoke remains the CI steps above. The package-artifact workflow runs `release:set:verify` without `--strict` (`.github/workflows/package-artifact.yml:3-8`, `.github/workflows/package-artifact.yml:91-92`) and may record admission `preparation`.
4. `secretScan`. `.github/workflows/secret-scan.yml:24-37` installs Gitleaks 8.30.1 and scans reachable history with `gitleaks git . --redact=100 --no-banner`. The publish workflow does not `needs` that job. A canary manifest still cannot record `secretScan: passed` unless that scan is green on the same commit.
5. `npmProvenance`. Public identity requires `publishConfig.access` of `public` and `publishConfig.provenance` of `true` (`scripts/release-identity.mjs:2-7`). The publish job is the only job with `id-token: write` (`.github/workflows/publish-prerelease-gated.yml:119-122`). `npm publish` is invoked with `--provenance` (`scripts/publish-release-set.mjs:107-108`).
6. `slsaProvenance`. npm writes the SLSA provenance statement for that publish. The manifest records `slsa.buildType` and `slsa.builderId` from the statement. The spike checks that both strings are non-empty. It does not call npm and it does not invent the predicate URL. The same receipt is `release-provenance.json` with schema `dacs-release-set/v1` (`scripts/verify-release-set.mjs:279-306`). Publishable admission is `strict-five`. `preparation` is what a run records when a package is private (`scripts/verify-release-set.mjs:281`). The publisher rejects `preparation`, a dirty tree, and a version with no prerelease identifier (`scripts/publish-release-set.mjs:38-45`).

## Canary promotion and stable promotion

Canary is the `next` dist-tag. The workflow publishes with `--tag next` (`.github/workflows/publish-prerelease-gated.yml:185-188`). The version string contains `-` (`.github/workflows/publish-prerelease-gated.yml:147`). The publisher reads `next` and does not move it. When `next` is some other version, the run stops with `dist_tag_conflict` (`scripts/publish-release-set.mjs:90-99`).

A canary manifest whose `distTags.latest` equals `plannedVersion` is `promotion-refused`. Canary publication must not claim the stable tag.

Stable promotion is a later action. This repository does not have a workflow that writes `latest`. Do all of the following before any such workflow is trusted:

1. Publish the canary through `publish-prerelease-gated.yml`.
2. Verify the five versions and their provenance on npm. Generate a clean project from the registry packages and run the clean-VPS restart, replay, and capped funded acceptance (`docs/npm-prerelease-release.md:93-96`).
3. Cut a new version with no prerelease identifier. Rebuild it through the six gates. Set `promotedFrom.canaryVersion` to the canary version, and set `promotedFrom.packageSha256` to each package sha256 from that canary receipt.
4. Set `distTags.latest` to the stable version. The verifier accepts channel `stable` only when those sha256 values match and `plannedVersion` has no `-`.

Leave `next` on the canary until a newer canary replaces it.

## Rollback and deprecation

npm versions are immutable. When the registry integrity for a version differs from the reviewed receipt, stop (`scripts/publish-release-set.mjs:70-74`, `existing_release_conflict` at `scripts/publish-release-set.mjs:146`). Do not publish that version again. A retry may publish a package that is still absent when the receipt matches. It must not replace bytes.

Do this when a published canary must be rolled back:

1. Point `next` at the last good version for each of the five packages with `npm dist-tag add <name>@<good> next`. The publisher will not move the tag.
2. Deprecate the bad version with `npm deprecate <name>@<bad> "<reason>"` for each package. Deprecation leaves the tarball installable and prints the reason. This train does not run `npm unpublish`.
3. Record each deprecation on the release manifest. The deprecated version differs from `plannedVersion`. The message is non-empty. The name is one of the five packages.
4. Set `distTags.next` (canary) or `distTags.latest` (stable) to `plannedVersion`, which is the good version.
5. Publish the replacement only under a new `plannedVersion`.

A deprecation of `plannedVersion`, an empty message, or a dist-tag that does not name `plannedVersion` is `deprecation-invalid`.

## Spike

`test/rfcs/rfc-008-release-train.spike.test.ts` is the prototype. `verifyReleaseTrain` checks workspace membership, lockstep versions, internal pin specs, dependency order, engine alignment, the six gates, and the provenance fields above. `loadCheckoutTrain` reads `scripts/release-policy.json` and the five manifests. It does not pack, publish, or read an environment file.

Run:

```
npx vitest run test/rfcs/rfc-008-release-train.spike.test.ts
```

The fixture canary and the fixture stable promotion pass. The checkout case expects the 26 findings in "What this checkout fails". A later edit to those manifests will fail this test until the spike expectations move with them.

## Out of scope

This RFC does not edit a workflow, a manifest, or the release policy. It does not add a stable-promotion workflow. It does not remove `private` from the client or the seller. It does not publish to npm.
