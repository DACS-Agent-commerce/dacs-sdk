# RFC 004: Pluggable Observability and Secret-Redacting Audit-Hook Pipeline

Status: Draft. Spike only. This document and
`test/rfcs/rfc-004-observability-hooks.spike.test.ts` do not change production
behavior.

## Why

A payment can already fail closed. It cannot yet be observed safely.

The SDK classifies faults (`src/errors.ts:11-27`) and carries anchor evidence on
`AnchorWaitError` (`src/substrate/AnchorWaitError.ts:11-24`), but nothing
subscribes to those failures. The only production observer is anchor progress.
`AnchorWaitOptions.onProgress` promises that observer exceptions never alter
execution (`src/substrate/SubstrateAdapter.ts:165-166`), and `DemosAdapter.emit`
keeps that promise by swallowing the throw (`src/substrate/DemosAdapter.ts:569-575`).
That isolation stops at one optional callback, and the snapshot it passes is
not redacted.

Secret handling is a second, narrower tool. `redactSecret`, `redactRpcUrl`, and
`sanitizeText` (`src/cli/doctor.ts:103-125`) run inside `dacs doctor`. They
replace a known wallet secret, blank an RPC URL, and strip known needles from
a single error string (`src/cli/doctor.ts:157-160`,
`src/bin/dacs.ts:174-178`). They do not walk nested attributes. Human doctor
output drops `data` entirely (`src/cli/doctor.ts:352-364`); JSON mode prints
the report as built (`src/bin/dacs.ts:171`). A future check that puts a config
object in `data` would print whatever the check put there.

The secrets those helpers exist to hide are live on the payment path:

- Wallet material is a mnemonic or a private key (`src/substrate/SubstrateAdapter.ts:8-9`,
  `src/rails/payDem.ts:763-764`). `DemosAdapter` stores it at
  `src/substrate/DemosAdapter.ts:1039`, passes it to `connectWallet`, and
  rethrows the raw connect error (`src/substrate/DemosAdapter.ts:1069-1079`).
- The Demos Ed25519 identity is a 64-byte key (`src/substrate/DemosAdapter.ts:1567-1578`).
  Hex-encoded, that is 128 hex characters. A 32-byte EVM key is `0x` plus 64
  hex characters (`src/rails/x402.ts:600-601`).
- pay-dem's audit identity is also 64 hex characters: the 32-byte transaction
  hash (`src/rails/payDem.ts:1691-1696`). A filter that blanks every 64-hex
  run would erase the hash operators use to reconcile a broadcast.
- DAHR splits a canonical `Bearer` token out of the headers because a raw
  `Authorization` value is what the node anchors
  (`src/substrate/DemosAdapter.ts:421-427`,
  `src/substrate/DemosAdapter.ts:4003-4007`).
- x402 keeps `rpcUrl` beside `evmPrivateKey` (`src/rails/x402.ts:600-612`).
  Doctor already treats path, query, and fragment of an RPC URL as secret
  (`src/cli/doctor.ts:107-116`, `test/cli/doctor.test.ts:173-180`).

The six operations this RFC names are real call sites with no shared event:

| Phase | Where the work happens |
| --- | --- |
| `negotiate` | Legacy buyer session: fixed-price negotiate, then settle, then verify (`src/agent/runSessionCore.ts:100-107`). |
| `reserve` | Wallet spend authority reserves the worst-case debit (`src/rails/walletSpendAuthority.ts:264-270`). |
| `broadcast` | pay-dem's single `Demos.broadcast` (`src/rails/payDem.ts:1615-1618`, `src/rails/payDem.ts:1823`). |
| `settle` | The injected session `settle` seam, the x402 rail (`src/rails/x402.ts:622-625`), and the spend permit (`src/rails/walletSpendAuthority.ts:201-206`). |
| `verify` | `verifyBundleCore` (`src/agent/verifyBundleCore.ts:1336-1339`) and the paywall's facilitator `verify` (`src/rails/x402Paywall.ts:356-357`). |
| `deliver` | Seller fulfilment after settlement (`src/seller/paymentIntake.ts:304-327`, `src/rails/x402Paywall.ts:1124-1128`). The paywall route is `GET /deliver/:jobId` (`src/rails/x402Paywall.ts:362`). |

DACS-5 session states record negotiate and settle (`src/agent/sessionSemantics.ts:10-20`)
and still have no observer. Package text names the same lifecycle
(`src/index.ts:7-9`). The public redactors that exist today are the doctor
helpers (`src/index.ts:331-336`).

One hook must stay on the critical path. pay-dem's `journalPreparedTransfer`
runs after validation and before the only broadcast; a rejection aborts that
broadcast (`src/rails/payDem.ts:776-785`, `src/rails/payDem.ts:1809-1813`).
That is a control hook. An audit hook that shares its type can stall or abort
a payment by throwing. This RFC keeps the two contracts apart.

## Proposal

Add an in-process audit pipeline. Payment code emits a typed lifecycle event.
The pipeline redacts a projection, hands that projection to every hook, and
returns without waiting for the hooks. A hook failure is a counter. It is not
a payment failure.

Production wiring is a follow-on. The spike in
`test/rfcs/rfc-004-observability-hooks.spike.test.ts` is the executable shape.

### Typed lifecycle events

```ts
type AuditPhase =
  | "negotiate"
  | "reserve"
  | "broadcast"
  | "settle"
  | "verify"
  | "deliver";

type AuditDisposition = "started" | "succeeded" | "failed";

interface AuditEvent {
  phase: AuditPhase;
  disposition: AuditDisposition;
  /** Canonical job id (src/negotiate/jobId.ts:5-11). Redacted if it is not. */
  jobId: string;
  observedAt: string;
  /** Present only when disposition is "failed". Never the raw error message. */
  faultCategory?: "transient" | "permanent" | "counterparty" | "substrate";
  attributes: Record<string, unknown>;
}
```

`faultCategory` reuses `FaultCategory` (`src/errors.ts:12`, `src/errors.ts:65-70`).
Error messages stay off the event. `connect` rethrows provider errors
(`src/substrate/DemosAdapter.ts:1077-1079`), and those messages can embed the
RPC URL the caller just passed. The category is the safe enumeration; the
message is not an attribute.

Each call site emits `started` before the attempt and exactly one of
`succeeded` or `failed` after it. `broadcast` emits `started` only once the
journal hook has returned, so an audit subscriber cannot confuse a refused
broadcast with a submitted one.

### Mandatory redaction

`emit` redacts before any hook runs. The hook receives a deep-frozen clone.
The payment's own objects are left unchanged.

The filter has two layers.

1. Known needles, generalizing `sanitizeText` (`src/cli/doctor.ts:119-125`).
   The caller passes secrets it holds (wallet, RPC URL, bearer). Every string
   in the tree is split on those needles. Needles shorter than 8 characters
   are ignored so an asset code cannot blank unrelated text. Doctor does not
   have that floor because it only scrubs a message the caller already
   scoped; the audit walk visits every attribute.
2. Patterns, for material the caller did not pass in:
   - A whole-value 64-hex string, with or without an `0x` prefix, except on a
     digest key (`hash` or a key that ends in `Hash`, such as `txHash`).
   - `0x` plus 64 hex characters anywhere in a string. That is the EVM key
     shape (`src/rails/x402.ts:600-601`).
   - 128 hex characters anywhere in a string. That is the hex encoding of the
     64-byte Demos identity (`src/substrate/DemosAdapter.ts:1567-1568`).
   - A labeled 64-hex run (`private key`, `secret`, `seed`, `mnemonic`).
   - A 12, 15, 18, 21, or 24 word lowercase mnemonic.
   - `Bearer <token>` anywhere in a string.
   - `http`, `https`, `ws`, and `wss` URLs: userinfo is removed, the fragment
     is replaced, sensitive query values are replaced, and a path segment that
     is itself key material is replaced. Ordinary path segments and ordinary
     query pairs stay, so `chain=demos` and `/v2` remain visible.

Sensitive object keys are replaced wholesale, without reading the value:
`secret`, `walletSecret`, `privateKey`, `evmPrivateKey`, `mnemonic`, `seed`,
`password`, `authorization`, `bearer`, `apiKey`, `accessToken`, `token`, `rpc`,
`rpcUrl`. Accessor properties are replaced with `[redacted]` and the getter is
not called. That matches the adapter's refusal of accessor-backed secrets
(`test/substrate/demos-adapter.test.ts:49`). Non-enumerable properties are not
copied.

Digest allowlist is the deliberate exception. pay-dem's transaction hash is
64 hex characters (`src/rails/payDem.ts:1691-1696`). `txHash: <64 hex>` stays.
The same 64 hex characters as a whole value under `material`, or with an `0x`
prefix in a note, are redacted. An unprefixed 64-hex substring inside a longer
note is kept so a hash quoted next to a sentence can still be correlated.
Known needles still apply inside digest fields.

Invalid strings that claim to be URLs become `[redacted-invalid-rpc-url]`, the
same fail-closed token `redactRpcUrl` uses (`src/cli/doctor.ts:114-116`).

### Non-blocking hook isolation

```ts
interface AuditPipeline {
  emit(event: AuditEvent): void;
  failures(): readonly AuditHookFailure[];
}
```

`emit` returns `void`. It does not await hooks.

For each hook, in registration order:

- A synchronous throw is caught and recorded.
- A returned promise is detached. Its rejection is caught and recorded.
- A hook that never settles does not hold the payment.
- Later hooks still receive the same frozen projection.

A failure record is `{ phase, disposition, reason }` where `reason` is
`threw`, `rejected`, or `redaction-failed`. The thrown message is not stored.
A hook that puts a key in its own error must not get a second channel back
into telemetry.

An invalid `phase` or `disposition` is not forwarded to hooks and is recorded
as phase `unknown`. Prometheus labels stay on a fixed set.

Redaction that throws, including a proxy that traps `getOwnPropertyDescriptors`,
skips the hooks for that event and records `redaction-failed`. The payment
call continues.

`journalPreparedTransfer` is not an `AuditHook`. Its rejection must still
prevent broadcast (`src/rails/payDem.ts:1809-1813`). Callers keep passing that
function to the rail. They do not register it here.

### OpenTelemetry and Prometheus

The pipeline does not take a dependency on an SDK. It projects each redacted
event into names a process can export.

Span name: `dacs.lifecycle.<phase>` on tracer `dacs.sdk`.

Span attributes, and no others:

| Attribute | Source |
| --- | --- |
| `dacs.phase` | `event.phase` |
| `dacs.disposition` | `event.disposition` |
| `dacs.job_id` | redacted `event.jobId` |
| `dacs.fault_category` | `event.faultCategory`, or `none` |

The attribute bag is for hooks. It is not copied onto the span. Job ids are
26-character Crockford ULIDs (`src/negotiate/jobId.ts:5-11`), so `dacs.job_id`
is safe after the string filter. Span status follows the payment disposition:
`succeeded` is OK, `failed` is ERROR with the fault category as the
description. A hook failure does not change that status.

| Metric | Type | Labels |
| --- | --- | --- |
| `dacs_lifecycle_events_total` | counter | `phase`, `disposition` |
| `dacs_lifecycle_phase_duration_seconds` | histogram | `phase` |
| `dacs_audit_hook_failures_total` | counter | `phase`, `reason` |

Duration is the gap between `started` and the terminal disposition for one
phase, in seconds, floored at zero. Labels do not include `job_id`, URL, rail,
or any attribute. An exporter that wants an exemplar may attach the redacted
job id there, not as a label.

No exporter means the projection is discarded. Payment behavior is the same.

## Spike

`test/rfcs/rfc-004-observability-hooks.spike.test.ts` is self-contained. It
does not import the SDK. It builds the redactor, the pipeline, and the
telemetry projection, then drives a stand-in payment that emits all six
phases.

The stand-in proves three things:

- Nested objects lose a whole-value hex-64 key, a 128-hex expanded key, a
  lowercase mnemonic, a bearer token, a known wallet needle, RPC userinfo, a
  query token, a fragment, and a hex path segment. `txHash`, a quoted
  unprefixed digest, `chain=demos`, and `/v2` remain. The caller's object is
  not mutated. An accessor-backed secret is not read.
- A hook that throws, a hook that rejects, and a hook that never settles leave
  the payment result `{ paid: true }`. The recording hook still sees every
  redacted event. A hook that writes a frozen attribute is recorded as
  `threw` and does not change the next hook's view.
- Telemetry names and labels match the table above and contain none of the
  fixture material.

Fixtures are synthetic (`test-redaction-fixture-...`, repeated `z` words,
repeated hex digits). They are not wallet material.

## Rejected alternatives

A single global `console` patch. The executable binds process stdout and
stderr at `src/bin/dacs.ts:186-187` and writes the finished doctor report at
`src/bin/dacs.ts:171`. Patching the console would miss in-process hooks and
would still depend on every call site remembering to redact.

Reusing `onProgress` for payments. The callback is anchor-shaped
(`src/substrate/SubstrateAdapter.ts:166`) and the empty `catch` drops the
failure (`src/substrate/DemosAdapter.ts:573-575`). Payments need a phase,
a disposition, and a failure counter.

Awaiting hooks with a timeout. A timeout still puts hook latency on the
payment path, and a timeout error is easy to confuse with a rail error.
Detached dispatch keeps `emit` off that path. A subscriber that needs a
durable queue builds it inside the hook.

Redacting every 64-hex run in free text. That would hide the hash pay-dem
journals before broadcast (`src/rails/payDem.ts:1786-1813`). Whole-value and
`0x`-prefixed keys are the patterns that match live key material without
taking the unlabeled hash with them.

## Residual risk

An unprefixed 64-hex private key pasted into a sentence, with no sensitive
label and no known needle, passes the pattern layer. Callers that hold the
secret still pass it as a needle. The follow-on that wires `emit` into
`connect`, `broadcast`, and the x402 rail should pass the configured secret
and RPC URL as needles at those boundaries.

A digest field that actually contains a key is preserved when the value is
exactly 64 hex characters and the caller did not supply a needle. Call sites
must keep keys off `txHash` and other `*Hash` fields. The spike locks that
exception so a later change cannot "fix" it by deleting transaction hashes
from the audit stream.

Hook code runs in-process. Isolation covers exceptions and rejections. It
does not cover a hook that blocks the event loop with a tight synchronous
loop. Hooks do I/O asynchronously or not at all.

## Follow-on, out of scope here

- A production `createAuditPipeline` export and call-site emits at the six
  phases, without attaching `journalPreparedTransfer`.
- An optional OpenTelemetry exporter behind the projection in this RFC.
- Doctor output left as it is. `redactRpcUrl` may keep blanking the whole
  path (`src/cli/doctor.ts:110-112`); the audit filter is stricter about
  which URL parts are secret and is not required to match doctor text.
