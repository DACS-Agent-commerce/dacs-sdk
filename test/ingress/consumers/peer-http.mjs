import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { raw, refused, notAsked } from "./answers.mjs";

const headers = { "content-type": "application/json" };
const unused = () => assert.fail("unexpected operation during HTTP admission");
const oversized = id => id === "bytes.raw/exact-max-1mib" || id === "bytes.raw/over-limit";

async function post(endpoint, bytes) {
  const req = request(endpoint, { method: "POST", agent: false, headers: { ...headers, "content-length": bytes.length } });
  const reply = once(req, "response");
  req.end(bytes);
  const [res] = await reply;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return { status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) };
}

export async function nodeReader(load, digest) {
  const transport = await load("dist/transport/http.js");
  return async ({ id, rule, input }) => {
    if (rule !== "bytes.raw" || input.nonBytesKind) return notAsked();
    const bytes = raw(input);
    let admitted = false;
    const server = await transport.startDacsHttpMessageServerV1({
      hostname: "127.0.0.1", authority: "reader", maxBodyBytes: input.options?.maxBytes,
      inbox: {
        // The clock is read after JSON admission and before envelope authentication.
        readTime() { admitted = true; return Date.now(); },
        reserve: unused, load: unused, list: unused, recordDisposition: unused,
        extendRetention: unused, diagnostics: unused, purge: unused,
      },
      resolveIdentity: unused, validatePayload: unused, handleMessage: unused, signAcknowledgement: unused,
    });
    try {
      const { status, body } = await post(server.endpoint, bytes);
      if (oversized(id)) {
        assert.equal(status, 413);
        assert.equal(body.error, "request-body-too-large");
      }
      if (admitted) {
        assert.equal(status, 400);
        // The inbox exposes admission, but the transport keeps the decoded value private.
        return digest(JSON.parse(bytes.toString()));
      }
      assert.ok(["request-json-invalid", "request-body-empty", "request-body-too-large"].includes(body.error), body.error);
      return refused("invalid");
    } finally {
      await server.close();
    }
  };
}

function sellerHandler(http, wire, boundary, profile, receive) {
  const agent = {
    claim: "reader", transportAgreementOf: unused, continuationEvidenceOf: unused,
    retainsPaymentWork: unused, assertSettlementCredit: unused,
  };
  const binding = { profile, localDigest: "reader" };
  const stopped = () => false;
  const effectBoundary = boundary.createEffectBoundary({
    binding, stopped, currentLocal: unused, assertLocalEffectAdmission: unused,
    history: { read: unused, append: unused }, clock: { now: Date.now, after: unused },
    suspensions: { latest: unused, suspend: unused, resumeIfLatest: unused },
  });
  const context = wire.createWireContext({
    agent, binding, effectBoundary, stopped, now: Date.now, requireDelegation: false,
    tp1Network: { connection: unused }, ready: unused, readCommitmentReceipt: unused, journal: {},
    signer: { claim: agent.claim, sign: unused, readOnlyAnswerSigner: unused },
    store: { bind() {}, purchaseProfile: unused, sessionTerminal: unused, reservationAccounting: { reserveAccounted: unused } },
  });
  return http.createSellerHttpHandler(agent, {
    wire: context, sessionRoutes: { handlers: { "/read": receive } },
  });
}

async function sellerReply(http, url, bytes, result, id) {
  // Keep the stream open after the chunk so a byte-limit cancellation is observable.
  let sent = false;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (sent) return controller.close();
      sent = true;
      controller.enqueue(bytes);
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const client = http.createSellerAgentClient({
    url, fetchImpl: async () => new Response(body, { headers }),
  });
  try {
    return result(await client.propose({}));
  } catch (error) {
    if (!(error instanceof http.SellerUnavailableError) || error.causeCode !== "response-auth") throw error;
    if (oversized(id)) assert.ok(sent && cancelled, "oversized reply must cancel the body reader");
    return refused("invalid");
  }
}

export async function sellerReader(load, digest) {
  const { FIXTURE_PROFILE } = await import("../../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs");
  const http = await load("src/dacs/seller-http.mjs");
  const wire = await load("src/dacs/seller-wire-requests.mjs");
  const boundary = await load("src/dacs/effect-boundary.mjs");
  const config = await load("src/cli/config.mjs");
  const outbound = await load("src/util/http.mjs");
  return async ({ id, input, side }, result = digest) => {
    const bytes = raw(input);
    if (input.nonBytesKind) {
      assert.throws(() => config.parseSellerConfig(bytes), error =>
        error instanceof config.SellerConfigError && error.code === "seller_config_invalid" &&
        error.field === "$" && error.cause?.message === "seller.json must be Uint8Array");
      return refused("invalid");
    }
    if (input.options) {
      try {
        return result(await outbound.fetchBoundedJson("https://peer.example/", {
          ...input.options, timeoutMs: 1000, fetchImpl: async () => new Response(bytes, { headers }),
        }));
      } catch (error) {
        if (!(error instanceof outbound.OutboundError) || error.kind !== "invalid" || error.message !== "response exceeds byte limit") throw error;
        return refused("invalid");
      }
    }
    if (side === "reply") return sellerReply(http, "http://127.0.0.1:8080", bytes, result, id);
    let received;
    const server = createServer(sellerHandler(http, wire, boundary, FIXTURE_PROFILE, ({ body }) => {
      received = result(body);
      return { status: 200, bodyBytes: "{}", proofHeader: "reader" };
    }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = "http://127.0.0.1:" + server.address().port;
      const { status, body } = await post(url + "/read", bytes);
      if (oversized(id)) {
        assert.equal(status, 413);
        assert.equal(body.error, "body_too_large");
      }
      if (status !== 200) {
        assert.ok(["bad_json", "bad_request", "body_too_large"].includes(body.error), body.error);
        received = refused("invalid");
      }
      if (side !== "request") assert.deepEqual(await sellerReply(http, url, bytes, result, id), received, id);
      return received;
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  };
}

export async function clientReader(load, digest) {
  const http = await load("src/util/http.mjs");
  const seller = await load("src/dacs/seller-http.mjs");
  const publicEndpoint = "https://peer.example";
  return async ({ input }, result = digest) => {
    const bytes = raw(input);
    let failure;
    const client = seller.createSellerHttpsClient({
      publicEndpoint,
      connector: { send: async () => ({ status: 200, headers, body: bytes }) },
      authentication: {
        request: async () => ({ transmitGuards: { prepareTransmit() {}, beforeTransmit() {} } }),
        async verifyResponse(_payload, response) {
          try {
            const body = await http.fetchBoundedJson(publicEndpoint + "/", {
              expectedOrigin: publicEndpoint, maxBytes: 1_048_576, timeoutMs: 1000, ...input.options,
              fetchImpl: async () => new Response(response.body, { headers }),
            });
            return { body };
          } catch (error) {
            failure = error;
            throw error;
          }
        },
      },
    });
    try {
      return result(await client.propose({}));
    } catch (error) {
      if (failure && !(failure instanceof http.OutboundError && failure.kind === "invalid")) throw failure;
      if (!(error instanceof seller.SellerUnavailableError) || error.causeCode !== "response-auth") throw error;
      return refused("invalid");
    }
  };
}
