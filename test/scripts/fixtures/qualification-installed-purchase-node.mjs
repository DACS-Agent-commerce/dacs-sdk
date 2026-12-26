import { randomBytes } from "node:crypto";
import { scriptedNode } from "../../../packages/dacs-client/test/helpers/completed-purchase-node.mjs";
import { entryFor, signResponse, successEnvelope, testOnlyNodeKey, trustedNodeFor, unsignedResponse }
  from "../../../packages/dacs-seller/test/helpers/enrollment-signing.mjs";

const ok = value => Response.json(successEnvelope(value));
const kind = tx => tx.content.data?.[1]?.metadata?.artifactKind ?? tx.content.type;

/** Adds funding, enrollment and a signed Listing to the empty RPC ledger. Rejects unscripted reads. */
export function createInstalledPurchaseNode({ feeForm }) {
  const node = scriptedNode(), send = node.fetch, times = new Map();
  node.fees = { networkFee: 1, rpcFee: 1, additionalFee: 0 };
  node.feeQuotes = {};
  const fees = () => node.feeReadback ? node.readbackFees ?? node.fees : node.fees;
  const key = testOnlyNodeKey(randomBytes(32).toString("hex"));
  const observedBlock = { height: 120345, blockHash: "b".repeat(64) };
  Object.assign(node, { trustedNode: trustedNodeFor(key), routes: [], exchanges: [], buyerReads: new Set(), listingReads: 0 });
  // Block timestamps use whole seconds. A payment in the same second must not predate the seller commitment.
  node.now = () => Math.floor(Date.now() / 1000) * 1000;
  node.checkpoint = () => {
    const writes = node.broadcasts.map(kind), applied = [...node.applied.values()].map(kind);
    return Object.freeze({ agreements: writes.filter(name => name === "Agreement").length,
      payments: writes.filter(name => name === "native").length, appliedPayments: applied.filter(name => name === "native").length,
      artifacts: Object.freeze(applied.filter(name => name !== "native")) });
  };
  node.intercept = ({ body, url }) => {
    const { message, data } = body?.params[0] ?? {};
    if (!body && url.endsWith("/storage-program/" + node.summary?.anchor.locator)) {
      node.listingReads++;
      return Response.json({ success: true, data: node.listing, owner: node.writer, storageAddress: node.summary.anchor.locator });
    }
    // Once the Listing is read, the endpoint answers for a network other than the approved testnet.
    if (node.leavesTestnet && node.listingReads && message === "getBlockByNumber" && data.blockNumber === 0) {
      return ok({ number: 0, status: "confirmed", hash: "9".repeat(64), content: {} });
    }
    if (message === "getParticipantEnrollmentProof") {
      const { sellerClaim, participantClaim, nonce, listingPin } = data;
      const answer = unsignedResponse({ request: { sellerClaim, participantClaim, nonce, listingPin }, observedBlock }, [entryFor(data.participantClaim)]);
      return ok(signResponse(answer, key));
    }
    if (message === "getBlockByNumber" && data.blockNumber === observedBlock.height) {
      return ok({ number: observedBlock.height, hash: observedBlock.blockHash });
    }
    if (message === "getAddressInfo") return ok({ balance: "1000000000000000" });
    if (message === "getNetworkParameters") {
      return ok(node.changeFee && node.feeReadback ? { ...fees(), networkFee: 2 } : fees());
    }
    if (message === "getTransactionHistory") {
      return ok([...node.applied.values()].reverse().filter(tx => tx.content.from === data.address));
    }
    if (message === "getTxByHash" && node.losePaymentAnswer && node.applied.get(data.hash)?.content.type === "native") {
      throw new Error("payment readback pending");
    }
  };
  node.fetch = async (url, init, child = false) => {
    const call = init.body && JSON.parse(init.body).params[0];
    // The seller takes a payment that is reported after its session only when its own node shows it: a refused continuation has a seller whose node does not.
    if (!child && node.refuseContinuation && ["getTxByHash", "getTransactionStatus"].includes(call?.message)
      && node.applied.get(call.data.hash)?.content.type === "native") throw new Error("payment not shown to the seller");
    const response = await send(url, init);
    if (child && call?.message === "getNetworkParameters") {
      const quote = await response.clone().json();
      node.feeQuotes[node.feeReadback ? "readback" : "purchase"] = quote.response;
    }
    if (call?.extra === "broadcastTx" && node.losePaymentAnswer && node.broadcasts.at(-1).content.type === "native") {
      throw new Error("lost acknowledgement");
    }
    if (child && !call) {
      const tx = [...node.applied.values()].find(tx => url.endsWith(tx.content.to));
      if (tx) node.buyerReads.add(kind(tx));
      // The buyer reads its Agreement and the commitment again after the payment is approved, before it asks the wallet to sign.
      if (tx && node.buyerClockPassesMs) node.buyerClockAheadMs = node.buyerClockPassesMs - Date.now();
    }
    if (call?.message === "getBlockByNumber" && call.data.blockNumber > 0) {
      const block = await response.json();
      if (block.response.content) {
        if (!times.has(call.data.blockNumber)) times.set(call.data.blockNumber, node.now() / 1000);
        block.response.content.timestamp = times.get(call.data.blockNumber);
      }
      return Response.json(block);
    }
    if (child && call?.message === "getTxByHash" && node.feeReadback) {
      const body = await response.json();
      if (body.response.content) {
        const unit = feeForm === "numbers" ? Number : String;
        const { networkFee, rpcFee, additionalFee } = fees();
        body.response.content.transaction_fee = {
          network_fee: unit(networkFee * 1e9), rpc_fee: unit(rpcFee * 1e9), additional_fee: unit(additionalFee * 1e9),
        };
      }
      return Response.json(body);
    }
    return response;
  };
  return node;
}
