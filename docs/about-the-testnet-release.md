# About the DACS testnet release

> **Proposed release.** This page describes the SDK's proposed testnet release.
> Five SDK packages ship under the npm `next` tag only after the release gate
> passes: `@kynesyslabs/dacs`, `@kynesyslabs/dacs-node`,
> `@kynesyslabs/dacs-client`, `@kynesyslabs/dacs-seller` and
> `create-dacs-agent`. Until then the "Blocked" items in the
> [TP-1 declaration](testnet-profile-tp1.md) apply. The release is for the
> Demos testnet only and has no real value.

**In short:** the testnet release lets a buyer's AI agent buy a fixed-price
text service from a seller's agent and pay for it in DEM on the Demos testnet.
It is a trial. Testnet DEM has no value, the release does not yet meet every
rule of the DACS Standard, and its external security review is on hold.

**Known limits of the payment check.** The buyer rail does not treat an
"included" status as paid on its own: after inclusion it reads the transaction
record bound to the signed transfer and counts the payment only when that record
shows the transfer executed. A payment whose record shows it failed is reported
as failed and is not sent again. Node source inspection does not establish that
the deployed node reports failed payments as "included"; its status behaviour remains
unqualified, and a composition review has not yet checked it (L2 and G10 below).
The checked current behaviour here is the buyer rail; a composition review must
separately check whether the seller's payment observer rejects failed
execution before delivery.

## The Standard and the release are separate

- **The DACS Standard** is the rulebook: it says what any DACS implementation
  must do. It lives in the DACS-Standard repository. This release does not
  change it.
- **The testnet release** is this SDK's seller kit and the buyer plugins,
  running on the Demos testnet. It is one implementation, measured against one
  revision of the Standard.
- **The TP-1 declaration** is where the release says how it measures up: which
  Standard revision it follows, what it does, and the ways it is known to
  fall short so far (composition checks qualify and complete that list). It has two parts: the [declaration](testnet-profile-tp1.md) and the
  machine-readable [register](../conformance/tp1-register.json). This page is
  the plain-language summary. Where they differ, the declaration is right.

Building the release also showed places where the Standard itself could be
clearer or more complete. The SDK's maintainers raise those with the
Standard's maintainers through the Standard's contribution process, under
which normative changes are merged by the Standard's steward after public
discussion. Such changes apply to everyone who implements DACS, not only to
this release.

## What it does

1. A seller runs its own agent at its own HTTPS address and publishes a
   Listing on the Demos testnet: one fixed-price text service, at a fixed
   price in DEM.
2. A buyer's agent reads that Listing from the chain and fetches the seller's
   discovery document from the address the Listing names. That first request
   is not signed; the discovery document it returns is. After it, every
   request and response between them, and any session delegation the buyer's
   wallet signs, names the signed profile. New purchases require both sides to
   use the current profile. Each side refuses a missing or unknown profile or
   a message that differs from the profile for that purchase.
   This rule was approved on 2026-10-15.

   This build uses TP-1. Before opening an existing store it checks each
   TP-1 purchase for verified completion or proof of nonpayment. If the
   proof is incomplete, finish the purchase with the previous version first.

3. They record an Agreement.
4. The buyer pays in DEM on the Demos testnet.
5. The seller writes the result to Demos storage, and the buyer reads it. The
   purchase ends when the delivered result is verified.

The service is limited to fixed text, or a simple text module the seller has
set up (one that makes no outside calls and gives the same output for the same
input), up to 16,384 characters. The buyer cannot
send its own input to the service. Any other kind of Listing is refused before
anything is approved or signed.

## Seller purchase limits

In policy mode the seller keeps its configured hourly totals. Half of each total,
rounded up, is reserved for orders with verified payment. The other half covers
two Vet writes and a commitment per new order. At a ceiling of 50 DEM per write,
the following limits apply in any rolling hour.

| Hourly totals | For paid orders | For starts and commitments | Maximum new orders | Timing when starts are spaced over 75 minutes |
| --- | --- | --- | --- | --- |
| 24 writes, 1,200 DEM (default) | 12 writes, 600 DEM | 12 writes, 600 DEM | 4 | One immediately, then one every 18.75 minutes |
| 72 writes, 3,600 DEM | 36 writes, 1,800 DEM | 36 writes, 1,800 DEM | 12 | Three immediately, then one every 7.5 minutes |

The seller needs room for six writes at the configured ceiling to start.
Existing starts and writes count after restart. A paid order can wait for
room in the paid share. The buyer can retry the same order without paying again.

## What it is not

- **Testnet scope.** The wire signs only for the approved testnet identity.
  Seller Node paths: Blocked: repository package tests have not proved both signature and broadcast refusal.
  Client Node paths: Blocked: repository package tests have not proved both signature and broadcast refusal.
  ChatGPT browser and stdio paths: checked outside this package by each plugin's own tests.
  Composition qualification is still pending.
- **Approved identity.** The wire signs only for the approved record
  `dacs-demos-testnet-identity/2026-10-21`. The earlier record
  `dacs-demos-testnet-identity/2026-10-15` is history and is refused.
- **Qualification manifest.** The qualification manifest is linked from the
  published release and is kept outside the packages.
- **Browser checks.** The ChatGPT browser checks (W-6) are not met until N1:
  they are the plugin's own copy today and move into the SDK's browser entry
  in N1.
- **Not real money.** Testnet DEM has no value.
- **Not a live DACS profile.** The release's own label is "experimental
  testnet implementation; not a conformant live DACS profile".
- **Not security-reviewed.** The external security review is on hold.

## Where it falls short of the Standard

Each shortfall has an ID in the declaration. Where a user meets one, the
release is meant to show the label in the last column.

| ID | What it means | Label |
|---|---|---|
| L1 | The Standard revision it follows is not yet released for live use, so this is a testnet profile, not a release | "Testnet profile TP-1 · not a DACS live profile" |
| L2 | The buyer rail does not treat an included status as paid on its own: after inclusion it reads the transaction record bound to the signed transfer and counts the payment only when that record shows the transfer executed; the Standard does not count a failed payment as settled either. The deployed node's handling of execution failures is not qualified; source inspection does not establish that failed transfers are included. The seller observer is separately not checked, for composition qualification. The release also does not independently prove the network's final agreement on a payment | "Payment executed on Demos testnet; BFT finality not independently proven" |
| L3 | The release checks the Listing the buyer asked for, but cannot prove it is the latest version or that it is still current | "Listing currency not proven" |
| L4 | A seller's Demos agent key is self-certified: the Standard does not yet say how to prove who controls it | "Seller key: self-certified Demos agent key" |
| G1 | Agreement terms are stored where anyone can read them on testnet | "Agreement terms are publicly readable on testnet" |
| G3 | The seller writes both vetting records itself, as orchestrator; the Standard's authority reading for that is not yet qualified | "The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1." |
| G5 | A purchase ends when the delivered result is verified; the final audit record is not produced | "Delivered · audit record not produced in TP-1" |
| G7 | No refunds. Listings cannot be amended, renewed or withdrawn | "Refunds are not supported in TP-1" |
| G8 | No external security review (on hold) | "Testnet only · not security-reviewed · no real value" |
| G9 | The Standard asks the seller for a delivery evidence record. Whether this release produces and verifies it is not yet established (a composition review checks it), so delivery is not claimed to conform | "Delivery evidence not produced in TP-1 (until a composition review shows it is produced and verified)" |
| G10 | A failed payment reported as included is not counted as paid (L2). When the transaction record shows the transfer failed, the buyer rail records it as a permanent failure, as the Standard asks, and the payment is not sent again. When the record cannot be read or does not decide, the purchase is kept open as unresolved and the payment is not sent again. The deployed node and the seller observer are not yet checked for composition qualification | "Payment failed on Demos testnet · the payment is not sent again; an undecided payment is held as unresolved" |
| G11 | The wire reads a `DID:` scheme in any letter case as `did:` before verification, as the base's reader rule asks; the rest of a DID claim must be canonical lowercase | "TP-1 wire reads a DID: scheme in any letter case; the rest of a DID claim must be lowercase" |

Four more differences (G2, G4, G6 and G12) are about how sessions, profile
checks, exact-bytes checks and wire signing domains work inside the protocol.
Only these four have no on-screen label; they are written down in the
declaration.
The wire library checks profile authority through a trusted local integration:
the active connection must serve the approved chain, and authenticated
participants must use the exact module versions for that purchase. The
declaration's "Blocked" section says, for each of the four paths, whether this
integration is checked.

## What changes next

Planned later revisions of the declaration are TP-1.1, TP-1.2 and TP-1.3. TP-1.4 is the
candidate re-pinned to the Standard's v0.5 once it is released (its latest release is v0.4) if v0.6 cannot be released
by 2026-11-19. Each is recorded in the declaration and the register, names the
Standard revision it follows and the shortfalls still open, and keeps the
label for every open one.

TP-1 makes no conformance claim for live use. The declaration's "Blocked"
section records, for each of the four paths, whether signature and broadcast
refusal are checked:
seller Node paths: Blocked: repository package tests have not proved both signature and broadcast refusal;
client Node paths: Blocked: repository package tests have not proved both signature and broadcast refusal.
The Standard revision it follows is not an admissible live profile until a
coordinated release records an annotated tag or immutable merge commit (L1).

## Reporting a problem

Open an issue in this repository. For anything security-sensitive, report it
privately as described in [SECURITY.md](../SECURITY.md), not in a public
issue.
