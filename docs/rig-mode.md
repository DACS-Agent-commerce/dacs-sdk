# Private Demos rig

Use this profile for repeatable purchases with valueless coins on the private four-node rig network. **Rig output is not testnet evidence.** It says nothing about the deployed TP-1 build, its operators, its stewards, mainnet, or the value of an asset.

With no selector, the seller and buy driver use the SDK's approved TP-1 pins. There is no environment switch. Each selected process writes a warning with the canonical file's SHA-256 to stderr. The buy driver captures its child seller's stderr in the run directory.

## All services on one machine

Run the four private nodes, a dedicated Directory, the seller and the buyer on the same machine. The example uses these origins. Substitute the actual listener ports consistently.

| Role | Example origin | Use |
| --- | --- | --- |
| RPC | `http://127.0.0.1:53550` | One of the four nodes |
| Seller | `http://127.0.0.1:8787` | Loopback proxy listener reached directly by the buyer |
| Directory | `http://127.0.0.1:8788` | Registration, catalog and Listing detail reads |
| Buyer policy | `http://127.0.0.1:8789` | Approval origin bound into the purchase challenge |

Provide a Directory configured for this rig's chain and private Listing endpoints. Keep rig Listings out of any TP-1 Directory. The SDK does not start a Directory. The buyer starts the seller, so leave the seller port free until the buy. The buyer's policy origin is an approval identifier and the terminal driver needs no separate web server there.

## Before the first run

Use an isolated checkout on the rig machine with Node 22.22.2 or newer in the 22 line, or Node 24.15 or newer in the 24 line. Use dedicated seller and buyer identities, a new seller directory and a separate keystore funded only on the rig. Never reuse TP-1 state, secrets or evidence. Keep the entire run directory outside Git.

Start the private nodes from the intended node build. Wait for two confirmed blocks. Obtain the actual deployed artifact and the node's enrollment attestation **public** key file from the operator. The file contains the raw 32-byte public key encoded as unpadded base64url. The signing key stays on the node. Confirm the genesis, build and node operator independently before trusting the file. The generator observes one node and cannot authenticate an HTTP peer or prove the binary it runs.

From the SDK root, set `RIG` to an absolute, private location. Set `RPC_PORT` to the rig node's RPC port, `NODE_ARTIFACT` to the deployed artifact path and `STAMP_PUBLIC_FILE` to the attestation public file. Run the following in Bash.

```bash
umask 077
mkdir -p "$RIG"
npm ci
npm run build
npm run host:build

RPC="http://127.0.0.1:$RPC_PORT"
SELLER_ORIGIN="http://127.0.0.1:8787"
DIRECTORY_ORIGIN="http://127.0.0.1:8788"
POLICY_ORIGIN="http://127.0.0.1:8789"
PROFILE="$RIG/network.json"
node scripts/rig/make-profile.mjs --rpc "$RPC" --keys "$RIG/signers" \
  --seller-origin "$SELLER_ORIGIN" --directory-origin "$DIRECTORY_ORIGIN" \
  --policy-origin "$POLICY_ORIGIN" \
  --artifact "$NODE_ARTIFACT" --enrollment "$STAMP_PUBLIC_FILE" --out "$PROFILE"
sha256sum "$PROFILE"
```

Each origin must be bare, with the exact canonical spelling and no trailing slash. HTTP and HTTPS are supported for literal loopback (`127.0.0.0/8` or `[::1]`) and RFC 1918 IPv4 (`10/8`, `172.16/12`, `192.168/16`). DNS names, credentials, paths, queries, fragments, redirects and public addresses are refused. Use HTTP only inside this controlled network. HTTPS still requires a trusted certificate for the IP. Never map a local origin to a public chain.

Version 3 requires separate `rpcOrigins`, `sellerOrigins`, `directoryOrigins` and `policyOrigins` arrays. Each holds 1 to 16 distinct origins. Repeat the seller, Directory or policy flag to allow more than one for that role. The generator pins the single observed RPC. Permission for one role grants nothing to another. Scheme, address and port must match exactly. Version 3 rejects unsigned v1 and v2 profiles. Finish outstanding earlier runs using the original checkout and file before starting fresh state.

The generator creates or reloads distinct Ed25519 keys for the operator, deployment and rail steward in a real, owner-only 0700 directory. Private key files must be regular, single-link, owner-only 0600 files. Keep this directory on the trusted signing host. The generated 0600 profile contains the signed deployment and non-production native DEM rail. The operator signature covers the entire canonical document except the top-level `signature` field, including `kind`, `version`, all four origin lists, the enrollment key, every network pin and the signed records. The input is UTF-8 `dacs-rig-profile:v3`, one LF, then the JCS bytes of those fields. Preserve the exact signed file without adding a newline. Its SHA-256 identifies the selection and must match across participants.

**Pin the operator independently.** Verify the signing host's `operator.pub` through a trusted channel. Distribute only that public file and the signed profile to consumers. Install the approved public file in an operator-controlled location separate from the profile. Never obtain a replacement pin from a peer, the profile or its directory. For each seller, buyer and enrollment process, set the following variable from that trusted copy. It contains the raw 32-byte Ed25519 public key in unpadded base64url.

```bash
export DACS_RIG_OPERATOR_PUBLIC_KEY="$(<"$APPROVED_OPERATOR_PUBLIC_FILE")"
```

The variable alone selects nothing. Every explicit selection verifies the operator signature before entering rig mode. A missing or incorrect pin refuses selection. Keep the approved public file with archival state and preserve the original pin across recovery.

The document pins the exact `getChainIdentity` triple, block two, the numeric signature-domain chain ID, allowed origins, deployment and deployer, rail and steward, and enrollment key. The identity ID retains its JSON type. It may be a non-negative safe integer, a private chain name or null. A numeric ID must match `getNetworkInfo` exactly. Numeric text must have the same canonical decimal spelling and remains distinct from a number on subsequent reads. The deployment pins the canonical RPC root, reported version, commit, dirty flag, artifact digest and native operations. The seller checks its exact deployment endpoint. Live reads compare the reported build fields and any reported artifact digest. Deployment evidence expires after 30 days.

The SDK rejects the approved TP-1 genesis, fixture and release-refused identities, and mainnet or production chain names. The snapshot specifies **no mainnet genesis hashes**. Add confirmed hashes to the shared refusal list in `src/wire/rig-deny.ts` before using a new release. A private IP or a chain name alone cannot identify every network. Never run this against mainnet.

## Configure the seller

Use the [seller setup guide](../packages/dacs-seller/README.md) for the account, listing terms, service, receipt fee ceilings, approvals and listener. Run the checkout's seller CLI.

```bash
SELLER="$RIG/seller"
mkdir -p "$SELLER"
node packages/dacs-seller/bin/dacs-seller.mjs init --data-dir "$SELLER"
node packages/dacs-seller/bin/dacs-seller.mjs session-key --data-dir "$SELLER"
```

Edit `$SELLER/seller.json`. Merge these fields using the real absolute paths and RPC port. The buy driver needs delegated sessions for the signed begin exchange. Set `encryptionKeyPath` to the absolute path of the file created by `session-key` in this seller’s data directory.

```json
{
  "networkProfile": { "kind": "rig", "file": "/absolute/rig/network.json" },
  "delegatedSessions": { "encryptionKeyPath": "/absolute/rig/seller/seller-session-key.json" },
  "rpcUrl": "http://127.0.0.1:53550/",
  "publicOrigin": "http://127.0.0.1:8787",
  "directoryOrigin": "http://127.0.0.1:8788",
  "listener": { "mode": "proxy", "host": "127.0.0.1", "port": 8787 }
}
```

Omit `rpcChainIdentity` and `enrollmentAttestationKey` to use the profile's values. Explicit values must match. The buy driver starts the seller itself and accepts a loopback proxy listener and policy approval only. The seller signs `publicOrigin` as `seller.publicEndpoint`. For the example no reverse proxy is needed. To advertise a private LAN address or use HTTPS, put a private reverse proxy in front of the loopback listener and forward the advertised Host header unchanged. Keep the trailing slash on `rpcUrl` only. A non-null `directoryOrigin` enables the registration hint on publish. If it is null, populate the dedicated Directory separately. Verify that it serves the correct Listing before buying.

The node's enrollment service must attest the buyer for this listing and profile. Use the same TP-1 protocol tuple, the rig genesis as `chainIdentity` and `rig/<64-character profile hash>` as `pinVersion`. The SDK retains the request, nonce, signature, block and participant checks. Fund both identities using the private network's provisioning process. Then publish and check the listing.

```bash
node packages/dacs-seller/bin/dacs-seller.mjs listing publish --data-dir "$SELLER"
node packages/dacs-seller/bin/dacs-seller.mjs doctor --data-dir "$SELLER"
```

## Enroll the seller locally and buy

Verify the seller claim and listing independently. Set `SELLER_CLAIM`, `LISTING_ID`, `LISTING_VERSION`, `BUYER_ADDRESS`, `FEE_CEILING_OS` and the absolute `KEYSTORE` path. Use the [buyer keystore format](../packages/dacs-client/README.md). Provide a new owner-only `$RIG/policy.json` with the following fields and the exact `POLICY_ORIGIN` chosen above. The policy's use string is the existing approval protocol value.

```json
{"use":"live-testnet","origin":"http://127.0.0.1:8789","purpose":"approve purchase","challengeTtlMs":300000,"handoffTtlMs":900000}
```

The enrollment command records local operator approval of the named seller. It does not enroll the buyer on the node. Choose a new run path for each new purchase. Run in a terminal and answer the wallet and approval prompts there.

```bash
node scripts/rig/make-enrollment.mjs --network-profile "$PROFILE" \
  --seller-claim "$SELLER_CLAIM" --out "$RIG/seller-enrollment.json"

RUN="$RIG/buy-001"
common=(--network-profile "$PROFILE" --state-dir "$RUN" --rpc "$RPC/" \
  --transport-authority rig-buyer --keystore "$KEYSTORE" --buyer-address "$BUYER_ADDRESS" \
  --seller-enrollment-file "$RIG/seller-enrollment.json" --purchase-policy "$RIG/policy.json")
node scripts/testnet-buy.mjs buy "${common[@]}" --seller-data-dir "$SELLER" \
  --directory-origin "$DIRECTORY_ORIGIN" --listing-id "$LISTING_ID" \
  --listing-version "$LISTING_VERSION" --seller-claim "$SELLER_CLAIM" \
  --fee-ceiling-os "$FEE_CEILING_OS" --result "$RUN.result.json"
```

### Continue a purchase after signing the Agreement

After `agreement_commit_pending` or an interruption at a later step, keep the buyer state, the seller data directory (including its session key) and all original arguments. Once the seller can start again, run this immediately in the same terminal environment. Choose a fresh result path for each attempt.

```bash
node scripts/testnet-buy.mjs resume "${common[@]}" --seller-data-dir "$SELLER" \
  --directory-origin "$DIRECTORY_ORIGIN" --listing-id "$LISTING_ID" \
  --listing-version "$LISTING_VERSION" --seller-claim "$SELLER_CLAIM" \
  --fee-ceiling-os "$FEE_CEILING_OS" --result "$RUN.resume.json"
```

`resume` restarts the seller and verifies the sole retained purchase, wallet, network, policy, Listing and seller endpoint. It keeps the original job, handoff and signed Agreement. Use the updated SDK on both sides so the seller understands the replay-only lookup and can return a fresh HTTP proof for an older answer.

| Retained state | What happens next |
| --- | --- |
| Signed Agreement | The buyer can start a first proposal if none was admitted. For an existing proposal it reads the bound contribution through authenticated Agreement state. An existing wallet CREATE intent permits readback only. |
| Anchored Agreement | The buyer checks the original Agreement on chain. It can start the first commitment request or recover the original answer using the same request ID and bytes. A signed 422 `agreement_not_anchored` proves that request had no effect and permits a delayed retry within the commitment deadline. |
| Seller committed | The buyer verifies the commitment, signed reservation and payment terms before payment. A saved approval skips the approval signature. |
| Payment handed off or uncertain | The buyer looks for an issued transfer in the wallet journal. Only the specific pre-broadcast failure below permits a first send during explicit rig resume. All other unresolved handoffs stay held. |
| Payment reported, observed or evidenced | The buyer verifies the payment and continues delivery under the existing job. |
| Delivery ready or delivered | The buyer verifies delivery again and runs passive payment readback. |

If a rig payment stopped at `signed → confirm-started → confirm-unknown` with `signed_bytes_changed`, `resume` can re-confirm the original signed transaction. The wallet requires one matching handoff, the original approval and no evidence of a broadcast attempt. It authenticates new RPC requests without signing a new payment. A valid rc.33 native confirmation adds only `attrs.reference_block` and `attrs.total_fee`. Both reference blocks must match the signed block. After reserving the amount and SDK gas, the fee must fit the remaining approved debit.

The original reference must still be within ten blocks of the head (a difference of 0 through 9), and the signed nonce must still be next. A stale payment stays in the journal. Using that nonce for a different transaction makes the old payment unusable on that chain. Neither `resume` nor `readback` updates the signed reference, changes the nonce or creates a replacement payment.

A lost commitment response can be recovered only if the seller has retained an authenticated answer. Its public signed CREATE is a pointer for independent chain verification. An absent answer or an unverified commitment cannot authorize payment. Review prompts for any remaining new actions. The 14-minute driver window runs from the original prepare time. The existing delegation must also have enough time left for the next action. Restarting cannot extend either window. After expiry use passive readback and reconcile the existing job before considering a new purchase.

### Passive readback

After an interruption or unknown outcome, use the same state and profile before considering another purchase.

```bash
node scripts/testnet-buy.mjs readback "${common[@]}" --result "$RUN.readback.json"
```

Readback verifies the original signed profile with the original operator pin, checks the retained policy and network stamp, and opens both purchase and wallet databases read-only. This works after the 30-day deployment cutoff. Keep the same RPC, purchase policy, enrollment, wallet and state directory. Normal handoff, token and verification deadlines still apply. Readback cannot sign a purchase, broadcast, or start a new one.

The seller can still run `status`, `backup`, `approvals list` and `doctor` with that profile. A backup writes a separate copy. Doctor may report expired deployment evidence. Starting the seller, publishing, approving, changing keys and new purchases require current qualification. Never refresh the original file in place. Use a newly qualified profile and fresh state for subsequent purchases.

The purchase reader resolves native DEM v1 from the selected profile's verified steward record. Listing evidence reports `chainNetwork` as `rig`, `chainMode` as `rig-chain-read` and the selected profile stamp. The underlying wire profile retains the TP-1 module tuple and a rig-specific identity pin.

The Agreement CREATE and native transfer prompts include the reference block. If the head advances by ten or more blocks during review, the driver discards the old approval and shows a new request and digest. Review it again. A new approval never replays a transaction after dispatch.

## Evidence and reset

Rig results and local evidence carry `networkProfile` with `kind` equal to `rig` and `hash` equal to the canonical SHA-256. Databases carry the stamp in store metadata or signed state. Wire artifacts use the profile-bound pin version so their signature schemas remain unchanged. Preserve complete databases, journals and receipts. Do not copy individual rows, strip stamps or count rig runs toward TP-1 acceptance.

A new deployment, genesis, block two, signer, origin or regenerated file can change the digest. Resolve outstanding purchases first. Create fresh state and enrollment for a new digest. Keep prior runs with their original profiles. To return to TP-1 use the original TP-1 directory and enrollment and omit the selector on both sides.

Run `npm run rig:test` after building to exercise the fake node, profile refusals, local seller and Directory transports, evidence separation and buyer and seller composition. Those tests never broadcast a funded purchase.

### Offline purchase replay

After building, run these from the SDK root with the development dependencies installed.

```sh
node --test test/rig/node-replies.test.mjs
node scripts/run-kit-client-tests.mjs test/kit-client/rig-paid-replay.test.mjs
```

The Node 22 CI job also runs all eight replay scenarios through `npm run kit-client:test`.

The first command uses the rig's recorded Listing and Directory observation through the unsigned session begin request. It also checks slow approvals for both paid writes. The second runs the delegated seller on loopback. The slow run holds each proposal and commitment call open for at least 21 seconds. Other runs lose the proposal, commitment or payment answer, interrupt confirmation, or stop after transfer and before reporting. The confirmation cases check exact reuse, an expired reference and a consumed nonce. They restart both parties, check the original job and count the writes. Later restarts advance the clock by 70 seconds and the chain by seven blocks. It runs `listing publish` from a fixed-text seller.json using the captured offering, signs a new Listing with a test identity and checks its size against the canonical report. It then verifies enrollment and exercises policy approval, payment, delivery and readback against the fixture chain. The terminal answers and transaction inclusion are simulated. Neither command needs a running node, seller, Directory or funded wallet.
