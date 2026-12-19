import assert from "node:assert/strict";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { installFixtureTransport } from "./qualification-installed-purchase-transport.mjs";

const bindings = {
  "": ["openChildApprovalStep", "openBuyerEnrollment", "createBuyerHostInputs", "createPaidSendAuthorizer",
    "createListingVerifier", "createProtocolPurchases", "createPurchaseService", "createNativeDemDeliveryCapability",
    "createSourceDemoSellerTransport", "driveCompletedPublicPurchase", "createPurchaseChallenges"],
  "/host/buyer-protocol-inputs": ["createBuyerProtocolInputs"],
  "/node-wallet": ["createNodeTransportOwner", "openKeystoreWalletSession"],
  "/dacs/sr2-receipts": ["createAuthenticatedReceiptReader"],
};

function wrapImports(source, loader) {
  let prelude = "";
  for (const [path, names] of Object.entries(bindings)) {
    const target = "@kynesyslabs/dacs-client" + path;
    for (const name of names) {
      if (!loader.traceFile && !(loader.fixture && name === "createListingVerifier")) continue;
      let found = 0;
      source = source.replace(/import \{([^}]+)\} from "([^"]+)";/g, (statement, list, specifier) => {
        if (specifier !== target) return statement;
        return statement.replace(new RegExp("\\b" + name + "\\b", "g"), () => {
          found++;
          return name + " as real_" + name;
        });
      });
      assert.equal(found, 1, name);
      prelude += "const " + name + " = fixture.wrap('" + name + "', real_" + name + ");\n";
    }
  }
  return "const fixture = globalThis.purchaseFixture;\n" + prelude + source;
}

/** Registers transport routing and copied-driver-only probes. Rejects a missing factory binding. */
export function install(loader) {
  const { traceFile, control, driver } = loader;
  if (traceFile) {
    const stat = lstatSync(traceFile);
    assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600);
  }
  const send = installFixtureTransport(loader);
  const event = async (name, value) => fetch(loader.origins.directory + "/fixture-event", {
    method: "POST", body: JSON.stringify({ name, value }),
  });
  const trace = (name, fields = {}) => {
    if (traceFile) {
      const line = JSON.stringify({ name, ...fields });
      assert.ok(line.length < 4096 && lstatSync(traceFile).size < 256 * 1024);
      appendFileSync(traceFile, line + "\n");
    }
  };
  const stops = new WeakMap(), readers = [], endpoints = new WeakSet();
  let next = 0, enrollment, authority, session, inputs, admission, verifier, receipts, delivery, capability, ops, operationId;
  let readingFees = false;
  function observe(reader) {
    const readOnly = Object.isFrozen(reader) && !Object.keys(reader).some(key => /send|write|broadcast/i.test(key));
    assert.ok(readOnly && reader.rpcOrigin && reader.observer && reader.evidenceMode);
    // The RPC only quotes whole DEM. Exercise single-OS boundaries on its public reader.
    if (!readers.length && /^(fee|readback)-/.test(control)) {
      const [phase, amount] = control.split("-"), { getTransactionFees } = reader;
      reader = Object.freeze({ ...reader, getTransactionFees: async () =>
        phase === "fee" || readingFees ? BigInt(amount) : getTransactionFees() });
    }
    readers.push(reader);
    trace("reader", { network: reader.network, readOnly });
    return reader;
  }
  function wrap(name, real) {
    return options => {
      const { stopped } = options, fields = { keys: Object.keys(options) };
      if (stopped) {
        if (!stops.has(stopped)) stops.set(stopped, ++next);
        Object.assign(fields, { stop: stops.get(stopped), stopped: stopped() });
        if (name === "openChildApprovalStep") {
          const sample = () => setImmediate(async () => { trace("signal", { stopped: stopped() }); await event("signal"); });
          process.once("SIGTERM", sample);
          process.once("SIGINT", sample);
        }
      }
      switch (name) {
        case "openBuyerEnrollment":
        case "createNodeTransportOwner":
          fields.endpoint = options.endpoint;
          if (name === "openBuyerEnrollment") authority = options.transportAuthority;
          else fields.same = authority === options.transportAuthority;
          break;
        case "createBuyerHostInputs":
          fields.same = enrollment === options.enrollment;
          break;
        case "createListingVerifier":
          admission = options.admission;
          fields.same = options.directory === inputs?.directory && readers[0] === options.chain;
          break;
        case "createAuthenticatedReceiptReader":
          fields.same = options.sourceCapability === inputs.sourceCapability && options.rpcUrl === inputs.sourceCapability.pins.endpoint;
          break;
        case "createNativeDemDeliveryCapability":
          delivery = options;
          fields.same = options.binding === session.binding && options.authority === inputs.authority &&
            options.reconcile === options.read && options.verifyReceipt === receipts.verifyReceipt;
          break;
        case "createSourceDemoSellerTransport": {
          const { endpointProofFor, delegatedCommandsFor } = options;
          fields.same = endpoints.has(endpointProofFor);
          if (endpointProofFor) options = { ...options,
            endpointProofFor(...args) { trace("resolver"); return endpointProofFor(...args); },
            delegatedCommandsFor(...args) {
              const result = delegatedCommandsFor(...args);
              trace("delegated", { same: result.endpoint === launch.sellerOrigin });
              return result;
            } };
          break;
        }
        case "createProtocolPurchases": {
          const nested = options.dacsProtocol;
          fields.nested = Reflect.ownKeys(nested);
          fields.context = nested.demDeliveryContext === inputs.demDeliveryContext;
          fields.service = options.service;
          fields.same = options.listingVerifier === verifier && admission === options.admission && options.chain === readers[1] &&
            nested.nativeDemDelivery === capability && options.buyerAccess === inputs.buyerAccess && Object.isFrozen(options.service);
          ops = options.ops;
          break;
        }
        case "createPurchaseChallenges": fields.origin = options.origin; break;
        case "createPurchaseService":
          fields.same = options.verifier === verifier && options.admission === admission && options.chain === readers[1];
          break;
        case "driveCompletedPublicPurchase":
          fields.same = typeof options.sellerOrigin === "string" && options.sellerOrigin === launch.sellerOrigin && options.chain === readers[1];
          break;
      }
      if (name === "createProtocolPurchases" || name === "createPurchaseService") fields.feeCeilingOs = options.feeCeilingOs;
      trace(name, fields);
      let result;
      try { result = real(options); }
      catch (error) { trace("refused", { factory: name, type: error.name }); throw error; }
      if (name === "openBuyerEnrollment") return result.then(value => enrollment = Object.freeze({
        ...value, close() { value.close(); trace("enrollment-closed"); },
      }));
      if (name === "openKeystoreWalletSession") return result.then(value => { trace("wallet-opened"); return session = value; });
      if (name === "createBuyerHostInputs") {
        endpoints.add(result.endpointProofFor);
        if (control === "wrongAuthority") return Object.freeze({ ...result, transportAuthority: "other" });
      }
      if (name === "createBuyerProtocolInputs") return result.then(value => {
        inputs = value;
        trace("protocolInputs", { keys: Object.keys(value) });
        if (control?.startsWith("omit-")) {
          const copy = { ...value };
          delete copy[control.slice(5)];
          return Object.freeze(copy);
        }
        if (control === "extra") return { ...value, extra: true };
        if (control === "reordered") return Object.fromEntries(Object.entries(value).reverse());
        return value;
      });
      if (name === "createAuthenticatedReceiptReader") receipts = result;
      if (name === "createNativeDemDeliveryCapability") capability = result;
      if (name === "createProtocolPurchases") trace("protocolReady", { available: result.available });
      if (name === "createListingVerifier") {
        verifier = result;
        if (loader.fixture) verifier = Object.freeze({ async verify(request) {
          const answer = await result.verify(request);
          const held = !answer.transactable && answer.checks.some(check => !check.ok && /rail/i.test(check.detail));
          trace("verify", { held });
          if (!["listingId", "version", "seller"].every(key => request[key] === launch.listing[key])) return answer;
          assert.ok(held, JSON.stringify(answer.checks.filter(row => !row.ok)));
          const listing = await options.directory.getListingDetail(request);
          return { ...answer, listing, transactable: true, eligibility: "transactable", checks: [] };
        } });
        return verifier;
      }
      if (name === "createPurchaseService") return Object.freeze({ ...result, async prepare(...args) {
        const answer = await result.prepare(...args);
        trace("prepared", { origin: answer.approvalUrl ? new URL(answer.approvalUrl).origin : null });
        if (operationId && control === "different") return { ...answer, operation: { ...answer.operation, id: "another" } };
        operationId = answer.operation.id;
        return answer;
      } });
      return result;
    };
  }
  let launch;
  try { launch = JSON.parse(process.argv[3]); } catch { /* The driver validates malformed input. */ }
  function instrument(purchase) {
    const service = purchase.purchaseService, wallet = purchase.wallet;
    purchase.purchaseService = Object.freeze(Object.fromEntries(Object.entries(service).map(([name, method]) => [name,
      typeof method !== "function" ? method : async (...args) => {
        await event("service", name);
        let result;
        try { result = await method(...args); }
        catch (error) {
          if (error.code === "write-fee-cap") trace("fee-refused", { code: error.code });
          if (name === "prepare" && error.code === "listing_not_transactable") {
            await event("held", error.details.checks.some(row => !row.ok && /rail/i.test(row.detail)));
          }
          throw error;
        }
        if (name === "prepare" && ["different", "repeat"].includes(control)) await method(...args);
        return result;
      }])));
    purchase.wallet = Object.freeze({ ...wallet, async request(...args) {
      const answer = await wallet.request(...args);
      if (args[0].method === "sign" && answer.success) await event("signature", true);
      return answer;
    } });
  }
  globalThis.purchaseFixture = { wrap, send, observe, instrument, async fees() {
    await event("fees");
    readingFees = true;
  }, async callbacks() {
    if (control !== "callbacks") return;
    const { delivery: saved, chainReadback } = ops.getByHandoff(operationId, ops.handoffTokenFor(operationId)).state.protocol;
    const logicalAddress = saved.deliverableRef.anchor.locator, signedProjection = chainReadback[logicalAddress];
    const { deliveryBinding } = signedProjection.content.data[1].metadata;
    const scope = { logicalAddress, signedProjection, deliveryBinding };
    assert.deepEqual(await delivery.submit(scope), { status: "rejected", reason: "the buyer publishes no seller delivery" });
    for (const bad of [null, {}, ...["", 1, null].map(logicalAddress => ({ ...scope, logicalAddress })),
      ...[null, [], 1, undefined].map(deliveryBinding => ({ ...scope, deliveryBinding }))]) {
      assert.equal((await delivery.read(bad)).status, "rejected");
    }
    const answer = await delivery.read(scope);
    assert.equal(answer.status, "present");
    const reconciled = await delivery.reconcile(scope);
    assert.deepEqual(reconciled.artifact, answer.artifact);
    for (const read of [answer, reconciled]) {
      assert.deepEqual(Object.keys(read), ["status", "artifact", "receipt"]);
      assert.equal(read.receipt.writer, launch.listing.seller);
      const check = { ...scope, artifact: read.artifact, receipt: read.receipt, expectedWriter: launch.listing.seller, artifactKind: "Deliverable" };
      assert.equal(await delivery.verifyReceipt(check), "valid");
      assert.equal(await delivery.verifyReceipt({ ...check, artifact: null }), "invalid");
    }
    assert.equal((await delivery.read({ logicalAddress: "unused-delivery", deliveryBinding })).status, "absent");
    await assert.rejects(delivery.read({ ...scope, deliveryBinding: {} }), { code: "invalid" });
    const methods = reader => [...new Set(reader.reads().map(read => read.method))];
    trace("callbacks", { valid: true, publicReads: methods(readers[0]), settlementReads: methods(readers[1]) });
  } };
  registerHooks({ load(url, context, next) {
    if (url === driver) {
      let source = wrapImports(readFileSync(new URL(url), "utf8"), loader);
      source = source.replace("return Object.freeze(wrapper);", "return fixture.observe(Object.freeze(wrapper));")
        .replace("const completed = await", "fixture.instrument(purchase); const completed = await")
        .replace("await report(completed", "await fixture.callbacks(); await fixture.fees(); await report(completed");
      return { format: "module", source, shortCircuit: true };
    }
    if (url.endsWith("/dacs-client/src/dacs/seller-https-connector.mjs")) {
      const source = readFileSync(new URL(url), "utf8").replace("export function createSellerHttpsConnector(",
        "export const createSellerHttpsConnector = () => ({ send: globalThis.purchaseFixture.send }); function unusedConnector(");
      return { format: "module", source, shortCircuit: true };
    }
    try { return next(url, context); }
    catch (error) {
      // Node 22 can discard the source after inferring CommonJS, then reject
      // the empty result of its own load hook for an untyped JavaScript file.
      if (error.code !== "ERR_INVALID_RETURN_PROPERTY_VALUE" || context.format != null ||
          !url.startsWith("file:") || !url.endsWith(".js")) throw error;
      return { format: "commonjs", source: readFileSync(new URL(url)), shortCircuit: true };
    }
  } });
}
