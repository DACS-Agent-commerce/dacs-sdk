# Private Demos rig profile

Use a signed rig profile to identify a private Demos network with valueless coins.
**Rig output is not testnet evidence.**
It says nothing about the deployed TP-1 build, its operators, its stewards, mainnet, or the value of an asset.

## Current scope

The SDK generates, verifies, and binds a signed version 4 rig profile to an async scope through `@kynesyslabs/dacs/rig`.

The following core and client read paths use the active rig profile's pins instead of TP-1.
They look the profile up on every call. The node observer, the verified enrollment reader and the Directory client keep the network they were made for and refuse under any other.

- Core wire and validation: `selectedNodeEndpoint`, `bindTp1Profile` and `assertTp1Binding` (bindings are scoped to the profile that created them), `isPublicEndpoint` and `isListingPublicEndpoint` (exact `sellerOrigins` matching), `selectedDirectoryPolicy` in `@kynesyslabs/dacs/listing/read-only`, `observePayDemTransferCore` (status envelope and committed inclusion checks), `createPayDemSellerObserver` (it also reads only a listed RPC origin), and network-stamped storage reads and writes in the wire request journal and filesystem seller receipt store.
- Client read paths: `util/network-selection`, `util/node-read-envelope`, `wallet/chain-identity-read`, `wallet/node-observer`, `wallet/approved-record-pins`, `wallet/authority-reader`, `wallet/node-address-balance`, `dacs/network-binding`, `dacs/verification`, `dacs/chain`, `dacs/directory`, `dacs/seller-http`, `dacs/seller-https-connector`, `dacs/commit-on-signature`, `dacs/seller-session-lifecycle`, `host/enrollment-proof`, `host/buyer-enrollment`, `host/verified-enrollment-reader`, and `listing/read-only-verifier`.
- Client wallet and stores: `wallet/devnet-native-transport`, `wallet/node-wallet-session`, `wallet/node-signing-inputs`, `wallet/effect-boundary`, `wallet/paid-approval`, `wallet/payload-helpers`, `wallet/durable-journal`, `wallet/signer-reservation`, `wallet/node-payment-evidence-adapter`, `public/portal/embedded-wallet/sdk-provider`, `util/sqlite-purchase-admission`, `dacs/transaction-signature-domain`, `dacs/demos-sr2-adapter`, and `devnet-demo/operator-approval`.

The wallet parts keep the network they were made for and refuse under any other:

- Directly before each signature and each send they check the profile again, and that the node still reports its chain and signature domain. A signature covers `demos-tx:v1:<signatureChainId>:<hash>`.
- `withRigProfile` waits until every write or send that was started inside it has ended, also when the caller did not await it. The scope closes when `run` settles: a write or send started after that is refused, and one that is still under way is refused at its next step. If the stage of a send was saved by then, its wallet stays held although nothing was sent. Await every send inside `run`.
- Saved records carry the network's stamp. A record of another network is refused, and so is a record without a stamp.
- A purchase database is stamped with `stampSqlitePurchaseDatabase` before its first purchase, in a table of its own.
- Under `withRigRecovery` journals open read-only, and nothing is signed, sent or saved.
- A node's confirmation may carry an `attrs` field. It is checked and left out of the comparison with the signed bytes, only under a profile.

Core `rails/payDem` does not use the rig scope and continues to follow the approved TP-1 pins.

Nothing enables rig mode by default.
There is no environment switch, default profile path, hostname rule, or node reply that turns it on.
Setting `DACS_RIG_OPERATOR_PUBLIC_KEY` by itself selects nothing.
Calling `parseRigProfile` or `loadRigProfile` verifies a profile without activating a scope.

## Private origins and chain identity

A version 4 profile declares four separate origin lists: `rpcOrigins`, `sellerOrigins`, `directoryOrigins`, and `policyOrigins`.
Each list holds 1 to 16 distinct bare origins in canonical URL spelling, with no trailing slash, credentials, path, query, or fragment.
Only `http:` and `https:` origins for literal loopback (`127.0.0.0/8` or `[::1]`) and RFC 1918 IPv4 addresses (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) are accepted.
DNS names, public IP addresses, and non-canonical IP spellings are refused.

The profile chain identity is verified by `assertPrivateChain`.
Known public testnet genesis hashes, the public testnet signature chain id (`1`), refused fixture chain identities, malformed hashes, and chain labels naming `main`, `mainnet`, or `production` are refused.
When `chain.chainId` is a number or numeric text, it must match `signatureChainId` in canonical decimal form.
Give a private network its own chain id, different from every network you use.
If a node reports id 1, the profile is refused (`rig_chain_refused` or `public_signature_chain_id`): 1 is the public testnet's signature chain id, so a transaction signed for that private network could also be valid on the public one. Give the private network another id before you create its profile.
Never use the same wallet key on two networks.

The refusal list holds only the public genesis values and the signature chain id this release knows.
It cannot recognize a public network that starts later: until that network's values are added, only the private and loopback origin rule stands against using it.

## Generating a signed profile

Start the private nodes from the intended node build and wait for two confirmed blocks.
Obtain the deployed node artifact and the node's enrollment attestation public key file (raw 32-byte Ed25519 public key in canonical unpadded base64url).
Keep the enrollment signing key on the node.
Verify the genesis, build, and node operator independently before trusting a generated file, because the generator queries one HTTP endpoint and cannot authenticate the peer or prove which binary it runs.

From the repository root, choose an absolute private directory outside Git (`RIG`) and run:

```bash
umask 077
mkdir -p "$RIG"
npm run build

RPC="http://127.0.0.1:$RPC_PORT"
SELLER_ORIGIN="http://127.0.0.1:8787"
DIRECTORY_ORIGIN="http://127.0.0.1:8788"
POLICY_ORIGIN="http://127.0.0.1:8789"
PROFILE="$RIG/network.json"

node scripts/rig/make-profile.mjs \
  --rpc "$RPC" \
  --seller-origin "$SELLER_ORIGIN" \
  --directory-origin "$DIRECTORY_ORIGIN" \
  --policy-origin "$POLICY_ORIGIN" \
  --keys "$RIG/signers" \
  --artifact "$NODE_ARTIFACT" \
  --enrollment "$STAMP_PUBLIC_FILE" \
  --out "$PROFILE"
```

Repeat `--seller-origin`, `--directory-origin`, or `--policy-origin` to allow more than one origin for that role.

The generator creates or reloads three distinct Ed25519 private keys (`operator.pem`, `deployment.pem`, `steward.pem`) inside `--keys`.
The key directory must be a real, non-symlink, owner-only `0700` directory.
Each private key file must be a regular, single-link, owner-only `0600` file of at most 4096 bytes.
The fourth key (`enrollmentAttestationKey`) must differ from all three local keys; reusing any key is refused with `key_reuse`.
The profile file and `operator.pub` are created with mode `0600`, and existing profile files are never overwritten.
The generator writes only a warning containing the canonical SHA-256 digest to stderr and prints no private key material.

## Generating a local seller enrollment file

With `DACS_RIG_OPERATOR_PUBLIC_KEY` set to the out-of-band operator public key (from `operator.pub`), generate a canonical `0600` seller enrollment file bound to the profile digest:

```bash
export DACS_RIG_OPERATOR_PUBLIC_KEY="$(cat "$RIG/signers/operator.pub")"
node scripts/rig/make-enrollment.mjs \
  --network-profile "$PROFILE" \
  --seller-claim "did:demos:agent:<64 lowercase hex>" \
  --out "$RIG/enrollment.json"
```

Existing output files are refused (`EEXIST`).

## Verification, async scope, and evidence stamps

Import the explicit selector from `@kynesyslabs/dacs/rig`:

- `parseRigProfile(bytes, now, operator)` verifies canonical JSON bytes (at most 64 KiB, strict UTF-8, no BOM, JCS-canonical), v4 structure, operator signature, chain rules, origins, deployer build attestation, freshness (not in the future and at most 30 days old), rail steward signature, and distinct keys. It returns a deeply frozen `RigProfile` without entering a scope.
- `loadRigProfile(path, pins?)` reads an absolute non-symlink regular file, verifies it against `DACS_RIG_OPERATOR_PUBLIC_KEY`, and optionally checks independent `RigProfilePins` (`hash` and a fresh `getNetworkInfo` signature domain and activation height).
- `withRigProfile(path, run, stderr?, pins?)` verifies the profile, writes a warning line with its SHA-256 digest to `stderr`, and runs `run` inside an isolated `AsyncLocalStorage` scope. Once `run` has settled, code outside has no scope; concurrent scopes do not see each other; async tasks started inside inherit their parent scope. When `run` settles, the scope closes for new writes (late unawaited saves are refused) and waits for any tracked in-flight store write to finish before resolving. An outer write scope waits for an inner write scope of the same profile, so the inner one must not await the outer one. An inner error that nobody awaits is reported as an unhandled rejection, not by the outer scope. Nesting a different profile throws `profile_mismatch`, and entering write mode inside recovery mode throws `read_only`.
- `withRigRecovery(path, run, stderr?, pins?)` enters a read-only scope that retains every check except the 30-day maximum age. Read-only inspection of the wire request journal and filesystem seller receipt store verifies network stamps without changing a record; it may remove the leftover temporary name of a writer that was stopped. Open the journal before you enter the scope, because opening it writes a probe file. A receipt store whose directory is missing is refused; write operations and `assertRigWrite()` throw `read_only`.
- Inside `run`, use the methods of the selection that `selectedRig()` returns, such as `assertWrite()`, `stampEvidence()` and `readEvidence()`. They refuse with `profile_mismatch` when a callback has lost the scope. The module-level `assertRigWrite()`, `stampEvidence()` and `readEvidence()` then behave as on the public testnet: they don't refuse the write and leave the record unstamped.
- `stampEvidence(record)`, `readEvidence(record)`, and `networkStamp()` separate local records by network. Outside a rig scope, records stay unstamped and any `networkProfile` field is refused. Inside a rig scope, records carry `{ kind: "rig", hash }` and records from TP-1 or a different profile hash are refused with `network_profile_mismatch`.

The ordinary wire entry point `@kynesyslabs/dacs/wire` exports only the read-only `selectedRig()` lookup and never exposes the scope writer.

All profile verification failures throw `RigProfileError` with `code === "rig_profile_invalid"` and a stable `reason`, without attaching filesystem, key, or parser error details.

## Seller package (@kynesyslabs/dacs-seller)

The seller CLI and package follow the active rig profile when a shop's `seller.json` includes `networkProfile: { "kind": "rig", "file": "<absolute normalized path>" }`.
When `networkProfile` is absent, the seller stays on the public TP-1 network and produces the same signed messages and saved record bytes.

- CLI scope selection: read-only commands (`status`, `backup`, `doctor`, and `approvals list`) run inside `withRigRecovery`, which allows inspecting shops whose profile has aged past 30 days and refuses writes; mutating commands (`init`, `listing publish`, `start`, `session-key`, and `approvals approve`, `decline`, and `abort`) run inside `withRigProfile`.
- Scope isolation: a shop configured with `networkProfile` is refused outside that profile's scope, and a shop without `networkProfile` is refused inside any rig scope.
- Endpoints, identity, and qualification: RPC URLs, seller public origins, directory origins, policy origins, deployment records, and enrollment trust pins follow the active profile instead of the TP-1 pins. `getNetworkInfo` accepts replies of up to 320 values, with or without a rig profile. Under a rig profile, node build, commit, dirty-state, or chain-id drift is refused before signing.
- Signing, sending, and runtime guards: transaction signing binds to the active profile's `signatureChainId` (refusing bare-hash signing, chain id `1`, inactive domain forks, and wrong activation heights), `getAddressNonce` accepts `extra: ""` in addition to `extra: null`, and signing, sending, journal, receipt, and operator-approval boundaries re-check the active network before each action.
- Network-stamped seller records: the kit data-format marker, listing publication stages, effect history, operation suspensions, operator approval ledger, issuance journal binding and ledger headers, transport store config, durable state envelopes, payment-evidence journal metadata (`network_profile`), party vet store metadata (`network_profile`), testnet admission log, and backup manifest and summary carry the active rig stamp and refuse records from the public network or a different profile without modifying them.

## Offline readiness for the first test purchase

After `npm run build`, pass one public JSON object on standard input.

```bash
node scripts/first-purchase/readiness.mjs < capture.json
```

The check compares independent `approved` values with a witnessed `observed` capture. It contacts no service and opens no wallet. It cannot verify the capture itself or authorize a purchase. Keep private keys, credentials and wallet files out of the input. See `example()` in `test/rig/readiness.test.mjs` for the full input shape.

- Exit 0 means every check answered `yes`. A separate decision is still required.
- Exit 1 means `no` for a contradiction or `not confirmed` for missing evidence. The `checks` and `gates` fields use `unknown` for missing evidence. A known contradiction takes precedence.
- Exit 2 means the command received arguments, malformed JSON, invalid UTF-8 or more than 256 KiB of input.

Use run `A` for the normal order and `B` for the failed payment. Run B requires a separate `approvedFault` witness. Record the bare private origin in both `rpc` fields and include the trailing slash in `observed.deployment.endpoint`. Provide clock offsets and uncertainties in milliseconds for the same instant. The capture must be at most one minute old and the clock spread at most two seconds.

Record installed archive versions and integrity strings for each consumer. For a consumer running from a checkout, use `approved.checkout` and record the clean commit in its observed row. The `install7` witness covers the actual installation and builds. A clean checkout alone cannot confirm the source of ignored build outputs. Record each witness decision explicitly, including the rig driver and readback checks. Leave unobserved values out.

The numbered fields in `observed.witness` keep their original names for saved captures. Each field records a separate check.

| Witness field | Check |
| --- | --- |
| `install7` | Installed SDK versions and builds match the approved installation. |
| `publicRead14` | The buying version correctly reads payment evidence from the intended node. |
| `page86` | The page wallet checks the payment deadlines before signing. |
| `storage131` | A refused storage write stays held until its outcome is proven. |
| `route231` | The route keeps the same node throughout the payment checks. |

### Budget

Record `networkFee`, `rpcFee` and `additionalFee` in `observed.networkParameters` as nonnegative whole DEM numbers. Use zero for an omitted additional fee only when a witnessed node response establishes that default. The checker supports zero additional fee. Use decimal OS strings for all other amounts. One DEM equals 1,000,000,000 OS.

- `observed.transactionFeeOs` is one full client quote, including 1 DEM of gas.
- The positive `approved.ceilingOs` may be at most 18 DEM. It must cover the price plus node fees and, separately, two full quotes plus the 3 DEM CREATE reserve. `observed.availableOs` must cover the price, both quotes and the reserve together.
- Copy both positive seller settings, `payFeeCeilingOs` and `anchorFeeCeilingOs`, into `observed.sellerReceiptFeeCeilings`. The seller reserves the price plus both amounts. This must cover the price plus one full quote and stay within the price plus twice the approved ceiling.

### Timing

Plan one invocation in `approved.stepLimitsMs`. Use positive milliseconds for `prepare`, `agreement` through signatures, the whole `commitment` wait, `approval` through handoff and `payment` through key use. The plan does not configure the driver.

- Leave room before the seller's inclusive new-order cutoff for preparation, the two-second clock margin and at least one millisecond for the first session begin. The cutoff is the deployment observation plus 30 days, less 26 hours and the listing deadline.
- From the start of preparation, allow at most five minutes through signatures, six to start the first CREATE, seven through payment handoff and twelve through payment key use.
- The first CREATE may occur on a recheck. Count the entire wait toward its start unless `beforeCreate` bounds that part of `commitment`. Count the whole wait once for handoff and key use. Plan at most 299,999 ms for the wait. The driver discards an answer at five minutes and may stop earlier after 12 rechecks.
- The last four steps must leave at least two minutes of `deadlineSecAfterCommit` at key use. The Agreement clock starts at the challenge after preparation. A recheck does not restart it.

## Purchase driver (scripts/testnet-buy/)

The modules in `scripts/testnet-buy/` follow the active profile of the scope they are called in. The command `scripts/testnet-buy.mjs` opens no such scope and always uses the public testnet. To run the same command on a private network, start it with `scripts/rig/testnet-buy.mjs`, described in the steps below.

With a profile, use a seller enrollment file from `make-enrollment.mjs`, a purchase policy whose `origin` is one of the profile's `policyOrigins`, and a `seller.json` whose `networkProfile` names a profile file with the same content.

- A seller whose `seller.json` names another profile or none is refused, and one that reports a public origin outside `sellerOrigins`. Without a profile a seller that names one is refused.
- The policy file, the purchase database, the wallet journal and the result record carry the profile's stamp. A state directory of another network is refused in both directions.
- The profile is checked again directly before each signature and each send. When it has ended or another one is active, the key is not used and nothing is sent.
- The fee ceilings, the spending limit and the approval of each exact request are the same as on the public testnet.

A signed transaction names a block of its network, its reference block. No request and no approval names one, under a profile as without: the Demos SDK reads the node's height while it signs. A keystore wallet then refuses to use its key when that block is too far behind the node, and the node's confirmation must carry the signed block. The seller's ordinary CREATEs (Listing, Vet, Commitment and Deliverable) skip that comparison at the key; the node refuses one whose block is too old, and nothing is sent.

### Steps for the operator

`scripts/rig/testnet-buy.mjs` takes the profile, its SHA-256 and then the ordinary arguments of `scripts/testnet-buy.mjs`. It runs `buy` and `readback` inside `withRigProfile`. Before the driver starts it checks that the selected profile has the named hash, that the file still holds that profile, that `--rpc` is one of its RPC origins and, for `buy`, that `seller.json` names a profile file with the same content. A refusal here exits with code 2 and creates, asks, signs and sends nothing. The driver checks the seller's profile again directly before it starts the seller. `talk` and `limits` run inside the same scope and take their addresses from the client config file: each must be listed in the profile for its own use, and `trustedNode` must name the profile's chain and its attestation key. Price talks stay switched off in this version.

Run every command from the repository root, in one terminal. Use a wallet that holds only coins of this private network.

1. Build the SDK, set the variables and create the profile as in [Generating a signed profile](#generating-a-signed-profile). Write down the SHA-256 that the generator prints and compare it with the approved value.
2. Set the operator key and the approved hash:

   ```bash
   export DACS_RIG_OPERATOR_PUBLIC_KEY="$(cat "$RIG/signers/operator.pub")"
   PROFILE_SHA256="<the approved 64 lowercase hex characters>"
   ```

3. Create the enrollment file as in [Generating a local seller enrollment file](#generating-a-local-seller-enrollment-file), with the seller's claim.
4. Write the purchase policy, owner-only, with a policy origin of the profile:

   ```bash
   (umask 077; printf '{"use":"live-testnet","origin":"%s","purpose":"approve purchase","challengeTtlMs":300000,"handoffTtlMs":900000}\n' \
     "$POLICY_ORIGIN" > "$RIG/policy.json")
   ```

5. In the seller's `seller.json`, set `"networkProfile": { "kind": "rig", "file": "<the value of $PROFILE>" }`. Then create the session key and set `delegatedSessions.encryptionKeyPath` to the path it prints:

   ```bash
   node packages/dacs-seller/bin/dacs-seller.mjs session-key --data-dir "$SELLER_DATA_DIR"
   ```

   The Listing must already be published on this network, the seller's listener must be a `proxy` listener on loopback, and its approval mode must not be `manual`. Stop a seller that is already running on this directory: `buy` starts its own.
6. Run the [offline readiness check](#offline-readiness-for-the-first-test-purchase) and obtain the separate decision to buy.
7. Start the purchase with a new state directory. `$RPC/` ends with a slash and the other origins do not:

   ```bash
   node scripts/rig/testnet-buy.mjs --network-profile "$PROFILE" --profile-sha256 "$PROFILE_SHA256" buy \
     --state-dir "$RIG/buyer-1" --seller-data-dir "$SELLER_DATA_DIR" \
     --rpc "$RPC/" --transport-authority "$TRANSPORT_AUTHORITY" \
     --keystore "$KEYSTORE" --buyer-address "$BUYER_ADDRESS" \
     --directory-origin "$DIRECTORY_ORIGIN" \
     --listing-id "$LISTING_ID" --listing-version "$LISTING_VERSION" --seller-claim "$SELLER_CLAIM" \
     --seller-enrollment-file "$RIG/enrollment.json" --fee-ceiling-os "$FEE_CEILING_OS" \
     --purchase-policy "$RIG/policy.json" --result "$RIG/result-1.json"
   ```

   Compare the hash in the warning line with the approved one, enter the passphrase, and read each approval before you answer it. Exit 0 means delivered. Exit 1 means the run stopped: read `stop` in the result file. Exit 2 means it did not start.
8. To read a purchase back without paying, within its 14-minute token window:

   ```bash
   node scripts/rig/testnet-buy.mjs --network-profile "$PROFILE" --profile-sha256 "$PROFILE_SHA256" readback \
     --state-dir "$RIG/buyer-1" --rpc "$RPC/" --transport-authority "$TRANSPORT_AUTHORITY" \
     --keystore "$KEYSTORE" --buyer-address "$BUYER_ADDRESS" \
     --seller-enrollment-file "$RIG/enrollment.json" --purchase-policy "$RIG/policy.json" --result "$RIG/readback-1.json"
   ```

   This command exits with code 1 also when it could read everything. The answer is in `readback` in the result file.

9. After a stop, repeat the command of step 7 with the same profile, hash and `--state-dir` and a new `--result`. It continues the saved purchase. Do not use a new state directory while the outcome of a payment is unknown.

Both commands need a profile whose deployment was observed at most 30 days ago.

## Running the rig tests

After building the SDK, run:

```bash
npm run rig:test
```
