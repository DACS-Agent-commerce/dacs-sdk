# Public safety options

Two public options are easy to miss because both default to off. This page
records the signature, the default, and the guarantee each one actually gives.
The same summary is in the repository root README.

## `AgentConfig.attestationAnchorReceiptTimeoutMs`

Declared on `AgentConfig` in `src/agent/Agent.ts`.

| | |
| --- | --- |
| Type | `number`, optional |
| Default | omitted |
| Accepted value | a positive integer no greater than `2147483647` (`2^31 - 1`) |
| Refused at construction | `0`, negatives, non-integers, values above `2147483647`, and any non-number |

Omitted means the SDK sets no deadline. `verifyBundle` and `getReputation`
then wait for `resolveAttestationAnchorReceipt` and for the following
`readAnchor` of the receipt's native address for as long as those calls take.
A host that omits the option must bound that callback and its adapter read
itself. A call that never settles stalls `verifyBundle` and the whole
`getReputation` batch that contains the bundle. A substrate fault on the
native read is still not a refusal: the batch rejects and returns no partial
reputation.

When the option is set, the deadline covers one PC-2 anchor: the callback and
the native-address read. Expiry aborts the callback's `AbortSignal`, ignores a
result that arrives later, and reports that ref `unresolved`. The internal
disposition is `indeterminate`, which verification maps to `unresolved`. The
bundle is not `ok`.

That timeout is a liveness bound, not a verdict about the receipt. It does not
prove the anchor is absent (`missing` is never reported for a PC-2 ref) and it
does not prove the receipt is forged (`invalid-binding` remains reserved for a
host `fail`). A later retry can still resolve the same ref.

## `X402RailConfig.requireSessionBinding`

Declared on `X402RailConfig` in `src/rails/x402.ts` and read by
`createX402Rail`.

| | |
| --- | --- |
| Type | `boolean`, optional |
| Default | off |
| Enabled only when | `config.requireSessionBinding === true` |

`false`, `undefined`, and every other value leave the option off. There is no
separate documented default constant; the comparison with `true` is the
default.

`X402Rail.settle` uses the flag before it signs an EIP-3009 authorization:

- Flag on, and `jobId` or `phaseIndex` missing: throw
  `pay-x402 requires the DACS jobId/phaseIndex authorization binding`. No
  authorization is created.
- Flag off, and either field missing: the rail signs with `ExactEvmScheme`,
  whose nonce is not the DACS session binding.
- Both `jobId` and `phaseIndex` present: the rail always replaces that scheme
  with the deterministic nonce from `dacsX402AuthorizationNonce`
  (`sha256` of `dacs-sb3:v1:<NFC jobId>:<phaseIndex>`), whether or not the
  flag is set.

The guarantee is therefore narrow and exact: `true` refuses to create a
random-nonce authorization that is not bound to one DACS job and phase. It
does not verify a payment that already exists, and it does not change the
nonce chosen when both binding fields were supplied.

`x402Settle` always passes `jobId` and a numeric `phaseIndex` into `settle`.
The phase index is the settlement request's value, then the paywall override,
then `0`. The flag's throw is for a direct `X402Rail.settle` call that omits
one of those fields. Registry dispatch for the x402 rail passes
`requireSessionBinding: true`. A caller of `createX402Rail` does not get that
protection unless it sets the option itself.
