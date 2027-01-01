import assert from "node:assert/strict";
import { accepted, answer, hash, refused, signingRecord, notAsked } from "./answers.mjs";
import { clientReader, nodeReader, sellerReader } from "./peer-http.mjs";
import { sellerProfile } from "./seller-profile.mjs";

function clientClaims({ createOwnListStore }) {
  let identity;
  const db = { prepare: () => ({ run(_account, party) { identity = party; } }) };
  const store = createOwnListStore({ db, accountId: "reader" });
  function canonical(claim) {
    store.add(claim, 0);
    return identity;
  }
  return input => {
    try {
      if ("left" in input) return answer({ sameIdentity: canonical(input.left) === canonical(input.right) });
      canonical(input.claim);
      return accepted();
    } catch (error) {
      if (error.message !== "own_list_party_invalid") throw error;
      return refused("invalid");
    }
  };
}

function sellerClaims({ claimIdentityMatcher }) {
  return input => {
    if ("left" in input) return answer({ sameIdentity: claimIdentityMatcher(input.left)(input.right) });
    return claimIdentityMatcher(input.claim)(input.claim) ? accepted() : refused("invalid");
  };
}

function amount(listing, { id, input, rule }, seller) {
  if (rule === "amount.units" && input.decimals !== listing.DEM_DECIMALS) return notAsked();
  try {
    const { amount: canonical, amountOs } = listing.normalizeDemAmount(input.amount);
    if (rule === "amount.units") return answer({ units: amountOs });
    if (rule === "amount.write") return answer({ canonical });
    return canonical === input.amount ? accepted() : refused("invalid");
  } catch (error) {
    if (id === "amount.read/max-78-digits" || (seller && id === "amount.read/over-limit")) {
      assert.equal(error.message, "price is longer than any Demos balance");
    } else if (id === "amount.read/over-limit") {
      assert.equal(error.code, "price_unverifiable");
    }
    if (!/^(canonical\.|payment\.|price_unverifiable)/.test(error.code) && !error.message.startsWith("price ")) throw error;
    return refused("invalid");
  }
}

function signatureValue(signatures, { signature, algorithm }) {
  if (algorithm !== "ed25519") return notAsked();
  if (signatures.isCanonicalEd25519Signature) {
    if (!signatures.isCanonicalEd25519Signature(signature)) return refused("invalid");
  } else {
    try {
      if (signatures.canonicalSignature(signature) !== signature) return refused("invalid");
    } catch (error) {
      if (!(error instanceof signatures.WalletFormatError)) throw error;
      return refused("invalid");
    }
  }
  return answer({ charLength: signature.length, byteLength: signatures.decodeSignature(signature).length });
}

function signing(listing, draft) {
  try {
    return accepted(hash(listing.listingSigningMessage(draft)));
  } catch (error) {
    if (!(error instanceof TypeError) && error.code !== "canonical.json_unstable" &&
        error.message !== "the listing draft cannot be signed (SIGNING-RECORD-INVALID)" &&
        error.message !== "the pinned SDK rejected this listing draft") throw error;
    return refused("invalid");
  }
}

export async function peerReader(producer, load, canonicalize, readSigningBytes) {
  const digest = value => accepted(hash(canonicalize(value)));
  if (producer === "sdk-node") return nodeReader(load, digest);
  const seller = producer === "sdk-seller";
  const http = seller ? await sellerReader(load, digest) : await clientReader(load, digest);
  const listing = await load("src/dacs/listing.mjs");
  const protocol = await load("src/dacs/purchase-protocol.mjs");
  const signatures = await load(seller ? "src/dacs/demos-claims.mjs" : "src/signatures.mjs");
  const claims = seller ? sellerClaims(signatures) : clientClaims(await load("src/host/own-list-store.mjs"));
  const doctor = seller ? await load("src/cli/doctor.mjs") : null;
  return ex => {
    const { rule, input } = ex;
    if (rule === "bytes.raw" && (seller || !input.nonBytesKind)) return http(ex);
    if (rule === "sign.value") return signatureValue(signatures, input);
    if (rule.startsWith("sign.")) {
      if (!input.fixture && (input.domain !== "dacs-listing:v1:" || input.recordType !== "Listing")) return notAsked();
      // A supplied record checks the signature domain and bytes. Only drafts go to the publisher.
      if (rule === "sign.pair") return readSigningBytes(ex);
      if (input.rawUtf8Text !== undefined) return http(ex, draft => signing(listing, draft));
      return signing(listing, signingRecord(input));
    }
    if (rule.startsWith("profile.") && doctor) return sellerProfile(doctor, ex);
    if (rule.startsWith("amount.")) return amount(listing, ex, seller);
    if (rule === "claim.canonical") return claims(input);
    if (rule === "claim.demos-agent" && /^did:/i.test(input.claim)) {
      try {
        signatures.addressForClaim(input.claim);
        return accepted();
      } catch (error) {
        const FormatError = seller ? signatures.DemosClaimFormatError : signatures.WalletFormatError;
        if (!(error instanceof FormatError)) throw error;
        return refused("invalid");
      }
    }
    if (rule === "account.spelling") {
      try {
        return answer({ valid: signatures.normalizeDemosAddress(input.account) === input.account });
      } catch (error) {
        const FormatError = seller ? signatures.DemosClaimFormatError : signatures.WalletFormatError;
        if (!(error instanceof FormatError)) throw error;
        return answer({ valid: false });
      }
    }
    if (rule === "job.id") {
      try {
        for (const id of "left" in input ? [input.left, input.right] : [input.jobId]) protocol.deliverableAddress(id);
        return accepted();
      } catch (error) {
        if (error.code !== "job.id_noncanonical" && error.message !== "canonical JID-1 jobId required") throw error;
        return refused("invalid");
      }
    }
    if (rule === "address.logical") {
      let address;
      if (input.kind === "commit") address = protocol.finalityCommitmentAddress(input.jobId);
      else if (input.kind === "payment") address = protocol.paymentEvidenceAddress(input.jobId, input.railId, input.phaseIndex);
      else if (input.kind === "listing") address = listing.logicalListingAddress({
        seller: { identity: { presentedBy: input.seller } }, listingId: input.listingId, listingVersion: input.version,
      });
      else return notAsked();
      return address === input.address ? accepted() : refused("invalid");
    }
    return notAsked();
  };
}
