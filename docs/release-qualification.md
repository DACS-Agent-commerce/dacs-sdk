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

A producer that dies can leave `.staging-<id>-<n>` files in `index/`, in `manifests/`, or in the evidence
directory itself, where the node record command stages `node-record.json`. The scripts never read,
link or remove a staging file that another run created, because it may belong to a producer that is still
running. Remove leftover `.staging-*` files by hand, and only when no producer or qualification command is
running.
