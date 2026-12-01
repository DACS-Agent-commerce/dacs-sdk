# RFC 005: Signer-isolation boundary and remote signer adapter contract

Status: draft. Spike only. This document does not change a signed wire format, a node verification rule, or any production signer.

The active-domain signature binding in this contract is the UTF-8 preimage

```text
demos-tx:v1:<chain id>:<hash>
```

`<chain id>` is one colon-free chain identity. `<hash>` is the lowercase hex SHA-256 of the exact transaction body. An isolated signer may sign that preimage and nothing else.

That string is not emitted by the tree today. The call sites below sign or verify the bare transaction hash. This RFC is the boundary those paths have to cross before a key moves behind an HSM, a KMS, or an MPC share set.

## Why

Three facts in the current wallet path compound.

The signature is not domain-separated. Agreement-create admission verifies Ed25519 over the hash text itself (`packages/dacs-client/src/dacs/commit-on-signature.mjs:23-24`, `packages/dacs-seller/src/dacs/commit-on-signature.mjs:30-31`). The embedded wallet does the same with `TextEncoder.encode(signed.hash)` (`packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs:730`). SR-2 wallet adoption stores that hash as the authorization message (`packages/dacs-client/src/dacs/demos-sr2-adapter.mjs:535`, `packages/dacs-client/src/dacs/demos-sr2-adapter.mjs:542`). The seller readback verifies `message: txHash` (`packages/dacs-seller/src/dacs/demos-sr2-adapter.mjs:304`). The deployment pin says this plainly: the node has no `signatureDomain` fork, and the journal verifies Ed25519 over the raw transaction hash (`packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs:3-5`).

The signature is not chain-pinned. A native send's signed bytes carry no chain identity, so the signature is not network-bound (`packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs:43-45`). The unsigned native payload is specified the same way: network binding is enforced around the payload, never inside the signature (`packages/dacs-client/src/dacs/wallet-transactions.mjs:45-49`). Chain identity is a separate adapter fact. `DemosAdapter.resolveChainIdentity` pins a genesis hash (`src/substrate/DemosAdapter.ts:789-836`), the write journal key is that hash plus the wallet (`src/substrate/demosWriteJournal.ts:18-23`, `src/substrate/demosWriteJournal.ts:113-114`), and a lease from another chain is refused (`src/substrate/DemosAdapter.ts:2359-2360`). Evidence whose `chainIdentity` differs returns false (`src/substrate/DemosAdapter.ts:1177`). None of those checks are inside the signed bytes of a native transfer.

The process that signs can read the seed. `SubstrateAdapter.sign` is raw bytes in, signature out (`src/substrate/SubstrateAdapter.ts:228-229`). `DemosAdapter.sign` loads `crypto.getIdentity("ed25519").privateKey`, copies the 32-byte seed, and signs locally (`src/substrate/DemosAdapter.ts:1556-1590`). The same pattern exists on EVM rails: `privateKeyToAccount(evmPrivateKey)` (`src/rails/x402.ts:722-726`, `src/rails/evmErc20.ts:197-206`). Artifact signing accepts a seed or a `KeyObject` (`src/crypto/signing.ts:131-145`) even though the artifact preimage itself is domain-separated (`src/crypto/signing.ts:109-117`).

Spend limits do not sit on that key. `WalletSpendPolicyV1` binds one wallet, one `chainId`, and per-asset ceilings (`src/rails/walletSpendAuthority.ts:27-39`). The operator document is explicit that a raw rail constructor does not grant that authority (`docs/wallet-spend-authority.md:12-13`). A caller who can pass arbitrary bytes to `sign` never consults the ceiling, the nonce lane, or the chain pin.

`WireSigner` already refuses to expose a key and accepts only bytes (`src/wire/validate.ts:222-226`). That is the right shape for a wire role and the wrong shape for a transaction key: the caller chooses the bytes. The seller integrity role shows the stricter pattern this RFC copies. Its `sign` refuses any buffer that does not start with the journal domain (`packages/dacs-seller/src/seller-key.mjs:268-274`), and the domain constant is `dacs-chatgpt-plugin:offline-seller-state:v1:` (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:17-18`).

## IsolatedSigner

Callers see one frozen object.

```ts
interface IsolatedTxRequest {
  chainId: string;   // colon-free; must equal the signer's pin
  nonce: number;     // the one nonce this lane will sign next
  asset: string;
  amount: bigint;    // base units, greater than zero
  payee: string;     // 0x + 64 lowercase hex
  body: Uint8Array;  // exact canonical body, hashed below
}

interface IsolatedSigner {
  readonly chainId: string;
  readonly publicKey: Uint8Array; // 32-byte Ed25519
  signTransaction(request: IsolatedTxRequest): Promise<Uint8Array>;
}
```

The object has no `sign`, no `signHash`, no `exportPrivateKey`, and no seed or `KeyObject` property. Adapters close over key material. They do not return it.

`signTransaction` is single-flight. A second call that arrives while the first is inside the backend fails with `signer_busy` and does not advance the nonce.

Refusal codes used by the spike:

| Code | When |
| --- | --- |
| `request_invalid` | The request is the wrong shape, including a bare hash passed in place of a request. |
| `chain_id_invalid` | The chain id is empty or contains a colon or other framing character. |
| `chain_pin` | The request names a different well-formed chain id than the signer. |
| `body_binding` | `body` is not the canonical encoding of the request fields. |
| `spend_limit` | The bound amount is zero, negative, or above the per-tx ceiling. |
| `asset_unpinned` | The bound asset is not the policy asset. |
| `nonce_replay` | The nonce is already behind the lane. |
| `nonce_binding` | The nonce skips ahead of the lane. |
| `bare_hash_refused` | The backend was given the hash text or a raw 32-byte digest. |
| `domain_prefix_refused` | The backend was given any other bytes. |
| `mpc_share_refused` | A share did not sign this preimage. |
| `signer_busy` | A signature is already in progress. |

## Preimage

The body is the UTF-8 JSON object with keys in this order and no extra fields:

```text
{"amount":"<base units>","asset":"<ASSET>","chainId":"<chain id>","nonce":<nonce>,"payee":"<0x + 64 hex>"}
```

`amount` is a decimal string. `nonce` is a JSON number. The signer rebuilds that encoding from the request fields and requires the supplied `body` to be byte-identical. It then sets

```text
hash    = lowercase hex SHA-256(body)
preimage = UTF-8("demos-tx:v1:" + chainId + ":" + hash)
```

The chain id matcher is `^[0-9a-z][0-9a-z._-]{0,127}$`. Colons are excluded so the three preimage fields have one parse. A Demos chain id is the genesis hash `resolveChainIdentity` already lowercases (`src/substrate/DemosAdapter.ts:789-807`). An EVM adapter uses the decimal chain id (`1`, `8453`), not `eip155:1`.

The hash commits to amount, asset, chain id, nonce, and payee. The prefix commits that hash to one chain. A signature over the preimage does not verify as a signature over the bare hash, over `dacs-listing:v1:<hash>`, or over `demos-tx:v1:<other chain>:<hash>`.

This is stricter than the post-sign nonce check in `DemosAdapter`, which compares the nonce only after `storagePrograms.sign` has returned (`src/substrate/DemosAdapter.ts:2775-2780`). The isolated lane refuses the wrong nonce before any backend is called.

## Policy gate

The gate runs in the signer, in this order, and the backend is not called when a step fails.

1. Request shape.
2. Chain pin. The signer's chain id is fixed at construction.
3. Body binding, so a caller cannot declare a small `amount` and hand in a body that hashes a larger one.
4. Per-tx ceiling on the bound amount, for the one pinned asset. This is the key-local analogue of `maximumPerOrderDebit` (`src/rails/walletSpendAuthority.ts:14-16`). It is not the rolling journal, the reserve, or the operator-approval threshold. Funded automation still has to hold a `WalletSpendReservationV1` (`src/rails/walletSpendAuthority.ts:52-64`). The key gate is what a raw `sign(bytes)` call skips.
5. Nonce lane. The first accepted nonce is the policy's `nextNonce`. The lane then accepts only `nextNonce + 1`, and so on. A repeated nonce is `nonce_replay`. A skip is `nonce_binding`. The nonce advances only after the backend returns a signature.

Every backend repeats the preimage check. A shell bug that forwarded a bare hash still fails closed inside the adapter.

## Adapters

Each adapter is a `signDomainPreimage(preimage)` backend behind the same shell. `kind` is `embedded`, `hsm`, `kms`, or `mpc`.

Embedded. The Ed25519 `KeyObject` lives in the backend closure. This replaces the `DemosAdapter.sign` path that copies `identity.privateKey` into the caller (`src/substrate/DemosAdapter.ts:1563-1587`). The seed-wiping `finally` in that function is necessary only because the seed was exported. An embedded adapter does not export it. The demosdk generic signer decodes its input as UTF-8 (`src/substrate/DemosAdapter.ts:1573-1577`). The preimage is ASCII, so that decoder would not corrupt it, and the adapter still must not hand the seed to that signer.

HSM. The caller holds a handle `{ kind: "hsm", keyId, sign }`. `sign` runs the preimage check, then the device operation. The handle has no private-key attribute and no export. A PKCS#11 mapping of this contract does not call `C_GetAttributeValue` for the private key and does not expose `C_Sign` on an arbitrary digest.

KMS. The client is `{ keyId, sign(message) }`. `message` is the domain preimage. A 32-byte digest and the 64-character hash text are `bare_hash_refused` in the client, not only in the shell. A vendor API that offers raw-digest signing is the bare-hash oracle this RFC closes. The wrapper does not call that mode.

MPC. Two shares each check the preimage and return an Ed25519 signature over it. The release signature is produced only after both partials verify on that exact preimage. If either share throws, the release key is not used. The spike's partials are an approval gate, not a production threshold-signature scheme. A real deployment replaces the partials with the threshold protocol and keeps the same rule: every share binds `demos-tx:v1:<chain id>:<hash>` for the pinned chain, and the combiner releases only when every share accepted that preimage.

## Threat model

| Threat | What the tree does now | What the contract requires |
| --- | --- | --- |
| Seed export | `getIdentity("ed25519").privateKey` is copied and signed with (`src/substrate/DemosAdapter.ts:1563-1587`). EVM rails take a hex private key (`src/rails/x402.ts:722-726`). | The caller-facing object has no key property and no export method. |
| Bare-hash oracle | Verifiers pass the hash text as the Ed25519 message (`packages/dacs-client/src/dacs/commit-on-signature.mjs:24`, `packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs:730`). | The backend refuses a 64-hex message and a raw 32-byte digest. There is no `signHash`. |
| Cross-protocol use of the same key | `SubstrateAdapter.sign` and `WireSigner.sign` accept caller-chosen bytes (`src/substrate/SubstrateAdapter.ts:228-229`, `src/wire/validate.ts:222-226`). | A transaction backend accepts one prefix. An artifact signature under `dacs-listing:v1:` is not a transaction signature. |
| Cross-chain replay | Native signed bytes omit chain identity (`packages/dacs-client/src/dacs/wallet-transactions.mjs:45-49`). The chain pin is on the adapter (`src/substrate/DemosAdapter.ts:2359-2360`). | The preimage contains the pinned chain id. Another chain id fails `chain_pin` before the key is used, and a signature does not verify under the other chain's preimage. |
| Spend-limit bypass | The ceiling lives in `WalletSpendPolicyV1`, which a raw sign does not consult (`docs/wallet-spend-authority.md:12-13`). | The amount inside the hashed body is compared to the per-tx ceiling. A body that disagrees with the declared amount fails `body_binding`. |
| Nonce replay | Account nonces are serialized in the journal, and the anchor path checks the signed nonce after the SDK has signed (`src/substrate/DemosAdapter.ts:2775-2780`). | The lane accepts only the next nonce, and only advances it after a signature returns. |
| Remote digest signing | A KMS or HSM asked to sign `hash` or SHA-256(hash) reproduces today's oracle and can be pointed at another chain. | The remote operation's message is the domain preimage. Raw-digest mode is a contract violation. |
| MPC equivocation | A share that signs a different hash than the one shown to the operator produces a signature the operator did not approve. | Each share checks the preimage. The release signature waits for every partial to verify. |
| UTF-8 corruption | demosdk's generic signer UTF-8-decodes its input (`src/substrate/DemosAdapter.ts:1573-1577`). | The isolated path signs the preimage bytes with Ed25519 directly and does not take the seed out to feed that signer. |

A compromised policy shell can still build a legal preimage for a payment the operator did not want. The KMS cannot see the debit. The spend ceiling stops a confused caller of `signTransaction`. It does not stop a shell that has already decided to sign. Durable budget enforcement stays in the wallet-spend authority.

Out of scope for the key gate: rolling windows, counterparty totals, operator-approval thresholds, and crash-recoverable reservations. Those remain `createWalletSpendAuthorityV1` (`src/rails/walletSpendAuthority.ts:1083`).

## Deployment gate

Adopting the preimage is a verifier change. Today's nodes and journals accept a signature over the bare hash and will reject a signature over `demos-tx:v1:<chain id>:<hash>`. `deployment-qualification.mjs` already records that condition: a domain-separated signing upgrade needs a new journal verifier and a new deployment qualification before use (`packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs:3-5`).

Until that qualification exists, production code keeps signing the bare hash. This RFC does not flip that switch.

## Spike

`test/rfcs/rfc-005-signer-isolation.spike.test.ts` is the executable copy of this contract. It does not import the production signer. It builds an embedded key, an HSM handle, a KMS client, and a 2-of-2 MPC gate, and for each one it shows:

- a request for another chain id throws `chain_pin` and the backend is not called;
- an amount above the ceiling throws `spend_limit` and the backend is not called;
- an amount equal to the ceiling signs, and a body whose amount disagrees with the request throws `body_binding`;
- the bytes that reach the key are exactly `demos-tx:v1:<chain id>:<hash>`, and the signature verifies under that preimage only;
- a bare hash string and a raw 32-byte digest throw `bare_hash_refused` inside the backend;
- the caller-facing object has no private key and no `signHash`.

The MPC section additionally shows that a refusing share prevents the release signature.

## Non-goals

- No change to `DemosAdapter`, the embedded wallet, the SR-2 verifiers, or the EVM rails.
- No claim that the spike's MPC partials are a threshold signature.
- No claim that the per-tx ceiling replaces the wallet-spend journal.
- No new `signatureDomain` node fork and no migration of existing bare-hash signatures.
