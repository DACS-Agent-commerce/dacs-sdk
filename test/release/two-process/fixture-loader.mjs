// Preload code of the two fixture children. The buyer's seller connector is the one module it replaces: the public seller origin leads to
// the other process on loopback. Every other wrapper calls the installed code and returns its result, after at most a pause.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest, ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";

const BOOTSTRAP = "/dacs/v1/sessions/bootstrap", PATHS = { challenge: "/dacs/v1/agreements/context/challenge", context: "/dacs/v1/agreements/context", payments: "/dacs/v1/payments",
  commands: "/dacs/v1/sessions/commands" };
const parsed = bytes => { try { return JSON.parse(bytes); } catch { return null; } };
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

/** Returns the job a request to the seller names, by the client's own rule for that route, or null. */
export function jobOf(path, body) {
  if ([PATHS.challenge, PATHS.context].includes(path)) return body?.scope?.jobId ?? null;
  if (path === PATHS.commands) return body?.scope?.jobId ?? body?.body?.jobId ?? null;
  return body?.transportIdentity?.jobId ?? body?.jobId ?? null;
}

function controlOf({ url, token }) {
  return async (name, value) => {
    const response = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ name, value }) });
    if (response.status !== 200) throw Error("fixture_control_refused:" + name);
  };
}

/** One loopback request with the connector's contract. Nothing is sent when a transmit hook or the job report fails. */
export function connector({ sellerOrigin, kitUrl, control, holdDelivery }, ConnectorError) {
  return Object.freeze({ async send(options) {
    const { origin, path, method, headers, body, deadlineMs, maxResponseBytes, maxResponseHeaderBytes, prepareTransmit, beforeTransmit } = options;
    const signal = AbortSignal.timeout(deadlineMs);
    let phase = "request";
    try {
      if (origin !== sellerOrigin) throw Error("fixture_origin_invalid");
      const jobId = jobOf(path, body && parsed(body));
      if (jobId) await control("job", jobId);
      phase = "admit";
      await prepareTransmit?.();
      signal.throwIfAborted();
      const answer = await new Promise((resolve, reject) => {
        const call = httpRequest(kitUrl + path, { method, signal, maxHeaderSize: maxResponseHeaderBytes, agent: false,
          headers: { ...headers, host: new URL(origin).host } }, async response => {
          try {
            const chunks = [];
            let size = 0;
            for await (const chunk of response) if ((size += chunk.length) > maxResponseBytes) throw Error("fixture_response_oversized"); else chunks.push(chunk);
            resolve({ status: response.statusCode, headers: response.headers, body: new Uint8Array(Buffer.concat(chunks)) });
          } catch (error) { reject(error); }
        });
        call.once("error", reject);
        beforeTransmit?.();
        phase = "response";
        call.end(body);
      });
      const nonce = path === BOOTSTRAP && parsed(Buffer.from(answer.body))?.sessionNonce;
      if (nonce) await control("challenge", nonce);
      if (delivered(answer.body)) {
        await control("delivery", sha256(answer.body));
        if (holdDelivery) await control("barrier", { name: "seller-response", state: sha256(answer.body) });
      }
      return answer;
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      throw new ConnectorError(phase, signal.aborted ? "timeout" : "other", "fixture seller call failed", error);
    }
  } });
}

/** Whether a seller answer carries the finished delivery: a payment command's answer with the final receipt of the Deliverable's write. */
export function delivered(bytes) {
  const { request, result } = parsed(Buffer.from(bytes)) ?? {};
  return request?.route === PATHS.payments && result?.answer?.delivery?.anchorReceipt?.state === "finalized";
}

/** Counts each signature of this process in its own file, so the count survives a kill. The first line proves the counter ran. */
function countSignatures(Demos, note) {
  for (const name of ["sign", "signMessage"]) {
    const original = Demos.prototype[name];
    Demos.prototype[name] = function (...args) { note(name); return Reflect.apply(original, this, args); };
  }
}

/** Pauses after the wallet journal stored the wanted payment state and before the wallet goes on. */
function pauseJournal(journal, state, control) {
  const append = journal.appendUnderLock;
  let used = false;
  journal.appendUnderLock = async (...args) => {
    const result = await Reflect.apply(append, journal, args), found = args.flat().find(value => value?.state === state && value.kind === "native");
    if (found && !used) {
      used = true;
      await control("barrier", { name: state, state: found.state });
    }
    return result;
  };
  return journal;
}

const replaced = {
  "/dacs-client/src/dacs/seller-https-connector.mjs": source => source.replace("export function createSellerHttpsConnector(",
    "export const createSellerHttpsConnector = () => globalThis.twoProcess.connector(SellerHttpsConnectorError);\nfunction installedConnector("),
  "/dacs-client/src/wallet/node-demos-loading.mjs": source => source.replace("export function loadNodeDemos(",
    "export const loadNodeDemos = () => globalThis.twoProcess.loadSdk(installedLoadNodeDemos);\nfunction installedLoadNodeDemos("),
  "/dacs-client/src/wallet/durable-journal.mjs": source => source.replace("export function openDurableWalletJournal(",
    "export const openDurableWalletJournal = (...args) => globalThis.twoProcess.journal(installedOpenJournal(...args));\nfunction installedOpenJournal("),
};

/** Installs the wrappers one child needs. The buyer has a `sellerOrigin`; the seller has none and keeps its own modules. */
export function install({ sellerOrigin, kitUrl, control: address, holdDelivery, pauseAt, signerFile, groups }) {
  // The run may have ended while this process started. Then the directory is gone, and the process ends here.
  if (groups) writeFileSync(join(groups, String(process.pid)), "group", { flag: "wx", mode: 0o600 });
  const control = controlOf(address), note = name => appendFileSync(signerFile, name + "\n", { mode: 0o600 });
  note("ready");
  let counted = false;
  globalThis.twoProcess = {
    connector: ConnectorError => connector({ sellerOrigin, kitUrl, control, holdDelivery }, ConnectorError),
    async loadSdk(load) {
      note("load");
      const sdk = await load();
      if (!counted) countSignatures(sdk.Demos, note);
      counted = true;
      return sdk;
    },
    journal: journal => pauseAt ? pauseJournal(journal, pauseAt, control) : journal,
  };
  const names = Object.keys(replaced).filter(name => sellerOrigin || name.endsWith("node-demos-loading.mjs"));
  registerHooks({ load(url, context, next) {
    const name = names.find(path => url.endsWith(path));
    if (name) {
      const before = readFileSync(new URL(url), "utf8"), source = replaced[name](before);
      if (source === before) throw Error("fixture_module_changed:" + name);
      return { format: "module", source, shortCircuit: true };
    }
    try { return next(url, context); }
    catch (error) {
      // Node 22 can drop the source of an untyped CommonJS file and then refuse its own empty result.
      if (error.code !== "ERR_INVALID_RETURN_PROPERTY_VALUE" || context.format != null || !url.startsWith("file:") || !url.endsWith(".js")) throw error;
      return { format: "commonjs", source: readFileSync(new URL(url)), shortCircuit: true };
    }
  } });
  if (sellerOrigin || !holdDelivery) return;
  // The seller has stored the delivery when it ends this answer. The answer waits here, and no byte of it has left.
  const end = ServerResponse.prototype.end;
  let used = false;
  ServerResponse.prototype.end = function (...args) {
    if (used || !args[0] || !delivered(args[0])) return Reflect.apply(end, this, args);
    used = true;
    control("barrier", { name: "seller-answer", state: sha256(args[0]) }).then(() => Reflect.apply(end, this, args), () => this.destroy());
    return this;
  };
}
