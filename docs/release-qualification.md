# Release qualification runbook

This runbook is for the person who qualifies a release candidate. It covers the evidence directory that
the qualification scripts write.

## The evidence directory

- Use one evidence directory per release candidate.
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
  --checkout <adapter-repo> --tree <candidate-dir> --provenance <file> --node-record <file> \
  --plugin-revision http-mcp=<40-hex> --plugin-revision stdio=<40-hex>
```

Use a new run id for every attempt. Releases use Node 22.22.2. Recording requires synchronous module hooks
(Node 22.15+ in the 22 line or 23.5+). On older versions the recorder refuses and the failed run uses up its id.
Set `DACS_RELEASE_NODE_RPC_URL` and `DACS_RELEASE_SELLER_CLAIM` for the node check. Neither reaches the build or tests.
Keep the checkout at the frozen revision. Use the frozen set of five archives for the SDK dependencies in a separate candidate tree and record
its graph first. The command checks the revision, reviewed suite, source, manifest, lock, graph receipt and node.
It clears declared output folders, runs the optional build and checks the source and graph again before testing.
The reviewed files run once with Node or the tree's locked tsx and the qualification reporter. Each stage has 1,800 seconds. Each stream, report and log has a 32 MiB limit.
The report and log start fresh outside both trees. After an interruption remove any leftover `dacs-plugin-run-*`
directory under the temporary directory once its processes have stopped. The suite goes in `test-runs/<digest>.json`
and report and log in `test-runs/<digest>.jsonl` before `runs/<run-id>/plugin-regression%3A<name>.json` is linked.
Success prints the result id, kind, digests and counts. Failed builds and regressions also produce records.
Input, recheck, runner selection and directory errors stop before publication. A changed result cannot replace an earlier record.

| Refusal | Meaning |
| --- | --- |
| `plugin_revision_invalid`, `plugin_revision_mismatch`, `plugin_git_failed` | Invalid revision pair, wrong checkout HEAD or failed Git read, including after build. |
| `plugin_tree_not_isolated`, `plugin_tree_source_mismatch`, `plugin_graph_mismatch` | Overlapping or unsafe roots, changed or unsafe source or output, or a graph that differs from its receipt. |
| `suite_invalid`, `plugin_runner_unavailable`, `plugin_run_directory_invalid` | Invalid suite, unchecked runner or failure to prepare private output files. |
| `plugin_build_failed`, `plugin_regression_failed` | The command failed to start, exited unsuccessfully, timed out or exceeded its output limit. |
| `test_run_incomplete` | Missing, oversized, malformed or inconsistent report, failed or cancelled test, missing, unlisted or unsuccessful file, or missing, repeated or unsuccessful required check. |
| `plugin_regression_resolution_log_invalid` | Any test child's recorder refused, or its log was empty, oversized, truncated or malformed. |
| `plugin_regression_outside_tree`, `plugin_regression_sdk_mismatch` | A judged import left the tree or used an unverified SDK copy. Unlisted package manifests are limited to 256 KiB. |
| `plugin_regression_no_sdk_resolution` | No SDK copy was observed or a direct SDK dependency was never resolved. |
| `run_id_invalid`, `run_record_invalid` | Invalid run id or record. |
| `evidence_write_failed`, `evidence_sync_failed`, `run_record_conflict` | Evidence could not be saved or synchronized, or the id already has different bytes. |

Only imports from the tree and parentless suite entries count. Other parentless loads, including separate child
entries, can go unseen. Code running under the same account can change files after loading.
A plugin result is not release evidence until a trusted observed run with two accounts and the manifest producer’s recheck exist.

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
`dist/`. First run `npm ci` from the committed lock and then `npm run build` in that same checkout. The proof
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
The manifest producer still stops before rechecking observations, so a recorded run cannot qualify a release.

## Produce the manifest

```sh
node scripts/produce-qualification-manifest.mjs --evidence <dir> --provenance <file> --receipts <dir> --node-record <file> \
  --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>
```

`--receipts` is the output directory of the strict consume run: it holds `without-native/` and
`with-native/`, each with its `package-lock.json`. Run this command last. It prints
`<sha256>  <manifest path>` only after the manifest is published and read back. Give the manifest bytes and
that digest to the release owner.

The producer re-checks no recorded test run, so it cannot admit a result of a test-run kind.

No trusted source of production authority is installed, so after its checks it refuses every result set
with `production_proof_required` and writes nothing. It cannot qualify a release.

## The node record

The node record says which reviewed node build the testnet node reported when the release was qualified. It
does not measure the binary the node runs. Make it once per evidence directory, after `npm run build`:

```sh
node scripts/node-qualification-record.mjs --evidence-directory <absolute-dir> --rpc-url <node-root> --seller-claim <claim>
```

- `--rpc-url` is the node's root URL: `https://host/`, or `http://host/` only for the approved TP-1 testnet. A
  URL with a path is refused. `--seller-claim` names the seller whose read-only connection is used. No key,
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
`test-runs/` or `runs/<run-id>/`. The scripts never read,
link or remove a staging file that another run created, because it may belong to a producer that is still
running. Remove leftover `.staging-*` files by hand, and only when no producer or qualification command is
running.
