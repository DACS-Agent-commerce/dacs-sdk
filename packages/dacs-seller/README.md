# `@kynesyslabs/dacs-seller`

A self-hosted DACS seller for the Demos testnet: one seller agent for one signed
fixed-price DEM Listing, behind the authenticated seller transport and its
durable journal, on a public listener (a TLS-terminating reverse proxy in front
of loopback, or its own TLS; see "Listener modes"). Its modules implement
negotiation (DACS-3), the finalized commitment, `pay-dem` payment intake and
delivery through the core SDK (`@kynesyslabs/dacs`), with the operator's Vet
context, native payment evidence and native DEM delivery capabilities, which the
host requires. The `dacs-seller` command line has eight commands: `init`,
`doctor`, `listing publish`, `start`, `session-key`, `status`, `approvals` and `backup`. The package also
ships a Caddyfile and a systemd unit in `templates/`; "Install a testnet seller"
below uses both. The kit is ported from the plugin seller kit (see
[SOURCES.md](SOURCES.md)). It builds its Node wallet through the client's Node
composition, which runs for DACS TP-1 testnet operation only, under the kit
guard and the client's purchase admission. The
native DEM delivery capability and the DEM delivery context accept a fixture
`TEST-` authority, or a TP-1 token admitted for the composition's own binding
(`src/dacs/native-dem-delivery-consumer.mjs`,
`src/dacs/dem-delivery-context-consumer.mjs`); they keep only the label string.
`createNativePaymentEvidenceConsumer` accepts the loopback fixture RPC origin,
or the exact origin of the Node wallet's source capability, which is how the
testnet RPC origin reaches it (`src/dacs/native-payment-evidence-consumer.mjs`).
The host checks `agreementAnchor` and `artifactAnchor` only by shape, and the
wallet journal's `broadcast` is the operator's own callback, so an
operator-supplied anchor or broadcast can still reach a real Demos node: take
them only from the reviewed, pinned TP-1 testnet composition. It is not
qualified for mainnet. The standalone host preserves job ownership and refuses
new jobs before admission at `maxJobs` (default 10,000) with `peer_job_capacity` (503) unless a job can safely retire.
An ended order keeps its place until the seller can prove delivery or prove that it was unpaid and can no longer be paid.
Review `maxJobs` together with `maxRecords` (default 10,000) and `maxReservationUnits` (defaults to `maxRecords`).
Increasing the job limit alone leaves the record and reservation limits unchanged.
The host can retire a job without a completed DACS-5 bundle. See
[When a job closes](#when-a-job-closes) for the session and proof checks.
Native writes refuse unless the serving node's build qualifies (see
`createSellerNodeWallet` below).

The package `engines` admit Node.js `^20.19.0 || >=22.12.0` for installation;
the seller key and wallet operations need Node `^22.22.2 || ^24.15.0`. The
durable stores use the native `better-sqlite3` module. Use the same version of
`@kynesyslabs/dacs` as this kit.
Install the kit and the core from the same revision.
This build's `start`, `listing publish` and every other entry that signs for a
send or sends run for DACS TP-1 testnet operation only. A
durable store still signs its own local records, with the key's integrity role
only: when it creates a new store and when it creates or updates an
authenticated record (reopening a store or taking a lock signs nothing). The
kit publishes none of these signatures. The store holds no signer for anything
else: each Agreement co-signature, commitment, evidence and audit-source
signature of the seller agent is made inside one pass of the host's effect
boundary, with the key's effect role. Every answer that carries the Agreement
co-signature (the first one, a repeat served from the cache and a state read)
is written to the response inside a dispatch pass of that boundary, after the
pass's checks and before its acknowledgement is recorded.

## Install a testnet seller

These steps install one seller for the Demos testnet on a Linux host with systemd
and Caddy. The seller adopts a Listing that its key already holds on testnet.
Run them from an account that can use `sudo`, and replace each placeholder in
angle brackets before the line runs. While the operation guard is off (see above), steps 8 and
10 refuse `kit_operation_guard_off`.

1. The package is published under the `next` tag at release. Until then,
install it from a checkout of this repository, as step 3 does.

2. Install Node.js `^22.22.2 || ^24.15.0` (the seller key and wallet range) so that
`node` is on the PATH of root and of the `dacs-seller` user. The same absolute
Node binary must prepare the package, run `init` and `listing publish`, and be
`<node-path>` in the unit (step 9): a binary of another version can fail to load
the prepared SQLite binding.

```sh
node --version
sudo node --version
```

3. In a checkout owned by your own (non-root) account, install and build, then
prepare the installed package as root in `/opt/dacs-seller`, which must not exist
yet. The preparation packs this checkout and installs the packed files there with
`npm ci`.

```sh
npm ci --no-audit
npm run build
npm run host:build
sudo node scripts/prepare-seller-consumer.mjs /opt/dacs-seller
```

The command is then `/opt/dacs-seller/node_modules/.bin/dacs-seller`, and the
templates are in `/opt/dacs-seller/node_modules/@kynesyslabs/dacs-seller/templates/`.
Once the package is published, this line replaces the checkout steps; it is not
available until then:

```sh
sudo npm install --prefix /opt/dacs-seller @kynesyslabs/dacs-seller@next
```

4. Create the `dacs-seller` system user and its private data directory.

```sh
sudo useradd --system --user-group --home-dir /var/lib/dacs-seller --shell /usr/sbin/nologin dacs-seller
sudo install -d -m 0700 -o dacs-seller -g dacs-seller /var/lib/dacs-seller
```

5. Place the existing seller key whose signed Listing is held on testnet, then
run `init`. `<seller-key-file>` is that key's `seller-key.json`. First stop any
other seller that uses the key; keep no second active copy of it, and never
replace the key once its address is funded. `init` keeps the key, writes
`seller.json` and prints the key's `claim` and `address`. In an empty data
directory `init` generates a new key instead; that key holds no Listing, and
step 8 then publishes one after your manual approval. `session-key` creates
`seller-session-key.json`, the key that seals the session keys buyers delegate
to the seller, or keeps the one already there, and prints only its path.

```sh
sudo install -m 0600 -o dacs-seller -g dacs-seller <seller-key-file> /var/lib/dacs-seller/seller-key.json
sudo -u dacs-seller /opt/dacs-seller/node_modules/.bin/dacs-seller init --data-dir /var/lib/dacs-seller
sudo -u dacs-seller /opt/dacs-seller/node_modules/.bin/dacs-seller session-key --data-dir /var/lib/dacs-seller
```

6. Fund the printed `address` with testnet DEM. Each write the seller makes
debits at most 50 DEM, network fee included, and no setting raises that ceiling.
In `policy` mode the default rolling hour allows 24 writes and 1,200 DEM
before payment and another 24 writes and 1,200 DEM after payment, up to
48 writes and 2,400 DEM combined. The shipped seller admits up to twelve
starts per rolling hour, five per buyer. See [Seller approval](#seller-approval)
for configured limits. Step 7 sets separate receipt fee ceilings.

7. As `dacs-seller`, merge these settings into the `seller.json` that `init`
wrote, keeping its `format`, `dataDirectory` and `keyPath`. Replace each quoted
`"<listener-port>"` and `"<deadline-seconds>"`, quotes included, with a JSON number.

```json
{
  "rpcUrl": "<testnet-rpc-url>",
  "publicOrigin": "https://<your-domain>",
  "listener": {"mode": "proxy", "host": "127.0.0.1", "port": "<listener-port>"},
  "directoryOrigin": null,
  "listing": {"listingId": "<listing-id>", "displayName": "<listing-display-name>", "title": "<listing-title>", "description": "<listing-description>", "category": "<listing-category>", "tags": [], "priceDem": "<price-dem>", "deadlineSecAfterCommit": "<deadline-seconds>"},
  "service": {"kind": "fixed-text", "text": "<service-text>"},
  "sellerApproval": {"mode": "policy"},
  "enrollmentAttestationKey": "<enrollment-attestation-key>",
  "receiptFeeCeilings": {"payFeeCeilingOs": "<pay-fee-ceiling-os>", "anchorFeeCeilingOs": "<anchor-fee-ceiling-os>"},
  "delegatedSessions": {"encryptionKeyPath": "/var/lib/dacs-seller/seller-session-key.json"}
}
```

The placeholders:
- `<testnet-rpc-url>`: the HTTPS root URL, ending in `/`, of the testnet node the seller uses.
- `<your-domain>`: the public host name Caddy serves for the seller.
- `<listener-port>`: the loopback port the seller listens on behind Caddy.
- `<listing-id>`, `<listing-display-name>`, `<listing-title>`, `<listing-description>`,
`<listing-category>` and `<price-dem>`, with `tags`: the held Listing's terms as published.
- `<deadline-seconds>` sets the Agreement deadline in whole seconds from the order timestamp.
  The minimum is 61 seconds. The seller signs a fresh commitment only with more than
  60 seconds left to record it. Allow time for both Vets, the Agreement and approval.
  At the minimum those steps must finish in under one second. A published Listing
  with a shorter deadline can still start and reports its deadline at startup.
- `<service-text>`: the text the seller delivers.
- `<enrollment-attestation-key>`: the 32-byte Ed25519 public key that the testnet node
operator has published for enrollment attestations, as 43 characters of canonical
base64url. Use only a published key that you have reviewed; the package names none.
- `<pay-fee-ceiling-os>` and `<anchor-fee-ceiling-os>`: positive canonical decimal
amounts in OS that you choose and review. They bound what a buyer may reserve above
the price for the payment receipt and for the anchor receipt. There is no default:
`start` refuses a missing one (`seller_config_incomplete`) before it takes the data
directory's lock, opens the key or listens.

Only a two-sided seller build requires two more top-level fields in `seller.json`.
Both are operator choices in milliseconds. Use JSON numbers from 0 through
9007199254740991, whole numbers only. Neither has a default.

- `clockUncertaintyMs` bounds the error of the seller's local clock. A missing or
  invalid value refuses startup with `two_sided_clock_bound_missing`.
- `maxFutureSkewMs` sets how far ahead of that clock a block timestamp may be,
  in addition to the clock uncertainty. A missing or invalid value refuses
  startup with `two_sided_future_skew_missing`.

Set the bounds from your time service and your policy for future timestamps.
Correct the named field and restart. Each start reads both values before taking
the data directory lock or opening the wallet. A change affects subsequent
proof checks and leaves open orders in place. Omit both for ordinary operation.

For `fixed-text`, `listing publish` computes `offering.deliverable.expectedSizeBytes`
from the complete canonical UTF-8 report, including JSON escaping, the Listing ID,
version, title and fixed-width purchase identifiers. The entire report must fit in
16384 bytes. Keep `seller.json` as shown above.
For `text-module`, `listing publish` loads the module and builds the full report for
sample purchases using the Listing's terms; when all sample sizes match, that size is
used automatically. The module must return a report of the same size for every
purchase. A module whose default export returns a Promise is refused
(`service_module_async`), and so is one that returns a report that cannot be published
because it is too large, empty or not plain text (`service_report_invalid`), even when
`service.expectedSizeBytes` is set. When sample
sizes differ or the module itself refuses a sample purchase, `listing publish` stops
before signing and asks for the optional `service.expectedSizeBytes` member in
`seller.json`. If `service.expectedSizeBytes` is set and the worked-out size differs,
`listing publish` refuses and names both numbers (`service_report_size_mismatch`).

`listing publish`, `doctor` and every `start` call the module's default export with two
sample purchases that nobody made. The module is also called once for each new purchase
before the seller signs its Agreement and again before the seller signs its first
commitment (ordinary or early), and a differing size or failure refuses that purchase
(`deliverable_unavailable`). While an order is open, a repeated commitment request may
call it again, at most once in five minutes for each order. Delivery calls it too.

Once a commitment has been sent or may have been sent, a report failure leaves it
in place. The seller logs each kind of failure once per order. A size notice gives
the first measurement. Later measurements share that notice, even after restart
if the seller saved the notice in its store.

A commitment that was signed but provably never sent is checked
again before a buyer's explicit resume sends it: while the report is wrong the resume is
refused (`seller_stopped`, cause `deliverable_unavailable`) and not used up, so the buyer
can ask again once the module is corrected. The same holds while the seller cannot read
whether that commitment was withheld.
The module must therefore have no side effects: it saves no order, uses up no licence
and makes no network call. It returns its text synchronously, and the same text each
time it is called for the same purchase. A module whose size changes between commitment
and payment (such as from a clock or random values) can still hold delivery, and the
order stays open until the module is corrected.

When the configured text or module no longer gives the size the published Listing
declares, `doctor` and `start` refuse with `listing_expected_size_mismatch` (or, for a
`text-module`, `service_module_async`, `service_report_invalid` or one of the two `service_report_size_` codes) and
`hint: restore-published-service`. First restore the text or module this Listing was
published with and start again, so that open orders can be delivered. Use a new
`listingId` only for new sales: `listing publish` never replaces a published Listing.

A published Listing without a size takes no orders. It is refused with detail
`missing-size` and `hint: publish-with-new-listing-id`: publish with a new `listingId`,
check it with `doctor`, and use its pin for purchases.

8. Publish the Listing. For the key of step 5, `listing publish` finds its
Listing on testnet, checks that its terms are those of `seller.json`, reads it
back authenticated and records it as adopted, with the signed CREATE that proved
it; it signs and sends nothing and asks for no approval. A held Listing with other terms refuses `listing_already_published`.
For a key that holds no Listing, it signs and publishes a new Listing CREATE once
you approve it on the terminal (see "Publishing the Listing").

```sh
sudo -u dacs-seller /opt/dacs-seller/node_modules/.bin/dacs-seller listing publish --data-dir /var/lib/dacs-seller
```

9. As root, copy the packed unit and Caddyfile into place.

```sh
sudo install -m 0644 /opt/dacs-seller/node_modules/@kynesyslabs/dacs-seller/templates/dacs-seller.service /etc/systemd/system/dacs-seller.service
sudo install -m 0644 /opt/dacs-seller/node_modules/@kynesyslabs/dacs-seller/templates/Caddyfile /etc/caddy/Caddyfile
```

Replace their placeholders: `<node-path>` in the unit is the absolute path of the
Node binary of step 2, and `<your-domain>` and `<listener-port>` in the Caddyfile
are the values of step 7. The copy replaces the whole Caddyfile, which suits a host
that serves no other site; on a host with other sites, add the template's site
block to your Caddyfile instead. Caddy comes from your distribution. It obtains the
certificate for `<your-domain>` and passes the `Host` header through; the template
adds no per-client limiter (see "Listener modes"). Then reload both:

```sh
sudo systemctl daemon-reload
sudo systemctl reload caddy
```

10. Enable and start the seller. The unit runs `start` as `dacs-seller` with umask
0077 on the data directory `/var/lib/dacs-seller`.

```sh
sudo systemctl enable dacs-seller
sudo systemctl start dacs-seller
```

11. Check that the seller is ready through Caddy. `/ready` answers 200 when the
seller is ready and 503 otherwise, with the body `{ ready, causes }` (see "Discovery
and health routes"); `--fail` makes `curl` exit with an error on the 503.

```sh
curl --fail --silent --show-error https://<your-domain>/ready
```

12. A stop (`systemctl stop dacs-seller`) waits for the seller's drain: new
purchases are refused, committed work gets up to 30 seconds and the seller closes
within 60 seconds, inside the unit's stop timeout of 75 seconds.
`/var/lib/dacs-seller` stays across stops, restarts and crashes, and the next start
uses it again. When the seller keeps failing (5 starts within 600 seconds),
systemd stops restarting it and marks the unit failed; once the cause is fixed, run
`sudo systemctl reset-failed dacs-seller` before you start it again.

## Prepare a testnet relay for price talks

Fixed purchases need no relay. Leave `negotiation` out of `seller.json` in this
release. The package has no installed relay and the CLI has no `relay-check`
command. The following procedure is for an approved private testnet deployment
with both features. Keep the pins and test results private. Stop at any failed check.

1. Obtain operator approval and a successful private network probe. Confirm both
   fork schedules, startup data and support for unstaked batches. Record the original
   node's start time. Use a separate machine with enough disk space, a synchronized
   clock, direct DNS, a TLS certificate and Docker Compose. Obtain the approved
   testnet release, pinned image, network files, hashes, chain ID and peers.
   Give the relay a fresh identity.
2. In a separate node checkout copy `.env.example` to `.env` with mode 0600. Set a
   fresh database password, leave Compose profiles off and set the following values.

   ```text
   INSTANCE_SUFFIX=_p2relay
   COMPOSE_PROJECT_NAME=demos-p2relay
   TLSNOTARY_ENABLED=false
   RPC_PORT=54550
   OMNI_PORT=54551
   GOSSIP_PORT=9195
   RPC_SIGNALING_PORT=3105
   METRICS_HOST_PORT=9190
   TLSNOTARY_PORT=7247
   TLSNOTARY_PROXY_PORT=55788
   L2PS_MESSAGING_ENABLED=true
   L2PS_MESSAGING_PORT=3106
   L2PS_MESSAGING_BIND=127.0.0.1
   L2PS_MESSAGING_TRUST_PROXY=true
   ```

   Set the TLSNotary proxy MIN/MAX port range to 55100–55163 and `EXPOSED_URL` to
   the peer-reachable HTTP origin on 54550. Set `TRUSTED_PROXIES` to the proxy
   address as seen by the node. An empty list trusts other local addresses too.
3. Before launch, restrict RPC to loopback and approved peers and peer ports to
   approved peers. Reject other connections at both network and Docker ingress,
   including IPv6. Allow public WSS only on 443. Only the proxy may reach 3106.
   Check `ss -ltn` and `docker compose config` locally for free ports and fresh,
   suffixed containers, networks and volumes. Check the URL, port, mappings and
   forwarding at every DNS address. The sole published RPC port must be 54550
   (the default is 53550). Avoid `./run --docker` because it clears the suffix.
4. Verify the file checksums. Mount genesis and the extracted snapshot read-only.
   Set `EXPECTED_GENESIS_HASH` and `EXPECTED_GENESIS_BLOCK_HASH`. Pull the pinned
   image and run `genesis-hash`. Compare both hashes, schedules, chain ID and
   manifest. Before boot, seed `demos_peerlist.json` in `demos_node_state_p2relay`
   with approved peer public keys mapped to their exact announced URLs. Exclude
   the relay itself. An empty list leaves the node dormant.
5. Wait for each command to succeed, including migration before boot.

   ```sh
   docker compose up -d --wait postgres
   docker compose run --rm --no-deps --name demos-migrate_p2relay node bun run migration:run
   docker compose up -d --no-build
   curl -fsS http://127.0.0.1:54550/health
   curl -fsS http://127.0.0.1:54550/publickey
   ```

6. Wait for `ready: true`, connected peers and an advancing height caught up with
   the trusted node. Record the fresh bare public key. At the independent trusted
   RPC root require `getNetworkInfo` to show the expected chain and matching fork
   heights, an inactive `l2psGate` and a readable `l2psSettlement`.
7. Run `./scripts/l2ps-create-subnet.sh dacs-p2-testnet --container demos-node_p2relay --rpc http://127.0.0.1:54550`.
   It writes the subnet files and restarts the node. Leave the keys there. Recheck
   health, identity and sync. Confirm port 3106 in the messaging logs. Locally POST
   a `nodeCall` for `getL2PSParticipationById` with data `{"l2psUid":"dacs-p2-testnet"}`.
   Require `participating: true` and matching `l2psUid` and `nodeIdentity`.
8. Terminate TLS on the dedicated host. Verify only the proxy can reach loopback
   port 3106. Forward only WebSocket upgrades at `/` there, preserving the hello
   query. Replace client-supplied `X-Forwarded-For` with the actual client socket
   address so clients have separate rate limits. Never proxy RPC.

   Install the same approved genesis identity, numeric chain ID and relay in both
   products. Keep `rpcUrl` on the independent trusted node. Only in a build that
   accepts the complete group, replace both placeholders and merge this object
   into `seller.json`. Use a lowercase DNS name with no path or trailing slash
   and the bare public key as 64 lowercase hexadecimal digits.

   ```json
   {
     "negotiation": {
       "relay": { "origin": "wss://<relay-host>", "nodeKey": "<bare-public-key>", "l2psUid": "dacs-p2-testnet" },
       "maxOpenTalks": 1, "maxOpenPerBuyer": 1, "settings": { "answerMode": "ask" }
     }
   }
   ```

9. Verify the sole published RPC port again. From outside the permitted network
   require `dacs-seller relay-check --data-dir /var/lib/dacs-seller` to pass,
   including the signed hello and explicit refusal on 54550 at every address.
   A timeout is inconclusive. The result covers one outside view at one time.
   Repeat after any restart or deployment change.
   Before any talk, save the results of a private relay trial without a wallet
   or payment. Verify the approved node passes, a wrong key and stopped
   relay are refused, and stopping the relay closes an open connection. Then have
   a second operator verify a test talk across machines with matching pins and
   both signed openings. Compare the original node's start time.
   If uncertain, disable talks and close the proxy. Use `docker compose stop`
   only in the verified project and retain its volumes.

## The seller host

Before taking the directory lock, the host checks for unresolved purchases under retired profiles.
If startup stops with `previous_purchase_open`, finish the purchase with the previous version and start again. The check leaves the store unchanged.

The optional synchronous `contextSessionState({ jobId })` capability returns a DACS-5 state name or `null` (unknown).
A terminal state closes the job to new work. Unspent units require proof of delivery or nonpayment for release. The order still counts toward `maxJobs` until
its retention windows pass, its work finishes and the seller can prove that it was delivered and its session is finalised, or prove
that it was unpaid and can no longer be paid. A commitment can still have a payment that was included in time. Keep the order even
when the deadline has passed and no payment has been reported.
Delivery requires both a completed payment answer and the seller's verified delivery record. When the seller publishes delivery
evidence, its own record must include the receipt. This covers late reports and orders from earlier versions.
A completed commitment, commitment signature or payment in the wire journal prevents a finding of nonpayment.
A completed proposal also prevents it when the order record is missing. So does a legacy effect in `peer_effect_jobs` other than the context
admission's own effect. A pending commitment signature or an unreadable step keeps the place.
Completed answers and admission proofs remain available for retries.
### When a job closes

A terminal session closes the job to new work. Start a new purchase with a new job ID.
Keep the original order even after the deadline. The buyer may still report a payment
included in time (see [Late payment reports](#late-payment-reports)).

If you supply the synchronous `contextSessionState({ jobId })`, the host uses only that
reader for new session observations. Return a DACS-5 state name or `null` for unknown.
An unknown name, an agent stage name or an unreadable answer keeps the slots. A throw, Promise or
non-null non-string refuses issuance and new work with `session_admission_unavailable`
503 and its cause; only explicit `null` means unknown. Promise results are ignored
and rejections observed. A source
that is asynchronous must keep a synchronous view of its own outside SQLite
transactions.

Without that reader, the host waits until the context step has settled and at least an
hour has passed since admission. It checks the proposal, commitment, commitment
signature (`commitmentSignature`) and payment steps against the seller's records.

- **Unpaid.** The state is `aborted-by-self` only when no purchase attempt is open,
  no commitment work or payment remains and the Agreement deadline has been reached.
  If there is no Agreement, the host checks the retained proposal draft instead.
  With neither on record, there is no deadline to wait for.
- **Paid.** The state is `finalised` only after a successful context step, with the
  order, commitment and payment on record. The proposal and commitment must be
  complete, as must the commitment signature if used. The deadline must be readable
  but need not have passed. The payment needs a final answer or verified delivery
  with no open payment attempt. If the seller publishes delivery evidence or has
  started that work, the delivery record must include its receipt.

Otherwise the state stays unknown. This includes an unreadable purchase step or
an invalid deadline on a retained Agreement or draft. If the seller has no order
record, any answered purchase step prevents a finding of nonpayment. For job
retirement the same applies to a legacy effect in `peer_effect_jobs` other than
the context admission's own effect. Completed answers and admission proofs remain
available for retries.

An answered commitment or commitment signature counts as closed for an unpaid order
only with saved proof that the commitment cannot take effect or that the verified
commitment went unpaid. For a pending attempt at either step, the lease must also
have expired. Cleanup leaves the original attempt in the request journal for replay.

If policy sends a commitment for manual review, the opening approval entry records
the hold. To close a retained commitment as unsigned, the seller needs a decision
for that address in its approval ledger and confirmation from its journals that
nothing was signed.

Context route compositions set the store's `contextStartLimits` to the route's own `limits`.

Verified additive migration is forward-only: the unchanged format marker does not
detect downgrade, so older code can open migrated data and ignore required metadata.
Rollback requires restoring a coherent pre-upgrade backup.

### When capacity returns

The host has two separate record limits. `maxRecords` (default 10,000) is the transport store's limit on retained accounting rows, and it also sets the store's challenge and context-record caps. `maxReservationUnits` is the purchase capacity's reservation budget; it defaults to `maxRecords`
and can be set independently. After closure and the retention windows, a committed order with a context, a proposal
and one commitment route keeps three accounting rows until retirement. Each row uses one unit of the reservation
budget as well. Count one more for each additional route with a settled charge. Unspent units in open slots also
count against the budget. A new purchase needs a free job place and 68 free budget units, 17 each for context,
proposals, commitments and payments. With `commitOnSignature: true`, allow 85 units for the five routes.
A successful context step returns only its own slot. An aborted start or a failed or
unvalidated context returns every open slot. Returning a slot leaves its charges in
place. After the request retention window,
only reservations still in progress and one settled charge per route of each unretired job count.
Charges that no longer count stay in the store,
and each admission still scans them; they are never pruned. The host
composes a reservation coordinator: one
in-process mutex per operation covers journal inspection, capacity classification,
accounting and recording the reservation result. Every effect route reserves
through it; the context step does so under the job lease its admission holds.
Admission and accounting accept capacity through their internal ports.
A charge for a retained purchase stage spends a unit of its route's open slot
while one is left; any other charge spends a general unit and is refused `peer_store_capacity` (503)
when none is free. Signed reads and the signed challenge reserve nothing. The context route's admission allots a new purchase its
allocation and refuses `seller_not_ready` (503) while the whole allotment is not
free or the wallet journals have no room for the order (see [Room in the wallet
journals](#room-in-the-wallet-journals)). While that is so, the host's readiness is false too: its discovery document says
`ready: false` and new challenges are refused `seller_not_ready`, while purchases
that already hold an allocation go on. Terminal allocation cleanup
runs at startup and when a store reader observes a terminal session through
`contextSessionState`, and the host's 60-second sweep repeats it while the host
runs. With no `contextSessionState` the units a purchase keeps after its context
step are given back once it reads as abandoned (above; one that retains commitment work or holds a payment stays allocated) or once its paid order is finished:
the Deliverable, the payment evidence and, when the order asks for it, the delivery evidence are read back, and the final
payment answer is stored. The cleanup closes such an order as `finalised`. Until then its units stay allocated. With
`deliveryEvidenceEnabled: false` an order asks for no delivery evidence and is finished as `delivery-ready`. With an operator's
`contextSessionState` release also requires a terminal state from that reader. Once that state is saved, an unpaid ordinary
order with no commitment work gives back its place even if the reader later answers `null`. A paid order needs finalisation,
recorded delivery and a saved payment answer. A terminal name closes a job to new work, but
not a committed order to its own payment: the cleanup keeps the order's purchase details, and a payment made
inside the approval is still taken when the buyer reports it late (see "Late payment reports").

The first proven terminal DACS-5 name a reader sees (challenge issuance and reclamation,
the store's reservation accounting, startup cleanup and the coordinator) is kept as
a durable, insert-only terminal closure for the job, together with the release of
its open slots. It commits with the work that saw it or, when that work is refused,
fails or is rolled back, in a transaction of its own before the answer leaves. A failed write keeps its error and the observation stays
pending, so no later transaction or request passes it. A closure answers terminal
after a restart whatever the port then says; an unknown, nonterminal or
asynchronous answer creates none. The coordinator refuses fresh work on a closed job with
`context_session_terminal` (409) before accounting. A completed operation under the same binding replays its answer.
A retry can finish a recorded payment. A buyer can also submit a direct or delegated payment report for the
order's retained, verified commitment and Agreement. An earlier attempt must have the same binding. The seller
checks the parties, Listing pin, payer and inclusion by the Agreement deadline and accepts only one payment.
An order retired by an earlier version can take this report after restart if the closed owner, Agreement binding
and purchase profile remain and the job has no active place. The report uses reservation capacity without
reopening the job or taking another place. A completed payment only replays.
A host without `contextSessionState` continues to answer Agreement and bundle reads for a finished order
while its purchase profile remains. The coordinator runs the synchronous, read-only gates registered with `addPreAccountingGate` in registration order.
Completed operations skip the gates. First payment reports and retries still pass through them. The host registers a gate that refuses a request with a fresh
nonce under the binding of an operation whose unfinished attempt is still inside
its lease `seller_effect_pending` (503), so that retry is not charged and its
nonce is not published. `terminalSession(jobId)`, reached through `sellerStoreInternals(store)`,
is the one synchronous check for other callers, and the purchase capacity must be
built on a store before any reader runs. These observation writes are counted apart
from the challenge, admission and reservation writes, which a refusal still leaves
untouched.

This composition uses kit constructors (`createNativePaymentEvidenceConsumer`,
`createDemDeliveryContext`, `createNativeDemDeliveryCapability`) that an
installed copy of this package cannot import. This composition runs only from a
repository checkout.

```js
import { join } from 'node:path';
import { startSellerHost, createOperatorBuyerAccess, createPaymentEvidenceWalletJournal, createDeliverableWalletJournal } from '@kynesyslabs/dacs-seller';
// createNativePaymentEvidenceConsumer, createDemDeliveryContext and createNativeDemDeliveryCapability are internal to
// the kit: in a repository checkout they come from native-payment-evidence-consumer.mjs, dem-delivery-context-consumer.mjs
// and native-dem-delivery-consumer.mjs in packages/dacs-seller/src/dacs/.

// Runs after the host holds the state lock: opens each journal the host writes through and registers it with the
// lease, so the host closes it after its own state and before it releases the lock.
function openWriters(lease) {
  const journal = createPaymentEvidenceWalletJournal({ path: join(lease.dataDirectory, 'payment-evidence-journal.sqlite'), ...walletOperations });
  lease.register(() => journal.close());
  const deliveryJournal = createDeliverableWalletJournal({ path: join(lease.dataDirectory, 'deliverable-journal.sqlite'), ...walletOperations });
  lease.register(() => deliveryJournal.close());
  return { journal, deliveryJournal };
}
const capabilities = ({ lease, journal, deliveryJournal, artifactAnchor, walletSession }) => ({
  signer,               // the seller key's roles, as openSellerKey returns them: { claim, sign(bytes), integritySigner, readOnlyAnswerSigner }
  listing,              // the signed Listing this seller serves; the signer must control it
  contextSessionState,  // optional, synchronous ({ jobId }) -> DACS-5 state name or null
  buyerAccess: createOperatorBuyerAccess({
    openBuyerAccess: true,
    buyerForJob: lease.admissionBuyerForJob,           // the buyer of the job's current context admission, or null
    buyerLookupReady: lease.admissionBuyerLookupReady, // true once the host has bound that reader, until it releases its state
  }),
  agreementAnchor,      // { source, readAgreement(input) }: native Agreement readback
  artifactAnchor,       // { writer, publish, readRetained, verifyReceipt, optional retainedSignedCreate }: native artifact publication
  publishSignedCreates, // optional boolean (default false): put the seller's signed CREATEs of a job's commitment
                        // (commit answer), Deliverable and delivery evidence (payments answer that reports its
                        // delivery) in the answers; true needs an artifactAnchor with retainedSignedCreate
  commitOnSignature: false, // optional boolean (default false): true mounts commitments/signature (see "Early
                        // commitment"); give the same value on every start of one data directory; any other
                        // value refuses the start with commit_on_signature_invalid
  deliverableProducer,  // synchronous, deterministic (input) -> JSON bound to the Agreement and settlement
  deliverySchemaVerifier, // { schemaUrl, verify({ schemaUrl, cleartextPayload }) -> { disposition } }
                          // required when the Listing names a schema; implements that exact schema
  maxJobs: 10000,        // shared agent/store active job cap; checked before challenge consumption
  maxRecords: 10000,     // optional limit on the store's challenge and context records and retained accounting rows
  maxReservationUnits: 10000, // optional reservation budget, default maxRecords; a purchase allocation is 68 units, or 85 with commitOnSignature
  // maxStartsPerHour: optional positive whole number; how many purchases may start per hour
  deliveryEvidenceEnabled, // optional boolean (default false): publish settlement evidence with delivery
  listener,              // required: { mode: 'proxy', host: '127.0.0.1' | '::1', port, publicOrigin } or
                         // { mode: 'tls', host: <IP address>, port, publicOrigin, tls: { cert, key } };
                         // publicOrigin is the Listing's seller.publicEndpoint, byte for byte (see "Listener modes")
  now,                   // optional () -> epoch milliseconds; default Date.now
  newOrdersUntil,        // last order time in epoch milliseconds, required with createSellerWalletSession
                         // For DEM, the host caps it at the deployment record end minus the order deadline and 26 hours.
  // negotiation: optional, leave it out. The private price talk settings (see "Private price talk settings and recovery").
  //   This kit has no installed relay, so talks are off and the group is refused. negotiationNode, negotiationApprover
  //   and negotiationPorts are optional too, and are used only together with negotiation.
  observeDemosTransfer, // optional compatibility option; native intake uses nativePaymentEvidence's observer
  afterPaymentObservation, // optional async ({ jobId, txHash, observation }), default none: a payment claim waits
                         // for it after its transfer observation and before its settlement claim; one that
                         // rejects makes the claim answer indeterminate. There is no deadline: a callback that
                         // never settles holds its claim, and host.close() waits for it
  nativePaymentEvidence: createNativePaymentEvidenceConsumer({ ...paymentEvidenceReads, anchorEvidence: journal.anchorEvidence }),
                         // payment evidence anchored by the wallet journal (below), and its readback; the
                         // agent reads the signed CREATE's projection from the same journal. Left out with
                         // the production walletSession, which builds the journal and consumer itself
  demDeliveryContext,    // createDemDeliveryContext({ ..., vetMode: KIT_TP1_VET_MODE, recoverBuyer, resumableBuyer,
                         // bindRetainedScope }): the Vet context the Agreement derives from; the host runs in
                         // that one mode (see the Vet paragraph) and refuses at startup, before it opens any
                         // state of its own, a capability built without the three callbacks. recoverBuyer and resumableBuyer
                         // take (input, { writable, signal }) like resolveBuyer. recoverBuyer must be a real,
                         // authenticated Vet readback: the host calls it (read-only) when it answers a completed
                         // context request sent again, and a placeholder makes that retry answer
                         // session_admission_unavailable (503). resumableBuyer is reserved for resuming an
                         // interrupted context step (the host does not call it yet); bindRetainedScope(reader)
                         // is called once at startup with the reader of completed context scopes and returns
                         // { sellerBundlePresentedBy }, the Listing's seller presenter. Optional withheldVet and
                         // resumeWithheldVet (the provider's members) let the host resume a withheld Vet (below)
  nativeDemDelivery: createNativeDemDeliveryCapability({ ...deliveryReads, submitAuthorized: deliveryJournal.submitAuthorized }),
                         // Deliverable publication and readback
  railAuthority,         // { rail, stewardClaim, stewardPublicKey, railRegistryVersion, production }: the
                         // steward-signed demos-native:DEM RailDefinition (PA-1, in-code) and local policy
  sessionAdmission,      // { admit, resolveVetRecord, readVetAnchorReceipt, verifyVetAnchorReceipt,
                         // readRevocationSurfaces, readRevocationMarker }: the
                         // seller-owned session admission, Vet record reader, receipt reader and receipt
                         // verifier and revocation readers (src/dacs/session-admission.mjs);
                         // admit must name both participants on the exact
                         // [PROFILE.json](PROFILE.json) profile: standardRevision
                         // d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20 and documentVersions
                         // CORE 0.3, DACS-1 0.7, DACS-2 0.6, DACS-3 0.5, DACS-4 0.8, DACS-5 0.5;
                         // the wallet-session port's sessionAdmission is one
  readCommitmentReceipt, // Chain-bound current SR-2 receipt reader, with bounded I/O; the wallet-session
                         // port's readCommitmentReceipt is one
  receiptFeeCeilings: { payFeeCeilingOs, anchorFeeCeilingOs }, // required, no default: the Pay and anchor fee
                         // ceilings, each canonical decimal OS text (zero allowed); see "Seller receipt"
  walletSession,         // { authority, connectionAuthority, finalize, close? }: the seller's wallet session; this
                         // example's is a non-production port, built in the factory under the lock. The host owns
                         // it from the factory's return, before it checks the rest, and closes it, so the factory
                         // does not register it; its close() may be called twice and returns its first outcome.
                         // A factory that throws before it returns closes what it built, the port included.
                         // authority is its read-only capability (it cannot sign or send); connectionAuthority
                         // is the client's createAuthorityReader over it; finalize({ binding, effectBoundary,
                         // stopped, feeCeilingOs, stateLock, dataDirectory }) resolves the session, with close();
                         // stopped is the host's stop check, answered synchronously (true or false).
                         // After the lock and the factory, before any state of its own, the host binds the SDK's
                         // approved TP-1 record (no option, environment variable or file names one) through its
                         // production reader over this session. That bind does one start-up authority read and keeps
                         // the reader on the binding, so the wire also reads authority fresh on each signed request
                         // and when signing each wire answer (signWireResponse runs assertTp1Binding and
                         // assertTp1Authority against the reader). Each authority read is bounded to 10,000 ms
                         // (tp1_authority_timeout). Under the lock the host finalizes the session.
                         // createSellerWalletSession(...) is the production port (below); with it, artifactAnchor
                         // must be walletSession.artifactAnchor, or the host refuses with a TypeError
  participantImplementations, // { entriesFor(claim) -> [{ claim, profile, modules, evidence, revoked }] }: the
                         // independently approved enrollment of each buyer, read on every request; a buyer
                         // without exactly one current, unrevoked entry is refused tp1_participant_profile_mismatch;
                         // openVerifiedEnrollmentReader(...) is the node-signed source (below)
  reconcilePaymentEvidence: journal.reconcilePaymentEvidence, // the same journal's own answer for an evidence
                         // anchor ('unsigned' | 'rebroadcast' | 'pending'); the agent checks the pair when it is built.
                         // Left out with the production walletSession, which builds the journal and consumer itself
  resumeDeliverableCreate: deliveryJournal.resume, // optional (below); nativeDemDelivery is then made, as above,
                         // with the same journal's submitAuthorized
  // afterFinalize: optional ({ session, binding, observeIdentity, lease }) -> the session capabilities, in place of
  //   agreementAnchor, demDeliveryContext, railAuthority, sessionAdmission and readCommitmentReceipt here (below)
});
const host = await startSellerHost({
  dataDirectory,        // absolute real path of a private (0700) directory owned by this user; checked and locked first
  buildCapabilities: async (lease) => {
    const writers = openWriters(lease);
    const artifactAnchor = createArtifactAnchor({ ...artifactWrites, dataDirectory: lease.dataDirectory });
    lease.register(() => artifactAnchor.close());
    const walletSession = createExampleWalletSession({ artifactAnchor, ...walletPorts });
    return capabilities({ lease, ...writers, artifactAnchor, walletSession });
  },
});
// Optional startSellerHost options beside dataDirectory and buildCapabilities: signal with abortDeadlineMs
// (cancelling the start), beforeListen, and delegatedSessions (all described below).
// walletOperations is { signCreate, broadcast, readAccountNonce, readTransactionState, readNetworkInfo };
// paymentEvidenceReads, deliveryReads, artifactWrites and walletPorts are the operator's node reads and writes,
// and createArtifactAnchor and createExampleWalletSession the operator's own builders.
// journal is a createPaymentEvidenceWalletJournal(...) (below): with this non-production walletSession both
// payment-evidence options come from that one journal and the host refuses any other pair; with the production
// walletSession the host takes them from the finalized session and refuses either one in the factory's result
// with a TypeError. deliveryJournal is a createDeliverableWalletJournal(...) (below); the host refuses any other pair.
// host.url is the local listener (http://127.0.0.1:<port>, or https://<host>:<port> in tls mode) and host.publicOrigin
// the origin the Listing advertises. With the production walletSession, host.close() first ends the
// unanswered payment-evidence approvals (operator_closing) and makes no new payment-evidence
// signature. A send already approved can finish. If close leaves signed payment evidence unsent,
// the retained CREATE holds the wallet. See payment evidence recovery below.
// host.drain() refuses new purchases and ends pending manual asks
// while committed work continues. host.close() then waits for real outcomes with no overall deadline: a context step
// already admitted runs to its own outcome (or its 240-second deadline) before the state closes. host.close({ deadlineMs })
// closes the effect path at once and resolves { settled, cause }, so it can abort an admitted step (its uncertain outcome
// is reconciled on restart); call host.idle({ deadlineMs }), which changes nothing, after drain() for a drain period.
// A close that is not settled keeps the state lock. After a crash during a step, the next start ends that step or marks it uncertain.
// A buyer gets its challenge from the host's signed challenge route and presents it on the context route.
```

With `createSellerWalletSession`, return `newOrdersUntil` from `buildCapabilities` even when you use `afterFinalize`.
Other wallet sessions may omit it. The CLI computes the limit with its internal `lastNewOrderAt` helper.

In the raw JSON envelope, the observation time is `record.payload.observedAt`. The internal `verifyDeploymentRecord`
function returns the verified payload itself, so the time is `evidence.observedAt`. The reader created by
`createVerifiedDeploymentEvidenceReader` returns the same payload. In `buildCapabilities(lease)`, use the wallet
session's `readDeploymentEvidence` function with the published Listing. This example assumes the reader returns
the verified payload as an object.

```js
const evidence = await readDeploymentEvidence({ signal: lease.signal });
const recordEnd = evidence.observedAt + 30 * 86_400_000;
const newOrdersUntil = Math.max(0, recordEnd - 26 * 3_600_000 - listing.terms.deadlineSecAfterCommit * 1000);
```

The limit is a non-negative safe integer in epoch milliseconds. The seller accepts new orders through that millisecond.
Zero or a past limit lets the host restart with new orders closed. It can still deliver paid orders while the
[deployment record](#the-deployment-records-30-days) remains valid.

`startSellerHost` takes two required options, `dataDirectory` and `buildCapabilities`, and four optional ones:
`signal` with `abortDeadlineMs` for cancelling the start (see
[What the host does and does not do](#what-the-host-does-and-does-not-do)), a `beforeListen` function, and
`delegatedSessions` (see [Delegated session keys](#delegated-session-keys)). `beforeListen` is awaited under the
lock as `beforeListen({ requestAdmissionCompensation, register })` after the startup sweep and before the host
listens: `requestAdmissionCompensation(jobId)` runs operator-abort compensation for one job, and `register` is the
lease's. A non-function `beforeListen` is refused `host_capability_factory_required` before any file is touched,
and a hook that rejects fails the start with its error. `dataDirectory` is checked and locked first: a second
host on the same directory is refused `seller_state_locked`, and its factory never runs. Then the host calls
`buildCapabilities(lease)` once, with the frozen lease `{ dataDirectory, register(close, settled, { stop }), sellerSessions,
admissionBuyerForJob(jobId), admissionBuyerLookupReady(), signal, manualApprovalSignal, stopCheck, assertLocalEffectAdmission }`. Build every
writable journal and live capability inside it and register each one's closer, with an optional promise for its
work still running and an optional `stop` called once when the host closes or its start fails. Every effect boundary the
factory builds takes the lease's `stopCheck` and `assertLocalEffectAdmission`: once the host is closed it refuses
`seller_stopped` with `reason` `'host-closed'`. The factory's result is the capabilities object; it must not carry `dataDirectory`. Any other top-level
option is refused `host_capability_factory_required` before any file is touched. On a failed start and at
`close()` the host closes what it opened and what was registered, newest first (registrations before its own
store), and releases the lock last. A failed start whose cleanup also failed rejects `host_start_unsettled`, with the
startup error as `cause` and the names still held in `pending`; `close()` then rejects with an AggregateError that
has `pending` too, and the lock stays held. With the production wallet session the payment-evidence pair comes from
the finalized session, never from the factory's result, unlike this non-production example. Files the factory
creates in the data directory must avoid the host's own entries: `seller/`, `transport/`, `wire-journal/`,
`effects/`, `kit-format.json` and `seller-state.lock`.

Capabilities that need the finalized wallet session come from the result's optional
`afterFinalize({ session, binding, observeIdentity, lease })` hook instead of the factory. The hook supplies
`agreementAnchor`, `demDeliveryContext`, `railAuthority`, `sessionAdmission` and `readCommitmentReceipt`. With the
production wallet session it also supplies `nativeDemDelivery`; with any other port that one stays in the factory's
result. The factory's result must then not carry the hook's names, and the payment-evidence pair is never the
hook's. The host calls the hook once, under the lock, after it finalized the wallet session and before it opens any
store of its own. It passes the finalized `session`, the TP-1 `binding`, the factory's `lease` and
`observeIdentity({ signal, timeoutMs })`. That observer resolves the chain identity of the port's current connection
decision, or `undefined` when there is no authenticated decision. It waits at most `timeoutMs` and never more than
10,000 ms, then rejects `tp1_authority_timeout`. Register what the hook opens with `lease.register`: it closes before
the wallet session. A hook that throws, or a result with a missing, extra or malformed member, fails the start with
that error, and the host closes the hook's registrations, the wallet session and the factory's registrations, then
releases the lock.

```js
const hostWithHook = await startSellerHost({
  dataDirectory,
  buildCapabilities: async (lease) => ({
    ...factoryCapabilities(lease), // every capability above except the hook's five
    afterFinalize: async ({ session, binding, observeIdentity, lease }) => {
      const vetStore = openVetStore(lease.dataDirectory); // the operator's own writable store
      lease.register(() => vetStore.close());
      return { agreementAnchor, railAuthority, sessionAdmission, readCommitmentReceipt,
        demDeliveryContext: createContext({ session, binding, observeIdentity, vetStore }) };
    },
  }),
});
// factoryCapabilities, openVetStore and createContext are the operator's own builders.
```

The lease's three readers are synchronous and read only. They answer only while the host holds its state: from
the point in startup where the host binds them until `close()`, or the cleanup of a failed start, begins. Outside
that window `sellerSessions.durableSessionOf(jobId)` and `admissionBuyerForJob(jobId)` answer `null` and
`admissionBuyerLookupReady()` is false. `sellerSessions.durableSessionOf(jobId)` answers the agent's read-only
copy of the job's durable session, or `null` when there is none; it reads no chain. `admissionBuyerForJob(jobId)`
reads the job's current context admission row on every call. It answers the buyer's 0x address only for a row of
that job, this seller and this exact Listing pin that is admitted, running, or settled with a successful context.
Any other row answers `null`, as does no row: an intent, a compensating or aborted row, a row settled without
success, or one whose buyer is not a well-formed claim. The buyer access then refuses that job
`buyer_access_closed`. A compensating row still keeps its hold and its slot; only the host's own cleanup reads that
row's two Vet addresses then, through a passive reader no caller is given. It takes an address as never signed for
only when the seller's journals and its approval ledger both show it. A host with an operator's own or wrapped
artifact anchor has no such reader: its cleanup reads them like any other caller. `admissionBuyerLookupReady()` turns
true once the host binds the reader, whatever a row answers. The host binds it as soon as its transport store is
open, before the agent restores the sessions an earlier run kept and before it serves any request, so a restart
can read a kept job's buyer.

Before the wire opens a signed request, the host checks the buyer's own
signature on it (the buyer wallet's on a delegation, or the buyer's on a direct
request). A signature that does not verify is refused
`peer_delegation_signature_invalid` or `peer_signature_invalid` (401) before
any authority read. One that does relates the buyer to that job for that
request only; the host's reader also relates the buyer of a context admission
that is still open. Discovery is answered for the seller's own claim only.

The host keeps three state directories under `dataDirectory`: `seller/`,
`transport/` and `wire-journal/`, the wire request journal, opened with a 300 s
lease. `kit-format.json` (`{"format":"dacs-kit-data/tp1-1"}`) is written first, on
a directory that holds none of them. Right after it the host creates and syncs
`effects/`, the effect boundary's history, before it finalizes the wallet
session; a failed sync refuses startup. A directory that holds any of the three without
that marker, or with another one, is from an older kit format and is refused
with `kit_store_format_unsupported` (`reason` `missing-marker`, `unknown-format`
or `unreadable`); nothing is migrated. A transport store that still has the
tables an earlier version created and the kit no longer uses (`peer_slots`,
`peer_transactions`, `peer_nonces`, `peer_nonce_retention`, `kit_context_reservations`) drops them when they are all
empty, and is refused with `kit_store_format_unsupported` and left unchanged when any holds a
row. A new transport store over a
`wire-journal/` that already holds `k-` or `o-` files is refused with
`kit_journal_accounting_mismatch`, and nothing in the journal is changed.
A store that already exists is checked against the journal on every start,
before the host listens. Each nonce key must match an accounting row or a saved
request on a retired order's indexed line. The seller reconciles charges left
in progress and returns each completed operation's outstanding slot once.
Folders of earlier trial builds must be finished or emptied first.

If stderr says `Seller order` followed by the job ID and `held`, keep the order's
records and follow the message.

- If cleanup asks for saved wire answers and commitment proof, restore that
  evidence from a verified backup and retry cleanup. The seller checks the
  order again before returning its place.
- If startup names a saved request line, the order has already retired.
  Restore the line and its matching index from a verified backup and restart.
  Keep the accounting store and request journal together.

If the journal cannot be read in full or a key has no matching record, the host
starts unready and leaves the records unchanged. It writes the following to stderr.
`seller-state: not accepting new purchases: kit_journal_accounting_mismatch: <cause>`.
The cause is a code and a detail, for example
`seller_replay_guard_invalid: STORE-ENUMERATION-INCOMPLETE`. It says the journal
and the store do not agree, or the journal cannot be read whole; it may name a
key, an operation or a job, and names a file only for an operating-system read
error. The operator restores `seller/`, `transport/` and
`wire-journal/` to one consistent copy (the same backup, or the same running
host), then restarts; each start checks again. Only when the cause is an
operating-system read error that names a file does the operator repair that file
instead.

If startup refuses with `seller_state_missing_database`, stop the seller, restore `seller/`,
`transport/` and `wire-journal/` from one consistent copy and start again so the buyer can retry for the same delivery.

Signed effect routes reserve through one reservation coordinator, which commits
accounting before the wire journal publishes their attempt. A final answer
completes the operation and returns its route slot when its reservation holds one (a
general unit has no slot to return); a later request is answered
from it, after the existing source checks. A `waiting` proposal that kept no work
ends the attempt without an outcome, and the next request recovers at once, the
agent reconciling first. A payment answer that says the payment is in progress,
a `held` payment or evidence whose delivery is not done, ends its attempt the
same way and is not stored: waiting for a transfer is not a crash, so it spends
none of the 16 attempts below. An operator's answer is waited for in the same
way. An ask of a payment claim ends about 3.5 minutes after the claim began; an
order's first claim does not ask. The claim answers `held`, and a later claim
asks again. While other paid orders wait, the order that has waited longest asks
first; it keeps its place while its buyer claims at least every 5 minutes. The
order of waiting is not stored: after a restart the orders line up again as
their buyers claim. A
write approved near the end of its ask still signs, sends and waits for its
inclusion, by default for up to 120 s; that can outlast the claim's lease and
spend one attempt. A payment that kept nothing (`indeterminate` before the
evidence checkpoint, or `rejected`) also ends without an outcome. An
uncertain or open attempt stays open, as does any other answer or refusal while
payment work is unfinished: a request inside its 300 s lease gets `seller_effect_pending`
(a delegated payment command gets `payment_in_progress` instead, below),
and the first after it recovers, spending one of 16 attempts at each lapse; after
16 lapsed attempts the operation answers `seller_effect_unresolved`. A final
payment answer is stored only after its sources are read again, and returns the
purchase's remaining capacity once. Signed reads create no reservation rows or
journal files.

An operation is one job's request on one route. Its binding is the profile,
buyer and Agreement hash it was first reserved under. Once the operation has
completed, a later request under the same binding whose body passes the host's
body checks is the same operation, not a new reservation. A body the checks
refuse, such as a proposal with a changed `proposalHash`, is refused 409
`peer_proposal_mismatch` before the journal is consulted. A completed proposal
gets the stored answer, and the agent is not called again, even when the new
body differs in a field the checks do not read, such as the signature inside the
buyer presentation. A completed commitment is read back with the new request's
body, and a completed payment whose stored answer reports delivery is put to
the agent again with that body. The stored answer goes only to a request with the
buyer's transport signature under the same binding. The host checks the header,
signature, buyer and Agreement hash before it reserves: a missing header, or one
whose encoding or outer envelope shape is invalid, gets 401
`peer_envelope_invalid`. A payload with exactly the other required fields but no
profile gets 409 `tp1_profile_missing`; a payload with any other field missing
or extra gets 401 `peer_envelope_invalid`. A header
that decodes to something other than JSON gets 401 `wire_json_rejected`, a signature that is
malformed or by another key 401 `peer_signature_invalid`, a header signed over
a different body 401 `peer_request_mismatch`, and another buyer or Agreement
hash 409 `peer_agreement_party_mismatch` or `peer_agreement_mismatch`. The
reservation then refuses a signed request sent again with 409
`peer_request_replayed`. The agent's own refusal of a different proposal for a
job applies only before the proposal has completed; after that, the agent is
not asked.

`buildUnsignedIdentityBundle`, `attachIdentityPresentation`,
`buildListingDraft`, `listingSigningMessage` and `attachListingSignature`
build the signed Listing; a wallet signs the returned messages. A buyer
builds its presentation with `buildUnsignedIdentityBundle({ address,
presentedAt, sessionNonce })`, where `sessionNonce` is the challenge the
seller issued. For a Listing pass `sessionSeed` instead: the nonce is then
derived from it. Only under the private two-sided profile has a Listing's identity
no `sessionNonce`; there the three Listing functions refuse a draft that has one
with `listing_identity_session_nonce`. `createPaymentEvidenceWalletJournal` composes the payment
evidence anchor and `reconcilePaymentEvidence` from the operator's wallet
(below), or, with the production wallet session, from the session.
`validateListing` reads a Listing through the core SDK and resolves its rail
from a `railAuthority` (or, for tests only, `simulatedFixture: true`).
`agreementInput`, `listingPin` and `contributionVerifier` are the Agreement
derivation both sides perform, the Listing pin an Agreement names and the
check of a party's Agreement contribution; `SellerAgentError` is the seller's
refusal with its stable code and HTTP status. The other root exports are the
parts the host composes, for operators who compose their own:
`createSellerHttpHandler`, `createSellerTransportStore`,
`createSellerContextRoute`,
`createWireSellerContextRoute` (the context step on the wire),
`createSellerAuthorityReader` (the host's TP-1 authority reader),
`createSellerWalletSession` (the host's production `walletSession` port),
`openVerifiedEnrollmentReader` (a node-signed enrollment source) and the buyer
side `createSellerAgentClient`. The host
answers every route through the wire, under the wire domain with a TP-1
profile in each request, and refuses a request signed under the transport's
old domain. `createSellerAgentClient` sends unsigned requests only: it refuses
an `authentication` option (`seller_client_signing_unsupported`), so it never
signs. A buyer that signs its requests uses `@kynesyslabs/dacs-client`. A host mounts the Vet and Agreement context
route on the wire by passing `{ ...createSellerContextRoute({ ... }), ...createWireSellerContextRoute({ ... }) }`
as the `context` option of `createSellerHttpHandler(agent, { wire, context })`;
`wire` is a `createWireContext` context made for the same agent, and the handler
refuses the removed `authentication` option. Without `handleContext` from
`createWireSellerContextRoute`, the context path is not found. The handler's
`agent` comes only from `createSellerAgent`, the incomplete
constructor that stays outside the root API, as required by
[PROFILE.json](PROFILE.json), and is not a stable API.

The package root exports `startSellerHost`, `createOperatorBuyerAccess`,
`buildUnsignedIdentityBundle`, `attachIdentityPresentation`,
`buildListingDraft`, `listingSigningMessage`, `attachListingSignature`,
`validateListing`, `agreementInput`, `listingPin`, `contributionVerifier`,
`SellerAgentError`, `createPaymentEvidenceWalletJournal`,
`createDeliverableWalletJournal`,
`createSellerHttpHandler`, `createSellerAgentClient`,
`createSellerContextRoute`, `createWireSellerContextRoute`,
`createSellerTransportStore`, `createSellerAuthorityReader`, `createSellerWalletSession` and `openVerifiedEnrollmentReader`. The kit's other modules
are internal to the package and cannot be imported from an installed copy.

`deliverableProducer` is called repeatedly during preparation, verification and
recovery. It must synchronously return identical JSON for the same Agreement,
Listing and settlement, including after restart. Persist application-generated
content before returning it. A Promise is refused as `deliverable_producer_async`.
The operator supplies `deliverySchemaVerifier` for the exact signed schema URL;
unknown schemas refuse construction before any Agreement can be signed. Its
`verify` may be async and must return `{ disposition: 'valid' | 'invalid' |
'indeterminate', reason? }` after checking the actual payload against that schema.
An `indeterminate` verdict retains its reason and holds preparation for retry,
including after restart, without consuming the delivery permit. An `invalid`
verdict remains a preparation failure. This kit prepares inline public storage
payloads only. The native host requires an explicit `expectedSizeBytes` in the
signed Listing before either party Vet is written. Pass it to `buildListingDraft`;
it is the exact UTF-8 byte length of the canonical JSON payload, not an estimate
or an upper bound. It must fit the report's job/Agreement/settlement bindings
and must not exceed 16384 bytes (`MAX_STORAGE_ARTIFACT_BYTES`, the capacity of
the one storage CREATE that carries it). Listings without a size remain valid
general DACS Listings but need a different delivery profile. DACS-4 §9.6.1
requires an extended pointer above 128 KiB; this profile has no pointer
publisher and refuses a larger Listing before any Agreement is signed. An actual
producer output that exceeds the limit or differs from the declared exact size
holds preparation for retry without consuming the payment permit. After fixing
the producer, retry the same payment claim; do not collect another payment.

`artifactAnchor` publishes native artifacts for the seller named by `writer`.
Its `publish({ logicalAddress, artifact, artifactKind, authorize })` must check
`authorize()` immediately before retaining a CREATE intent and must durably keep
the signed transaction before sending it. The party Vet provider also passes
`awaitInclusion: true`, which requires an `authorize` callback. For a newly
issued CREATE, the first pending readback can trigger `recoverStorageWrite`
when a resend is authorized and due. While the result stays pending, the
anchor waits up to five seconds between reads until 30 minutes from the
saved `issuedAt`. It checks `authorize()` after each wait and skips the next
read if the check throws or returns anything other than `true`.

These polls never sign, ask the wallet or send the CREATE again. After a
restart, `publish` with `awaitInclusion: true` resumes an issued CREATE's
watch without resending only while that interval is open. The watch holds
the publication locks, including the wallet nonce lock.

The watch can stop polling a pending CREATE early. It needs the signed reference
block `S` (`content.reference_block`) and the confirmation height `R`
(`referenceBlock`) from a pending readback for the same hash. A clean, writable
profile for the qualified legacy build (`e6af8f40`) has no last block for
this check. On other profiles the watch asks `getNetworkInfo` at the start
of each check. The reply must give a boolean (either value) for
`forks.referenceBlockRoom10.activated` and no other `referenceBlockRoom*`
entry.

The watch reads confirmed blocks from `max(S, R) + 11` back through `S`,
including both ends. If `R > S + 11`, it checks only the last block and
leaves the decision to the full proof. Otherwise every block must omit the
CREATE hash. `getAddressNonce` must report a seller nonce below the CREATE's
nonce and the final `getTransactionStatus` must answer `unknown`. When present,
the nonce's `blockHeight` and the status's `checkedThroughBlock` must each
reach the last block. A missing reference, an unclear rule or a failed read
leaves the check undecided. If the check sees the hash in a block, a nonce
that has reached the CREATE's nonce, or an `included` or `failed` status,
it leaves the rest of this watch to ordinary readback. An early exclusion
stops polling and returns an indeterminate result. The write stays held.


When the scan finds no listing and both final reads pass, `publish` returns
`indeterminate` with `noResend: true`. The write remains held for readback.
Ending the watch, even at the time limit, keeps the wallet and account number
reserved and gives no authority to sign or send again.
Release needs a separate saved proof. See
[A write the node lost](#a-write-the-node-lost).

`readBackRecords({ jobId, buyer })` checks both parties' Vet intents without
signing or sending. It requests a fresh passive read for each retained intent.
It answers `absent` when neither intent exists, `present` when both reads
return `present`, and `indeterminate` for other combinations.

`readRetained({ logicalAddress, artifactKind })` normally answers `absent`
when there is no seller intent. It can also report absence for a closing
intent or one classified as unsigned. A `present` answer binds the retained
artifact, receipt, native transaction reference and signed projection.
`verifyReceipt` checks those bindings independently. Retain one logical
record per address and reconcile an uncertain send from its original transaction.
`readRetained` takes an optional second argument `{ resend, authorizeResend }`
(`resend` defaults to `false`: a plain read only reads back and never sends the
retained transaction again). The seller passes `{ resend: true, authorizeResend }`
only where the read has authority to write (delivery evidence publication on, a
commitment that is not readback-only), with `authorizeResend` the same seller-state
check that authorized signing; the capability asks it again right before the send
and sends the original bytes only when it answers exactly `true` and they are due
(see [A write the node lost](#a-write-the-node-lost)). A `resend` that
is not a boolean, or `true` without an `authorizeResend` function, is refused.
A passive read (the default) writes nothing before the source authenticates the
transaction's inclusion: a seller intent that holds no hash keeps the hash and
signed bytes it found in the journals as local values, and a pending or failed
read leaves every journal row, including `demo/recovery`, as it was. Only an
authenticated inclusion saves that checkpoint. An eligible active read asks `authorizeResend`
under the recovery lock and after the node qualification check, so authority that
closed during that check sends and records nothing.
`read` takes the same options. The seller's restart of a submitted Deliverable
passes them (with the same check) to the native delivery `read`, so a Deliverable
CREATE kept before a crash that is still pending is sent again when it is due; every other
read of it is passive. The agent durably records `commitmentPublishAsked` before calling `publish`.

The watch can stop polling a pending CREATE early. It needs the signed reference
block `S` (`content.reference_block`) and the confirmation height `R`
(`referenceBlock`) from a pending readback for the same hash. A clean, writable
profile for the qualified legacy build (`e6af8f40`) has no last block for
this check. On other profiles the watch asks `getNetworkInfo` at the start
of each check. The reply must give a boolean (either value) for
`forks.referenceBlockRoom10.activated` and no other `referenceBlockRoom*`
entry.

The watch reads confirmed blocks from `max(S, R) + 11` back through `S`,
including both ends. If `R > S + 11`, it checks only the last block and
leaves the decision to the full proof. Otherwise every block must omit the
CREATE hash. `getAddressNonce` must report a seller nonce below the CREATE's
nonce and the final `getTransactionStatus` must answer `unknown`. When present,
the nonce's `blockHeight` and the status's `checkedThroughBlock` must each
reach the last block. A missing reference, an unclear rule or a failed read
leaves the check undecided. If the check sees the hash in a block, a nonce
that has reached the CREATE's nonce, or an `included` or `failed` status,
it leaves the rest of this watch to ordinary readback. An early exclusion
stops polling and returns an indeterminate result. The write stays held.

`retainedSignedCreate({ logicalAddress, artifactKind })` is optional. It returns
the original signed CREATE of one of the seller's own verified writes from the
anchor's own journal, or `null`; it reads nothing from the node and writes
nothing. The stock devnet anchor and the wallet-session anchor have it. A host
started with `publishSignedCreates: true` puts that CREATE for the job's
commitment in the commit answer, under `publicSignedCreates[logicalAddress]`.
A payments answer that reports its delivery `delivery-ready` or `delivered`
carries the job's Deliverable CREATE and the job's delivery evidence CREATE
(`dacs4:evidence:<job>`) the same way.
The buyer authenticates those bytes on chain itself and can then confirm the
commitment, and read the Deliverable and its evidence, without asking the seller
again. `dacs-seller start` always runs its host with this option. Without
the option no answer carries an entry, and a buyer can neither confirm the
commitment nor read the Deliverable through that host.
When the anchor holds no such record the entry is left out. When a lookup
throws, the commit or payments answer is refused with
`503 signed_create_unavailable` and nothing is stored; the buyer sends the
request again after the attempt's lease ends.
After that, a plain `absent` or `indeterminate` read holds the commitment. Only
the actual object returned by `provenUnsignedAbsence(reason)` authorizes another call to publish.
`provenUnsignedAbsence` is internal to the kit, and a custom capability has no
supported way to produce it from an installed copy. Before such a call,
the operator must first prove from its complete durable publication and wallet
journals that no signed CREATE for this address can land. A missing name-index
entry, an RPC failure, or a copied/serialized proof is insufficient. A retained
attempt from an older version without this marker is conservatively treated as
already asked. Read-only recovery never initiates publication, even with proof.
The same holds for a CREATE the node refused or lost: once an active read has
proven that it never ran and its own execution window has passed (see
[A write the node lost](#a-write-the-node-lost)), the read returns
the object made by `deadRefusedCreate(reason)` (`isDeadRefusedCreate`, same module;
`mayPublishAgain` accepts either proof). The seller then publishes the Deliverable,
the delivery evidence (when publication is on) or the commitment again,
through the same authorization check as the first send, and the anchor records
the replacement (`supersedes`). The original number must still be next.
The seller can replace the write at that number up to three times. Without the proof
the read stays `rejected` or `indeterminate` and signs nothing. The nonce there is
a safe integer, not a numeric string. The replacement may differ from the lost intent only in the
fields the seller stamps again on each attempt (the commitment's `createdAt`, and
the signature over it); any other difference stays a `conflict`, as does a
different artifact for the address while the refused CREATE is still live or
uncertain. The replacement of a commitment has one content from the moment its row is
saved, before the wallet is asked. A later request publishes that saved record with its
saved `createdAt`, and not its own. That request then ends `commitment_failed`; the next
one reads the published record back and commits. A row that does not hold the whole
content is held: its reason says that the content is not known, and nothing is signed.
Keep both journals across restart; losing or rolling them back invalidates the
proof. Without a valid proof after a failure before signing, the commitment
remains held until the operator can reconcile it.

The seller checks every reply of the `nativeDemDelivery` operations against fixed
limits: 256 KiB, 32768 values, 80 levels deep and 16384 entries in a list. These
cover any Deliverable the seller can send. A reply over a limit is answered as
`indeterminate`, never as absent. A reconcile, read or verify that takes longer
than 30 seconds is also answered as `indeterminate`; a missed deadline does not
prove that nothing was written. A submit has no deadline. The caller gets a
checked JSON copy of a reply.
For `provenUnsignedAbsence` and `deadRefusedCreate`, that copy retains the
process-local proof. Missing reasons become empty text; errors and
message-bearing objects use their name and message; function and symbol
reasons become text. Other reason values must pass the JSON reply limits.

### Checking a storage write

For a fresh read of a record the seller asks for the CREATE's status before and
after it reads the block that includes it. When the node reports
`resultCommittedInBlock`, it must name the following block, and the node must
have checked through that height. A pending result, a block mismatch or an
unreadable status leaves the read undecided; a later read checks again.

A node that omits the field is accepted by the default policy when it reports
inclusion in the expected block. A selected network profile can require the
recorded result.

### Seller receipt

Every ordinary `committed` answer of `/dacs/v1/commitments` carries
`sellerReceipt: { agreementHash, reservedMaximumOs }`. `agreementHash` is the
hash of the exact signed Agreement. `reservedMaximumOs` is the most the buyer
reserves for this purchase: the Agreement price in OS plus `payFeeCeilingOs`
plus `anchorFeeCeilingOs` from `receiptFeeCeilings`, as canonical decimal OS
text. The wire response signature covers it with the rest of the answer. A
fresh answer and a read-back of a retained commitment carry the same receipt,
and a stored answer is replayed only while its receipt still matches the one
the seller declares now. An early `commitment-held` answer carries none. The
receipt is a declaration on the wire answer only: the Agreement, the commitment
record and every transaction are unchanged. The host refuses to start without
both ceilings; the SDK sets no default and infers none.

The buyer opens Pay only when the Pay's debit, the price plus the network's
current fee for one native write (the wallet's 1 DEM gas plus the node's
fees), is no more than `reservedMaximumOs`. So `payFeeCeilingOs` should cover
that fee; if the two ceilings together are below it, every Pay is refused.
The buyer also refuses a receipt above its
own price plus fee ceilings, or above its mandate cap. Its ceilings need not
equal the seller's.

### Early commitment

On an own-network profile (`networkProfile.kind` set to `rig`), set
`"commitOnSignature": true` in the seller configuration or return
`commitOnSignature: true` from the capability factory. The host mounts
`/dacs/v1/commitments/signature`. There the seller signs and publishes its
commitment CREATE as soon as it holds the buyer's exact signed Agreement
CREATE, before that CREATE is included. Any buyer the host admits can use the
route. The agent keeps at most one unresolved early commitment per buyer. A
new request can release that place when both records are final or the chain
proves that the signed Agreement cannot land. In the latter case the job
closes. The seller may still spend a write fee for each such buyer. Allow
85 reservation units per purchase. With the setting off (the default) the
route answers an unsigned 404 and a purchase uses 68 units. The marker in the
data directory records whether early commitment is on; the switch goes one way
only:

- New directory, setting unset or `false`: saved as off (route unmounted, 68 units).
- New directory, setting `true` (own-network profile required): saved as on (route mounted, 85 units).
- Existing directory saved as off (no early commitment in its format marker): unset or `false` keeps it off; `true` (own-network profile required) switches the marker atomically to on once, under the host lock. Old open orders keep their four slots and use the ordinary commitment (early commitment returns `signature_commitment_disabled`), while new orders get five slots and 85 units. The marker is switched before the later start steps, so if a later step fails on that start the folder is already marked on.
- Existing directory saved as on: unset or `true` keeps it on (removing the setting does not turn it off); `false` is refused with `commit_on_signature_invalid`.

The HTTP handler defaults to 120 general requests per minute and eight concurrent general requests, public status checks included.
Its limit options are `maxRequestsPerWindow`, `rateWindowMs`, `maxConcurrent` and `bodyTimeoutMs`.

Use a front end with a per-client limiter for a public host.

On a delegated host, a request with a live claim or purchase code uses the allowance of its own order.
The seller serves `/dacs/v1/sessions/replies` only for an order with a saved two-sided profile.
For these polls a live capability for that same job selects its refusal counter. Guessed codes count against the connection.
Each counter allows 20 refusals per minute. After
approval expires, the buyer of a signed Agreement can still report a payment, look up the report's answer and retrieve the delivery.
The seller checks the purchase and the request, including after a restart.

## Listener modes

`listener` is required and there is no default mode. No other option and no environment variable changes it.

- `proxy`: the host listens on literal loopback (`127.0.0.1` or `::1`) over plain HTTP. A reverse proxy that
  terminates TLS for the Listing's origin forwards requests to it. The host answers loopback sockets only.
- `tls`: the host listens on an IP address with the operator's certificate and key (PEM text or a `Buffer`) and
  serves HTTPS itself. `start` refuses a certificate and key that are not a usable pair. A client gets 10 s to finish
  the TLS handshake.

In both modes `publicOrigin` must be an endpoint the wire accepts (`https://` and an authority, nothing after it) and
must equal the Listing's `seller.publicEndpoint` byte for byte; otherwise start refuses with
`listener_origin_mismatch`. A malformed `listener` refuses with `listener_invalid`. Both refusals come after the
state lock and the capability factory, and before any socket or state of the host's own is opened.

A host that cannot listen on its address refuses with `listener_unavailable`, once it has closed what it opened and released
the state lock. Its `reason` is `address-in-use` (another process holds the port), `not-permitted`, `address-not-available`
(this machine does not have the address) or `other`. `dacs-seller start` prints the code and the reason and exits 1.
If something it opened cannot be closed, the start refuses with `host_start_unsettled` instead and keeps the state lock.

The host serves a request only under the `Host` that `publicOrigin` names (its authority, compared without regard to
letter case, and with `:443` added when the authority names no port). A missing, repeated or other `Host` is answered
421 `host_not_served` before the body is read; `X-Forwarded-Host` and the other forwarding headers are never read. A
repeated `content-type`, `content-encoding` or peer header is answered 400 `duplicate_header` before the body is read.
A reverse proxy must therefore pass the public `Host` through.

In `tls` mode the host has no per-client limiter. For a public deployment, use a front end with a per-client limiter.

## Readiness

The host takes a new purchase (a challenge, a first context request, a new proposal or commitment) only while none of
these causes holds:

- `draining`: `drain()` or `close()` has begun.
- `kill_present`: `<dataDirectory>/KILL` exists, or the host cannot inspect it.
- `journal_unavailable`: the wire journal's directory is gone, replaced or unreadable.
- `kit_admission_cleanup_pending`: a context row has unfinished cleanup: a hold release or policy call still pending, or
  a cause a sweep recorded. A step that is still running under its job lease does not count. This
  holds for every buyer until the cleanup clears, including the moment between an ordinary completed context and the
  release of its hold. A compensating row does not count unless its policy call is pending: it holds back only its own
  order, and its units and its slot stay taken until it is proven that nothing was signed or saved for that order, or
  that each record signed for it landed with a final receipt or can never land.
  `doctor` reports such a row under this name.
- `kit_journal_accounting_mismatch`: the startup reconciliation found that the journal and the store disagree.
- `kit_capacity_drain`: a new purchase's whole allotment does not fit, or the wallet journals have no room for all the
  records of one more order. `doctor` shows which journal is short.
- `deployment_record_ending`: the time is past `newOrdersUntil`. For a DEM Listing, `startSellerHost` (and `start`) caps it
  at the deployment record end minus the deadline and 26 h, see [The deployment record's 30 days](#the-deployment-records-30-days).
- `execution_window_unproven` means the verified deployment lacks a reviewed build with a proven execution window.
  The seller refuses new challenges and new delegated begins. Stored begins and committed orders can continue.
- `kit_operation_guard_off`: the operation guard was switched off after the host started.

While one holds, a new purchase is refused `seller_not_ready` (503) and discovery says `ready: false`. Work the host
already retains goes on: an accepted context, a purchase stage with its allocation, payments and reads. KILL also
refuses every effect `seller_stopped` (503); drain refuses only new purchases.

`close()` keeps the listener serving while a request it already dispatched is still running or owes its response, for
at most 15,000 ms, so a retained stage sent meanwhile can finish. An idle host closes at once, and
`close({ deadlineMs })` skips the window. This window is for an
embedder that calls `close()` with requests in flight. SIGINT and SIGTERM set the process stop flag instead, and effect
stages then refuse `seller_stopped`.

Once the requests in progress have settled, `close()` closes the host's effect gate. `close({ deadlineMs })` stops taking
requests and closes the effect gate at once, before it waits for discovery or for any request. The host's effect boundary and its wallet check that gate last before every signature and
transmission, so from then on each effect is refused `seller_stopped` with `reason` `'host-closed'`. That refusal records
no suspension, and a send it stopped before the request went out is recorded withheld, not unknown.

### The deployment record's 30 days

The seller writes on chain only while the package's deployment record is at most 30 days old. After that `start`
refuses `deployment_unqualified`, and a seller that is still running writes nothing more on chain: it can deliver no order,
also none that is already paid. Installing a release with a newer record is the only way on; the orders are kept until then.

So the seller stops taking new orders while there is still time to finish the open ones: from the Listing's order deadline
(`deadlineSecAfterCommit`) plus 26 hours before the record ends. A new order is then refused `seller_not_ready` (503) before
anything is signed, and readiness gives `deployment_record_ending`. A session begin with a new request ID is a new order too. The order's
own time counts too: an order from a buyer whose clock is ahead is refused `context_generated_at` (409) once that time is past the last
one. Open orders go on, and so does a session begin that is already stored. A Listing whose deadline is so long that no order fits takes none.

`doctor` passes its `node-qualification` check with `deployment_record_near_expiry` and `daysLeft` from seven days before the
end, and `dacs-seller status` always shows when the record ends. Once it has ended, `status` says that paid orders are kept and wait
for the update, and that buyers do not pay again. Install the newer release before new orders stop, on the same data directory, and run `start` again.

### Room in the wallet journals

The seller keeps room in its wallet journals (`node2-transport.sqlite` and `seller-artifacts.sqlite` in the data
directory) for the orders it has accepted: every record an open order may still need, with a resend of each. A new order
is accepted only while all the records of one more order fit beside that room, in rows and in bytes, and the disk has
space for them. Otherwise it is refused `seller_not_ready` (503) before anything is signed, readiness gives
`kit_capacity_drain`, and the seller writes one line to stderr when that starts. Open orders go on. The buyer has signed
and paid nothing and can ask again later. Payment evidence for a paid order needs no free room and is always accepted.

The room is worked out from the stored rows each time it is needed, so it is the same after a restart. A record that needs
more than the room kept for it is written only in room that no other open order and no Listing holds. Until there is some,
it is refused `seller_wallet_journal_full` with nothing signed, and can be asked for again.

`doctor` reports this in its `wallet-journals` check: `ordersFit` (how many more whole orders fit), `short` (what limits
that number: `history`, `native`, `artifact` or `disk`), `freeDisk` in bytes, and one `item` line per store with its used,
kept, free and allowed rows and bytes. It reads the journals and changes nothing, also while the seller runs.

- `PASS`: ten or more orders fit.
- `PASS` with `few_new_orders_fit`: fewer than ten fit. Answer the open approval questions and let the open orders finish.
  When `short` is `disk`, free some disk space.
- `FAIL` with `not_accepting_new_orders`: no order fits. The seller takes no new order until room is free again; the same
  steps apply.
- `FAIL` with `wallet_journals_unreadable` or `open_orders_unavailable`: the journals or the stored orders could not be read; the
  detail names why.

Never delete, edit or replace a journal file to make room. The journals are what keeps a record from being signed or sent
twice.

## Discovery and health routes

The host serves four public GET routes from the readiness above. They are unsigned (discovery carries its own signature),
answer `application/json` with `cache-control: no-store`, and refuse another method (405) or a request with a body (413).

- `/.well-known/dacs-seller.json`: the discovery document, signed through the key's read-only discovery role. The host
  keeps it in memory and signs a new one when readiness changes or half of its 10-minute lifetime has passed. It never
  serves a document with another `ready`, with less than 30 s left or issued in the future. A signing failure, or a
  signing attempt that takes over 10 s, answers 503 `discovery_unavailable` and writes one line
  `seller-discovery: <code>: <cause>` to stderr. Each GET checks the current TP-1 connection and discovery authority
  again before it serves a document, a kept one included.
- `/health`: 200 `{"serving":true}` while the host serves, also under KILL.
- `/ready`: `{ ready, causes }`, 200 when ready and 503 otherwise.
- `/status`: 200 `{ ready, causes, listingPin, discovery }`, where `discovery` is the kept document's
  `{ issuedAt, expiresAt }`, or `null` before one is signed.

The health bodies stay under 1 KiB and name no job, buyer, path, key or count. A monitor needs no more than one
probe every 10 s. A local probe must send the public `Host`, or it is answered 421.

## What the host does and does not do

- A start can be cancelled. Pass an `AbortSignal` as `signal` with `abortDeadlineMs`, a positive whole number of milliseconds;
  either one alone is refused with a TypeError before the lock. When the signal aborts, the start stops at its next step, refuses
  every effect and request, and closes what it opened, newest first, waiting up to `abortDeadlineMs` for work it started. It then
  rejects `host_start_aborted`, with the signal's reason as `cause`. If that work has not ended by the deadline, or a closer fails,
  it rejects `host_start_unsettled` instead and keeps the state lock. The process that gets it must end before another start can
  take the state over. A signal that aborts after the start returned changes nothing; stop that host with `drain()` and `close()`.
- It stops every effect while an entry named `KILL` exists in the data directory
  (`<dataDirectory>/KILL`; any entry type, contents never read). Effect signatures and
  transmissions, challenge issuance and attempts, read-time CREATE resends, sweep row
  visits and every effect route refuse, the routes with a signed `seller_stopped` 503.
  Signed reads, discovery, refusals and readback stay available. A state read whose answer
  carries the Agreement co-signature answers the signed `seller_stopped` refusal instead.
  An entry the host cannot inspect counts as present.
  When an effect pass sees KILL, the operation guard switched off, or a stop check that fails, the operation it was about to act
  for is recorded as suspended under `<dataDirectory>/effects/suspensions/`. A paid order's own steps are the exception: the
  seller's signature over its payment evidence, the signature and send of its payment evidence CREATE, the signatures inside its
  delivery evidence, and the signed answer to each payment claim, verified or not. KILL or a failed stop check refuses these only
  while it lasts, and the buyer's next payment claim goes on with them. A buyer that received the signed `seller_stopped` answer
  first runs its `protocolRecheck`. The guard switched off suspends these steps like any other. A graceful host close records nothing, and neither
  does a pass that simply ran out of time. A stop seen while another pass is still running is recorded when that pass ends.
  A recovery check that could resend a retained CREATE queues a suspension when it sees KILL or the guard switched off and
  returns readback only; the record may still be pending when that read answers. For a paid order's payment evidence, Deliverable
  or delivery evidence only the guard switched off is recorded (`demo/recovery/<hash>`): KILL or a failed stop check delays that
  resend, and a later claim sends the same bytes when they are due. A stop that comes after the transport has saved the try,
  before it transmits, uses up that try: the next one waits for its gap. Payment evidence is sent again at most once, so it is
  then only read back.

  Removing KILL, restarting or enabling the guard leaves suspensions in place. Passive readback stays available.
  An ordinary request cannot resume a job stopped after signing, even if the stop came before confirmation
  or during a later attempt. An Agreement co-signature read or replay that observed a stop stays refused.

  - The buyer can explicitly resume one signed, unsent job CREATE with the scoped proof from
    `protocolRecheck({ operationId, token, resumeSuspensionId })`. The host checks the route, job, Agreement,
    operation, lane and transaction hash. A commitment or Vet withheld after confirmation requires this action,
    including after a restart. A commitment must still be open for transmission.
  - For a paid Deliverable or its settlement evidence, a verified late payment report or the seller's recovery
    of that paid order may also resume the matching CREATE once the stop ends. A payment claim can clear a
    stop before the first signature only when the suspension and the wallet history prove the write was unsigned.
  - A suspended Listing CREATE requires `resumeDevnetDemoListingPublication({ anchor, logicalAddress })`
    from `src/devnet-demo/listing.mjs`. This host exposes no command that supplies that anchor.

  When a job CREATE lacks confirmation or the node refused it, the order's next eligible request checks
  the original approval, signed bytes and complete dispatch history. If the wallet can prove it never sent
  the transaction, it asks for a current decision on the same bytes. The first retry waits ten minutes,
  the next twenty, then twice as long each time up to one day. The wait survives a restart. An earlier
  request adds no confirmation attempt or approval. A possible broadcast stays on readback.

  An accepted submission of the exact CREATE clears its suspension. A refusal or an ambiguous submission
  leaves it held. Bytes given to the node for checking keep their account number until the chain establishes
  the outcome. The order can advance the proof for an unused number by saving a closing block and checking
  the subsequent window. Only proof that the last signed CREATE can never run permits a separately approved
  replacement of an eligible job CREATE, up to three times. An original whose end stands only in the approval
  record is replaced once. Paid recovery can acknowledge that proven end for the old suspension.
  A closed commitment cannot be continued or replaced. Its own close must prove the number free.

  A Listing stopped at its signature pass stays refused for that draft. Change the draft to publish again.
  Suspensions recorded for `answer-`, `vet-signature-`, `presentation-`, `signature-`, `payment-evidence-*` and
  `demo/recovery/` remain in place. So do stops before a first signature, except for a paid order's payment evidence, Deliverable and
  delivery evidence CREATEs. The CREATE that replaces a released one is suspended as `demo/replacement/<hash of the released one>`,
  by the same rules. Leave `effects/suspensions/` as it is. Use `suspensionState` to list suspensions.
  An edited lane counts as suspended too. If the seller stopped after signing and no record kept the signed
  bytes, the job stays suspended. Later publications on that lane may have to wait. An unpaid job stopped
  before its first seller commitment keeps its capacity allocation.
- It fails closed on configuration. Top-level options other than `dataDirectory`,
  `buildCapabilities`, `signal`, `abortDeadlineMs`, `beforeListen` and `delegatedSessions`, and a
  relative, shared or symlinked data directory, are refused before any file.
  Unknown or missing capabilities, a malformed `listener` (proxy mode on a non-loopback host,
  a `publicOrigin` that is not the Listing's endpoint), a signer without its three roles, and a
  signer that does not control the Listing are refused after the state lock and the factory, before
  the host opens any state of its own; the factory's registrations are closed and the lock released.
  Two private stores also check the ancestors of their own paths: the party
  Vet store requires each ancestor to be owned by root or by this user and not
  be group- or world-writable (a sticky root scratch directory is allowed),
  and the wallet journal refuses a non-sticky ancestor that others can write. The host
  checks only the data directory itself — a private, real, 0700 directory
  owned by this user — not its ancestors, so place it where no other user can
  replace it.
  The other durable and transport stores validate their immediate store directories.
  Job capacity counts saved sessions and active reservations. An unsaved
  reservation is reclaimed only when its holder is proven exited; live or
  unproven holders continue to reserve capacity.
  One live process owns a data directory (`seller-state.lock`): a second host,
  in this process or another, is refused and its capability factory never runs; the lock of a process that is
  provably gone is taken over, and any doubt refuses until it is removed by hand.
  On macOS and the BSDs the boot is identified by `kern.boottime`, which a
  wall-clock step moves. After a step, the lock of a process that started before
  it and did not exit cleanly names another boot and is not taken over: confirm
  that no operator process runs, then remove `seller-state.lock` by hand.
  Holding that lock, the host recovers what a holder that is gone left before it
  serves: it releases every job lock row `releaseAbandonedLock` would release
  (never a live holder, nor one it reads as of this boot whose lease cannot be
  checked; after the clock step above, a holder of this boot reads as of another
  boot, so its row can be released),
  logging one `seller-state: released the lock on job ...` line per row, closes
  the challenge validations it left as lost, and ends every context admission it
  left running: a row whose outcome the wire journal holds is settled from it,
  and any other is compensated, which releases its hold and slot once each Vet
  address shows no signed write, a Vet that landed (its receipt finalized and
  verified), or a refused CREATE that can never land; a Vet write whose outcome
  is still unknown keeps them. Saved sessions, effects and settlements are not
  changed. A lock row the host
  cannot release stays busy until the operator releases it.
- Every request must carry a buyer transport signature over its method, path
  and body, for this seller and Listing; unsigned or mismatched requests are
  refused before the agent runs. Every route (the challenge, the context step,
  the Agreement proposal, Agreement state, commitment (`commitments`, and
  `commitments/signature` when enabled), payment and bundle routes, including the
  buyer-copy read) opens its requests through the SDK's `./wire` (domain
  `dacs-seller-http:v1`, the host's bound TP-1 profile and the tuple kept for
  the job); a request signed under the old domain is refused. Once a request
  has opened, the handler signs its answer, a refusal included, under that
  request. A refusal made before a request opens is sent unsigned: a
  connection that is not loopback (403), the rate limit (429), an unknown path
  (404), a method other than POST (405), a body that is not plain JSON (415),
  is too large (413), is interrupted or too slow (408) or is not a JSON object
  (400), and a request whose envelope or signature does not open. A request
  that opens but names another seller is refused 401 `peer_audience_wrong`,
  unsigned too: this seller signs no answer under it. If the signer fails, a
  refusal raised before any effect started is sent unsigned with its own
  status and code, and any other answer, a refusal of the context step
  included, becomes an unsigned 503 `operation_uncertain`. The wire request journal is the journal of every
  effect route, the context step included. The challenge route does not use
  it: it keeps its challenges in the challenge ledger, and when that ledger is
  full, issuing a new challenge first deletes just enough of the oldest
  challenges that have expired, were issued at least an hour earlier and
  belong to a job that has ended; if too few qualify, it refuses
  `context_challenge_capacity` 503 and deletes nothing. The two read routes
  reserve and store nothing. A job the seller holds nothing for gets a signed 404 `peer_unknown_job`
  (a payment, bundle or buyer-copy request gets 409 `peer_agreement_uncommitted`
  first), and a delegated request for one is refused
  `peer_delegation_agreement_required`. A state read of a job that has a completed
  context but no proposal yet is admitted against the Agreement that context plans:
  it is derived from the retained context input once the retained Vet records have
  been read back, and its job, parties, Listing and deadline are checked like any
  Agreement's. A direct state read whose records cannot be read back gets 503
  `seller_source_unavailable`; a delegated one gets
  `peer_delegation_agreement_required`. A payment, bundle or buyer-copy request
  continues a committed purchase only on the job's durable commitment and
  Agreement, admitted by the wire anew for each request, under the host's own
  signed Listing and with the commitment's receipt read now by
  `readCommitmentReceipt` (10 s deadline; its failure is `commitment_unverified`).
  Effects are journaled before they run, so a
  restarted host answers a completed request again and reconciles uncertain
  work through the agent's retained state. A commitment retry first reads back
  the original CREATE and publishes again only with proof that nothing was signed.
  Every read of a commitment or delivery evidence during such a readback has the
  10 s and 64 KiB limits. For a commitment, a read past either is an
  `indeterminate` answer (`causeCode` `timeout` or `reply-limit`, and `reader`
  for any other read failure, including the proof-of-no-intent read) and the job
  is released. For delivery evidence, any failed read (past a limit or not) holds
  the delivery as `evidencePublication: 'held-readback-only'` with the failure
  in `reason`, and the next claim reads it back again. A replay
  on any route but payments is read-only once its delegation or the request itself has
  expired, also when that happens while it waits for the job. It signs only its answer, sends no
  CREATE and saves no session state: it answers for a commitment the seller already retained and holds
  (`commitment_readback_required`) rather than adopting one. The readback can still save in the
  seller's wallet journal what the chain shows of a CREATE signed earlier: that it was
  included, and its verified receipt.
  Agreement state reads use isolated retained snapshots. A signed 200 on these
  routes is sent only after it is signed and the agent's settlement-credit
  check has passed (10 s deadline); otherwise the answer is `503
  operation_uncertain`.
  A payment answer that is not final is not cached as final:
  an `indeterminate` answer before the evidence checkpoint (a transfer not yet
  included, for example) keeps nothing, so the same claim reaches payment
  intake again; after the checkpoint a `held` answer, or a delivery that is not
  done yet, ends the attempt with no outcome: the next request recovers at once
  and runs the agent's retained work again (reading back first), and a
  different claim for the job is still
  refused (`peer_operation_conflict`). After the checkpoint the retained work
  alone decides what a claim may send: a readback that fails on a retry (a
  node or name-index outage) is a `held` answer with its cause
  (`nativeReadCode`). A claim whose effect a thrown error or a crashed host
  left uncertain runs again through reconciliation, from what the agent
  retained: after the checkpoint its retained work runs again; before it
  (a crash during the first claim) nothing was sent and every step is
  replay-idempotent, so the same claim runs again from its start, under the
  same gates. Either way the claim then goes back to the same retry, so a
  paid order is not stranded by a failure the seller can retry; a first claim that ran again from its start
  and kept nothing (a transfer not on the node, an underpaid one) is released
  as on the ordinary path, so the buyer's corrected claim reaches payment
  intake. Until a gate that refuses the claim (a closed buyer access, an
  unusable rail) passes again, its claims answer `503 operation_uncertain` and
  run again on the next one. Once the agent retains payment work for a job, no
  answer or refusal of any claim for it ends the attempt without an outcome: a
  different claim for the job is refused until it is delivered. A transaction
  hash is read as core payment
  intake reads it (lower case, with or without `0x`). Under a seller session
  delegation that has expired, the wire refuses the request before any route
  runs: a held claim and an uncertain one do not run again, since a run can sign
  and send. A completed payment is signed again only after its sources are read
  again, read only: the original transaction, the permit, the evidence, the
  Deliverable and the delivery evidence. A source that cannot confirm it answers
  `503 seller_source_unavailable` with its cause (`absent`, `changed`,
  `timeout`, `too_large` or `unavailable`) and the stored outcome stays. The same
  check runs before a final answer is first stored. A completed payment answers
  only its own claim: another transaction is refused 409 `payment_already_recorded`;
  another payer is refused earlier by the transport check as 409 `peer_payment_mismatch`.
  The Deliverable is submitted again only on an absence that is
  authoritative (the agent never asked for it, or the delivery reader proved
  nothing was signed); a readback that misses or fails holds the delivery. A
  seller signature whose signer failed released nothing, so the next holder of
  the job signs the same bytes again.
- The delivery capability owes that proof. The agent records a Deliverable
  submission and its fulfilment binding before it calls `nativeDemDelivery.submitAuthorized`.
  A present CREATE restores that binding during reconciliation, including for
  earlier checkpoints without it; its payload and receipt still need fresh
  authentication before delivery is ready. A submission that
  fails before anything is signed, or a host that dies between the record and
  the call, leaves a record with no CREATE, and only the capability can tell
  that from a CREATE it signed and lost. Its `read` returns
  `provenUnsignedAbsence(reason)` (internal to the kit, with no supported way to
  produce it from an installed copy)
  exactly when it can prove no signed CREATE for the address was sent or
  remains available to send; the agent then asks again, and the paid order is
  delivered with one CREATE. Any other answer (a miss, a lagging name index,
  an error, or a CREATE it signed that is not on the chain) holds the
  delivery and never submits again: a landed CREATE would be made twice. A
  `read` that never returns the proof strands a paid order after one failed
  submission. An operator-supplied `artifactAnchor` must return it from `read`
  for an address with no stored intent (`readRetained` reports plain absence
  there). For a stored intent with no hash or signed transaction, both readers
  must check the publication history before returning that proof. Keep the
  original artifact and wallet journals together.

  Before the last authorization checks for a publication, the seller marks the
  intent to record that the wallet may have been asked. The mark proves neither
  a signature nor a send. A later refusal for the same CREATE preserves that
  history. If the operator declines the first approval before the wallet request,
  the seller records the refusal without the mark.

  After a shutdown the seller checks the retained transaction history before
  deciding whether it can ask again. An `intent` without a mark is inconclusive.
  The seller also checks the history for `closing` and `unsigned` records. A
  refused Listing (`denied`) needs a new approval before publication can continue.
  If the history is incomplete, wait for verification.

  The package's reference implementation,
  `createDevnetDemoArtifactAnchor` (`src/devnet-demo/artifact-anchor.mjs`),
  is constructed only with the source capability of the seller's Node wallet
  (`createSellerNodeWallet`, below); `isDevnetDemoTransport`
  (`src/dacs/devnet-source.mjs`, the client's own check) refuses any other
  value. Every write it makes still passes the kit operation guard and the
  client's purchase admission. `publish` and the recovery resend run the wallet's `qualify`
  as a preflight; the effect gate runs it again. It also needs `runCreate` from
  `createSellerCreatePass` (`src/devnet-demo/create-pass.mjs`): each wallet
  CREATE, and each resend of a retained CREATE, runs after the kit effect
  boundary's checks, under its fence, inside one effect pass of the wallet
  session. That pass asks the lane's synchronous `currentAuthorization` check
  last before the signature and before each transmission, so `publish` needs
  `operationClass` and `currentAuthorization` for every artifact kind. The
  operator's approval of a CREATE is taken before that pass, on the exact
  request the wallet presents, while no wallet lane or fence is held, so no
  other publication waits for a manual `APPROVE`. In a payment claim the ask
  ends before the claim's attempt does, and the buyer's next claim asks again.
  A fresh CREATE needs a decision less than one hour old when it is signed.
  An open approval of a payment-evidence write is the exception and has no such
  limit.
  The hour starts at the answer and includes time spent waiting for locks.
  An expired approval is recorded as `approval-expired`. A retry needs a fresh
  decision and a commitment must still have more than 60 seconds left.
  The pass uses the approval once, only for the same request bytes.
  It refuses any other request as `not-authorized` before signing. A fee or
  fork change between the approval and the pass changes the bytes, so it is
  refused this way and the next publication asks the operator again. Publications of one seller
  wallet are prepared one at a time, but no lock is held while the operator
  decides, so another `publish` for the same wallet is prepared and asked
  meanwhile. The first then takes its locks again and refuses
  `approval_request_changed`, with nothing signed, when its stored intent
  changed while it was asked. A job's
  CREATE keeps its job lock while the operator decides, so another operation
  on that job answers `seller_state_busy` meanwhile. The anchor passes the
  approval to the kit boundary as `approvalRef`, so a CREATE whose approval is
  used up or released, or whose stop is first seen by the final synchronous
  run, is refused (`write-fee-cap`) right before it is signed. A stop before
  the pass refuses `seller_stopped` at `withFence`. It passes no `debitOs`, so
  the session pass's fee ceiling is the fee check that applies to these
  CREATEs. An operator-supplied anchor must enforce the contract itself.
  A Listing CREATE whose first broadcast was withheld at its last check (a
  stop, or a purchase hold applied again) stays signed and retained, and
  nothing sends it by itself: reads, `publish` and restarts only read it back.
  `resumeDevnetDemoListingPublication({ anchor, logicalAddress })`
  (`src/devnet-demo/listing.mjs`) is the one explicit action that sends it. It
  calls the anchor's `resumeRetained`, which sends the identical retained
  transaction once, and only when the client's dispatch history shows that no
  earlier attempt could have reached the node (`never-transmitted`); anything
  else refuses `resume_not_eligible` with the history's classification as
  `eligibility`. The resume signs nothing, but the operator's approval of these
  exact bytes ended with the withheld attempt's pass and only names the request:
  the resume asks for a new approval of it (a new `APPROVE` or policy decision in
  the ledger) and without one refuses `approval_required`, with nothing
  registered or sent. It asks while it holds no lock, so other writes of the
  wallet go on meanwhile; an ask that expires refuses `approval_ask_expired`,
  and one ended by a stop or a closed operation refuses `operation_closed`.
  After the answer it takes its locks again and repeats its checks: a retained
  row, signed CREATE, recorded approval, node or history that changed refuses
  `approval_request_changed`, and the unused approval is released. Another
  resume of the same CREATE while one runs refuses `resume_in_progress`. Each attempt
  checks the node qualification, the operator's stop and the purchase hold
  again. The resume then applies the publisher's own authenticated receipt and
  fresh readback checks, in both approval modes. A repeated resume refuses
  `not_resumable` once the Listing is verified, or `resume_not_eligible` once
  a broadcast may have been sent. If the process ends during a Listing's first confirmation
  and the anchor has no signed Listing to resume, it refuses `not_resumable`. A Vet intent kept under the
  other Vet mode is refused `rejected`.
- A job's commitment CREATE withheld that way is sent only by the buyer's explicit
  resume: a commitment request whose `x-dacs-seller-resume` proof names the CREATE the
  signed `state` answer's display-only `resumeHint` shows. In the request's job lock the
  proof is checked, used up once in `<dataDirectory>/resume-proofs/` and matched to that
  CREATE. Answers: `503 seller_stopped` with cause `explicit_resume_required` (resume after
  the attempt's 5-minute lease; earlier ones get `503 seller_effect_pending`, proof unused),
  or with an `explicit_resume_refused:` message (nothing registered); `503
  operation_uncertain` after registration; `401 explicit_resume_invalid`; `409
  explicit_resume_mismatch` on discovery, the challenge, a signed read or the delegated
  command path (`/dacs/v1/sessions/commands`), whose buyer resumes with a scope pointer
  instead (below). The proposal and the two bundle routes ignore it. An `APPROVE` or policy sign line must match the signed CREATE and fees (else
  `approval_bytes_mismatch`). The resume asks for a current decision on that request. Without approval
  it answers `503 seller_stopped` with cause `approval_required` and registers nothing.
  Startup, active reads of the job and resume check open policy approvals. Authenticated inclusion records
  one spent completion, including after a crash. A policy reservation for a write the wallet was asked to
  sign stays open through a fresh decision until inclusion or proven non-execution. An unreadable or
  uncertain outcome keeps it held. Checking the approval ledger sends nothing.
- The payments route resumes a withheld Deliverable or delivery SettlementEvidence CREATE
  the same way, and the context route a withheld seller or buyer Vet. Before anything is
  registered the anchor compares the proof's signed Agreement with the one the lane holds:
  the Deliverable's current delivery binding (which must equal the retained one), the
  job's Agreement for the evidence, the admitted context scope for a Vet. An ordinary payment request
  for a job with a withheld CREATE gets the withheld answer. Verified late reports and the seller's recovery
  of the same paid order can also continue a withheld delivery or its evidence once the stop clears.
  Another order's claim of the same transfer is refused.
- A context start whose Vet is withheld keeps its admission running, until a resume or
  the admission sweep, only when `demDeliveryContext` is built with the provider's
  `withheldVet` and `resumeWithheldVet`; without them the failed start ends as before.
  Only a recovery attempt's explicit resume sends the Vet. A Vet withheld when the host
  stops is closed by the restart's sweep (`409 context_admission_closed`). The shipped
  buyer cannot send a Vet resume yet: the signed `state` read gives a `resumeHint` only
  once a proposal exists, which a withheld Vet precedes, so that purchase ends at the
  sweep and the buyer starts a new one.
- A context start also keeps its admission running when the outcome of one of its Vet
  writes is unknown after the signed CREATE may have left. The answer is the unsigned
  `503 operation_uncertain`. The same request sent again only looks the kept write up; it
  never signs or sends that write, or another in its place, again. Once the record reads
  back with the kept bytes and hash, the start goes on: it writes what it has not written
  yet and gives its normal answer. Proof that the CREATE never ran and its own
  execution window has passed ends the start. A clock, a missing record or a
  failed read proves nothing: such a start stays open until the admission sweep at its
  deadline or at the next startup. It counts against the same limits as any other start.
  A start that failed before anything could have left ends at once.
- Without the next option, a Deliverable CREATE the capability signed but did
  not broadcast (or that the node dropped) reads back as a plain absence, and the
  order stays held: only the capability's own journal could send it again.
  `createDeliverableWalletJournal({ path, signCreate, broadcast,
  readAccountNonce, readTransactionState, readNetworkInfo })` is that journal, built as
  `createPaymentEvidenceWalletJournal` is (the same primitives, checks and
  nonce rule, in its own file with its own `journalId`; a file made for the
  other kind is refused). Both its operations, `submitAuthorized(input,
  authorize)` and `resume(input, authorize)`, require the order's recorded
  `expectedJournalId` (else `wallet_journal_changed`) and an `authorize` that
  answers `true`, synchronously, under the journal's lock and right before each
  signature and broadcast (else `wallet_not_authorized`: nothing more is signed
  or sent); the agent passes its job fence and settlement-credit check. Both
  also require the agent's own admission of the payment running now
  (`paymentCreateAdmission`, else `session_scope_refused`), so only the agent
  calls them. For a withheld CREATE, see
  [Delegated payment recovery](#delegated-payment-recovery).
  `submitAuthorized` is the capability's `submitAuthorized` (and `submit`): it
  signs once, keeps the exact signed CREATE before it broadcasts it, and
  answers `{ status: "accepted", reconciliationId }`. `signCreate` is asked for
  the Deliverable's CREATE (`artifactKind: "Deliverable"`, the report as
  `artifact`, and its `deliveryBinding`, which the CREATE's metadata must carry
  exactly). Pass `resume` as `resumeDeliverableCreate` (taken only with a
  capability made from the same journal's `submitAuthorized`). The agent
  records the journal's id with the order before the Deliverable can be
  submitted. When it then reads back as a miss (absent, or the SR-2 adapter's
  name-index or native-address miss; not a failed or timed-out read) the
  agent asks `resume`, which never signs:
  - `{ status: "rebroadcast" | "pending" | "applied", txHash }`: the one kept
    CREATE was sent again unchanged (not when it is applied), or is pending;
    the delivery is held until it reads back, and nothing is signed again;
  - `{ status: "unsigned" }`: no signed CREATE can still land (never signed, or
    superseded under the nonce rule above): the Deliverable is submitted once more
    through the journal, which signs one new CREATE;
  - a throw (a withdrawn authorization included), another answer, or a journal
    that is not the one recorded for the order (a lost or replaced file, or none
    recorded) keeps the delivery held with its cause. For `wallet_journal_changed`,
    restore the original Deliverable journal recorded for the order.
  A submission the SDK recorded as accepted and whose CREATE can no longer land
  (superseded) is not signed again: it stays held with that cause.
- Payment evidence is anchored through `nativePaymentEvidence`'s
  `anchorEvidence` (DACS-4 PC-7(b), write-once) and answered for by the
  required `reconcilePaymentEvidence`. The agent, whether the host composes
  it or an operator does with `createSellerAgent`, takes the two only from
  one `createPaymentEvidenceWalletJournal` (the journal's own
  `anchorEvidence` inside the consumer, and its `reconcilePaymentEvidence`):
  any other pair, a wrapper or two journals included, is refused when it is
  constructed (and by the host at start), so the answers that allow a second
  signature come only from the journal's own records. With the production
  wallet session the host takes both from the session, whose journal and
  consumer are such a pair.

  **Payment evidence recovery.** The seller saves each attempt before it calls
  the wallet. If the evidence has not been read back, the buyer can repeat the
  same claim. Under the claim's current authorization, the original journal's
  `ensureEvidence` checks for the saved CREATE. It can report an applied write
  or continue with the same signed bytes. A readback miss alone never authorizes
  a signature or send. A new signature needs proof that no earlier CREATE can
  still take effect. If neither the journal nor the wallet can supply the signed
  bytes, a signing request alone leaves the outcome unknown.

  Once the wallet has been asked to sign, the seller's periodic check waits for
  readback. A temporary wait on a buyer retry leaves any prior operator refusal
  in force for automatic checks. See [Seller approval](#seller-approval).

  The agent checks that `reconcilePaymentEvidence` belongs to the same journal.
  It does not call it. If you call it with `{ logicalAddress, artifact, writer, artifactKind,
  jobId, receiptContentHash, attempt: { outcome, answer } }`, the journal answers:
  - `{ status: "unsigned" }`: no transaction the wallet signed for this address
    is or can still be executed;
  - `{ status: "rebroadcast" | "pending", txHash }`: the one signed transaction
    was broadcast again unchanged (a dropped submission), or is still pending.
    A journal that approves ahead (below) answers `pending` for a resend no
    authorization check guards, and sends nothing.

  `createPaymentEvidenceWalletJournal({ path, signCreate, broadcast,
  readAccountNonce, readTransactionState, readNetworkInfo })` gives both functions from the
  operator's wallet primitives. `signCreate(input)` signs, and does not send,
  the storage CREATE (`{ signedTransaction, txHash, nonce }`).
  For `signedTransaction`, encode only `{ hash, content, signature: { type, data } }`
  from the demosdk 4.0.35 `sign()` result as JSON. Keep `content` unchanged. The SDK
  writes the latest block height to `content.reference_block` before hashing.
  The journal checks that this height, when present, is a nonnegative safe
  integer. Omit the top-level `status`, `blockNumber` and `ed25519_signature`.
  The node refuses a truthy `status`, which the signature does not cover.
  Before saving the transaction, the journal checks the fields the node uses
  for execution and the SR-2 reader uses to identify this evidence. The `hash` equals
  both `txHash` and the SHA-256 of `JSON.stringify(content)`. The nonce matches
  `nonce`, and the operation is the
  `CREATE_STORAGE_PROGRAM` of exactly this evidence (salt `''`, encoding
  `json`, metadata `logicalAddress`, `artifactKind`, `contentHash` =
  `receiptContentHash` and `envelopeHash` = the SHA-256 of the canonical
  evidence) at this logical address, with `to` and the operation's
  `storageAddress` the address the writer, the program name and the nonce
  derive, from the writer's address (`from` and `from_ed25519_address`), with
  the writer's Ed25519 signature as `0x` and lower-case hex, over the message
  the node's `getNetworkInfo` answer selects. An answer that does not report
  `forks.osDenomination.activated` as `true` selects none, and the read is
  undecided. Otherwise it is the bare hash while the node's
  `signatureDomain` fork is inactive, and
  `demos-tx:v1:<chainId>:<hash>` once it is active, where `chainId` is the
  answer's safe nonnegative integer `chainId`; an active fork must also carry a
  safe nonnegative integer `activationHeight`, and a transaction included in an
  earlier block is still checked against the bare hash. A bare-hash signature
  in a block from `activationHeight` to `activationHeight` + 50 cannot be
  decided from here: the transaction is neither accepted nor refused for good.
  After that block a bare-hash signature is refused, and so is any other
  message in any block (a kept CREATE the node already executed is
  not checked again against the present answer). The readback of the payment
  evidence reads the seller's own CREATE in the form it was signed in: when
  this journal keeps exactly the bytes that are read back and they are signed
  over the bare hash, they are accepted in whatever block lists them. The seller
  reads its own Listing, Vet record, commitment, Deliverable and delivery
  evidence the same way, in a block from `activationHeight` to
  `activationHeight` + 50 only: its artifact journals must keep exactly that
  CREATE. `listing publish`, `doctor` and `start`, with the testnet Listing
  admission of a seller write, read those journals for the Listing. A buyer's own
  readback does not have them and leaves such a CREATE undecided. A kept bare-hash CREATE from
  before the fork activated is not over because of the fork. It stays held in
  the form it was signed in (`wallet_journal_conflict`), is not sent again, and
  nothing is signed in its place until the chain proves that it can never be
  executed (`never-executed`, below); its replacement is signed in the form the
  node then uses and counts among the three. The journal reads the
  answer through `readNetworkInfo({ signal })` on every call (like the other
  wallet reads it is given `readTimeoutMs`, and its reader limits the size of
  the reply); a read that fails,
  times out or answers anything unreadable refuses the call
  (`wallet_signature_domain_unreadable`) before anything is signed or sent.
  Without `readNetworkInfo` nothing is read and only a signature over the bare
  hash is accepted, so a CREATE signed for an active fork is refused. A
  `signatureChainId` option is refused with a `TypeError`. The SR-2 readback of
  `createNativePaymentEvidenceConsumer` reads the same answer from its own node
  on each authentication and answers `indeterminate` when it cannot be read.
  Its fee is the node's to set, up to a ceiling of 50 DEM for the whole debit
  of the write: the network, rpc and additional fee plus the storage and gas
  burns, summed in OS (whole DEM numbers before the node's denomination fork,
  OS strings after it), must not be above 50 DEM, and a fee that cannot be
  summed exactly is refused. Below the ceiling the fee is not compared with any
  expected amount.

  Anything else is refused (`wallet_sign_invalid`), and nothing is kept or
  sent. A kept CREATE whose whole debit is above the ceiling is never
  broadcast again, and until the operator clears it (below)
  `anchorEvidence`, `reconcilePaymentEvidence`,
  `ensureEvidence` and the Deliverable journal's `resume` and
  `submitAuthorized` refuse its address with `write-fee-cap`, naming its hash
  and debit, before any wallet read or signature. `readSignedProjection` still
  returns the held write.
  The operator sees a held write as the `write-fee-cap` reason with the hash
  and cost of the write. On the payment evidence path it is `anchorError`
  (`code` and `message`) on the held answer of the seller agent. The same code
  with the effect gate's message, "the effect gate refused; nothing was signed
  or sent", and no hash or cost is not a held write: a release on the seller's
  approval ledger (the approval withdrawn) ended the payment-evidence approval
  before the signature. Nothing was signed or kept, there is nothing to clear,
  and the buyer's next claim asks for the approval again. On the
  Deliverable path it is the `reason` of the held, pending or indeterminate
  delivery outcome, which starts with `write-fee-cap:`.
  To clear a held write, call `clearHeldWrite({ logicalAddress, txHash })` on
  the journal (the evidence journal or the Deliverable journal) with the
  hash the `write-fee-cap` reason names and the address of the write: the
  `evidenceAddress` the held answer returns next to `anchorError`
  (`dacs4:payment:<jobId>:<rail>:<phase>`) on the payment evidence path, and
  `dacs4:deliverable:<jobId>` on the Deliverable path:
  1. Check on the chain what became of the write. It must have been applied,
     or another transaction of the writer must have used its nonce.
  2. Call `clearHeldWrite`. It asks the journal's own `readAccountNonce` and
     `readTransactionState` and clears the write only if they prove one of the
     two. It answers `{ status: 'applied', txHash }` when the write was
     applied: the journal keeps it and sends nothing, even when a later read
     of the chain fails or answers `pending`. It answers
     `{ status: 'superseded', txHash }` when the write can no longer execute
     (the account nonce has passed it and a complete transaction index shows
     it was not executed): the address is then signed anew by the next
     `anchorEvidence` or `submitAuthorized`, with a nonce above the kept one.
     The held write itself is never broadcast.
  3. If the chain does not prove either, `clearHeldWrite` throws
     `held_write_still_live` and the write stays held; try again once the
     chain has moved on. A hash the journal never kept for the address throws
     `held_write_unknown`, and a write that is not above the ceiling throws
     `held_write_not_held`.
  Clearing the same write again answers the same result without reading the
  chain.
  `broadcast({ signedTransaction, txHash })` sends exactly those bytes.
  The options also take `approveAhead` and `approveSendAhead` (both or neither;
  a `TypeError` otherwise) and `approvalSignal` (an `AbortSignal`):
  - with the two approve options, every new signature and every send asks the
    operator's approval before the writer lock and outside the journal's
    deadline, uses it once in the effect pass, and releases an unused one;
  - a call with no authorization check signs, sends and asks nothing;
  - `approvalSignal`, like the journal's `close()`, ends every approval the
    journal waits for. Later asks and new signatures are refused with its
    reason; a kept CREATE not yet sent is refused `operator_closing` and stays
    unsent; a send whose approval is held still runs;
  - with your own such journal behind a host over another `walletSession`, abort
    its `approvalSignal` before `host.close()`: that host does not end the waits
    itself. Over the production wallet session, `host.close()` ends the session
    journal's waits first.
  `readAccountNonce()` reads a non-negative account nonce or an authenticated
  `{ nonce, blockHeight }` snapshot. `readTransactionState({ txHash })` answers
  `'applied'`, `'pending'`, or `'absent'`; the journal also passes the kept
  `signedTransaction` and `nonce`. Applied means successful execution;
  inclusion alone does not establish execution. An ordinary miss or unknown
  answer keeps the original signed CREATE alive for rebroadcast. To release a
  CREATE whose nonce another transaction consumed, a qualified reader must
  return `{ nonce, blockHeight }` and
  `{ state: 'absent', checkedThroughBlock }` from a complete authenticated
  transaction index, including failed transactions, on the same chain.
  `checkedThroughBlock` must be at least the nonce snapshot's `blockHeight`.
  A bare nonce or an unfenced absence never authorizes supersession, and
  neither does any absence while the CREATE's own nonce is not reached.
  A reader that proves from the chain that the kept CREATE can never be executed
  answers `{ state: 'never-executed', numberUsedBy, sameLogicalAddress }`, as the
  production wallet session's reader does. For that reader `sameLogicalAddress`
  reports a program at the storage address. `numberUsedBy` is its creator's hash
  when known, otherwise `null`. The journal requires `sameLogicalAddress: false`
  and `numberUsedBy: null` to supersede the CREATE on this proof. The next anchor
  signs the same evidence as `signCreate`'s next `attempt`, at the same number
  while it is unused. A record is signed again at most three times; then the journal refuses
  with `payment_evidence_person_required`. It signs nothing when the other
  transaction writes the same address (`sameLogicalAddress`). If the chain
  executed a superseded CREATE after all, that one is the record again.
  The journal keeps the signed CREATE and its nonce in its SQLite file (a
  private 0600 file) before it broadcasts it, and keeps at most one live signed
  CREATE per address. Its `readSignedProjection({ logicalAddress })` answers
  that CREATE's public projection, read only; the agent authenticates the
  evidence readback with it. The file has its own `journalId`: the agent keeps
  it with each anchor attempt and never asks another journal (a lost or
  replaced file) about that attempt, so such a file holds the claim (`held`,
  `anchorError.code: "wallet_journal_changed"`) instead of signing a second
  CREATE; restore the file to resolve it. The journal also refuses
  (`wallet_journal_unknown_attempt`) an attempt whose `txHash` it never kept. While that CREATE can still be executed, the journal
  broadcasts the same signed bytes again (`rebroadcast`, or `pending` when the
  broadcast fails; a journal that approves ahead does this only through an
  authorized `ensureEvidence`). The node never executes a transaction whose nonce the
  account has reached: it refuses it, or includes it as failed. So once the
  account nonce has reached the kept nonce (read first), and a complete
  authenticated index proves non-execution through that snapshot height, the
  journal marks it superseded (and keeps it). It then answers `unsigned`, and the next anchor signs the same evidence
  anew, with a higher nonce. A read that fails, times out (`readTimeoutMs`,
  10 s by default; the production wallet session gives 45 s, because its proof
  that a CREATE can never be executed makes about 30 node reads in one call) or
  answers anything else never supersedes it. In one payment claim an account
  number is proven once for every CREATE signed with it, and again right before
  a new signature. The proofs of superseded CREATEs share 4/3 of `readTimeoutMs`
  per claim, except the newest one's while none is live, and at most half of
  that before the operator is asked; beyond it nothing is signed, the claim
  answers `held` and spends no attempt.
  Timeouts and malformed replies stay held. A complete name/native-address miss can ask only the
  retained owning journal; the miss alone never authorizes a send.

  SR-2 readback and the core Demos write-evidence checks support only the
  program name returned by `logicalToStorageProgramName(logicalAddress)`.
  For a correctly signed CREATE using another native program name:
  A read supplied with an exact native address, a signed projection, or an address the journal retained is refused (`invalid`) with `only SDK-derived program names are supported`. A read with none of these returns `indeterminate` with `name-index visibility does not establish authenticated absence`. `createNativePaymentEvidenceConsumer().readEvidence` answers `disposition: 'indeterminate'` in both cases; its `reason` carries the naming message when a signed projection is given.

- It never uses the simulated fixture substrate. Native Agreement readback and
  native artifact publication are required together, and the agent refuses a
  fixture fallback (`fixture_substrate_disabled`). `createSellerAgent` takes
  the fixture substrate (`anchors`) only with `simulatedFixture: true`: that
  test profile signs over not-performed Vet references and an unsigned
  in-code rail, and is not covered by PROFILE.json.
- `createSellerAgent` with `sessionAdmission` also needs `challengeLedger`, the
  ledger that issues and admits the sessions' nonces, and throws a `TypeError`
  without it. The ledger must provide `retained(nonce)` and `jobBinding(jobId)`;
  `startSellerHost` passes its transport store's own.
- It selects its rail only from `railAuthority` (DACS-4 9.4.3-9.4.4, DACS-1
  LRR-6): the complete `demos-native:DEM` RailDefinition signed by the steward
  key the operator gives, with `governance.anchoring: "in-code"` (PA-1). The
  core SDK checks the signature and the availability. A new session is refused
  (`rail_unavailable`) unless the rail is `live`: `disabled`, `failed`, gated
  (this package runs no operator preflight) and `mocked` rails are not
  selected. Each session pins the exact signed definition before its Agreement
  is signed, and commitment and payment intake read the rail from that pin
  only. A pin is in flight from the seller's Agreement signature on: a later
  revision (a disabled rail or a new `railRegistryVersion`) does not change
  it, and the session keeps the registry version it pinned. A proposal the
  seller has not signed (a rejected one, for example) has no session yet, and
  its retry selects the rail again under the current authority. A pin the
  trusted steward did not sign is refused. During key rotation, configure
  `railAuthority.historicalStewards` as an array of distinct
  `{ stewardClaim, stewardPublicKey }` pairs from the operator's trusted key
  history. The same claim may have multiple historical keys. Keep each old identity while its sessions remain in flight. Those
  sessions reverify their exact signed pins under that identity after restart;
  new sessions always use the current steward and definition. Saved pins
  supply no trusted keys: a saved key selects only from that trusted history.
  Existing pins without explicit steward identity use their signed definition
  and the trusted key history for their claim.
- It opens a new session only for a presentation of a challenge it issued,
  on a Listing its own revocation check finds not revoked, and only under
  `sessionAdmission`, before anything of it is kept, read, signed or sent.
  A proposal never opens a session: the context route admits the presentation
  first, and a proposal, commitment, payment or bundle step runs only for a job
  whose context admission settled with a success outcome
  (`context_admission_closed` 409 otherwise, `session_admission_unavailable`
  503 while the admission is still running).
  - **Issuing.** The signed challenge route keeps a fresh
    256-bit nonce for that job and buyer, valid for ten minutes, in the one
    challenge ledger the host's transport store keeps (the same ledger the
    context route consumes it from) before it answers `{ sessionNonce, expiresAt }`.
    The buyer's bundle carries it
    as `sessionNonce` (CORE SN-1..SN-3). An open challenge for the same job, buyer and terms is
    returned again; any other request for the job is refused while it is open
    (`context_challenge_mismatch`), and after it expired only the same buyer
    with new terms gets a new one. The ledger's hourly limits apply (five per
    buyer, twelve overall by default),
    and a job whose newest challenge was consumed takes
    no new one (`context_job_closed`).
    A host with delegated sessions also spaces starts according to its hourly
    budget. With four starts per hour, one is available immediately and the
    next after 18.75 minutes. A wallet must hold the price and win the draw
    among buyers asking for a start. An unsigned `context_challenge_limit`
    response (HTTP 429) lets the buyer retry with the same request bytes.
  - **Generation.** Only the seller generates the nonce, using its own CSPRNG.
    The buyer copies the
    returned value into its bundle and signs afterward (CORE SN-1..SN-3).
  - **Consumption.** On the context route, the job and bundle nonce identify
    the challenge. The ledger records the attempt before checking the presentation
    (CORE SN-4, IBH-4). A missing or foreign job nonce consumes nothing. If the
    saved evaluation is unavailable, the attempt rolls back and the buyer can
    retry after `session_admission_unavailable` (503). A refusal on the newest
    challenge closes the job to new challenges. A replaced one answers
    `context_challenge_expired` without closing the newer challenge.
  - **Repeats.** While validation runs, the same answer gets `context_attempt_pending`
    (503). An admitted presentation continues its own session even after expiry.
    The same refused presentation gets `context_challenge_failed` with its cause,
    except that `context_challenge_mismatch` and `unsupported` repeat unchanged.
    Different presentation bytes for a used nonce get `context_challenge_consumed`.
    Only `per-claim` presentations are supported. A new challenge that would
    outlast the job is refused with `context_challenge_ends_after_job`.
  - **Refused messages.** Context and delegated identity requests are limited
    to 20 client errors in 60 seconds per connection address. An open code
    for the named job uses that job's own limit instead. A full counter
    answers `refused_message_limit` (503) without consuming the challenge.

  **Revocation.** The agent decides whether its Listing is revoked itself,
  with the core SDK's DACS-1 RB-4..RB-6 check (`checkListingRevocation`), for
  every new session. The operator gives only readers:
  `readRevocationSurfaces({ jobId, listingPin })` answers the discovery
  surfaces it read for the Listing (1 to 16 core `RevocationSurface`s), and
  `readRevocationMarker(markerAnchor)` the RevocationMarker a surface's
  binding names, or null. A `revoked` surface counts only through its marker,
  which the core fetches, hashes and verifies against the Listing signer;
  that refuses the session (`session_not_admitted`). A reader that throws, a
  missing, stale (a catalog entry older than a day), unverified or malformed
  surface, or a marker that does not read back or verify makes the check
  indeterminate, which refuses it too (`session_admission_unavailable`, with
  the cause). An `active` surface is the reader's reading: Demos gives no
  authenticated proof that a revocation marker is absent (CORE §5.1).

  Its `admit` answer must bind the exact job, buyer, buyer bundle and Listing
  pin, and must name both parties configured for this package's exact
  profile (the Standard commit and the complete document tuple in
  PROFILE.json; CORE §11.1.2). It carries nothing else: an answer with a
  revocation reading or a challenge is refused.
  Anything missing, malformed, duplicated or different is refused
  (`session_not_admitted`), and an `admit` that throws is refused too
  (`session_admission_unavailable`). Neither refusal keeps an effect.

  The Vet reference rules in this paragraph are those of the `counterparty`
  Vet mode. `startSellerHost` does not run that mode: it runs the orchestrator
  mode, whose own rules are under **TP-1 G3 orchestrator mode (W)** below.
  Each Vet reference the context gives is relied on only through the record
  `resolveVetRecord` returns, and only with the SR-2 receipt
  `readVetAnchorReceipt` returns for it (DACS-2 VPC-3: a signed record is not
  thereby admitted). The receipt must be a CORE §5.1 receipt for the
  reference's own address (the job's canonical `dacs2:composite:` address)
  and exact hash, an established observation, at `included` or `finalized` for
  Demos (`accepted` is allowed only by bindings with durable admission); none,
  one for another address or hash, an indeterminate
  observation, or a `submitted`, `rejected`, `dropped`, `replaced`,
  `expired` or `reorged` one refuses before the Agreement is signed
  (`VET_RECORD_UNVERIFIED`). The host checks what the receipt names and its
  state, then asks the operator's `verifyVetAnchorReceipt({ jobId, role,
  party, ref, record, receipt })` and signs only on the answer `'valid'`
  (CORE SR2-4: the receipt's fields alone are assertions, not proof); an
  `'invalid'` or `'indeterminate'` answer, any other value, or a throw
  refuses before any signature. The verifier authenticates the receipt's
  evidence against the chain, as the operator's reader does a revocation
  surface; the package does not do it, since the receipt may name any writer
  (SR2-5 binds the writer the receipt names, with no rule tying it to the
  record's signer). The record must be a CompositeVerificationRecord
  with the reference's exact hash, for this job, party and bundle, with a
  `pass` decision (DACS-2 §7.7.1). It must be signed by the party's
  counterparty verifier, which the reference names as `signer` (DACS-2
  §7.7.2): the buyer's record by this seller, the seller's own record by the
  buyer. The seller's bundle in the context is the Listing's, or a
  presentation of exactly that identity made for the session (another
  `presentedAt` and `sessionNonce`, as the package's Vet provider presents it
  to the buyer's challenge) whose presentation the seller signed; the seller's
  record must be of that bundle. The context's Vet requirement invocations go into the delivery
  audit source, so the agent checks them with the shared SDK invocation
  check (`sellerFulfilmentVetRequirementsViolation`) before it signs: exactly
  one per record, evaluating its party, naming that counterparty as
  verifier, the Listing's `buyerRequirement` for the buyer's record, and
  every required claim covered by a result for this job, except a
  presence-only claim (`verificationRequired: false`), which has no result
  (DACS-2 forbids a synthetic one). The seller agent refuses requirements
  containing any presence-only member before record reads or Agreement signing:
  it cannot yet pin and recover an authenticated job registry snapshot.
  Direct `runFulfilmentCore` and durable wrapper callers also refuse them by
  default, as does the exported invocation check.
  **TP-1 G3 orchestrator mode (W).** `createDemDeliveryContext` and
  `createSellerAgent` take one `vetMode` (default `counterparty`, with its own
  rule above); the agent's must equal its context capability's
  (`vet_mode_mismatch`). Under `tp1-g3-orchestrator` the seller verifies both
  records, the seller's own too (its reference `signer` and the record's
  signature are the seller's), only a `finalized` receipt counts (an `included`
  or `accepted` one is refused; an absent or unreadable one is retried with the
  session kept), and the seller's bundle must be exactly the Listing's, with no
  fresh presentation. Every session retains its mode, and an agent of the other
  mode (or of any mode, for a session saved before the mode was kept, which is
  `counterparty`) refuses to continue it at every entry with `vet_mode_mismatch`
  and changes nothing. The mode is composed in code; no request, Listing or
  environment variable selects it. `startSellerHost` runs only in the mode
  `"tp1-g3-orchestrator"` (the constant `KIT_TP1_VET_MODE`, internal to the
  package), takes no `vetMode` option, and refuses
  a `demDeliveryContext` made in another mode with `vet_mode_mismatch` after the
  state lock and the factory, before it opens any state of its own. Label:
  "The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1."
  `acceptsPresenceOnlyVetRequirements: true` is only for callers that perform
  strict replay with authenticated job-bound authority and need no completed
  bundle. ST-11 completed-bundle finalization and
  `projectDurableSellerAuditPending` refuse presence sessions because they lack
  those companion inputs.
  A presence-only member must name a
  registered claim scheme and select no `maxAge` or `recipeVersion`
  (DACS-1 PCR-1/PCR-2); one that does is refused like any other invocation
  mismatch. With a `primaryClaimSelector`, the SDK's exact selector replay also
  needs proof that the presenter controls the bundle's `presentedBy` claim.
  It takes a `key:` claim as proven by the presentation itself.
  `vetRecordProblem` supplies no such proof for any other scheme, so a
  presence-only requirement that selects one, such as `did`, is refused with
  `(invalid: aggregation-mismatch)`.
  Each record must
  also pass the SDK's strict CompositeVerificationRecord check against its
  invocation: its `requirementHash` is the hash of that exact requirement
  and its decision replays from the invocation's results (DACS-2 §7.7.1).
  The direct `vetRecordProblem` helper counts presence in the party's exact
  bundle with a verified per-claim presentation and a runtime-authenticated,
  job-bound `sessionSnapshot` (`DurableSessionRecipeRegistrySnapshot`);
  `presence.sessionSnapshot` remains accepted for existing presence callers.
  Bare hashes, copied snapshots and snapshots for another job are refused.
  When a job uses this snapshot, every verified recipe and implicit family head,
  including those in sibling records and unused alternatives, comes from its
  authenticated entries. Operator recipe readers cannot replace them. Recovered
  snapshots with the same authenticated hash retain this authority; a saved
  string pin cannot establish it. Completed explicit-only operator recipe
  replays also prevent a later switch to snapshot authority for that job.
  `sessionAdmission.readSessionRecipeRegistryPin` is unsupported and rejected
  at configuration: a hash reader cannot supply authenticated registry authority.
  The direct helper requires every claim in a bundle used for presence-only
  Vet to omit `expiresAt`, so advancing the clock cannot invalidate retained
  presence replay. Core presence evaluation is unchanged.
  The agent restores only empty result invocations and refuses evidence-bearing
  invocations before replay. Supplying `sessionAdmission.vetEvidence` is rejected
  explicitly. Presence-only alternatives in mixed groups are refused too.
  The direct helper still checks verified alternatives with derivable methods
  against the snapshot's recipe entries, even when a presence alternative is satisfied.

  The direct `vetRecordProblem` helper separately accepts `evidence` for strict
  replay preparation: `resolveContent`, `resolveRecipe`,
  `isRecipeSignerAuthorized`, `isVerifyResultSignerAuthorized` and
  `verifyAuthorityAttestation`. Each receives
  `{ jobId, role, party }`. Content replies are `null` or an `{ encoding, value }`
  envelope: `encoding: 'canonical-json'` carries a JSON object, and
  `encoding: 'bytes'` carries canonical base64url bytes. Recipe and result
  signatures, authority evidence and requirement parameters are independently checked.
  Every unpinned verified member requires `sessionSnapshot`, produced at session
  start by `pinSessionRecipeRegistrySnapshot` or restored by
  `recoverSessionRecipeRegistrySnapshot`. The producer authenticates the exact
  finalized registry index receipt and every referenced steward-signed recipe;
  replay checks runtime provenance and the job binding. Supplying both snapshot
  options requires the same authenticated snapshot hash. Plain
  `resolveLatestRecipe` replies cannot establish authority and are not read.
  Every verified member, bound or unused, needs each derivable method
  family at its version. The snapshot selects an implicit family's latest head;
  its steward-authorized signed descriptor must be live and not deprecated,
  whether bound or unused. An explicit pin needs an exact steward-authorized signed recipe that
  is not mocked, disabled or failed (DACS-2 CRQ-2/CRQ-3). A result outside an
  implicit member's selected version does not apply to it, whatever its decision;
  an independently passing pinned alternative may still satisfy its group.
  Malformed replies and inconsistent snapshot authority refuse the whole record.
  Direct callers pass one `sessionRegistryPins` array per job across both party
  records, seeded with the recovered authenticated snapshot after a restart.
  They also bind
  `sourceJobId` and the result locator with `isSellerFulfilmentVetInvocationMismatch`
  before replay. Each replay reuses immutable snapshot entries or caches exact
  operator recipe reads. No older live version is chosen as fallback.
  When the check fails, the Agreement is not signed, before any payment.
  Reads retain their 64 KiB, value/list, 10 s individual and 30 s total limits;
  unavailable readers keep their original cause. These helper capabilities do
  not change the agent's invocation or restoration gate. A session
  in flight, signed under its pin, continues without a new admission or
  revocation check. The agent's startup check reads only the Listing's own
  bytes, signature and rail; revocation is checked per new session (above).
- The staged bilateral Vet provider retains the exact seller presentation
  signing bytes in its party Vet job row. An atomic reservation permits one
  signer invocation across providers. A failed or interrupted signer call or
  outcome save leaves that reservation pending; a retry never signs again.
  Only proof that nothing was signed puts the row back to prepared (fenced by
  the reservation, so it never replaces a newer one): the purchase or challenge
  check failing after the reservation and before the signer is called, the
  wallet's `signBytes` throwing an error with `code: 'user_rejected'`, or
  `reconcilePresentationSignature` answering `unsigned` (below). The next
  attempt reserves again, and an expired challenge is replaced by a fresh one
  while the row still holds the same unsigned challenge. The purchase check and
  the challenge lifetime also run before the reservation is written. Any other
  failure stays pending.
  The buyer and seller composite record steps follow the same rule: a busy or
  full party Vet store (`journal-busy`, `journal-capacity`) before their signer
  is called, or a `user_rejected` refusal from it, releases the step so a retry
  can run it; after the signer answered, a busy store is retried briefly while
  its signature and outcome are saved, and never by signing again.
  The buyer's verifier (`counterparty`) is asked `issueChallenge({ jobId, buyer,
  seller, idempotencyKey })` with an idempotency key the provider stores in the
  job row before it asks, and keeps until the presentation for the answer is
  stored. A retry (a lost answer, a busy store, a restart) sends the same key,
  and the verifier must answer the same challenge for it rather than issue
  another; a verifier that issues one challenge per job then still recovers.
  A fresh key is sent only to replace an expired unused presentation, or after
  an answer that had already expired before it was stored.
  A step cut before anything of a party's Vet was signed or sent (no anchor
  intent, and no retained presentation, buyer-issued record, checkpoint or
  signature for that party) is resumable: the context route admits the remaining writes
  and the request runs again, without a new record. A job row that is missing
  or ended is not resumable, and nothing of a party signed with no intent is
  resumed this way.
  If the reservation write commits but its acknowledgement is lost, the row is
  pending although the signer was never called; because the process cannot tell
  whether another provider holds it, a retry requires wallet reconciliation and
  never signs a second time.
  Completed presentations are verified before reuse. Unsigned rows from older
  versions have no safe reservation and remain held without another signer call.

  For the presentation, `wallet.signBytes(bytes, request)` receives a frozen
  request with `jobId`, `signer`, `reservation` and `signedBytes` (lowercase hex).
  A wallet that supports recovery must retain its signature under that identity
  before answering. A wallet that refuses before producing any signature throws
  an error with `code: 'user_rejected'`; any other error is an unknown outcome.
  Its optional read-only
  `wallet.reconcilePresentationSignature(request, { signal, maxBytes, timeoutMs })`
  returns raw JSON bytes of exactly `{ ...request, status: 'signed', signature }`,
  or `{ ...request, status: 'unsigned' }` when it never signed that reservation
  and never will (it must refuse a later signing request carrying it).
  The provider admits at most 4,096 bytes before decoding and waits at most ten
  seconds. Remote adapters must enforce the byte limit before decoding their
  own wire replies and honor the abort signal. The recovered signature must
  verify for the exact retained bundle. Missing capability, unknown or absent
  outcome, `unsigned` without the exact identity, mismatched identity, invalid
  signature, malformed reply or timeout
  returns `seller_presentation_indeterminate`; none permits another signature
  or challenge. A lost save acknowledgement reuses the completed job row
  without a wallet lookup. This changes no signed wire format or factory gate.
- The profile gates (`vet_context_required`, `session_admission_required`,
  `settlement_profile_unavailable`, `rail_unavailable`,
  `native_evidence_required`, `bundle_finalization_unavailable`) refuse before
  any read, write, signature
  or send, and the transport answers them as definite refusals that keep no
  effect in the journal: once the operator completes the configuration, the
  same request runs.
- It starts only with the whole chain to delivery: native payment evidence,
  the DEM delivery context and native DEM delivery. The agent signs an
  Agreement only over the Vet references the context gives
  (`vet_context_required` otherwise; it never signs the synthetic
  not-performed references), commits and takes payment only with the whole
  chain (`settlement_profile_unavailable`), and takes payment only as native
  payment evidence (`native_evidence_required`), so these capabilities and the supported Listing size are checked before
  commitment or payment intake. Actual delivery still depends on valid producer
  output and available operator capabilities. The delivery capabilities
  accept a `TEST-` authority or a bound TP-1 token, and native payment evidence a loopback fixture node or the
  Node wallet's own source capability.
  The host checks `agreementAnchor` and `artifactAnchor` only by shape, and
  the wallet journal's `broadcast` is the operator's own callback, so those
  can still reach a real node; take them only from the reviewed, pinned TP-1
  testnet composition (see the start of this file).
- It signs no completed DACS-5 bundle (`bundle_finalization_unavailable`
  from both the bundle request and the countersignature, after the delivery
  check): the ST-11 finalizer, which needs finalized and independently
  resolved Vet, commitment, settlement and bundle records, is not part of this
  package. The session ends at delivery.
- The proposal and bundle routes each end an attempt by their own rule
  (`src/dacs/seller-effect-routes.mjs`). A proposal answered `waiting`,
  `indeterminate` or `rejected` ends with no outcome only when nothing of it was
  signed or kept; once a signature intent is recorded the attempt stays open,
  and the lease or the next recovery resumes the same responder. A bundle route
  ends with no outcome only when, under the job's lock, no countersignature
  work is retained; it then answers its named refusal again (`bundles/request`:
  `not_delivered` 422 without a payment, `bundle_finalization_unavailable` 503
  with one; `bundles/countersignature`: `bundle_finalization_unavailable` 503),
  and it never records a completed bundle. A commitment route (`commitments`, and
  `commitments/signature` when enabled) ends with no outcome only when the job
  retains no commitment work at all: no CREATE time, publication request, early
  attempt marker or commitment. Its recovery reads the CREATE back; it sends the
  original request again only after a read in passive mode proves that nothing
  was signed for the address (for an early commitment on a fixture anchor, that
  no anchor row exists). An attempt marker alone is not that proof, and a signed
  CREATE whose readback fails stays open with nothing sent or signed again. A
  completed proposal answer is signed
  again only after its sources are read again, read only: the retained
  contribution and Agreement, both Vet records with their receipts, and the
  buyer's current access. A completed commitment answer is signed again only
  after the buyer's current job-scoped access passes and the retained commitment's
  canonical address, record, transaction and
  finalized receipt are read again from its source in passive mode; an early
  commitment needs no buyer Agreement anchor for this. A source that fails answers `503
  seller_source_unavailable` with its cause at the end of its message (`absent`, `changed`, `timeout`,
  `too_large` or `unavailable`), a closed buyer access keeps its own refusal,
  and the stored outcome is never rewritten.
- It mounts the signed challenge route and the Vet and Agreement context route on
  the wire. A buyer asks for a challenge, then presents it in the context request,
  which the host admits, reserves and answers through the operator's
  `demDeliveryContext`. The host keeps every issued challenge
  in the transport store's one challenge ledger, beside the seller state.
  Expired unattempted challenges may be reclaimed; accepted presentations
  retain their exact admission checkpoint and their job binding for replay.
- The signed challenge route is composed directly, not by the host:
  `createSellerHttpHandler(agent, { wire, context })` serves
  `POST /dacs/v1/agreements/context/challenge` through the SDK's `./wire` when the
  `wire` context (`createWireContext`) carries the host's `stopped` predicate.
  That wire context is internal to the package: a handler composed outside a
  repository checkout has no supported way to make one from an installed copy. Every handler needs it, with or without a context route:
  without it the handler refuses construction. No Agreement exists yet and the wire journal is never
  written. The seller refuses in this order: the body (64 KiB, one JSON value, no duplicate
  members or lossy numbers: `body_too_large`, `bad_json`; unsigned, like the envelope's
  refusals); the envelope (the wire's refusals); the signed path (`peer_request_mismatch`) and
  the scope job (`peer_job_invalid`, `peer_job_mismatch`); anything but `{ scope }` with the
  ten challenge-scope keys (`peer_context_mismatch`); the kit guard
  (`kit_operation_guard_off`) and the stop predicate (`seller_stopped`, whose message ends with
  `(cause: stop_check_failed)` or `(cause: stop_check_invalid)` when it throws or answers a non-boolean); the
  wire's pre-Agreement admission (Listing pin, parties, delegation, `seller_not_ready`); the
  scope against the Listing (`context_scope_invalid`, `context_generated_at`), buyer access
  and the known job (ten seconds each, `session_admission_unavailable` with its cause);
  then the wire's pre-Agreement admission again, so that authority, delegation or readiness
  that closed during those callbacks refuses before anything is written; then the Listing's
  validity interval (`context_generated_at` before `notBefore` or after `notAfter`); then the ledger's
  limits and capacity and a last check of the request's and delegation's expiry
  (`peer_expired`, `peer_delegation_expired`) and Listing validity (`context_generated_at`)
  using the same clock reading inside the transaction, before the insert. Every refusal after
  the envelope is signed. The answer is `{ sessionNonce, expiresAt }`, signed; the same job,
  buyer and scope get the same nonce back, also after a restart. The context step, and the
  challenge of a handler composed without `wire`, stay on the old auth.
- The kit builds its Node wallet through the client
  (`@kynesyslabs/dacs-client/node-wallet`): `createSellerNodeWallet`
  (`src/devnet-demo/seller-node-wallet.mjs`) takes the seller state lock it
  must hold, the opened seller key and the key record, the composed seller
  approval and a node connection, and returns the wallet factory, the held
  source capability, the read-only observer, the client's payment-evidence
  adapter, with the kit operation guard checked at each effect call, and a
  bounded balance read.
  Before any effect it removes the lock rows a dead holder left in the client
  journals it opens. The source capability is the only value the devnet
  artifact anchor, issued-write readback and the source mode of native
  payment evidence accept. Each signature and send needs an effect pass made
  through the composition's `effectPass`. The wallet's views say
  `guardsSigning: true`: a request's `authorize` check is asked as its
  approval answer returns and again in the effect gate right before the
  transaction signature, and any answer but an immediate `true` refuses
  `not-authorized` with nothing signed or sent. `approveAhead(input,
  { authorize })` takes the approval of a `sendTransaction` before its effect
  pass: the wallet runs the request up to its approval ask without signing or
  sending, the composed approval decides on that exact request, and an
  accepted decision resolves `{ approval }`; any other outcome resolves
  `{ answer }`. `request(input, { approval })` then runs that request once
  inside a pass, only when its bytes are the approved ones. `stopped` must
  answer `true` or `false` synchronously; a stop check that answers a promise
  makes `approveAhead` refuse `stop_check_invalid`. A signature or send is also
  refused while the kit
  operation guard is off or the client's purchase hold is held. `start` does not build the wallet. The delivery constructors take a `TEST-` label or a TP-1 token with
  the composition's own `binding`; a token is refused in that same state, and a `TP1-` label string grants nothing.
  `createSellerNodeWallet` requires `readDeploymentEvidence({ signal })` (a TypeError before anything
  opens) and returns `qualify({ phase, signal })`, which the effect gate runs first before each signature
  and transmission: the evidence must match a reviewed `QUALIFIED_NODE_BUILDS` entry, the bound endpoint
  and chain and its 30-day bound, and the node's `getNetworkInfo` version must be the entry's, else
  `deployment_unqualified`. The one reviewed build is the approved testnet's (`dirty: true`, accepted only
  there); its record in `vectors/testnet-records/` is signed by a testnet-only key that proves nothing about mainnet.
- `createSellerWalletSession` (`src/devnet-demo/seller-wallet-session.mjs`) is
  the host's production `walletSession` port. It takes the node connection
  (`endpoint`, `transportAuthority`, `fetchImpl`), the seller `signer`,
  `loadKeyRecord()`, and the `approve`, `approvalMode`, `journalMode`,
  `publications`, `diagnostics` and `readDeploymentEvidence` (required, no default: a
  TypeError before the connection opens) it passes unchanged to
  `createSellerNodeWallet` (`diagnostics`, a function, also goes to its chain readers), a wall `clock` (`Date.now` by default) and the
  anchor's `buyerAccess` (`null` by default, which refuses every job's write
  and read with `buyer_access_closed`), and three optional inputs of its chain readers:
  `participantImplementations` (`{ entriesFor }`, the host's enrollment source),
  `sessionOf(jobId)` (the seller's durable session view; `observePayment` answers `absent` only for a view with `settlementBound: false`, which the seller's own `durableSessionOf` carries) and `trustedFinality` (a plain
  object, the operator's pinned finality checkpoint); any other option, or one of
  these three of another type, is a TypeError. The
  `endpoint` is an https root (plain http refuses `transport_mismatch`). Its readers come from
  `createNodeAuthorityReader({ owner, claim, chain, participantImplementations, sessionOf, trustedFinality, diagnostics })`:
  the read-only connection pair and three chain readers the host passes on, `sessionAdmission`,
  `readCommitmentReceipt` and `observePayment`. They read through the finalized session on every
  call and keep nothing: before finalization they refuse `wallet_session_not_finalized`, after a
  close `wallet_session_closed`, and without the option they read `reader_input_missing`.
  `sessionAdmission` reads seller-owned Vet records and receipts back through the bound artifact
  anchor, and reads the Listing's revocation marker through a read-only SR-2 adapter; a marker
  read that cannot be authenticated, or a missing marker, is unavailable, so admission refuses
  `session_admission_unavailable`. With `trustedFinality`, an authenticated marker's storage
  address is also asked for its storage proof and the node for its finalized head, each reply at
  most 64 KiB and both within 1.5 seconds. The reader checks the two answers against the pinned
  checkpoint and reports the verdict to `diagnostics` as `revocation_proof_present` or
  `revocation_proof_unproven` with its `proofCause`. The verdict changes nothing: a revoked marker
  still refuses and a missing one stays unavailable. Without `trustedFinality` neither read is sent. `observePayment` answers `verified` only for the retained
  payment transfer observed again on this call, `absent` only when the session records no payment
  and the connection reads as the bound chain, and otherwise refuses `payment_unverified`.
  A buyer with more than one enrollment entry for this seller and Listing, for example a revoked
  entry and a later re-enrollment, is refused.
  At finalize a publication naming the binding's own `TP1-` label gets a token for that binding; the anchor keeps the label. Its
  `artifactAnchor` is the one handle the operator gives the host, the Vet
  provider and the delivery capability. Until the host finalizes the port
  under the state lock, every anchor method refuses
  `wallet_session_not_finalized`. Finalization checks that the host's effect
  boundary was built over its binding (`wallet_session_boundary_mismatch`) and
  that the binding is current on the port's connection (the wire's `tp1_*`
  refusals). Only then does it call `loadKeyRecord` once; the port zero-fills
  the bytes it returns on every outcome. It builds the wallet over the port's
  own connection and binds the handle to the artifact anchor composed over
  it, whose wallet CREATEs run through `runCreate` over the host's effect
  boundary and this session. That anchor's readback compares the chain identity the port's
  connection reader observes (within the readback's remaining time, at most
  10,000 ms, else `tp1_authority_timeout`) with the binding. The finalized
  session has `effectPass`, `runInEffectPass`,
  `walletFactory`, `transport` (with `recoverStorageWrite`),
  `acquireConnectionFence` (the fence its passes need), `address`,
  `observer`, `artifactJournal`, `journalRoom`, `paymentEvidence`,
  `nativePaymentEvidence`, `endApprovalWaits`, `readBalance` and `close`.
  `journalRoom` is the [room in the wallet journals](#room-in-the-wallet-journals),
  which `startSellerHost` asks before it accepts an order. `paymentEvidence` is the
  session's payment-evidence journal, which signs and sends only in the
  session's passes and asks the operator's approval before each pass;
  `nativePaymentEvidence` is the payment-evidence consumer that anchors
  through it. `endApprovalWaits()` ends every approval that journal waits for
  and refuses later ones and every new signature (`operator_closing`); a kept
  CREATE not yet sent stays unsent, and its call says so. `startSellerHost`
  takes both from there and calls `endApprovalWaits()` first when it closes.
  `close()` closes the journal and the wallet once. A second finalization refuses `wallet_session_finalize_once`, and
  after a close the handle, the fence and finalization refuse
  `wallet_session_closed`.
- The port's `runCreate` is the one pass finalization builds, the same one the
  anchor uses; before finalization it refuses `wallet_session_not_finalized` and
  after a close `wallet_session_closed`, before any read. The Vet provider
  (`createDevnetDemoAgreementContextProvider`) and the Listing publisher
  (`createDevnetDemoListingPublisher`) require a `runCreate` option: pass
  `port.runCreate`. Any `runCreate` the kit did not issue, a wrapper included,
  is refused with a TypeError. Each Vet component signature, the identity
  presentation and the Listing signature is made in that pass, right after the
  boundary's stop check and final checks. The Listing signature and the
  presentation are retained in the effect history: the same Listing draft
  published again, also after a restart, reuses its signature without asking
  the wallet. Their signer has 10 seconds from its call (`eb_sign_timeout`,
  nothing retained). One that answers in time but after the pass window ends is
  retained and then refused `stop_check_timeout`; the Listing retry reuses it.
  A Vet signer that waits for a person holds the host's fence until it answers.
  The provider's `resolveBuyer`, `recoverBuyer` and `resolveSeller` and each
  method of the kit client `createSellerAgentClient` check the kit operation
  guard at each call.
- One storage CREATE carries the signed Listing in at most 16,384 canonical
  bytes, and the signature takes 225 of them. `createDevnetDemoListingPublisher`
  refuses a larger Listing with `listing_too_large` before it reads the history,
  signs or asks for approval; `buildListingDraft`, `listingSigningMessage` and
  `attachListingSignature` refuse it in the same way, so a wallet is given no
  message to sign for it. The error's `details` are `{ unsignedBytes,
  signedBytes, limitBytes }`. Shorten the Listing's text, or publish the long
  text elsewhere and name it in `offering.extendedDescriptionUrl` with
  `offering.extendedDescriptionHash`.
- `openVerifiedEnrollmentReader` (`src/devnet-demo/seller-enrollment-reader.mjs`,
  a root export) is a `participantImplementations` source that the operator's node
  signs. It takes the node connection (`endpoint`, `transportAuthority`,
  `fetchImpl`), the seller `claim`, the Listing's full `listingPin`, the required
  `trustedNode` pin `{chainIdentity, publicKey}` (the node's 32-byte Ed25519 key in
  43 base64url characters, no default) and an optional `clock`. Each
  `entriesFor(participantClaim, {sessionId, signal})` call sends the node method
  `getParticipantEnrollmentProof` with a fresh nonce. It checks the chain identity
  before and after, reads the signed block, and returns every entry the pinned key
  signed for that request, revoked ones included. A signed complete empty set
  returns `[]`. Calls run one at a time, each inside its own 10 s deadline, and the reply is
  limited to 1 MiB, 16 entries, 1,024 members per list and 32 levels. Refusals are
  `OperationError`s with the original error as `cause`:
  `enrollment_unverified`, `enrollment_invalid`, `enrollment_timeout`,
  `enrollment_too_large`, `enrollment_connection_changed` (also after `close()`)
  and `enrollment_unavailable`. The reader keeps the network it was opened under:
  a call under any other network refuses
  `network_profile_mismatch` and sends nothing. No reviewed node build serves the node method, so
  a live read refuses `enrollment_unavailable`.
- Each job read calls the seller reader's `readParticipantEvidence({ claim, sessionId, signal })`, which reads
  `participantImplementations.entriesFor(claim, { sessionId, signal })` for a buyer the job relates to this seller
  and Listing, before the connection; the stages abort `signal` when the read ends or times out.
- `openDoctorNode({ rpcUrl, sellerClaim, fetchImpl })` opens one read-only
  connection (`{ owner, readAuthority, observer, close() }`, transport authority
  `SELLER_TRANSPORT_AUTHORITY`; http only for the approved TP-1 testnet), and
  `readSellerBalance({ owner, address, signal })` reads an exact OS balance in
  65,536 bytes and 10,000 ms. Neither opens a wallet, key or journal.
- `createPassiveListingReader({ endpoint, fetchImpl })`
  (`src/devnet-demo/passive-listing-reader.mjs`) opens one read-only connection
  at a canonical HTTPS root or an HTTP root pinned to the SDK-approved testnet.
  Other endpoints and a missing or non-function `fetchImpl` cause
  `transport_mismatch` before any read. The reader returns
  `{ readPublishedListing, close() }`. `readPublishedListing({ logicalAddress,
  writer, signedProjection, nativeAddress, signal })` checks the node's chain
  against the approved identity record, then reads the writer's Listing CREATE
  and authenticates it against the included transaction and the signed
  projection. Without `signedProjection`, and when the node's program answer
  names no creating transaction, it finds the CREATE in the writer's storage
  history (at most 2,000 rows, in pages of 50 rows and 4 MiB), reads it by its
  hash and rebuilds the signed content. Only a content whose SHA-256 is that hash
  counts, and it passes the same checks as a given projection. The read resolves
  `{ status: 'present', listing, receipt, signedProjection, demosEvidence,
  evidenceMode, finality: 'not-established' }`, where `signedProjection` is the
  signed CREATE that proved the Listing. The receipt keeps the Demos
  labels a live receipt has, but this read establishes no finality. It refuses
  `writer-required`, `invalid` or `indeterminate` (cause kept, also for a node
  on another chain or an answer that carries the simulation marker), the
  signal's abort reason, and `transport_closed` after `close()`. Identity replies and
  storage history pages are limited to 4 MiB each and other adapter replies to 1 MiB. Each name-index page holds
  at most 50 rows and each read has a 10 s deadline. It
  never writes, signs or recovers, and keeps nothing after it closes. `fetchImpl`
  is required, with no default (a missing or non-function value refuses
  `transport_mismatch` before any read); the simulation marker is refused on
  every reply, including the identity reads.
- Not shipped: the operator's test wallet custody (`operator-custody.mjs`),
  journal-bound issuance (`seller-issuance.mjs`) and the wallet write batch
  (`seller-write-batch.mjs`).

### Publishing the Listing

`dacs-seller listing publish --data-dir <dir>` publishes the Listing that
`seller.json` describes. It stores each step under `<dir>/listing/<listingId>/`
before it uses it: the intent (version, terms and times), the identity
presentation signature, the draft, the Listing signature and, only after an
authenticated finalized readback of the signed Listing, the published record.
It asks for manual approval of the Listing CREATE on the TTY, also when
`sellerApproval.mode` is `policy`. It reports `listing` and `version` only once the Listing reads back, followed
by a line stating that this Listing asks buyers for no credential when its
`buyerRequirement.required` list is empty. It then prints the credential check
age report, naming the 90-day default when `seller.json` sets no `all` age. SIGINT or SIGTERM stops it before its next signature or
send (`seller_stopped`, detail `listing-command-stopped`; while the wallet checks
the stop it may be `stop_check_failed` with that refusal as its cause). Such a stop
suspends no operation: run the command again in a new process to resume from the
stored steps, except that a stop that lands in the wallet's last check before the
CREATE's confirmation or its send is recorded as an unknown outcome, because that
check cannot show that nothing was sent: a rerun then goes by what may have
reached the node, as described below. A `KILL` entry is
different: it is recorded as the operation's suspension, which stays after `KILL`
is removed and follows the suspension rules above. A stop that lands after the
CREATE was sent is reported the same way. A rerun signs a second CREATE only when
the chain proves the first never ran and its execution window has passed.
The account number must still be next. The rerun asks for approval of the replacement.
When a send may have reached the node, it reads the Listing back and, if the node
does not have it, sends the same signed bytes again once they are due (see
[A write the node lost](#a-write-the-node-lost)). When nothing may have reached
the node, or the node confirmed the stored CREATE and it was never sent, a rerun
asks for approval of it again and asks the node to confirm those same bytes once
more before it sends them; an earlier confirmation is not reused. The same holds
for a CREATE the wallet signed and held back right after signing it, when
nothing else happened to it: the client checks its whole record again before
each node call and sends those bytes at most once. A presentation or Listing
signature held back right after it was made is reused, with no new signature,
only while no CREATE is stored for the Listing.

The credentials that `ownCredentials` chooses are read from the seller's account
record only for a new attempt. An unfinished attempt and a published Listing keep
the claims they were stored with: linking a domain again, removing a link or an
account record that can't be read changes nothing for them. To show a newer link,
publish with a new `listingId`. Choosing other credentials in `seller.json` is
refused like any other changed term.

`dacs-seller status` lists the domain links of the published Listing with their
dates, from the claims stored with it, and `start` warns about old ones. If the
stored Listing can't be read, `status` shows `domain-links: unreadable{…}` and
`start` prints a warning. `none` means that nothing is published or that the
Listing shows no domain.

It refuses, among others: `listing_terms_differ_from_attempt` (seller.json changed
during an unfinished attempt, or the attempt was started by an earlier kit version that
saved no report size, even though seller.json is unchanged; the attempt is kept and
nothing is sent for it, so read its CREATE back or establish that the node never took
it, then publish with a new `listingId`), `service_report_size_required` (a `text-module`
service whose report size could not be worked out from samples needs
`service.expectedSizeBytes` in `seller.json`), `service_report_size_mismatch`
(declared `service.expectedSizeBytes` differs from the worked-out report size,
naming both `declaredBytes` and `measuredBytes`), `service_report_invalid` (the
`text-module` returned a report that cannot be published, for example one that is too
large), `listing_pin_capacity` (32 published Listings),
`listing_too_large{unsignedBytes, signedBytes, limitBytes}` (the signed Listing
would not fit one storage CREATE. Shorten the text in seller.json and retry.
With the hint `publish-with-new-listing-id`, also set a new `listingId`.
A saved Listing signature alone cannot establish whether a CREATE was sent.
This run will not sign the stored Listing or send its CREATE again),
`listing_identity_session_nonce` (only under the private two-sided profile: the
unfinished attempt's identity carries a session nonce. This run keeps the attempt and signs, stores and sends nothing),
`listing_publication_held{cause}`, `listing_publication_unresolved` (with no
detail, `broadcast-not-accepted`, `not-sent`, `history-unavailable`, `confirmation-unknown`
or `confirmation-not-usable`), `listing_evidence_unavailable`,
`listing_evidence_invalid` and `deployment_unqualified`. `listing_publication_unresolved`
with no detail or with `broadcast-not-accepted` means that the CREATE may have reached
the node: run the same command again, ten minutes after the first run and then at longer
gaps. It reads the Listing back and sends the same bytes again when they are due. Do not
publish under a new `listingId` meanwhile: the new Listing would wait behind the first
one. Detail `not-sent` means that the command ended before the wallet sent the CREATE. When no
unsent write holds the wallet, the command prints `This Listing was not sent, and no later run
sends it. Set a new listingId in seller.json, then run the command again.`, and the wallet is
free for that new Listing. A CREATE held with `outcome_unknown` may also have reached the node:
investigate it, then publish with a new `listingId`. A `confirmation-unknown` or
`confirmation-not-usable` CREATE was never broadcast, but its confirmation may
have reached the node without a usable answer, so a rerun sends nothing for it.
When confirmation failed before any broadcast attempt left a blocking wallet or transport row,
the wallet is free and the command prints the same sentence asking for a new `listingId`.
When an unsent write still holds the wallet (for example, a broadcast withheld at the last check
whose later confirmation also failed `confirmation-unknown` or `confirmation-not-usable`, or a
wallet row left at `broadcast-started` before the transport recorded a send), the command says
plainly that the wallet stays held by the unsent write and a new `listingId` cannot be published
while it holds the wallet; there is no automatic release for that state. Detail `retained-signature` is a presentation or
Listing signature that was held back after it was made while a CREATE is already
stored, one that no longer matches its stored step, or a signature record that
cannot be read: the outcome is unknown, so do not publish again; read the Listing
back first. A new Listing is published with the testnet records the
package carries in `vectors/testnet-records/`: the DEM rail record signed by the testnet
steward and the deployment record. Each must match its digest file and the release's pins.
Once the deployment record is more than 30 days old, publishing a new Listing refuses
`deployment_unqualified` until a release carries a newer record, and so do `start` and every delivery, see
[The deployment record's 30 days](#the-deployment-records-30-days).

A Listing never takes the room kept for open orders (see [Room in the wallet journals](#room-in-the-wallet-journals)). Without room
for the Listing and a resend of it beside theirs, the command refuses `seller_wallet_journal_full` before it asks for approval of the
CREATE; nothing of the CREATE is signed or sent, so run it again once there is room. It refuses `seller_not_ready` when the open
orders stored in the data directory cannot be read; `doctor` names the cause.

### Price range in seller.json

Price talks are switched off in this version. A talk needs a relay from the
installed list (`installedRelays`), which is empty. Fixed-price Listings do not
use a relay. The wire format matches the node's message format.

In `seller.json`, a negotiable Listing replaces `listing.priceDem` with
`listing.band`. Do not set both. `listing.deadlineSecAfterCommit` is required
as a positive whole number.

```json
{
  "listing": {
    "listingId": "text",
    "displayName": "Seller",
    "title": "A report",
    "description": "Report text",
    "category": "test.text",
    "tags": ["text"],
    "band": {
      "bandCenter": { "amount": "2.5", "currency": "DEM" },
      "minPct": 20,
      "maxPct": 10,
      "maxTurns": 4,
      "timeoutSec": 300,
      "rfqInitiator": "buyer"
    },
    "deadlineSecAfterCommit": 21600
  }
}
```

The `band` fields match `packages/dacs-seller/src/cli/config.mjs` and
`packages/dacs-seller/test/helpers/range-listing.mjs`:

- `bandCenter` (required): `{ "amount": "<DEM string>", "currency": "DEM" }`.
  `amount` uses up to 18 whole digits and no trailing zeros after the decimal
  point.
- `minPct` and `maxPct` (required): percentages below and above `bandCenter`.
  Each number must keep its exact decimal value in JSON. With `2.5`, `20` and
  `10`, the inclusive band runs from `2` to `2.8` DEM (rounded half-up at the
  center's precision).
- `maxTurns` (required): whole number from `2` to `4`.
- `timeoutSec` (optional, default `600`): whole number from `60` to `14400`.
- `rfqInitiator` (optional, default `"buyer"`): only `"buyer"` is accepted.

### Private price talk settings and recovery

Leave `negotiation` out of `seller.json` to keep talks off. This kit has
no installed relay and refuses the group. Adding a relay address to the
file cannot enable talks. Fixed prices and write approvals work independently.

On an installation with seller relay support, the optional `negotiation`
group has exactly four fields. Keep the file owner-only. Keep the relay pin,
limits and private prices out of Listings, logs and support reports.

- `relay` must match the installed `origin`, `nodeKey` and `l2psUid` exactly.
  Use the lowercase `wss` origin without a path, the bare node public key
  and the subnet `dacs-p2-testnet`. Keep `rpcUrl` pointed at the approved
  chain root.
- `maxOpenTalks` sets the total number of open talks. `maxOpenPerBuyer`
  limits each buyer across jobs and cannot exceed the total. Both are
  required positive safe integers. Pending checks and held talks take places.
- `settings` requires `answerMode` (`ask` or `rules`). Only `lowestPrice`
  and `aimPrice` are optional. Use positive DEM strings such as `"2.3"`,
  with up to 18 whole digits and nine decimal places, without redundant
  zeros. The higher of the listing minimum and the private minimum applies.
  In `ask` mode, or if either price is missing, review the offer and the
  exact Agreement yourself. Rules use the aim for counteroffers.

For a seller with talk commands enabled, restart with the same private
data directory. Check `dacs-seller status` and `dacs-seller approvals list`
for saved jobs, deadlines and open decisions. A restart preserves the
deadline and any Stop. Review the current offer and settings again after
a change. Use `dacs-seller approvals talk <decisionId>` followed by
`accept`, `counter <amount>`, `decline [reason]` or, after checking the
exact Agreement, `approveAgreement <hash>`. To stop a job use
`dacs-seller approvals talk <jobId> stop`. A Stop cannot undo a payment.

Keep the original job and its records if a send or payment is uncertain.
Reconcile possible payment first. A signature alone does not close a talk,
and an Agreement does not prove payment. Leave incomplete restores on hold.
Do not delete records to free places or start a second purchase to recover one.

### Seller approval

`init` writes `"sellerApproval": null` to `seller.json`. Both null and
`{ "mode": "policy" }` select the defaults. The policy allows six writes per
job and up to 50 DEM per write. Across all jobs, each rolling hour allows
24 writes and 1,200 DEM before payment and another 24 writes and 1,200 DEM
after payment, up to 48 writes and 2,400 DEM combined.

Setting any of `maxWriteTotalOs`, `maxWritesPerHour` or `maxTotalOsPerHour`
in policy mode applies both of the following rules to new work before
payment, including context holds. Omitted limits use their default values.

- If the hourly write limit is at least six, subtract three writes.
- If the hourly amount is at least six times the per-write cap, subtract
  three times that cap.

Each smaller limit applies in full. A Vet replacing a held slot counts once
at its actual debit against the full before-payment limits. Paid writes use
the full limits in their own rolling hour. For example, setting only
`maxWritesPerHour` to 24 allows 21 writes and 1,050 DEM before payment and
24 writes and 1,200 DEM after payment.

The shipped seller allows up to twelve starts per rolling hour, five per
buyer, and checks each Vet without reserving writes. Hosts using
[context holds](ADMISSION.md) reserve two writes per start at the fee cap.
Only when `maxWritesPerHour` is omitted do these holds also have a ten-job
limit.

Set `{ "mode": "manual" }` to approve every write by hand.
Every decision is one line in `seller-approvals.jsonl` with
the exact request bytes and their SHA-256 hash. A write the policy holds, and every write in
manual mode, waits for the operator. When `dacs-seller start` runs with stdin and stderr on
a terminal, it shows each such write there, one at a time, and only the line
`APPROVE <hash>` typed after that write is shown approves it; any other line declines it.
Run it in the foreground: the shell stops a background process that reads the terminal.
Otherwise the operator answers with `dacs-seller approvals`. A stop leaves a waiting write
undecided, with nothing signed, and the next start asks again. A paid order's write that is not
answered in time is also left undecided, and the buyer's next claim asks again.

A yes to a paid order's write can come too late: another write took its wallet number, or a limit was
reached while you decided. That yes is not used, now or later. Nothing is signed, the order stays
open, and a later claim asks you again with the current wallet number and price.

For a policy wait, look on stderr for `seller-policy-held-write not signed for now`.
The line gives `reason`, `jobId` and `artifactKind`. The running seller prints each
combination once. Authorization clears the wait. The seller remembers which
notices it printed until it exits.

- `sign-authorization-open` means an open approval holds the wallet number.
- `operator-fee-budget` means the declared debit exceeds the operator's total fee budget for the write.
- `hourly-write-limit` or `hourly-dem-limit` means the write needs room in the rolling
  hour's write count or amount.
- `job-write-limit` means the write would exceed the order's allowance.
- `write-fee-cap` means the debit exceeds `sellerApproval.maxWriteTotalOs`.

For a paid order, a manual approval can cover one policy limit for that write.
If both the job allowance and the per-write cap apply, the seller waits until
at least one is clear before asking you. All other checks still apply. Declining
the write ends that approval.

An approved write keeps its wallet number until the ledger shows how it ended. When the seller stops
between an approval and the signature, the next start frees that number, as `never-signed`, once it
has proven that nothing was signed: the ledger has no line saying the key was asked, and the wallet's
whole history holds no signature of that operation or at that number. Otherwise the approval stays
open, no other write uses the number, and the start prints one line to stderr,
`seller-policy-sign-line stays open: ... {"reason":...}`:

- `signature-recorded`: the key was not asked for this approval, but the wallet's history holds a signature
  of its operation, or of another write at its number, that may still run. When it is of this operation, the
  approval ends once the chain shows the write. When it is of another write, the approval stays open.
- `wallet-asked`, `chain-unproven` or `number-used`: the key was asked to sign, so the write may be
  signed. On a node without a proven execution window, only a person can close this approval, even
  if the wallet saved a signature or the chain shows the number as used. There is no seller command
  to close it. Keep the data directory intact. The checks below describe nodes with a proven window.
- `history-unreadable`: the wallet's history could not be read or judged. Stop the seller, keep the
  data directory as it is and find out why before you start it again.
- `operation-unnamed`: the approval does not say which operation it was for, so nothing can be proven.
- `seller-lock-not-held`: the approvals are not in the data directory this seller has locked.
- `clock-before-line`: this computer's clock shows a time before the approval. If the clock is wrong now,
  correct it. If it was ahead when the approval was written, leave it: the approval is checked again once
  the clock has passed that time.
- `ledger-unwritable`: the end of the approval is proven, or a block of its proof was read, and the ledger
  could not be written, for example on a full disk. The seller still starts, and saves it at a later check.

On a node with a proven execution window, the following checks apply. If the seller stopped after
the key was asked and before the signature was saved, a signed write may
exist that nobody can look up. If the node was asked to confirm an unsent write, it may hold the signed bytes.
The approval stays open until the chain proves inclusion or that nothing signed for it can run.
Before the key is called, the ledger names the write's account number and the block its transaction
refers to. For this approval check the seller saves a confirmed block at least 11 blocks later, in one
write with the node build it read the block on: the node's version and the states of its forks
`referenceBlockRoom10` and `nonceEnforcement`. The block counts only while the node reports the same build.
It needs 11 more confirmed blocks and five safety blocks after the saved one, an unused account
number and a node whose build it knows. The head must therefore advance at least 27 blocks from the
reference. If another signature saved at that number names a later block than the saved closing block,
the seller waits for the head to reach 16 blocks past that later reference. The printed line names
the entry, the order and the account number, and says how many blocks must still pass. A second line,
`seller-policy-sign-line ended`, says when the number is free (`never-executed`). Nothing is signed for
that entry by itself: a new write is approved as usual.

Every write that the policy decides has such a ledger line before its key is called; without it nothing is
signed. Three writes have none:

- A Listing, also in policy mode, and every write in manual mode. The ledger keeps only the operator's
  answer for them. It holds no account number for them, and does not check whether an open approval
  holds theirs. In both modes the wallet reads back every kept signed CREATE before asking for a new job CREATE.
- A payment evidence write. In policy mode its approval holds the account number, but the ledger does not
  say that its key was asked: its own journal, `seller-payment-evidence.sqlite`, keeps what was signed
  and sent.

Time alone never frees the number. The seller checks at startup, on an active read of the job and
when another write needs the number. Until the proof is complete the approval stays open.

- `wallet-asked`: the number stays reserved. An approval whose ledger line names no block, as earlier
  versions wrote it, cannot be proven over and stays open.
- `chain-unproven`: a read failed, the node's build is not known, the node reports another build than the
  one saved with the closing block, or the chain no longer shows the saved block. The line says what is
  missing. After a change of build, only a node with the saved build can complete the proof.
- `number-used`: the number alone cannot close the approval. On a node with a proven window,
  the seller checks which transaction used it. When it is another write of this wallet, the approval ends as
  `never-executed` only if the wallet's history holds the hash of the transaction signed for it, and every
  block of that transaction's whole window, up to 16 blocks past the saved closing block, was read without it.
  Without that hash the approval stays open. It ends as spent when
  it is exactly the approved write. Ending as spent this way frees nothing: the write is on the chain, its
  number stays used, and it still counts towards the limits.

Earlier versions saved the closing block without its node build. The file still reads, and such an approval stays
open as `wallet-asked` or `number-used`. Its line says `Its saved closing block <number> does not name the node
build it was read on`. Nothing is proven from that block and no other one is saved in its place, so waiting or
restarting does not help. Unless the chain shows exactly the approved write, only a person can close it.

If an unfinished unpaid mark lacks a node version or its block, version or fork state changes, the seller starts a full new window at a confirmed deadline block on a known build with a window. A lower buyer account number keeps the old mark. A finished proof that no longer matches keeps the place held.

While such an approval holds the number, a new purchase is refused at its first request with
`503 operation_uncertain`: no chain write is signed for it, and it gets no Agreement and no payment request. The
host then closes that order: its cleanup reads the seller's own journals and `seller-approvals.jsonl`, and ends once
they show that nothing was signed or saved for it. It also ends once a record signed for it landed with a final receipt
that verifies, or was refused and can never land. A row whose journals or approval file cannot be read, whose signed
record may still land, or for which the file names an approval without either of those ends, stays and keeps its units
and its slot, but holds back no other order (see [Readiness](#readiness)). So does a row when the approval file is missing or empty and the journals hold
any write: keep the file with the rest of the data directory. A row an earlier run left is read the same way at the
next start. The buyer who asks for the closed order again gets a signed, final `409` (`context_job_closed`, or
`context_admission_closed` for the same presentation) and starts a new order; the closed one never starts again. In a
host with delegated sessions, a new session request for the closed order gets the same `409 context_job_closed`
without a signature. An order whose commitment is already on the chain can still be paid. Its payment is answered
`held`, and delivery stays on hold while the number is reserved. Without a proven execution window, a retry
cannot by itself free the number or resume delivery. If the number becomes free, the buyer can ask again
for delivery from the same transfer.

In manual approval mode only a signed write that is saved holds the wallet's number: your yes alone does not, so after
a stop between the two another order can be approved and signed at the same number, and the chain runs at most one.

### A write the node lost

A node can accept a signed write and forget it, refuse it, or never answer. The seller sends one
storage write at a time, so a write whose result is not known holds the wallet: the seller's next
Listing, Vet record, commitment or delivery waits for it. A resend uses the same signed bytes,
approval and account number. A job CREATE awaiting its first send needs a current decision on the
retained bytes when confirmation is due.

A commitment needs more than 60 seconds left before the Agreement deadline for approval, an explicit
resume or an automatic retry. Without the host's Agreement window the seller only reads the commitment
back. If it holds the wallet, `dacs-seller listing publish` reports the pending commitment hash and leaves
the Listing unpublished. Run the seller to reconcile the write, then retry publication.

A commitment given to the node only for confirmation follows the approval proof above until the seller
records a close. At the cutoff the host closes the retained signed commitment under the wallet lock,
including when a broadcast may have reached the node. The timed sweep and the publisher of a pending
confirmation both check the cutoff. Once the seller saves the close, only its proof can free the number.
The wallet section of seller status gives the hold reason and the required and observed blocks when known.

The seller saves the close mark once the send has settled, then records a confirmed block at or
above the signed reference block. If a broadcast may have reached the node, the seller starts the
count at the next confirmed block. It checks 11 execution blocks and five safety blocks after that.
Reuse requires an unknown transaction hash, an unused account number, an empty storage address
and a complete exact-name lookup on the bound connection. A failed transaction known to the node
keeps the number held. The seller saves the proof before ending reservations.
Inclusion and a used number go through readback. A restart, elapsed time or a failed read leaves the hold in place.
The confirmed block is saved together with the node build it was read on. On another build the commitment waits, and
seller status says `unknown or changed node version`. A commitment that an earlier version saved without that build stays
held, also when its proof was saved already: status says `names no known node build`, the block is not replaced, and only a
person can close it. A commitment that an earlier version had already ended completely stays ended.

The seller checks open commitments every minute. A pass has 30 seconds and checks at most 16 orders that need the node.
The next pass goes on with the order behind the last one. An order that makes no progress, or whose records cannot be
checked, waits two minutes, then four, eight and up to fifteen. A saved proof is used at once. A restart resets these
waits and keeps the recorded evidence. The node is read outside the wallet lock, so other work goes on meanwhile. The
seller compares the retained records again under the lock before it saves a decision.

A resend starts only when something reads that write or needs the wallet: an order's
next request, the next write, or `dacs-seller listing publish`. The first try may start ten minutes after
the first send, and each gap is twice as long as the one before, up to 24 hours. No setting shortens it.
Each try asks the node again first. `getTransactionStatus` must answer `unknown` and `getTxByHash`
must report a miss. On every build, each numbered search must cover 11 blocks past the higher of the
kept confirmation height and the signed reference block. A numbered reply needs the kept height.
If the signed height is omitted, the retry uses the kept height alone. An explicit `null` signed
height fails a numbered check. An unnumbered unknown status and the older `400` reply with body
`"error"` can also satisfy this check.

The write's account number must be next and the node must confirm the same signed bytes at the same
fee. These checks permit only a retry of those bytes. The write stays held for readback.
A stop or a crash during a try costs one gap. Payment evidence has its own rule: the same bytes are
sent again at most once, tries at it that send nothing wait the same gaps, and a record that can never land
is replaced (below).

For a lost seller artifact CREATE, a used account number alone leaves the write held. The transport
checks the original hash. For a pending write with a retained intent and retry history, it can close
the write to further sends once the node reports the reference block rule and confirms a head at least
11 blocks past both the signed reference block and any higher confirmation. It saves the closing mark
before it records a confirmed closing block. Closing stops resends and keeps the hold in place.

The proof covers every confirmed block from the signed reference block through 11 execution blocks
and five safety blocks after the saved closing block. It checks the original transaction, the storage
address and the node's rule on the same connection. The wallet stays held until the seller has a
verified outcome. A replacement needs the saved proof that the CREATE can never run, the same account
number still next and a new approval. The seller can replace it up to three times while the write is still
permitted, on the next request for an order or when you run `dacs-seller listing publish` for a Listing.

A payment record has its own reservation. The wallet can close it once the chain is 11 blocks past
the higher of the signed and retained confirmation heights, readback finds no execution and no send
is running. It needs the original CREATE's proof from the signed block through 11 blocks and five
safety blocks after the saved closing block. An account number in use cannot take the place of this proof. With the proof
and a clear storage address, the seller can sign the record again on the order's next request with
a new approval. The order still gets one record and one delivery, and the wallet is
free for other orders. A refusal by the node or the time that passed is no proof: without a clear answer from
the chain the record stays held. A record is signed again at most three times. After that, the payment answer
has `anchorError.code: "payment_evidence_person_required"`, and nothing more is signed for that order: check
the seller's node and wallet, then decide about the order.

A stopped replacement follows the suspension rules above. If the seller kept the signed job CREATE
and can prove it was never sent, a permitted resume uses those exact bytes with current approval.
A Listing stopped before its signature needs a new `listingId`. If the seller process ends after it
recorded a replacement's signature and before the end of the save, the seller does not sign that record
again: it either stays unpublished with the wallet free, and the answer names the write's hash, or keeps
the wallet held. If the seller cannot establish what
was signed or sent, look up the write by its hash and leave the journals intact. A restart, a missing
row or a failed read cannot free a number or authorize another signature.

For an unsigned replacement commitment the seller checks the saved publication
and wallet history. If the wallet may already have been asked, the write at that
account number must match the saved write, including its timestamp. A recorded
signature takes precedence over a different saved request.

`dacs-seller status` shows the write in its last section:

```text
wallet: held write=<hash> kind=Listing number=7 tries=3 last-try=5400s reason=sent_again
```

`number` is the account number the write uses, `tries` counts the tries after the first send, and
`last-try` is the time since the last one, or since the first send while `tries` is 0. `reason` says how
the last try ended:

| `reason` | Meaning | What helps |
| --- | --- | --- |
| `none` | the bytes were not tried again yet | wait |
| `sent_again` | a send was started; the node has not shown the write yet | wait |
| `resend_not_due` | the gap is not over | wait |
| `write_not_clearly_unknown` | the node did not answer clearly, still holds the write, or the account number is not the next one | wait; if it stays, look the write up by its hash |
| `resend_not_confirmed` | the node did not confirm the same bytes at the same fee | check the wallet's balance and the node's fees |
| `not_sent_again` | something else ended the try, such as a stop, a changed connection or a failed read; payment evidence always shows this | read the host's log |
| `closing_without_build` | the stored write counts as ended, but its closing block names no node build with an execution window, as earlier versions saved it; that proves nothing | waiting does not help and the block is not replaced; keep the data directory and look the write up by its hash; only a person can close it |
| `failed_in_block` | the node recorded the write as failed in a confirmed block; nothing was applied and its bytes are not sent again | the wallet stays held; look the write up by its hash |
| `saved_before_resend_rule` | the stored write does not say when it was sent, so its bytes are never sent again | look the write up by its hash; the wallet is free once it is on the chain |
| `withheld_before_send` | the write was stopped at the last check before it was sent; its bytes are not sent again automatically | for a Listing that can still be dispatched, run `dacs-seller listing publish` again; for a paid order, resume it through the buyer's explicit resume once the stop is cleared; if a later confirmation also failed, the wallet stays held |
| `stopped_before_send` | the write stopped after the wallet recorded it as started and before the transport recorded a send; its bytes are not sent again automatically | the wallet stays held by this unsent write |
| `number_used_other_not_found` | the account number is used, but the wallet's last 500 history rows do not clearly show by what | wait if the node's index may be late; if the search ended at the 500-row limit, waiting does not help — look the write up by its hash, and if an explorer shows no transaction of yours with this number, someone else may have the key |
| `write_seen_in_history` | the account number is used by the write itself | wait; it landed |
| `number_used_proof_refused` | another transaction with this number was found, but its proof is not complete | wait; if it stays, report both hashes. If the two are signed in different forms, waiting does not help and no command of this version frees the wallet; that needs a version that knows the network's chain id |
| `number_used_read_failed` | the node gave no usable answer for the account number, the history or the proof | wait, then run the command again |
| `release_not_allowed` | the number is used, but the stored write does not say when it was sent, or is of a kind that is never released | look the write up by its hash |

`wallet: free` means that neither the transport journal nor the wallet's own row in the artifact journal holds a
write that blocks the next write (a write observed on the chain, or a failed write whose execution on the chain is
proven, does not hold the wallet, unless its closing block names no node build). `wallet: closed` means that no seller has the wallet
journals open: start the seller and run `status` again. `wallet: unreadable{<cause>}` means that a journal
is damaged or cannot be read. The section reads the journals and changes nothing.

Do not delete `node2-transport.sqlite` or `seller-artifacts.sqlite` to free the wallet. They hold the signed
bytes and the account numbers in use, and without them a later write can take a number that is already used.

### Payments to check

A buyer can report a transfer that the node shows as included without an amount this seller can
read: the send gives its amount as a number, which does not say whether it counts OS or DEM, or an
amount is missing or malformed. The seller answers `indeterminate` with reason
`demos-amount-unreadable`. It delivers nothing, claims no settlement and does not call the payment
paid, rejected or failed. A later request for the same transfer is judged on a new read.

An owner can sign the transaction hash just before the signature domain activates. If a
confirmed block from activation through 50 blocks later includes that transfer, the seller
records `demos-hash-only-signature` for the matching accounts. The order stays open for
manual review. Restarting the seller does not settle it. Keep the receipt and do not pay again.
Check the confirmed transfer against the order: hash, execution, payer, payee and amount. The SDK has no
manual acceptance or refund for this case. If the payment is confirmed for this order and nothing was
delivered or refunded, arrange one refund to the verified payer outside the SDK and record it with the
order and the original transfer.

The seller checks a signed Deliverable once more right before it is sent. A check that has to wait leaves
the same signed bytes for a later report. A refused check needs an explicit resume by the buyer. Once
sending begins, only the chain decides, also after a restart.

The seller also lists refused transfers that may have reached it, completed payments whose delivery record is missing and
verified payments whose delivery it cannot confirm yet.

| Code | What to check |
| --- | --- |
| `payment-amount-mismatch` | Another amount than the order's price, paid to this seller |
| `payment-after-deadline` | Included after the Agreement deadline |
| `payment-before-finalized-commitment` | Included before the order's commitment was final |
| `demos-transfer-party-or-identity-mismatch` | Another payer than the order's buyer, or accounts that could not be matched |
| `late_payment_after_end` | Reported after the session ended and included at or after the end of the approval |
| `delivery-record-missing` | The payment operation completed, but the saved order lacks its delivery. Stop the seller, restore `seller/`, `transport/` and `wire-journal/` from one consistent copy and start again. The buyer's retry then returns the one delivery. If another order claimed the hash first, this check has no entry for the second order under that hash. |
| `delivery-reads-differ` | The payment is verified and the delivery was sent once, but two reads of it named different blocks or bytes. The order stays paid and open. Do not refund it or send the delivery again. The buyer's retry reads it again; the entry goes away once both reads agree. If it stays, check the node. |

If the buyer sent another amount to this seller after the commitment, the history check keeps the order
open even when the transfer is listed. The only exception is a verified payment for another order.
The other transfer refusals keep the order open until a person settles it.

`delivery-record-missing` is a startup warning only. Do not ask for another payment. When the completed
answer identifies the DEM transfer, the warning covers only that transfer. An earlier refusal keeps
its own reason. A late report without a completed payment operation is outside this startup check.
Restoring the whole
`seller/` directory from the good copy also restores its review list, removing the warning added after that copy.
If the list was kept, starting again and replaying the completed answer leave the row in place. After checking
the delivery, remove just that transfer from the order's file with the seller stopped, or remove the file if
it was the only transfer. Leave any other entries intact.

`dacs-seller status` lists these payments in its `payments-to-check` section, oldest first.
`dacs-seller doctor` shows the same nonempty list without changing its verdict.

```text
payments-to-check: ok
  order <job id> tx=<transaction hash> code=demos-amount-unreadable first-seen=<n>s last-seen=<n>s
```

A listed payment is not proof that this seller was paid. A person must look the transfer up on the
chain by its hash, check its payer, payee and amount, and settle the order with the buyer. The
seller accepts and refuses payments without reading the records. An unpaid order with a transfer of
another amount can end only while its record lists that transfer and the history check passes.

- Verifying a payment removes only that transfer from the order's review list. Other transfers stay listed.
- Each transfer is kept once per order, and `last-seen` moves at most once an hour. An order keeps
  its first 8 transfers, and its rows then end with `order-limit-reached`.
- The section shows up to 20 rows and the count of the rest, `incomplete{report_limit_exceeded}` over
  the bound of a report, and `unreadable{<cause>}` for a directory or record it cannot read.
  A bad record leaves the other readable rows visible. A startup check that cannot read an order or
  record its warning names the order and hash on stderr and continues with the next payment.
- The records are private files in `<dataDirectory>/seller/payments-to-check/`, one for each order. A
  record that cannot be saved or removed prints one line `seller-payments: <diagnostic>` to stderr with
  code `seller_payment_record_failed` and changes no answer. When the removal fails and the payment is
  answered as evidenced, the row stays; the order needs no settling then.

### Testnet Listing admission

Before payment the policy holds a job's Vet records and its finality commitment for the
operator, because no node can yet prove that the Listing is still unrevoked. On the approved
testnet only, the policy approves those two kinds itself when a fresh read of the seller's own
Listing from the start's node returns the published Listing byte for byte, at its recorded
CREATE, and the Listing's revocation marker is not found in the node's name index. The read is
repeated before the sign line, just before signing and before the confirmation; a failed read
leaves the write with the operator before signing, and stops it unsent at confirmation.

Each admitted read appends one line to `testnet-listing-admissions.jsonl` in the data directory
and syncs it before the write goes on: the job, the Listing pin, the request's hash, the node
endpoint and connection, the block height read and the Listing's exact canonical bytes with their
SHA-256 hash. The file is capped at 64 MiB, which holds about 2,000 lines for a Listing at the
16 KiB storage limit. A full file stops automatic approval of these writes; to clear it, stop the
seller, move the file out of the data directory and keep it, then start again. Manual mode, a
Listing write and every other chain keep their exact manual approval.

### Seller key custody

`dacs-seller init` writes the key to `seller-key.json` in the private data
directory with mode 0600, or keeps the one already there, and `start` and
`listing publish` open it with `openSellerKey`.
`openSellerKey` (`src/seller-key.mjs`; Node ^22.22.2 or ^24.15.0) loads the
seller key only through `loadDacsSecretV1`, from one file in the exactly-0700
data directory holding `{ format: "dacs-seller-key/v1", algorithm: "ed25519",
mnemonic }`, and zeroes every copy it owns. It signs only through three roles:
`sign(bytes)` for effects, which checks the kit operation guard on every call;
`readOnlyAnswerSigner(...)`, which returns a Promise of a single-use signer for
one read answer, refusal, session answer proof or discovery document, whose `sign` returns a Promise
of the signature (always `await` both: a Promise is never accepted as signature
bytes) and checks the TP-1 authority when it signs, the kit guard for a
`ready: true` discovery document or a session success, and the caller's `live` check, when one is given, right
before it signs (a throw or any answer but `true` refuses `not-live`); and `integritySigner`,
for seller-state journal bytes only.
After `close()` every role refuses. The host, `createSellerAgent` and `createWireContext` each
require all three roles (a TypeError before anything of their own is opened; the host refuses after
the state lock and the factory, and releases the lock). The host signs the discovery
document it serves at `/.well-known/dacs-seller.json`, each read answer and each refusal through
`readOnlyAnswerSigner`, so a re-held host still answers them (its discovery document then says
`ready: false`). A signed direct refusal has an `error` string and an optional
`message` string. For admitted refusals on begin, bootstrap and identity, see
[Session answers](#session-answers).

A signed delegated command response carries the request fields and `result.answer`.
For a final refusal, `result.answer` contains exactly two nonempty strings, `error`
and `message`. The error must match the route and status. The wire request hash
covers the Base request, including `wireBodyHash` as its body hash. The seller
checks the format of `requestId`, `generation`, `contextScopeHash` and the command's
`bodyHash`. The signature covers all four, and the buyer compares them with its
saved command. For a final proposal decision based on the submitted body,
the seller also checks the capability digest and its own context scope hash
before signing the stored answer.

For the signed payment suspension, see [Delegated payment recovery](#delegated-payment-recovery).
A `payment_in_progress` answer also uses a single-use signer. Other successful effect answers
use `sign` inside a short pass of the host's effect boundary and can wait up to
10 seconds for its fence (`tp1_fence_timeout`).

### Delegated sessions for buyers

A buyer that uses `@kynesyslabs/dacs-client` reaches a seller only through delegated sessions. A seller started without this
setting serves no session route, so that buyer cannot buy from it.

To turn it on, run `session-key`, add the `delegatedSessions` member to `seller.json` as the install step shows, and restart
the seller. Without the member, `start` runs as before. The member names only the path; the key is never in `seller.json`.

The key file holds `{ "format": "dacs-seller-session-key/v1", "encryptionKey": "<base64url of 32 bytes>" }` with mode 0600 in
the private data directory. `start` reads it through the same file loader as the seller key, before it takes the data
directory's lock. A refusal writes nothing. Its codes are:

- `seller_session_key_missing`: the file is absent.
- `seller_session_key_unavailable`: the loader refused the file. Check that it is a regular file (not a link), mode 0600,
  owned by the seller account, not empty and at most 256 bytes, and that it did not change while `start` opened it. The
  diagnostic does not say which check failed.
- `seller_session_key_format_invalid`: the file is not the record above, or its key is not canonical base64url of 32 bytes.
- `seller_session_key_location_invalid`: the path is not this file in this data directory, or the data directory is not
  private.

The key is never printed and never logged. With the setting on, the host refuses direct requests to its purchase routes with
403 `seller_session_identity_required`; it serves those routes only to delegated commands. Never replace the key file: stored
session keys do not open under another key, and a stored key that does not open is refused `seller_session_row_invalid` and
never replaced. `backup` does not copy the file; keep a copy with the seller key.

### Delegated session keys

A buyer's wallet can delegate a purchase's requests to a session key that the seller host keeps. `dacs-seller start` passes
this option from `seller.json` (see "Delegated sessions for buyers" above). Start the host directly with
`delegatedSessions: { encryptionKey }`, beside `dataDirectory` and `buildCapabilities`. The key is a `Uint8Array` of exactly
32 bytes that you generate and keep; there is no default. Any other value is refused with a TypeError of code
`seller_session_key_invalid` before the state lock. The host works on its own copy and zero-fills it when it closes or fails to start.

The started host then has `sessions`:

- `begin({ jobId, buyer, listingPin, expiresAt })` makes one Ed25519 key for the job and returns only `{ claim }`. The same
  call again returns the same claim. A different buyer or expiry for the job is refused `seller_session_request_conflict`, and
  a key past its expiry `seller_session_expired`. A key that does not open under the current encryption key is refused
  `seller_session_row_invalid` and is never replaced.
- `state(jobId)` returns the key's claim, scope, expiry and status, or `null`. It never decrypts the key.
- `sweep()` and `reports(cursor?)`: the host keeps every key. It has no authenticated proof yet that a purchase is over, so the
  sweep records `seller_session_retirement_proof_unavailable` for each key, or `seller_session_retirement_failed` for one that
  does not open. It runs at startup and after each periodic sweep. `reports` pages these records, 100 at a time.
- `retireNow(jobId)` records the same report for one known job and returns it. It keeps the key, its status, generation and
  revision. A malformed or unknown job, and a stopped or closed host, are refused before anything is written. It never deletes a
  key: in this release a key is kept, whether its row is intact or damaged, and key deletion is not available yet.
  `retireNow` still reports after `drain()`, as `sweep()` does, and refuses `seller_stopped` once `close()` is called or `KILL` or a stop request is seen.

The keys are sealed with AES-256-GCM in the host's private transport store. Restart with the same encryption key to keep using
them. Under `KILL` `state` and `reports` still answer while `begin`, `sweep` and signing refuse `seller_stopped`.

A host started this way requires every signed request to carry a buyer delegation, and serves its purchase routes only to its
own delegated commands. A direct request to any of them is refused 403 `seller_session_identity_required` before its body is
read; discovery, `/health`, `/ready` and `/status` are served as usual. Commands go to `POST /dacs/v1/sessions/commands`
(`src/dacs/seller-delegated-command.mjs`). A command is the canonical JSON `{ capability, requestId, bodyHash, scope, delegation,
body: { route, jobId, payload } }`, where `bodyHash` is the SHA-256 of the canonical body without that member and `scope` is
`{ buyer, seller, jobId, listingPin, contextScopeHash, agreementHash, route, expiresAt }`. Its capability is checked first, then
each scope member against the capability (the expiry against the earlier of the session's and the delegation's), and the
capability's endpoint must be the Listing's `seller.publicEndpoint`; any mismatch is refused 403 `session_scope_refused`. Before
any row is written the host verifies its own discovery document, the bytes it serves, as its endpoint proof, and it signs a command's
internal request only under that proof. A document it cannot read within 10 seconds, or one the wire refuses, refuses the command
503 `seller_endpoint_proof_unavailable`. After the Listing's `notAfter` only the payment, bundle and buyer-copy routes of a job
with a finalized commitment still get a proof; every other command is refused that way. A command reaches the nine purchase
routes: state, buyer copy, context challenge, context, proposal, commitment, payment, bundle request and bundle countersignature
(`src/dacs/seller-effect-rows.mjs` forwards the last five payloads as sent); any other route is refused 403 `session_scope_refused`.
A proposal is refused 409 `session_context_required` until the context is accepted. Once the seller has retained the proposed
Agreement, it binds that Agreement's hash to the capability, and the proposal answer's `request.agreementHash` carries it (null
while nothing is bound). After the binding every command's scope must carry that hash, so a proposal resent unchanged is refused
403 `session_scope_refused`; a new request ID whose scope carries it gets the seller's recorded proposal answer with the hash
again, and no second effect. A commitment or payment is refused 409 `session_agreement_unbound` until then, and
`session_agreement_mismatch` when the seller retains another Agreement. A commitment or payment answer carries the seller's
`publicSignedCreates` as a direct answer does, stored and signed with it; a lookup that fails refuses 503 `signed_create_unavailable`.
The command answer is canonical JSON, which sorts object keys, so each of those signed CREATEs, and a payment answer's
`signedProjection`, travels as its exact signed JSON text: the CREATE's hash covers its content in the key order it was signed in.
A delegated session asks the seller to open the Agreement context with these two context commands, the challenge first, and the
seller sends the challenge scope frozen at begin and the identity it stored at the identity step. Their payload must be `{}`, so
they take no scope or identity from the caller: anything else is refused 400 `bad_request` before the capability is read. The host keeps one row per
capability and request ID, derives the internal request's nonce and expiry once, signs that request once with the job's session
key and stores the signed answer before sending it. A retry with the same body reuses the row, while another body under that ID
is refused 409 `seller_session_request_conflict`. A command for a job with no Agreement is refused 404 `peer_unknown_job`
before anything is signed. A stored 200 is sent again only after the current agent checks it, and nothing is signed again. A
payment answer is first checked as the payments route checks a cached one: a host not assembled for authenticated payment
refuses it, and payment work the seller retains for another transaction refuses 409 `payment_already_recorded`.
Another payer is refused earlier by the transport check as 409 `peer_payment_mismatch`. A
proposal, commitment or payment answer is then read again from the seller's retained sources; a change there refuses 503
`seller_source_unavailable`. Every replayed 200 then waits for the agent's credit check, and a failure or a wait over 10
seconds refuses 503 `operation_uncertain`. A proposal answer that carries the Agreement co-signature is written only inside the
agent's co-signature pass, which refuses 409 `cosignature_answer_unavailable` when the agent no longer names it. A replayed
answer keeps its stored status, text and both headers byte for byte, the seller's `publicSignedCreates` included.

The evidence and the Deliverable of a payment each wait for blocks, so a payment can outlast the 30-second internal request that
brought it. That request's age and the session's end decide only whether the payment is accepted. Once it is, neither stops its
evidence or its delivery; the attempt's lease and ownership, the job lock, the settlement credit, the stop check, the retained bytes
and the operator's approvals are still checked before each signature and send. A payment command is answered within 10 seconds, or
half of what its request has left: with the payment's own answer, or with the signed 200 answer `{"status":"held",
"reason":"payment_in_progress"}` while the payment goes on in the host. A host lets 8 payments go on that way; one more keeps its
command waiting. Another command for the same transaction and payer waits for the running payment within the same limit, and only then is
its request opened and checked: it gets the stored result once the payment is done, else the in-progress answer. At most 4 commands of a
host wait like that, one more is answered at once, and a host that stops or closes ends the wait. If the running payment ends without a
result, for any reason, the waiting command starts nothing and gets the in-progress answer; the next command
finds out why. Another transaction is refused 409 `payment_already_recorded`; another payer is refused earlier
by the transport check as 409 `peer_payment_mismatch`. A command whose payment's sources cannot be read
again just then gets the in-progress answer too, not a refusal, and the host writes the cause's code to stderr. No answer is signed for a payment request that
has expired, also when it expires while the answer waits for its signature: it is refused 408 `peer_expired`, unsigned, and a new
command reads the result (`src/dacs/seller-payment-dispatch.mjs`).

At startup and on each sweep, the seller checks open payments one at a time, even after the buyer's session ends.
When payment, permit, approval and journal checks allow, it can finish publishing payment evidence, deliver the
order and publish delivery evidence. A manual approval can delay later orders in the same pass.

**If you settle by hand during an outage, create an empty file named `KILL` in the seller's data directory before
startup.** This blocks automatic completion for all orders. While the seller is stopped, match the job ID and
payment transaction to the receipt, delivery evidence, approvals and wallet journals. Deliver by hand only if you
can verify delivery is still due, then record it. A missing record does not rule out a signature or send. Keep
`KILL` in place while any outcome is uncertain or the manually settled order still appears open.

A payment command sent with `x-dacs-replay-only: 1` is a lookup, and it also works after the session ended. It must be a command the
seller stored during the session, sent again with the same ID and body, so it carries the job's capability and the buyer's
delegation. The ends of the session, the capability and the delegation don't count for it; every other check of a command does. It gets the payment's stored result, the command's stored
refusal or `payment_in_progress`, signed for the archived request. It accepts no payment, signs and sends no transaction and writes
nothing. A command the seller has no record of is refused 503 `operation_uncertain`, or 408 `seller_session_expired` after the session.

Once a payment attempt ends without a result or its lease expires, the host uses the payment command's reservation,
claim, job lock and journals (`src/dacs/seller-open-payments.mjs`). It can reuse a recorded delivery evidence signature.
If publication may have started, the sweep checks for a result without resending. The operator's stop, the host's close
and a lost lease are checked before the signature and the send. For a temporary failure, an unfinished run waits a minute
before the next attempt, then twice as long each time, up to an hour; a final error holds the payment for review and is
not retried automatically. The seller uses at most half of the operation's attempts that
end by a lapsed lease. The rest stay for the buyer.

After the seller saves delivery evidence, the sweep can request its first storage write even after the buyer session
ends. This covers a full hourly budget, another order holding the same wallet number, a stop before the request, or a
temporary node outage. The sweep checks the saved evidence, payment and journal proof again under the claim. It asks
only when the evidence has no receipt and the anchor proves nothing was signed for that write. Approval and hourly
limits still apply.

Only one attempt can hold the claim. The sweep reads back a signed write and leaves uncertain work open. A manual
decline ends automatic requests. A clock change, a restart, a missing record or an unavailable reader cannot release a
hold.

A permit consumed by this job can resume its verified settlement before delivery submission when the seller proves
both delivery writes are unsigned. If the journal is busy filing completed orders, the seller checks capacity with all
unfiled rows still counted.

#### Delegated payment recovery

If a delegated payment's Deliverable CREATE was signed but its
broadcast was withheld, the command can return a signed `503 seller_stopped`
with cause `explicit_resume_required`.

A command can also remain unanswered. A fresh signed state can identify its
retained CREATE after the matching attempt ends. The seller checks the payment
claim, the exact request and its current owner before resuming.

The buyer keeps the purchase marked as paid. **Do not pay again.**
Wait for the current attempt's lease to end. While the delegated capability is live, the buyer can explicitly
resume with a new payment command. Use the same payment body and the unsigned
`x-dacs-explicit-resume-scope` pointer from the signed `state` answer's
`resumeHint`. The seller checks the scope against the retained CREATE and
sends only those bytes (see “Resuming a delegated payment” in
`docs/dacs-seller-http-v1.md`).

If a resume stops before its signed request is stored, a new resume can take
over only when the earlier request is idle and the seller verifies that its
prepared request matches the payment, capability and CREATE scope.

After the capability expires, the buyer can still check an outstanding resume
for inclusion. A saved suspension alone does not start another report when the
session ends. If the CREATE is still withheld, the operator must review the
order (see [Late payment reports](#late-payment-reports)).

A buyer can look up a payment even after the session ends. Resend a command
stored during the session with the same ID, body, capability and delegation,
plus `x-dacs-replay-only: 1` and no resume pointer. Expiry alone does not block
this lookup. All other checks still apply.

The seller can return the command's saved result or refusal, or `payment_in_progress`.
Before returning a completed wire payment, it verifies the retained sources again.
The seller checks its journal immediately before signing a suspension. It can
return or refresh that suspension only while the same request remains suspended
at the same revision and the journal confirms the CREATE is still withheld.

A lookup accepts no payment and signs or sends no transaction. An uncertain lookup
leaves the payment and its holds in place. If the seller has no stored request, it
returns 503 `operation_uncertain`, or 408 `seller_session_expired` after the session.

#### Late payment reports

To report an existing payment after access ends, send the same payment command
without the lookup header or a resume pointer. The seller still checks the capability,
delegation, parties, scope and endpoint. It verifies the transfer's payer, payee and
amount. The transfer must have been included by the Agreement deadline and strictly
before the `expiresAt` of the delegation the buyer signed. The block time decides.
The seller can finish missing payment evidence and delivery work.

- The chain must show the payment within 8 seconds; after that the report starts nothing. A taken report is answered within 10 seconds,
  with its result or with `payment_in_progress` while the work goes on in the host. One report runs per order at a time.
- A committed order can have up to eight unresolved late payment hashes. Each keeps the unpaid order open.
  The buyer can correct a report with another hash while there is room, or repeat any unresolved hash even at the limit.
  Use 64 hexadecimal digits, optionally prefixed with `0x`.
- The answer is the canonical `{"request":{"bodyHash","jobId","requestId","route"},"result":{"answer"}}` with an
  `x-dacs-session-answer` proof and no other signature, because the session key signs nothing after its end.
- A report that is not taken is refused 408 `seller_session_capability_expired`, unsigned and with the same bytes for every reason, and
  starts no work for the order. The reason goes only to stderr, as the `code` of a refusal line: `late_payment_after_end` (included at or after the
  end), `late_payment_unproven`, `late_payment_other_order` (the transfer is another order's), `late_payment_withheld`,
  `late_payment_read_timeout`, `late_payment_busy`, or the code of the check that failed.

Two cases need operator review.

- For `late_payment_after_end`, look up the transfer by its hash in `payments-to-check`.
  Check the order with the buyer before settling it. The agent's `submitPayment`
  does not apply the delegation expiry check.
- For `late_payment_withheld`, check the retained order and its delivery.
  A verified late report can continue a withheld Deliverable or settlement
  evidence write with current authority and proof that it was never sent.
  Check any remaining stop or approval requirement. An uncertain dispatch
  stays held for readback. After delivery, another report reads the delivery.

#### Session answers

`completeSessionAnswer` (`src/dacs/seller-session-answer.mjs`) returns the stored answer to an admitted
begin, bootstrap or identity request, including a refusal, with its `x-dacs-session-answer` proof.
The answer to a late payment report carries the same proof, signed by
`signSessionAnswer` on every ask and stored nowhere. The proof is canonical JSON of `version`, `seller`,
`endpoint`, `path`, `requestId`, `requestHash`, `status`, `bodyHash`, `issuedAt` and `expiresAt`, plus `signature`: the seller
key's base64url Ed25519 signature over `dacs-session-answer:v1:` and the canonical JSON of those ten members. The two hashes are
SHA-256 of the exact request and answer bytes, and the proof lasts 30 seconds. The answer row stores the first proof.
An ordinary repeat returns that proof, status and body byte for byte. This also applies before a purchase profile is saved.
For an order with a saved two-sided profile, each repeat gets a new proof over the same request, status and body
while the begin scope and buyer permission both last. The first stored proof stays unchanged. The seller key signs a
session success only while the kit operation guard admits, and may sign a refusal under a hold. Begin and identity precede
job admission: their signatures recheck the seller's discovery authority after the routes authenticate the buyer's request.
Bootstrap signatures also check the participants through the request's verified delegation scope. The buyer's
`verifySessionAnswer` (`src/dacs/session-answer-proof.mjs` in the client) checks the proof against the seller and endpoint of
the verified Listing before the buyer keeps anything from the answer.

To run a seller, use the `dacs-seller` command line as "Install a testnet seller"
describes. To import the kit's modules from a checkout, build the core from the
same checkout first.

The rail availability checks implement DACS-4 RAV-R1 through RAV-R3 and
RAV-R5. The seller does not emit the RAV-R4 `errorClass: substrate` field.
The SR-2 fixture's genesis response (numeric block zero and a `confirmed`
status) is a simulation contract, not the pinned node's genesis RPC shape.

## Two-sided purchases

**Two-sided purchases are switched off in this release.** In a two-sided purchase the
seller and the buyer check each other before anything is paid. Today the seller signs both
check records, and no option, environment variable, Listing member or request selects
another mode. Setting `profile.enabled` to `true` in `seller.json` is refused with
`profile_candidate_not_enabled`. Only a new release can switch the two-sided mode on. Until
then an ordinary fixed-price purchase works as described above.

The rest of this section describes what the code does in the two-sided mode.

### What the seller and the buyer check

The seller checks this about the buyer:

- The buyer is on the seller's own list, for exactly the version that the seller runs.
- The buyer signed the answer to the seller's question for this purchase.
- The buyer's record about the seller is on the chain, was written by this buyer and is proven.
- A required credential, if the Listing asks for one, is still in time. The Listings that
  this kit builds ask for none.

The seller reads the list and the time limit again before it signs its commitment.

The buyer checks that the seller is on its own list, that the seller signed the answer to
its question, and that both check records are a pass. The buyer can pay only after both
records are proven.

### Set up a two-sided seller

1. Add your buyers to your own list, as described in the next part.
2. Set `clockUncertaintyMs` and `maxFutureSkewMs` in `seller.json`. "Install a testnet
   seller" explains both. Without them a two-sided seller doesn't start.
3. If you use your own `sellerApproval` limits in `policy` mode, the hourly ones must be
   enough for one whole purchase. Otherwise the start is refused with `seller_config_invalid`, and the
   refusal names the field.
4. If you set `profile.policyDigest`, it must be the digest that the release names.
   Otherwise the start is refused with `profile_policy_mismatch`.
5. Choose which of your linked accounts and domains the Listing shows, with
   `ownCredentials`. It takes at most 8 entries, and at most 4 of them can be domains.
   While two-sided orders are switched off, a `seller.json` with this field is refused.
6. Choose how old a credential check may be, with `credentialAges`.

The release itself must name the start block, the signing rules and the policy digest of
the network. This release names none, so a two-sided seller would stop with
`two_sided_release_missing`.

### Your own list of buyers

```sh
dacs-seller buyers list --data-dir <dir>
dacs-seller buyers add <account claim> --data-dir <dir>
dacs-seller buyers remove <account claim> --data-dir <dir>
```

In the two-sided mode only a buyer on your list can buy from you. `add` needs a terminal.
It shows the version that you run and asks you to type `yes`. Add a buyer only if you know
that it runs the same version. What the buyer says about itself isn't enough. After an
update to another version, `list` marks an old entry with "made for another version: add it
again". For an empty list this release prints "Your list is empty. Ordinary purchases do not use
this list."

Run `buyers add` only after your first Listing is published: before that the seller's store has
no network mark yet, and `listing publish` is then refused with `seller_not_ready`.

After `remove`, an unpaid purchase of this buyer ends at its next step. A paid one goes on.

| Code | Meaning |
| --- | --- |
| `terminal_required` | `add` was not run in a terminal. |
| `buyer_not_confirmed` | The answer was not `yes`. Nothing was added. |
| `buyer_already_listed` | The buyer is on the list for this version already. |
| `buyer_claim_invalid` | The account claim is not in the exact form. |
| `seller_store_busy` | Another process is using the store. Run the command again. |

### How old a credential check may be

`credentialAges` in `seller.json` sets how old a credential check may be, in days: 1, 7, 30,
90, 180 or 365. Without it the age is 90 days, about three months. `all` counts for every
check. `domain` and `lei` can have their own age:

```json
{ "credentialAges": { "all": 90, "domain": 30 } }
```

Another value is refused with `credential_age_not_offered`. `start` prints the setting. A
shorter age is safer. A credential that was withdrawn or sold within this time can still
show as proven. For now the setting can't stop a purchase.

### What becomes public

Everything that a purchase writes to Demos storage is public. The seller writes its Listing,
its check record about the buyer, its commitment, the payment evidence and the delivered
text. The buyer writes its check record about the seller and the Agreement. So don't sell a
text that has to stay secret.

A check record names the purchase, the checked party, the result and the time. It also has a
hash of the identity answer and a hash of the requirement. The identity answer itself is not
in it. A check that failed or could not be finished is written too, not only a pass. The
credentials in `ownCredentials` are public as well, because the Listing shows them.

### When a purchase stops

- `buyer_access_closed`: the buyer is not on your list, or its entry is for another version.
  The seller signs no commitment. Check the buyer and add it again if you want to sell to it.
- `PROFILE-JOB-HELD`: the seller can't read or confirm something that it saved. For example,
  the list can't be read, or the buyer is on it twice. This is not a decision about the buyer,
  and the seller signs no commitment while it lasts. For a double entry, remove the buyer and
  add it once.
- "Your check expired. Start a new purchase so the seller can read your credentials again.":
  the buyer sees this when the time limit of a required credential ran out. The buyer has to
  start a new purchase.

### Limits, and what is not possible yet

- Both sides must run exactly the same version.
- One stored record, with the delivered text in it, can have at most 16384 bytes.
- A Listing can't ask for a proven web domain, a company number (LEI) or a linked account yet.
- A web domain can't be proven yet, because Demos nodes can't prove the account record behind it.
- A company number is not looked up yet.
- A linked social account is only claimed. There is no check for it yet.

## Package checks

From the repository root, build the core and the Node host kit (the seller
imports its `./secrets` subpath), prepare a locked smoke consumer in a new
directory outside the checkout, then test against it:

```sh
npm run build
npm run host:build
export DACS_SELLER_SMOKE_DIR=/tmp/dacs-seller-consumer   # must not exist yet
npm run seller:prepare -- "$DACS_SELLER_SMOKE_DIR"
npm run seller:test
```

Setup creates that directory, packs this checkout's core and seller into it,
derives the consumer lock from `package-lock.json` (every JavaScript tarball
pinned by integrity) and runs `npm ci`, whose `better-sqlite3` install script
fetches or builds the native binding. It writes `prepared.json` last. It
refuses a path that already exists and leaves it untouched; a failed setup
removes only the directory it created. Without a directory it creates a fresh
temporary one and prints its path. Tests run every executable seller file in
`test/` once, except the Node 20 test below. The files that check the installed package use the prepared consumer
offline; they fail with "prepare a fresh directory" when `prepared.json` does not match this checkout's packed files,
lock or Node runtime. Root `npm test` runs the separate TypeScript suite.

The template tests in `test/templates/` run Caddy in front of the installed seller,
so they have their own entry, which `npm run seller:test` does not run:

```sh
npm run seller:templates-test -- --caddy /absolute/path/to/caddy
```

It needs the Caddy binary whose SHA-256 `scripts/seller-template-caddy.json` pins,
`systemd-analyze` and `curl` on the PATH, and the prepared consumer named by
`DACS_SELLER_SMOKE_DIR`. It checks each of them first and exits 1, running no test,
when one is missing or differs; it downloads nothing. The default seller suite
reports those cases as skipped (`delegated to seller-templates`), never as passed.

`test/node20-root-import.test.mjs` imports the packed package root and runs the
release import check on Node 20.19.0, the oldest Node the release range admits,
so it has its own entry too, which `npm run seller:test` does not run:

```sh
DACS_NODE20_BIN=/absolute/path/to/node-20.19.0/bin/node npm run seller:node20-root-import
```

It starts every child with that binary and needs the prepared consumer named by
`DACS_SELLER_SMOKE_DIR`. It fails, never skips, when `DACS_NODE20_BIN` does not
name a Node 20.19.0 binary.
