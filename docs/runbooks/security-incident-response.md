# Security incident response

Operator runbook for a private vulnerability report, a secret-scan finding, a stuck settlement, or a bad npm prerelease. It names the controls already in this repository. It does not change them.

Work from the copy of this file on `main`. The core package's publish allow-list is `scripts/release-policy.json:8-26`, and this runbook is not on it, so the gated publisher does not put it in the npm tarball.

Record commit SHAs, package versions, settlement keys, and reservation ids. Keep secret values, mnemonics, seeds, and tokens out of issues, advisories, logs, and chat. A loaded secret's `toJSON()` returns only source, warning codes, and `redacted: true` (`packages/dacs-node/src/secrets.ts:233-239`).

## Severity

Assign one severity before writing a public word. Raise it when a credential is live, a second spend is possible, or a floating npm tag still points at the bad version.

| Level | Assign it when | First move |
| --- | --- | --- |
| P0 | A live signing key, npm publish credential, or wallet-spend integrity key is exposed and usable. A second irreversible payment can still be submitted for a held settlement key or an `effect-pending` reservation. `next` or `latest` points at a release that contains a secret or a vulnerable build. | Halt publish (section 5). Stop every worker that can sign or submit. Open a private advisory (section 2). Rotate the exposed credential (section 3) before any other cleanup. |
| P1 | Secret scan reports a credential with no confirmed use yet. A settlement lease or wallet reservation is past expiry and the rail observation is ambiguous. A new direct high or critical advisory is reachable from a shipped rail. A publish workflow is awaiting approval for a tag you do not want published. | Contain that one path. Refuse the deployment approval. Reconcile read-only (section 4). Draft the advisory and keep it unpublished. |
| P2 | A transitive advisory is unreachable from settlement, verify, canonical, and identity paths, and that assessment is recorded in `SECURITY.md`. The publish tag already points at the last good version and no worker is in flight. The report is a documentation or process gap. | Record the assessment. Schedule the `SECURITY.md` refresh. No emergency rotation and no settlement replay. |

Direct production dependencies are the blocking class. CI fails the step `Fail on direct-dependency high/critical advisories` (`.github/workflows/ci.yml:440-444`) by running `scripts/check-npm-advisories.mjs --scope direct --omit dev --threshold high`. The full production tree is informational and `continue-on-error` (`.github/workflows/ci.yml:433-438`). Transitive criticals and highs are assessed for reachability and written into `SECURITY.md`; severity alone does not block them (`SECURITY.md:159-171`). A direct high or critical still blocks a prerelease when the #191 baseline lists it (`SECURITY.md:184-187`).

## Private advisory

Reports stay private. The repository's preferred channel is GitHub **Security → Report a vulnerability**. Private reporting is enabled. Email `info@kynesys.xyz` with the subject prefix `[dacs-sdk security]` only to ask for a private channel, and only after maintainers confirm that channel do you send the details (`SECURITY.md:226-240`).

1. Open or continue one GitHub Security Advisory (GHSA) in draft. Put the affected version or commit, a reproduction, and the impact in the advisory (`SECURITY.md:239-240`). Leave exploit detail and every secret value out of a public issue.
2. Map the report onto P0, P1, or P2 using the table above. A dependency finding also records whether it is a direct dependency (blocking gate) or a transitive advisory with a reachability note.
3. Keep the advisory in draft through the fix. Coordinate the disclosure time inside the advisory. Publish the GHSA only after the fix commit is on `main`.
4. When the affected code is already an npm version, name that exact version in the advisory. The registry version is immutable: `existing_release_conflict` and `published_integrity_conflict` mean the published bytes stay, and the fix is a new prerelease (`docs/npm-prerelease-release.md:111-112`, `scripts/publish-release-set.mjs:72-74`, `scripts/publish-release-set.mjs:118`, `scripts/publish-release-set.mjs:146`).
5. Ship that prerelease only through the gated workflow after the halt in section 5 is lifted. The workflow accepts a manual tag `v<package-version>` that is contained in `main` and whose version contains a prerelease identifier (`docs/npm-prerelease-release.md:3-9`, `.github/workflows/publish-prerelease-gated.yml:139-150`).
6. If npm's bulk advisory service errors, the gate falls back to OSV exact-version queries and treats every match as blocking. Both services failing fails the gate closed (`scripts/check-npm-advisories.mjs:240-243`, `scripts/check-npm-advisories.mjs:426-434`, `scripts/check-npm-advisories.mjs:505-522`, `scripts/check-npm-advisories.mjs:557-562`). Wait for a real result before calling a dependency incident clear.

An acknowledgement goes to the reporter through the same private channel. It states the severity and the next update time. It does not include a patch, a workaround that reveals the bug, or a secret.

## Leaked credential and Gitleaks

The **Secret scan** workflow runs on pushes to `main`, pull requests, merge groups, and manual dispatch (`.github/workflows/secret-scan.yml:3-8`). It checks out full history (`fetch-depth: 0`, `.github/workflows/secret-scan.yml:18-20`), installs pinned Gitleaks 8.30.1 (`.github/workflows/secret-scan.yml:22-34`), and runs `gitleaks git . --redact=100 --no-banner` (`.github/workflows/secret-scan.yml:36-37`). The config extends the Gitleaks defaults and adds `dacs-mnemonic-assignment` (`.gitleaks.toml:1-13`). The log redacts matches. Use the rule id, path, and commit from the log, then inspect that commit in a private checkout.

A red scan is an incident until a maintainer shows the match was never a live credential. Reachable history counts: deleting the line in a later commit leaves the value in earlier commits the scanner still reads. Rotate at the issuer first. A history rewrite does not reach clones that already fetched the commit.

Leave `.gitleaksignore` unchanged while responding. It is a reviewed exception list. Adding a fingerprint to turn the check green is not containment.

### Rotation checklist

Stop the process that holds the material, revoke or replace it at the issuer, then confirm the old value no longer authenticates. Wipe copies the process still has.

**npm publish credential.** Publication credentials belong to `publish-prerelease-gated.yml` and the `npm-prerelease-gated` environment (`.github/workflows/publish-prerelease-gated.yml:3-8`). Halt first (section 5).

- Revoke the exposed token on npmjs.com. A replacement `NPM_TOKEN`, if the first release still needs one, is a new token with the minimum permission, stored only in `npm-prerelease-gated` (`docs/npm-prerelease-release.md:144-146`).
- Prefer trusted publishing bound to this repository, workflow `publish-prerelease-gated.yml`, and environment `npm-prerelease-gated`, then remove the long-lived token (`docs/npm-prerelease-release.md:80-88`, `docs/npm-prerelease-release.md:147-153`).
- Delete `NPM_TOKEN` from the old `npm-prerelease` environment and from any repository or organization secret this repository can read. An older tag still runs `publish-prerelease.yml` with whatever those credentials still grant (`docs/npm-prerelease-release.md:127-133`, `docs/npm-prerelease-release.md:154-166`).
- Only `npm publish` receives the job environment. Every other release npm command strips token, auth, and password variables and sets `npm_config_userconfig=/dev/null` (`scripts/release-command.mjs:67-88`).
- Confirm with `gh secret list --env npm-prerelease`, `gh secret list`, and each package's trusted-publisher settings (`docs/npm-prerelease-release.md:163-166`). The commands must show names and bindings only. Do not print secret values.

**Ed25519 session and seller keys.** `privateKeyFromSeed()` wipes its temporary PKCS#8 buffer and does not wipe the caller-owned seed (`src/crypto/ed25519.ts:16-35`, `SECURITY.md:192-200`). After constructing a `KeyObject`, wipe the caller's seed buffer. Long-running services should sign through a callback so exportable key material is not kept in the JavaScript heap (`SECURITY.md:198-200`).

The seller kit loads one key through `loadDacsSecretV1` in mode `live-demos`, and only from a file (`packages/dacs-seller/src/seller-key.mjs:1-7`, `packages/dacs-seller/src/seller-key.mjs:74-84`). The file is an absolute path inside the private data directory (`packages/dacs-seller/src/seller-key.mjs:68-71`). The record is `{ format: "dacs-seller-key/v1", algorithm: "ed25519", mnemonic }` (`packages/dacs-seller/src/seller-key.mjs:18-21`, `packages/dacs-seller/src/seller-key.mjs:88-99`). On every path the module zeroes the record bytes, the PKCS#8 buffer, and the derived seed it owns (`packages/dacs-seller/src/seller-key.mjs:135-151`), then `destroy()`s the loader (`packages/dacs-seller/src/seller-key.mjs:312-313`). `close()` drops the key object so later role calls refuse (`packages/dacs-seller/src/seller-key.mjs:232`, `packages/dacs-seller/src/seller-key.mjs:276`, `packages/dacs-seller/src/seller-key.mjs:291-297`).

Replace the file with a new record. For `live-demos`, the file must be a regular file mode `0600`, owned by the current uid, not a symlink, and stable across open (`packages/dacs-node/src/secrets.ts:109-153`). Call `close()` on the old handle, wipe any seed buffer you still hold, and publish the new public identity for sessions that must stop trusting the old key. Signatures already produced stay valid for the bytes they signed.

**Secret-loader precedence.** `loadDacsSecretV1` uses a named file, then an injected secret-manager adapter, then one explicitly named environment variable (`packages/dacs-node/src/secrets.ts:243-315`). Environment use always adds the warning `secret-environment-source` and is for controlled CI (`packages/dacs-node/src/secrets.ts:303-311`). A missing source throws `secret-not-found` (`packages/dacs-node/src/secrets.ts:315`). After rotation, `destroy()` zeroes the bytes and clears redaction tokens (`packages/dacs-node/src/secrets.ts:226-231`).

**Wallet-spend integrity key.** The filesystem store requires at least 32 bytes (`src/rails/walletSpendAuthorityFs.ts:144-154`) and authenticates the state envelope and the initialization marker with HMAC-SHA256 over the canonical body (`src/rails/walletSpendAuthorityFs.ts:274-276`, `src/rails/walletSpendAuthorityFs.ts:325-363`). A wrong key throws `wallet spend state is unauthenticated` or `wallet spend initialization marker is unauthenticated` (`src/rails/walletSpendAuthorityFs.ts:333-335`, `src/rails/walletSpendAuthorityFs.ts:362-364`). Missing state after initialization is corruption, and the store will not start a fresh budget (`src/rails/walletSpendAuthorityFs.ts:250-252`, `src/rails/walletSpendAuthorityFs.ts:346-349`).

Load the replacement from the host secret provider. Keep it outside the state directory (`docs/wallet-spend-authority.md:86-89`). Stop writers before re-keying. Rewrite the existing envelopes under the same scope with the new key. Deleting the record to force a new budget hits the missing-after-initialization failure. Changing `policyId` to escape a bad key also changes the default scope, which is the hash of wallet, chain, and policy id (`src/rails/walletSpendAuthority.ts:1150-1158`). A new scope does not see the old reservations, so a later reserve can spend again for work the old journal still covers. Keep the same policy identity and the same journal.

**GitHub Actions and other environment values.** Rotate the issuer credential whose name the finding identified. Re-run **Secret scan** with `workflow_dispatch` after the rotation. The new scan must be green on the commits you intend to keep.

## Stuck or ambiguous settlement

The SDK refuses the automatic retry. The operator's job is to stop live workers, read the rail, and persist an authenticated observation. A second broadcast is a new spend.

Two layers have to agree:

- Settlement idempotency fences one phase. The key is `railId:jobId:phaseIndex` (`src/rails/idempotency.ts:640-650`). The binding hash covers the immutable rail terms (`src/rails/idempotency.ts:260-310`). The same key under different terms is `conflict`, and the store refuses reuse (`src/rails/idempotency.ts:874-877`).
- Wallet spend fences the wallet. Stages are `reserved`, `effect-pending`, `settled`, and `released` (`src/rails/walletSpendAuthority.ts:100`). `reserve()` on a live `reserved` or `effect-pending` row returns `held` and does not replace it (`src/rails/walletSpendAuthority.ts:1447-1468`).

The default lease is 300000 ms on both layers (`src/rails/idempotency.ts:31`, `src/rails/walletSpendAuthority.ts:410`). Lease expiry makes the row eligible for recovery. It does not release the reservation and it does not authorize another effect (`docs/wallet-spend-authority.md:50-53`). `reconcile()` throws while the wallet lease is still live, so it cannot supersede a live worker (`src/rails/walletSpendAuthority.ts:1652-1654`).

`createInMemorySettlementLog()` and `createInMemoryWalletSpendStateStore()` are process-local (`src/rails/idempotency.ts:24-28`, `src/rails/idempotency.ts:530-531`, `src/rails/walletSpendAuthority.ts:1037-1038`). A dead process drops them. The rail or a durable journal can still hold an effect. Read that journal before minting any new key. Production settlement recovery needs a durable `SettlementLog` whose transitions are compare-and-set (`src/rails/idempotency.ts:24-28`).

### Read before you write

Use `readOutcome`. It checks the binding and returns a recorded result, or `null` when no outcome is stored. `null` is not permission to submit (`src/rails/idempotency.ts:191-194`, `src/rails/idempotency.ts:812-839`). The log read does not take a lease, change a generation, or write an outcome (`src/rails/idempotency.ts:122-123`, `docs/pay-dem-execution.md:79-94`).

`authority.inspect()` reports `operatorActionReservations`: active rows whose lease has expired (`src/rails/walletSpendAuthority.ts:1751-1753`). Those ids are the wallet queue. `inspect()` does not release them.

| What you see | What it means | What you do |
| --- | --- | --- |
| Settlement claim `outcome` | A result is already stored for this binding. | Return that result. Do not submit (`src/rails/idempotency.ts:879-887`). |
| Settlement claim `held` | The current generation has not expired. | Leave it. A second call throws `refusing to resubmit (double-pay risk)` (`src/rails/idempotency.ts:889-895`). |
| Settlement claim `conflict` | This key is retained under other terms. | Stop. Pick a new key only for a genuinely different phase, after the old effect is terminal (`src/rails/idempotency.ts:874-877`). |
| Expired settlement, no reconcile callback | The attempt is unresolved. | The store refuses resubmit (`src/rails/idempotency.ts:962-966`). Wire a read-only reconcile, or leave the intent unresolved. |
| Reconcile returns `null` | The rail's positive proof is that nothing has landed. | The store stops for operator action. Absence does not revoke a prior external effect (`src/rails/idempotency.ts:168-181`, `src/rails/idempotency.ts:984-987`). |
| Wallet `settled` | Terminal debit, with `evidenceHash` and actual debits. | Keep it. A second settle with different evidence throws (`src/rails/walletSpendAuthority.ts:1329-1334`). A settled row cannot be released (`src/rails/walletSpendAuthority.ts:1643-1645`). |
| Wallet `effect-pending` | `beginEffect()` already ran. The helper leaves this ambiguity on purpose (`src/rails/walletSpendAuthority.ts:1777-1780`, `src/rails/walletSpendAuthority.ts:1823-1828`). | Recover with `terminal-absent` or with a settled observation. `not-invoked` is refused for this stage (`src/rails/walletSpendAuthority.ts:1655-1659`). |
| Wallet `reserved` after lease expiry | Worst-case debit is held and the effect was not begun. | `not-invoked` or `terminal-absent` can release it after authentication (`src/rails/walletSpendAuthority.ts:1655-1671`). |
| Wallet `released` | Authenticated absence for this binding. | The same reservation id and the same binding may take a fresh generation (`src/rails/walletSpendAuthority.ts:1459-1463`). That generation is a new spend. Use it only after the absence proof. A different binding is `conflict` (`src/rails/walletSpendAuthority.ts:1451-1452`). |

### Recover one settlement key

1. Stop every worker whose owner id matches the lease. `assertCurrent()` still succeeds until the lease expires (`src/rails/idempotency.ts:913-921`). Wait until `expiresAt` is in the past and the process is gone.
2. Observe the rail read-only. Do not call the submit function.
3. A definitive observation is a success with `ok` and a non-empty `txHash`, or a pay-DEM definitive failure (`src/rails/idempotency.ts:653-658`). The persisted result must match the retained network, payer, payee, and finality (`src/rails/idempotency.ts:323-357`). For pay-DEM, a bound `failed` record with `errorClass: "permanent"` is terminal and does not authorize a replacement payment (`docs/pay-dem-execution.md:34-39`). The store writes that result through the current fence (`src/rails/idempotency.ts:971-982`).
4. A non-definitive observation throws and leaves the intent unresolved (`src/rails/idempotency.ts:977-980`). An ordinary failure, including an empty transaction hash, stays ambiguous. The only submission that releases the intent is an explicit `disposition: "not-invoked"` (`src/rails/idempotency.ts:79-82`, `src/rails/idempotency.ts:1041-1054`).
5. A replacement effect is a separate step. `grantRecovery` runs only from a `reconcile` lease, and only after a `SettlementReplayAuthorization` whose protection is `deterministic-external-idempotency` or `prior-effect-terminal`, bound to the same binding hash and effect identity (`src/rails/idempotency.ts:140-141`, `src/rails/idempotency.ts:742-776`, `src/rails/idempotency.ts:989-1028`). Without that authorization, leave the key unresolved. A new `jobId` is a new key (`src/rails/idempotency.ts:640-650`). Create one only when the old effect is proven terminal or the rail enforces one deterministic external effect identity for the retry.
6. On the pay-DEM crash window, the preparation checkpoint and an ambiguous broadcast look the same after restart. Keep the original intent, observe the recorded hash and nonce, and do not re-sign or resubmit that wallet and run id (`docs/funded-e2e-safety.md:33-46`, `docs/funded-e2e-safety.md:91-98`).

### Recover one wallet reservation

Call `authority.reconcile` only after the lease has expired and `authenticateRecovery` will accept the observation. A caller asserting absence is not accepted on its own (`src/rails/walletSpendAuthority.ts:181-188`, `src/rails/walletSpendAuthority.ts:1627-1633`).

- `settled`: `evidenceHash` plus one actual debit per reserved debit. A service debit must equal its reserved maximum. An actual debit above the reservation throws (`src/rails/walletSpendAuthority.ts:640-670`). The store records the debit once (`src/rails/walletSpendAuthority.ts:1318-1383`).
- `not-invoked`: releases a `reserved` row only (`src/rails/walletSpendAuthority.ts:1655-1659`).
- `terminal-absent`: required for `effect-pending`. The row becomes `released` and keeps that `evidenceHash` (`src/rails/walletSpendAuthority.ts:1655-1671`). A later absence with a different evidence hash throws (`src/rails/walletSpendAuthority.ts:1646-1649`).

If authentication fails, the reservation stays charged at its worst case (`docs/wallet-spend-authority.md:50-53`). Leave the state file in place. A combined fence rejects a wallet permit whose settlement binding hash differs from the active settlement generation (`src/rails/walletSpendAuthority.ts:383-391`). Do not pair an old permit with a new phase to "unstick" it.

Reservations at or above `operatorApprovalThreshold` need a valid operator approval at reserve time (`src/rails/walletSpendAuthority.ts:24-25`, `src/rails/walletSpendAuthority.ts:1486-1505`). Reconcile does not re-run that gate. It authenticates the observation against the row already stored.

## Publish halt and dist-tag rollback

Publishing is a manual `workflow_dispatch` of **Publish gated npm prerelease**. Pull requests and ordinary CI do not publish (`docs/npm-prerelease-release.md:3-4`, `.github/workflows/publish-prerelease-gated.yml:10-15`). The concurrency group is `dacs-npm-prerelease` with `cancel-in-progress: false` (`.github/workflows/publish-prerelease-gated.yml:20-22`), so a second dispatch does not stop a run that is already publishing. Cancel that run explicitly.

The publish job requires the `npm-prerelease-gated` environment (`.github/workflows/publish-prerelease-gated.yml:114-122`). Withholding approval stops a run that has not entered the environment (`docs/npm-prerelease-release.md:68-73`). A job that has already passed `scripts/require-publish-environment.sh` can still be inside `npm publish`. Cancel it and, when a long-lived `NPM_TOKEN` exists, revoke that token so the in-flight publish cannot authenticate.

The publisher publishes each package once, with `--tag next`, and does not retry `npm publish` (`scripts/publish-release-set.mjs:102-113`, `.github/workflows/publish-prerelease-gated.yml:181-188`). It never calls `npm dist-tag`. After publish it reads `next` and fails with `dist_tag_conflict` unless `next` is this version (`scripts/publish-release-set.mjs:90-99`). The five packages, in publish order, are `@kynesyslabs/dacs`, `@kynesyslabs/dacs-node`, `@kynesyslabs/dacs-client`, `@kynesyslabs/dacs-seller`, and `create-dacs-agent` (`docs/npm-prerelease-release.md:52-58`). A failed run can leave a prefix of that list published. Resuming the same tag publishes each package that is still absent, using `--tag next`, and skips a version whose integrity already matches and whose `next` is already that version. The publisher itself does not retag (`docs/npm-prerelease-release.md:98-106`, `scripts/publish-release-set.mjs:107-108`). During an incident, do not resume a bad tag: the packages still absent would publish and `npm publish --tag next` would point `next` at them.

The workflow does not set `latest`. Moving `latest` is a separate manual promotion after prerelease checks (`docs/npm-prerelease-release.md:93-96`).

### Halt

1. Reject pending deployments to `npm-prerelease-gated` and to `npm-prerelease` (`docs/npm-prerelease-release.md:168`).
2. Cancel in-progress runs of **Publish gated npm prerelease** and of the old **Publish npm prerelease** workflow. Wait until those jobs are no longer running. A publish that finishes after you move a tag will point `next` at the bad version again, because `npm publish --tag next` updates the tag.
3. Disable both workflow files: `gh workflow disable publish-prerelease-gated.yml` and `gh workflow disable publish-prerelease.yml`. The second file still runs from an older tag (`docs/npm-prerelease-release.md:159-162`, `.github/workflows/publish-prerelease-gated.yml:3-8`).
4. Revoke any long-lived npm token this repository can still read, and remove trusted-publisher bindings for the bad workflow if the artifact itself must not be published again (`docs/npm-prerelease-release.md:154-158`).
5. Do not create a new `v*` tag, and do not approve another dispatch, until section 6 passes.

### Roll the dist-tag back

A published version stays on the registry. Rollback moves the floating tag to the last known-good version. Do that only after the publish jobs are stopped, so a late `npm publish --tag next` cannot move the tag forward again.

For each of the five packages whose `next` points at the bad version, point `next` at the last good version:

```sh
npm dist-tag add <package>@<last-good-version> next
```

If someone has pointed `latest` at the bad version, point `latest` at the last good stable version with the same command and tag name `latest`. Leave `latest` alone when it never moved.

Read the tags back without a token. The release reader uses `https://registry.npmjs.org` and only that origin (`scripts/registry-release-reader.mjs:6-7`, `scripts/registry-release-reader.mjs:126-129`):

```sh
npm view <package> dist-tags --json
```

`next` on every package that moved must be the good version, and a second read must show the same value. An exact install of the bad version still works. Dist-tag rollback does not erase `node_modules` that already resolved it, and it does not let you republish different bytes at the same version (`docs/npm-prerelease-release.md:111-112`).

When the tarball contains a secret or malicious code, rotate every credential that was in it, name the version in the draft GHSA, and `npm deprecate` that version. Unpublish only inside npm's own window, after the tags point at the good version, and only with the advisory owner's decision. Unpublish is not the halt. Consumers who pinned the bad version need a new install of the good version either way.

A later good prerelease is a new version, published by re-enabling the gated workflow after this incident's verification. Re-enabling the workflow is a deliberate end to the halt, not a step in the halt.

## Post-incident verification

Check each line. Record the command result, the commit, and the package version. Attach no secret material.

1. **Advisory.** The GHSA is still draft, or it is published only because the fix commit is on `main` and the affected npm versions are named. No public issue contains the report details or a secret (`SECURITY.md:226-237`).
2. **Secret scan.** The **Secret scan** workflow is green on the incident commits and on `main` (`.github/workflows/secret-scan.yml:3-8`, `.github/workflows/secret-scan.yml:36-37`). `.gitleaksignore` has no new fingerprint from this incident.
3. **Dependency gate.** `node scripts/check-npm-advisories.mjs --scope direct --omit dev --threshold high --summary` exits 0 (`.github/workflows/ci.yml:443-444`). If the full-tree informational audit gained a critical or high, the reachability note is scheduled for `SECURITY.md` (`SECURITY.md:170-171`, `SECURITY.md:188-190`). This runbook does not edit that file.
4. **Publish.** Intended state is explicit: workflows still disabled, or the halt was lifted on purpose. No publish run is in progress. For all five packages, `next` is the intended version (`docs/npm-prerelease-release.md:52-58`). `latest` matches the last intended promotion. The `npm-prerelease-gated` environment still requires a reviewer, prevents self-review, disallows administrator bypass, and limits deployments to tag pattern `v*` (`docs/npm-prerelease-release.md:135-143`).
5. **Credentials.** The revoked token no longer authenticates. Replacement secret files used in `live-demos` are regular `0600` files owned by the process uid (`packages/dacs-node/src/secrets.ts:124-139`). Old seller-key handles were `close()`d and old loaders were `destroy()`d (`packages/dacs-seller/src/seller-key.mjs:276`, `packages/dacs-node/src/secrets.ts:226-231`).
6. **Settlement.** For each affected key, `readOutcome` is a definitive result that matches the rail, or the intent is still unresolved and every worker for it is stopped. There is one transaction hash for that key. A second hash means this incident is still P0.
7. **Wallet.** `operatorActionReservations` is empty, or each listed id has an authenticated reconcile in progress (`src/rails/walletSpendAuthority.ts:1751-1753`). Every `effect-pending` row is now `settled` or `released` from `terminal-absent`, or it is still unresolved with workers stopped. A `settled` `evidenceHash` matches the rail observation. The store still authenticates with the current integrity key (`src/rails/walletSpendAuthorityFs.ts:362-364`). State files were not deleted to mint a fresh budget (`src/rails/walletSpendAuthorityFs.ts:346-349`).
8. **Consumers.** If a bad version was published, a clean `npm view <package>@next version` prints the good version for each package that was rolled back. The advisory tells installers who pinned the bad version which version to install instead.
9. **Record.** The incident note has detection time, halt time, rotation actions, reconcile decisions, and this checklist. It has commit SHAs and versions. It has no seed, mnemonic, token, or integrity key.
