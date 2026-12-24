# npm prerelease release runbook

Publishing is never part of ordinary CI and never occurs from a pull request.
The `Publish gated npm prerelease` workflow
(`.github/workflows/publish-prerelease-gated.yml`) accepts only a manually
selected tag whose name is exactly `v<package-version>`, whose commit is
contained in `main`, and whose version contains a prerelease identifier. Protect
its `npm-prerelease-gated` GitHub environment with a required maintainer
approval.

It replaces `publish-prerelease.yml` and the `npm-prerelease` environment. A
manual dispatch runs the workflow file at the selected ref, so an older tag
still runs that file, which publishes without the acceptance gate below. No
check in the current file can reach an older ref, so the gate holds only once
the publication credentials belong to the new file and environment alone, names
no older ref contains. Until the owner steps under "Moving publication
credentials to the gated workflow" are done, the old ungated path stays open.

Before approving the workflow:

1. if a new public network exists, first add its genesis hash and signature chain
   id to the lists in `src/wire/rig-deny.ts`, so that no private network profile
   can name it;
2. require reviewed, green heads for the complete dependency stack;
3. merge through the documented parent-first order;
4. verify that the manifests of all five packages (core, host, client, kit and
   generator) carry one exact version and the publish policy;
5. create the matching tag on that exact `main` commit; and
6. enter the exact version, the reviewed qualification manifest and its SHA-256
   in the workflow dispatch form (see "Admitting the qualified release").

The `publish-environment` job checks the dispatch first, before the `verify`
job starts: the entered version must equal the version in `package.json`, the
ref must be the tag `v<version>` on a commit that is on `main`, the version must
be a prerelease, and all five manifests must carry that version and the publish
policy. A wrong dispatch stops there, so the `verify` and `publish` jobs do not
start. The `publish` job needs that job, so a re-run of only the failed `publish` job keeps its result.

The workflow first runs the registry-shaped Linux and Docker acceptance
(`registry-container-acceptance.yml`) with advisory-ID drift enforced. The
publish job needs that job, so an advisory ID outside the #191 audit baseline,
or any other acceptance failure, stops publication before the publish job
starts; the acceptance job gets no secrets and no OIDC token. A run whose only
findings are recorded in the #191 baseline (exit 4) passes that job, as
it does on every other acceptance run, so baseline-only findings do not stop a
prerelease. The baseline waives transitive findings only: an advisory that is
high or critical on a direct dependency of the consumer fails the job even when
the baseline lists it. The `verify` job, which has a 120-minute limit and no
environment, OIDC token or secret, requires a clean build tree, builds core, the
host and the generator, then runs conformance, types and the suites of all five
packages. It then installs the same pinned npm client as the publish job and
runs the release-gate regressions (`release:test`) on it. The publish job needs
the `verify` job, so none of those suites runs inside its 45-minute limit. The
publish job installs a pinned release toolchain without a dependency cache,
requires a clean build tree and builds again. It creates the release set once
with `--strict`, which refuses unless all five packages are releasable at the
planned version and each package's internal dependencies come earlier in the
order below. The strict run packs each package twice and compares the bytes; a
package that does not pack to the same bytes both times fails the run. It also
refuses an archive that lacks a file the release policy requires, holds one
whose bytes differ from the source, or holds a path the policy forbids. Before
its publish step it uploads, as an artifact named for the commit and the run
attempt (so a re-run of the job does not reuse a name), the
five exact tarballs, SHA-256 receipts, combined source provenance (recording
`strict-five` admission and the order) and one CycloneDX SBOM per package. A preparation run (CI on pull requests) reports
a private or absent package as not ready, packs the others and records
`preparation` admission, which the publisher refuses. It then publishes the reviewed tarballs under the
npm `next` tag in this order:

1. `@kynesyslabs/dacs`;
2. `@kynesyslabs/dacs-node`;
3. `@kynesyslabs/dacs-client`;
4. `@kynesyslabs/dacs-seller`; and
5. `create-dacs-agent`.

The publisher first requires `strict-five` provenance naming exactly these
five packages in this order, and refuses a missing, extra or reordered package
before any registry read. It then reads each exact registry version. A retry
skips an already published artifact only when its registry integrity equals the
reviewed receipt; any mismatch or registry ambiguity fails closed. This makes a
partial five-package release safely resumable without rebuilding or trying to
replace an immutable npm version.

GitHub creates a missing environment the first time a job names it, with no
reviewers and no deployment rule. So the publish job also needs a
`publish-environment` job, which names no environment and fails unless
`npm-prerelease-gated` already exists with a required reviewer, "Prevent
self-review" on, administrator bypass disabled, and deployments limited to tag patterns (owner step 1 below).
Until step 1 is done, every dispatch fails there; none publishes unapproved.
It reads the environment through the REST API with the workflow token's
`actions: read` permission. The publish step repeats this check immediately
before invoking the publisher, so a change during approval or package checks
fails closed. These are point-in-time checks: repository administrators remain
trusted to keep the environment and workflow protected during publication.

For the first release, configure the `npm-prerelease-gated` environment's
`NPM_TOKEN` secret with the minimum npm permission required to create all five
public packages. After package creation, configure each npm package's trusted
publisher for this repository, `publish-prerelease-gated.yml`, and the
`npm-prerelease-gated` environment, then remove the long-lived publish token.
Only the publish job is granted `id-token: write`; it also has `contents: read`
and `actions: read` for the protection recheck. npm
trusted publishing uses that short-lived OIDC identity and automatically
attaches provenance. See npm's official
[trusted publishing](https://docs.npmjs.com/trusted-publishers/) and
[provenance](https://docs.npmjs.com/generating-provenance-statements/)
documentation.

After the workflow completes, verify all five exact versions and their
provenance on npm. Generate a clean project from the registry packages and run
the clean-VPS restart, replay and capped funded acceptance before promoting a
prerelease or changing the stable `latest` tag.

## Admitting the qualified release

Every dispatch carries the reviewed qualification manifest. After reviewing it,
the owner sets the variable `DACS_QUALIFICATION_MANIFEST_SHA256` on the
`npm-prerelease-gated` environment to the SHA-256 of the manifest's canonical
JSON text, in lower-case hex. The operator then dispatches the workflow with
that exact text in `qualification_manifest` (at most 32 KiB) and the same
SHA-256 in `qualification_manifest_sha256`.

The `publish` job admits the release in its `Admit qualified release` step,
after it builds the release set and before it uploads anything. The text and
both digests must agree. The manifest must then name the checkout's commit,
tree and lock, the measured Node and npm versions, the five rebuilt archives
and their SBOMs, and one passed production result of each required kind. The
step reads the serving node once and compares it with the manifest. It then
runs strict consume on those five archives and checks both consumed dependency
graphs against the manifest. The node endpoint and the observer identity are in
source, never dispatch inputs. Each refusal prints `qualification refused:
<code>` and stops the job before the upload and the publish:

- `qualification_node_timeout`: the node did not answer in time, or the job's
  time budget was already spent. Use "Re-run failed jobs"; qualify again only
  if the node itself has changed.
- Other `qualification_node_*`, `qualification_chain_mismatch`: the serving
  node or chain is not the one qualified. An expired packaged node record also
  refuses here: refresh it, review it and qualify a new release.
- `qualification_dependency_graph_changed`, `graph_*`, `qualification_sbom_changed`,
  `qualification_archive_changed`, `qualification_package_mismatch`,
  `qualification_source_mismatch`, `qualification_lockfile_changed`,
  `qualification_toolchain_mismatch`: what was built differs from what was
  qualified. Qualify again and dispatch the new manifest.
- `qualification_result_*`, `manifest_*`, `qualification_manifest_digest_*`: the
  manifest or its digests are wrong. Fix the manifest or the recorded digest.
- `qualification_consume_failed`, `qualification_evidence_unreadable`,
  `qualification_input_invalid`, `qualification_admission_failed`: an archive
  failed the strict checks or install, or the release set or job is not as the
  workflow left it. Investigate before running again.

A rerun runs the whole admission again, with a new node read and a new strict
consume, and never reuses an earlier result.

## Auditing the qualified dependency graphs

The step after admission, `Audit the qualified dependency graphs`, runs
`npm audit --package-lock-only` on seven graphs: each package's SBOM consumer
and both strict-consume installs. The audit reads the same manifest inputs as
admission. Each graph's retained `package.json` and `package-lock.json` must
match the manifest's graph identity, the release set's archives, SBOMs and
provenance, and, for the consume graphs, their receipts. Each pair is copied
into a new directory and audited there against the public registry, and the
lock must be unchanged afterwards.

Every affected combination (advisory, graph, released package, lock location and
version) needs a record in `scripts/release-advisory-assessments.json`. Each
record names a `##` section of `docs/release-advisory-assessments.md`. The
records and the combinations must match exactly, and a high or critical
advisory on a direct dependency of a released package refuses even when it is
assessed. Until those two files exist the step refuses, so publication stays
closed. A refusal prints `dependency audit refused: <code>: <reason>` and stops
the job before the upload and the publish. Pull-request CI runs the same audit
in preparation mode on the SBOM consumers and reports findings as warnings.

## Rerunning an interrupted or timed-out publication

Rerun the same workflow for the same tag. Every error below is raised by the
`publish` job, so "Re-run failed jobs" on the run is the usual choice: only the
`publish` job runs again, with a new 45-minute clock, and the passed acceptance
and `verify` results stay. "Re-run all jobs" and a new dispatch of the same tag
also repeat the acceptance and `verify` jobs. Every artifact upload in the
workflow, including the acceptance workflow's, carries the run attempt in its
name, so both kinds of rerun can upload again. "Re-run failed jobs" repeats the
release admission before the publisher runs. The publisher skips each version whose
registry integrity equals the reviewed receipt and whose `next` is the release
version, and publishes the rest. It never retries `npm publish` and never moves a
tag. After a failed or timed-out publish it reads the registry back: an exact
version counts as published, an absent one stops the run. Every read is bounded,
and the run ends 40 minutes after it starts or 2 minutes before the job's
45-minute limit; a publish starts only with 6 minutes left.

The publisher repeats two checks of its own. It reads the manifest and its two
digests again on every run. When a package is still missing, it then reads the
serving node once more, right before its first `npm publish`, and nothing else
is read in between. Once publication has started the run completes the set. After
the last readback it installs the five versions from the registry once, without
credentials and into an empty directory and cache. The whole graph of that
install's lock must equal the manifest's `consume:with-native` graph. That is
the graph of strict consume's five-package install, which has the same
composition: the five packages and their peers, with optional dependencies left
out. The seller's required native driver is in both. Strict consume's first
install holds only core, dacs-node and the client. A run that
finds every version already published skips the node read but still repeats the
install and the comparison. The success line is printed only after both pass.
Errors:

- `publish_outcome_unknown`: the version is not visible after a failed publish;
  the cause holds npm's message. Check npm, then use "Re-run failed jobs".
- `dist_tag_conflict`: `next` points elsewhere. Fix it on npm by hand, then use
  "Re-run failed jobs".
- `existing_release_conflict`, `published_integrity_conflict`: the registry holds
  this version with other bytes. Do not rerun: prepare a new version, tag it and
  dispatch the workflow for the new tag.
- `publish_budget_exhausted`: too little job time was left. Use "Re-run failed jobs"
  (not "Re-run all jobs"), so the `verify` job's result stays.
- `registry_*`: a read stopped; the cause says why. After a timeout or
  `registry_unavailable`, use "Re-run failed jobs". Investigate the others first.
- `qualification_node_*`, `qualification_manifest_digest_*`, `manifest_*`: the
  node changed since admission, could not be read in time, or the manifest
  inputs are wrong. This run published nothing. Qualify against the serving
  node again, or fix the inputs, and dispatch again.
- `final_install_failed`, `graph_receipt_*`, `graph_lock_malformed`,
  `final_install_lock_invalid`: the final install failed, or its lock is not a
  readable install of exactly the five published versions. The five versions
  are published. Investigate, then use "Re-run failed jobs": the rerun publishes
  nothing and repeats the install.
- `qualification_dependency_graph_changed` after publication: the final install
  resolved another dependency graph than the qualified one. The error prints the
  qualified and the observed graph identity. The five versions are already
  published, and npm's publish-time `--tag next` may already point at them;
  versions cannot be replaced, so the publisher runs no tag command and
  unpublishes nothing. The release is not complete: repeat the affected
  qualification against the changed graph before treating it as complete.

Only `npm publish` gets credentials: the job's setup-node configuration with the
first-release token or, later, trusted publishing. Every other release npm
command runs without token, auth or password variables and with
`npm_config_userconfig=/dev/null`. `ENEEDAUTH`, `E401` or `E403` in the cause of
`publish_outcome_unknown` means npm could not authenticate: complete the
credential steps below, then use "Re-run failed jobs".

## Moving publication credentials to the gated workflow

These are repository and npm settings, so a pull request cannot make them.
Complete them before the next publication. Until all of them are done, the old
ungated path stays open: dispatching `publish-prerelease.yml` from an older tag
whose three manifests carry an unpublished prerelease version still reaches
`npm publish` with whatever credentials the `npm-prerelease` environment, the
repository or the organization still give it.

1. Create the `npm-prerelease-gated` environment (Settings → Environments → New
   environment). Add the maintainers as required reviewers, turn on "Prevent
   self-review", disable "Allow administrators to bypass configured protection
   rules", and limit its deployment branches and tags to the tag pattern
   `v*`. The guard rejects a configuration with no named user reviewer other
   than the user who dispatched the run, because GitHub will not let that user
   approve the job. The API does not expose team members, so a team reviewer
   alone cannot prove that another eligible approver exists: add maintainers as
   individual reviewers, not only as a team.
2. If the first release still needs a token, create the `NPM_TOKEN` secret in
   the `npm-prerelease-gated` environment only, with the minimum permission from
   the previous section. Prefer a newly created token to copying the old value.
3. For each npm package that exists (`@kynesyslabs/dacs`,
   `@kynesyslabs/dacs-node`, `@kynesyslabs/dacs-client`,
   `@kynesyslabs/dacs-seller`, `create-dacs-agent`), set its trusted publisher
   (package Settings → Trusted publishing → GitHub Actions) to this repository,
   workflow filename `publish-prerelease-gated.yml` and environment
   `npm-prerelease-gated`, replacing any binding to `publish-prerelease.yml` or
   `npm-prerelease`.
4. Delete the `NPM_TOKEN` secret from the `npm-prerelease` environment, and any
   `NPM_TOKEN` repository or organization secret this repository can read: the
   old workflow's `secrets.NPM_TOKEN` falls back to those.
5. Revoke on npmjs.com every token removed in step 4 that was not reused in
   step 2.
6. Disable the old `Publish npm prerelease` workflow (Actions → Publish npm
   prerelease → Disable workflow, or
   `gh workflow disable publish-prerelease.yml`). This is defence in depth;
   steps 3 to 5 are what take its credentials away.
7. Check the result: `gh secret list --env npm-prerelease` prints nothing,
   `gh secret list` and the organization's secrets show no `NPM_TOKEN` this
   repository can read, and each package's trusted publisher names only
   `publish-prerelease-gated.yml` and `npm-prerelease-gated`.

Never approve a deployment to the `npm-prerelease` environment again.
