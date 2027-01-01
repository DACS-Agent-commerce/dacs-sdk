# Release qualification runbook

This runbook is for the person who qualifies a release candidate. It covers the evidence directory that
the qualification scripts write.

## The evidence directory

- Use a separate evidence directory for each release candidate and each purchase. Keep the same
  directory for every attempt at that purchase, including readbacks. If more than one attempt passed,
  select the latest passing run by its UTC timestamp. Keep the earlier passes and their approvals.
  Runs in the same second cannot establish which came first.
- The scripts create `index/` and `manifests/` inside it. `index/` holds one small file per result id. It
  records which content hash that id was qualified with.
- Never edit a result or an index entry in place. A result whose content changed under an existing id is
  refused. Give the changed result a new id and qualify it again.
- Every file is written to a temporary name, synchronized to disk, and then linked to its final name. A
  final name is never replaced, and a crash leaves either the whole file or nothing under that name.

## Suite definitions

A test run counts only against a reviewed suite definition: one JSON object of at most 1 MiB with no duplicate
keys and exactly these members. `kind` is `r1`, `r2`, `plugin-regression:http-mcp` or `plugin-regression:stdio`.
`runner` is `node-test` or `tsx-test`. `files` lists the test files, as relative paths with `/`. `required` lists
the checks that must pass, each `{"file", "test"}`, where `file` is one of `files` and `test` is the test's full
path: its suite names and its own name, outermost first, joined by ` > `. A suite that builds adds `build`, one
`package.json` script name, together with `buildOutput`, the relative folders it writes. No other member is
accepted, so a suite cannot list known failures, expected skips, name patterns or an authority.
A suite lists at most 10,000 files, required checks and build folders together.

## Test reports

Run the suite with `node --test --test-reporter=<repository>/scripts/qualification-test-reporter.mjs
--test-reporter-destination=<report file>` from the folder its paths are relative to. The report is JSON lines, at
most 32 MiB. It has one `{"file", "test", "outcome"}` line per test, where the outcome is `passed`, `failed`,
`skipped`, `todo` or `cancelled`. It has one `{"file", "exitCode", "signal"}` line per file. It ends with one
`{"schema": "dacs-qualification-test-report/v1", "summary": {...}}` line holding the counts. A run passes only
when its exit code is 0 and the report is complete, with that summary last. No test may have failed or been
cancelled. Every listed file must have exactly one line with exit code 0 and no signal, and no other file may
appear. Every required check must appear exactly once as `passed`. A skipped or todo required check fails the run;
other tests may be skipped. An exit code of 0 alone never passes a run.

## Before you run a command

Before freezing the checkout, set two top-level fields in `scripts/release-policy.json`. Set `seller` to the exact
`seller` identifier in the signed Listing and `sellerOrigin` to the canonical HTTPS origin without a trailing slash,
path, query or fragment. Each field is limited to 256 characters. The two-process command checks for both
fields before installing the candidate or asking for approval. The producer and release admission compare both
values and the SHA-256 of the committed `scripts/qualification-client-driver.mjs` with the two-process result.

Run `npm run build` first: the scripts read the core package's built output. Run every command from the
repository root. The graph, test-run and manifest commands below print one line on success. A refusal goes to
standard error as one JSON line with a `code` and a `message`, and the exit code is 1. A mistake in the
command line prints the usage and exits with 2 before any file is read. No workflow runs these commands.

## Layout of the evidence directory

- `results/` holds one file per required result kind, named by the percent-encoded kind and `.json`. Each
  holds canonical JSON (sorted keys, no spaces, no final newline) with status `passed` and authority
  `production`.
- `runs/<run-id>/` holds the records of one qualification run. A run id has 1 to 64 characters from
  `A-Z a-z 0-9 . _ -` and is not `.` or `..`. Copy the records you select into `results/` before you
  produce the manifest.
- `approvals/<run-id>/` holds the numbered decisions for each two-process run that requested approval. Keep the
  directory and its files available to the producer, including those from earlier attempts.
- `test-runs/` holds suites, reports, runner stderr and signed observations, each named by the SHA-256 of
  its bytes.
- `graphs/plugin-<name>/` holds the `package.json` and `package-lock.json` of a plugin's candidate install.
- `node-record.json` is the node record written by the node recording command.

## Record a plugin's dependency graph

```sh
npm run release:qualification:run -- record-plugin-graph --evidence <dir> --plugin <http-mcp|stdio> --tree <dir> --provenance <file>
```

`--tree` is the root of the plugin's candidate install. `--provenance` is the `release-provenance.json`
written by `npm run release:set:verify -- --output-dir <new-directory> --strict`. The command reads
`package.json` (at most 256 KiB) and `package-lock.json` (at most 1 MiB) from the tree, publishes those
exact bytes under `graphs/plugin-<name>/`, and prints `{"plugin":"<name>","graphIdentity":"<64 hex>"}`
once both files are on disk. A lock larger than 1 MiB is refused. The command does not check that the tree
matches the source.

Running it again with the same files is a repeat. Other bytes under the same name are refused with
`graph_receipt_conflict`, and the existing file stays. After a crash, run it again with the same files to
complete the receipt. Different files need a new evidence directory.

## Qualifying a plugin

```sh
npm run release:qualification:run -- plugin --evidence <dir> --run-id <id> --plugin <http-mcp|stdio> \
  --checkout <adapter-repo> --tree <candidate-dir> --receipts <dir> --provenance <file> --node-record <file> \
  --plugin-revision http-mcp=<40-hex> --plugin-revision stdio=<40-hex>
```

Use a new run id for every attempt. Releases use Node 22.22.2. Recording requires synchronous module hooks
(Node 22.15+ in the 22 line or 23.5+). On older versions the recorder refuses and the failed run uses up its id.
Set `DACS_RELEASE_NODE_RPC_URL` and `DACS_RELEASE_SELLER_CLAIM` for the node check. Neither reaches the tests.
Keep the checkout at the frozen revision. Use the frozen set of five archives for the SDK dependencies in a separate candidate tree and record
its graph first. The command checks the revision, reviewed suite, source, manifest, lock, graph receipt and node.
Pass the directory containing both consume locks as `--receipts`. Use the clean SDK checkout described below.
A plugin whose test suite declares a build step is refused with `plugin_build_refused` before any build script runs.
The command does not build plugins. Otherwise it checks the source and graph again and selects Node or the tree's locked tsx.
The observer runs the suite under the test account and collects import resolutions over its socket.
The run has 1,800 seconds. Each stream, report and log has a 32 MiB limit.

Before linking `runs/<run-id>/plugin-regression%3A<name>.json`, a pass retains the suite and signed observation
(`.json`), report and resolution log (`.jsonl`) and runner stderr (`.log`) under `test-runs/<digest>` with those suffixes.
Success prints `<record sha256>  <record path>`. Build and observation refusals leave failed fixture records.
Input, recheck, runner selection and SDK source errors stop before publication. A changed result cannot replace an earlier record.
The observer checks socket framing and drain, process exit, the report, the failure marker and then import locations before signing.
Inspect `<childRoot>/<nonce>-recorder-failure` for a recorder refusal. After an interruption the operator clears old folders
and markers under the test account's child root once its processes have stopped.

| Refusal | Meaning |
| --- | --- |
| `plugin_revision_invalid`, `plugin_revision_mismatch`, `plugin_git_failed` | Invalid revision pair, wrong checkout HEAD or failed Git read, including the source recheck. |
| `plugin_tree_not_isolated`, `plugin_tree_source_mismatch`, `plugin_graph_mismatch` | Overlapping or unsafe roots, changed or unsafe source, or a graph that differs from its receipt. |
| `suite_invalid`, `plugin_runner_unavailable` | Invalid suite or unchecked runner. |
| `plugin_build_refused` | The suite declares a build step. |
| `test_run_unobserved` | The SDK checkout is dirty, at the wrong commit, has a file marked skip-worktree or assume-unchanged, or one of seven supporting files differs (`suite-source`). The tests could not start, failed, timed out or were cut short (`process-exit`), ran with other inputs (`runner-invocation`) or have an incomplete import log (`resolution-mismatch`). |
| `observation_input_invalid`, `observation_signer_unavailable` | The command and observer disagree on inputs or the signing key cannot be used. |
| `test_run_incomplete` | Missing, oversized, malformed or inconsistent report, failed or cancelled test, missing, unlisted or unsuccessful file, or missing, repeated or unsuccessful required check. |
| `plugin_regression_resolution_log_invalid` | Any test child's recorder refused, or its log was empty, oversized, truncated or malformed. |
| `plugin_regression_outside_tree`, `plugin_regression_sdk_mismatch` | A judged import left the tree or used an unverified SDK copy. Unlisted package manifests are limited to 256 KiB. |
| `plugin_regression_no_sdk_resolution` | No SDK copy was observed or a direct SDK dependency was never resolved. |
| `run_id_invalid`, `run_record_invalid` | Invalid run id or record. |
| `evidence_write_failed`, `evidence_sync_failed`, `run_record_conflict` | Evidence could not be saved or synchronized, or the id already has different bytes. |

Only imports from the tree and parentless suite entries count. Other parentless loads, including separate child
entries, can go unseen. The tests run under a separate test account. Code of that account can still change files it owns after loading.
A passing plugin result carries a signed observation, and the manifest producer checks it again. The producer still refuses to
write a manifest until the node record is admitted, so this result cannot qualify a release on its own.

## Recording a regression test run

```sh
npm run release:qualification:run -- record-test-run --evidence <dir> --run-id <id> --kind <r1|r2> \
  --suite <file> --report <file> --exit-code <n> --provenance <file> --receipts <dir> --node-record <file> \
  --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>
```

Record both plugins' graphs first: the command reads them from `<dir>/graphs/`. `--suite` is the reviewed suite
definition, `--report` is the report its run wrote and `--exit-code` is the exit code the runner returned. The other
options are the ones the manifest command takes.

The command checks the report against the suite before it writes anything. It refuses the run unless the suite is of
`--kind`, the exit code is 0, the report is complete, every file of the suite exited cleanly, and every required check
ran once and passed. It then publishes the suite and the report under `test-runs/`, named by their SHA-256 digests,
and last the record `runs/<run-id>/<kind>.json`. It prints one JSON line with the record's digest, the two file
digests and the number of required checks.

The record binds the frozen source, the five archives, all nine dependency graphs, both plugin revisions and the node
record. Its authority is `fixture`: the command cannot tell who ran the suite, so the manifest producer refuses the
record as a qualification result. Use a new run id for every attempt. A run id that holds a record accepts only the
same record again; a different result under it is refused with `run_record_conflict` and the first record stays. If a
run stopped after the files and before the record, run the same command again: it completes the record and leaves the
files as they are.

## Running the r1 and r2 qualification suites

Run each reviewed suite, the r1 suite and then the r2 suite, whole and unfiltered, with the runner the suite names. Use the
qualification reporter as the runner's reporter and write its output to a new file: that file is the report. Note the
exit code the runner returns. Pass the report, that exit code and the matching suite definition to `record-test-run`.
Do not edit a report, and do not pass an exit code you did not observe: the command refuses an incomplete report and
does not accept a list of failures or skips. A run that ended early has no summary line and is refused.

## Observing a reviewed suite

For a signed observation, run the command below for `r1` and then `r2` in a clean SDK checkout at the frozen
commit. Git checks tracked files and non-ignored untracked files. It excludes the ignored `node_modules/` and
`dist/`. Git replacements are ignored, and a file marked skip-worktree or assume-unchanged is refused.
First run `npm ci` from the committed lock and then `npm run build` in that same checkout. The proof
does not record this preparation or bind the installed dependencies.

```sh
node scripts/run-qualification.mjs observe-test-run --kind <r1|r2> --run-id <id> --evidence <dir> \
  --provenance <file> --node-record <file> --receipts <dir> \
  --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>
```

The observer needs a provisioned signing key, reviewed trust and a separate local `dacs-test` account.
Verify the account switch on the host before committing the public key. An observation refusal leaves no
run record. Success prints the record digest and path after the suite, report, stderr and proof are durable.
Retry identical bytes after an interrupted write. Use a new run id for a changed result.
The manifest producer checks the signed observation again. It still refuses to write a manifest, so a recorded run
cannot qualify a release on its own.

### Provisioning the observer

Use separate `dacs-qualification` and `dacs-test` accounts. The observer owns `/etc/dacs-qualification` (0700)
and its private `observer-key.pk8` (0400). Keep the key outside the checkout. Use sudo 1.9.10 or later with
anchored argument expressions. From the clean frozen checkout, check the rule and install these files as root.

```sh
visudo -c -f deploy/qualification-observer.sudoers || exit 1
install -o root -g root -m 0555 deploy/qualification-child.mjs /usr/local/libexec/dacs-qualification-child.mjs
stat -c '%U %G %a %n' / /usr /usr/local /usr/local/libexec /usr/local/libexec/dacs-qualification-child.mjs
```

Stop on any error or unsupported rule. Verify root ownership and that only root can write to every parent.
Check the shim's mode is 0555. Only then run
`install -o root -g root -m 0440 deploy/qualification-observer.sudoers /etc/sudoers.d/dacs-qualification`
and check the installed owner and mode with `stat`.

Verify both `prepare` and `run` with the prefix
`/usr/bin/sudo -n -u dacs-test -- /usr/bin/node /usr/local/libexec/dacs-qualification-child.mjs`.
The observer starts sudo with only `PATH=/usr/bin:/bin`, without `-E` or `SETENV`.
The shim restores the observer's PATH, HOME, TMPDIR and any admitted LANG, LC_ALL and TZ.
Plugin runs add NODE_OPTIONS for the recorder, DACS_QUALIFICATION_RESOLUTION_SOCKET and DACS_QUALIFICATION_RECORDER_FAILURE.
Check for at most six or nine names plus SUDO_COMMAND, SUDO_USER, SUDO_UID and SUDO_GID on the host.
Verify access to the socket and separation from the key before committing the public trust key.

## Produce the manifest

```sh
node scripts/produce-qualification-manifest.mjs --evidence <dir> --provenance <file> --receipts <dir> --node-record <file> \
  --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>
```

`--receipts` is the output directory of the strict consume run: it holds `without-native/` and
`with-native/`, each with its `package-lock.json`. Run this command last. It prints
`<sha256>  <manifest path>` only after the manifest is published and read back. Give the manifest bytes and
that digest to the release owner.

The producer re-checks every recorded test run against its signed observation and refuses a result without one.
That refusal is `test_run_unobserved`, or `test_run_incomplete` when a retained file is missing or changed.

It still refuses to write a manifest, because the node record is not yet admitted for production. It cannot
qualify a release. Do not use its output as one. This refusal is `production_proof_required`, and nothing is written.

## The node record

The node record names the one reviewed node build that both the testnet node's reported version and the
packaged deployment record matched when the release was qualified. The node reports only its version; the build
digest comes from the packaged deployment record it is matched against. The record does not measure the binary
the node runs. Make it once per evidence directory, after `npm run build`:

```sh
node scripts/node-qualification-record.mjs --evidence-directory <absolute-dir> --rpc-url <node-root> --seller-claim <claim>
```

- `--rpc-url` is the node's root URL. The command records only the endpoint named in the packaged deployment
  record: any other root is refused as `node_record_invalid`, including a plain `http://` root of the same host.
  A URL with a path is refused. `--seller-claim` names the seller whose read-only connection is used. No key,
  wallet or signature is involved.
- The command reads the node once. It binds the approved TP-1 profile, reads the node's reported version on
  that connection, and checks the seller package's signed deployment record. The observation must be live,
  current, and of exactly one reviewed node build. The same process then saves it as
  `<evidence directory>/node-record.json`. A copied, reused, stale or fixture observation cannot be saved.
- On success it prints `<path>\t<SHA-256 of the file>` and exits 0. A refusal prints one code on stderr and
  exits 1: `node_record_invalid` (the node, binding or record was refused), `node_record_unavailable` (the
  node, the packaged record or the file system did not answer), `node_record_conflict` or
  `node_record_sync_failed`. Bad options print `node_record_usage` and exit 2 before any node is contacted.
- The file is canonical JSON (no byte order mark, no trailing newline) of at most 4096 bytes:
  `{schema, version, reviewedRebuildSha256, chainIdentity, liveProof}`, with `liveProof` holding `kind`,
  `authorityClass` (`live`), `commit`, `qualifiedOperations`, `evidenceDigest`, `evidenceObservedAt` and
  `observedAt`. A reader refuses any other key, a non-canonical byte, a link at the file name, and a file that
  changes while it is read.
- `reviewedRebuildSha256` is the digest of the reviewed rebuild of `commit`, copied from the reviewed build
  entry. Nothing ties it to the deployed binary, so the record does not name the serving build's own digest.
- The file is never replaced. A rerun makes a new observation with a new time, so it is refused as
  `node_record_conflict` and the saved file stays as it was. Only a rerun that makes exactly the same bytes
  succeeds, and it synchronizes the directory again. If a run died after it linked the file, check that file
  by hand, then remove it or use a new evidence directory before running the command again.
- The record is a witness that this command made the check. It is not a signature, and anyone who can write
  the evidence directory can change it. It never authorizes a publication: publishing makes its own fresh
  observation of the node and compares it with the release's pinned build.

## Leftover staging files

A command that dies can leave `.staging-<id>-<n>` files in `index/`, `manifests/`, `graphs/plugin-<name>/`,
`test-runs/`, `runs/<run-id>/`, `approvals/<run-id>/`, or in the evidence directory itself, where the node record command stages
`node-record.json`. A staging file among the numbered decisions stops manifest production. Wait until no
producer or qualification command is running, then remove only leftover `.staging-*` files by hand.

An interrupted attempt may leave an empty `runs/<run-id>/` or `approvals/<run-id>/` folder. Once all commands
have stopped, confirm the attempt ended before publishing its first file in that folder. Check for hidden
entries and use `rmdir` only on the confirmed empty folder. Keep every decision, install and result record.
An empty folder alone tells you nothing about whether a write happened.

## The fixture run

```sh
RELEASE_NODE20_BINARY=<absolute path of a Node 20.19.0 binary> npm run release:qualification:test
```

Run it with Node 22.22.2 from a committed checkout without local changes, after `npm ci`, `npm run build`, `npm run host:build`
and `npm run generator:build`. It takes no argument. It packs the five packages, installs them in two empty folders, and starts
the installed seller and the installed buyer driver as two processes. Only that install uses the network. Both processes talk to
an offline test node on loopback HTTPS with a certificate and wallets made for that run. No real key, wallet or live node is
used. The workflow job `two-process-fixture` runs the same command and then requires a record with the scope `full`.

The run buys a report, refuses changed inputs, and stops and restarts each process at set points of a purchase. It stops
after 20 minutes at the latest. The last line names the evidence folder and the outcome. That folder stays for reading, and
the operator removes it. Everything else the run started or wrote is gone when it ends. The folder holds one result per case
and the records `two-process-run` and `empty-directory-install`. Every file in it says `fixture`, the records included, so none
counts as qualification. On any other Node version the command refuses at the start with `node22_version_mismatch` and runs nothing.

When the job fails, it uploads the evidence folder and keeps it for 30 days. Beside the results and records, the folder holds:

- each test node's list of the writes it executed, and the end of each process's output;
- the packed archives' names, versions and digests, and the seller's answer to a request that was delivered twice;
- an index of these files with their digests.

It holds no secret. The run makes its own random keys, passphrase and tokens. They stay in its scratch folder, which is not
uploaded and is removed when the run ends.

What the fixture run does not show:

- The command `dacs-seller start` itself does not run. The harness starts the installed seller host in its own process, so the
  command's config file, session key file, packaged rail authority, abort queue and drain period are not covered.
- The seller runs without two of its rules, because the test node has no reviewed build: new orders do not end when the
  deployment evidence gets old, and neither the node's build nor its reported version is compared with a reviewed one.
- The buyer's HTTPS connector to the seller is replaced by one that leads to the other process on loopback. The connector's own
  address, DNS and TLS checks do not run.
- The test node makes a new block only for a write, and it answers a write when that block is closed. A result that is still
  pending, or a block that moves on without a write, is never met.
- A purchase does not yet go on by itself after the seller stops at its commitment. The run shows only that nothing is
  committed twice and nothing is paid there.

## The buyer driver's inputs and restarts

- Open the passphrase file in the shell and leave it open, for example with `3< <file>`. The client config names that
  descriptor in `buyerPassphraseFd` as a string, for example `"3"`. A number is refused, and so is a descriptor outside 3 to 1023.
  The driver reads it as its own descriptor 3 and closes that copy.
- The client config has exactly ten members: `buyerKeystorePath`, `buyerAddress`, `buyerPassphraseFd`, `durableStoreDir`,
  `chainRpcOrigin`, `directoryOrigin`, `publicOrigin`, `listingId`, `trustedNode` and `buyerMandateCapOs`.
  A two-sided purchase also needs `paymentInclusionMarginMs`, a measured whole number from 1 through 419,999 for how long a
  payment takes to get into a block on this network. An ordinary purchase may leave it out. `publicOrigin` is the buyer's own
  origin and appears in its approval page. It may differ from the seller's origin, which comes from the signed Listing.
- Keep the folder in `durableStoreDir` whole. It holds the purchase, the wallet journal and the handoff secret. A restart
  needs all three and goes on with the saved purchase. A payment that may have left is only read back, never sent again.
- `SIGTERM` is a clean stop: the driver finishes the call it is in and starts no new one.
- `--approval-source policy` is the default of the production run. It accepts one Agreement, one payment and at most ten
  signatures of one wallet, each write within the fee ceiling. `manual` prints every request and accepts it only when the operator
  types its `requestSha256`. In policy mode nobody reviews the purchase ID. The producer compares the result's `jobId`
  with the ID in the automatically accepted Agreement creation request.
- If an Agreement creation was approved but never sent, qualification needs a new purchase in a new evidence
  directory. Preserve the original directory. A second creation approval is refused even for the same `jobId`
  because the records cannot distinguish an unused approval from two creations.
- Keep `<evidence>/approvals/<run-id>/decision-1.json` and all following numbered decisions for each run, together
  with the records under `<evidence>/runs/<run-id>/`. The producer reads the canonical files in sequence, up to 24
  decisions per run. Use the same evidence directory and purchase store throughout a retry.
- The producer requires exactly one accepted Agreement creation and one accepted payment across the purchase.
  A second payment approval is refused even if the digests match. The producer checks up to 256 run
  entries, the source commit, five archives, nine graphs, plugin revisions,
  node record and evidence digests, wallet address and all recorded seller, origin, driver and purchase fields.
  A failed run may have null fields. If the run stopped before writing a result, keep its
  `empty-directory-install.json` with the matching run ID and frozen bindings. A refusal with a reason counts
  as no approval in an earlier run. A refusal in the passing run stops production.
- An interrupted attempt can report neither paid write, either one or both. Each reported write needs
  its own approval in that attempt or a strictly earlier one. A fee readback can report both writes first.
  The selected pass and any paid-fee-unreadable record must include both digests. Every reported digest
  must match the selected pass. The records contain no store path or count of requests.
- Only the passing run and strictly earlier timestamped runs can supply decisions. The producer checks
  up to 257 entries under `approvals/` and refuses any other populated folder by name. The runner creates
  a run's approvals folder on the first request, so a run without requests can have no folder.
  A history error identifies the run and the missing or conflicting evidence. Keep the original records intact.
- When a paid write's fee stays unreadable, the production run writes `two-process-paid-fee-unreadable.json` instead of a failed
  record. Follow its `readbackRunStep`: the same config, store, passphrase file and seller folder, which only reads back.

## Live runs

A fixture run is no evidence for any row. A row stays UNRUN until its owner has done it with this setup and filed the evidence.

| Live step | Owner | Setup | Evidence of a pass | What waits for it | State |
| --- | --- | --- | --- | --- | --- |
| One ordinary testnet purchase through the installed two-process command | QA | QA's own wallets, testnet, the frozen release set, an approved window, at most 40 purchases and 4,000 test DEM a day, 30 minutes per run | A passed production two-process record and its evidence digests | Promotion of the release set | UNRUN |
| The stop and race matrix on the live node | QA | After the purchase hold is lifted and live admission exists, with the same wallets and limits | The observed matrix and its transaction hashes | The decision on the nonce proof switch | UNRUN |
| The public node check, repeated, with its reviewed commit list change | SDK maintainers | An ordinary public testnet node, any host | A reviewed record of the repeated check | Production admission of the node check | UNRUN |
| The authenticated proof that no revocation marker exists | Seller host maintainers | The seller host wiring is built | The proof, read back on the pinned node | Production admission | UNRUN |

## What QA records when the purchase hold is lifted

- For each accepted wallet algorithm, post-quantum ones included: whether its write uses the account nonce, and what the node
  answers to a second write with the same nonce.
- What the pinned testnet node answers while a write with an earlier nonce is still outstanding.
- The outcome of a declined signature and of a declined payment.
- Each result for both wallet paths, the native Node wallet and the portal wallet, with transaction hashes and without secrets.

`DACS_NONCE_SLOT_PROOF` stays `off` until every accepted signer is shown to use the account nonce.
