// Unshipped test helper: a forwarder that puts a host world's node seams (`reply`, holds and refusals) in front of a live testnet
// node's fetch, and the injection point that reads the private module naming that node and its funded keys. No CI run sets the
// environment variable, so CI always builds the replay world.
import { lstatSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256Hex } from '@kynesyslabs/dacs';

// The environment variable naming the private module of a live run.
const LIVE_NODE_VARIABLE = 'DACS_LIVE_NODE';
const LIVE_MEMBERS = Object.freeze(['endpoint', 'sellerMnemonic', 'buyer', 'pay', 'startAt']);
const PRIVATE_MODE = 0o600;
// The repository checkout: four directories above this helper.
const CHECKOUT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * A node in front of `fetch` (a live node's): `fetch(url, options)` first awaits `reply(row)` (null by default) and returns its
 * answer when it has one, else forwards the request. `reads` lists each nodeCall message and execute stage, `confirms` and
 * `broadcasts` the transactions of the confirmTx and broadcastTx requests it was given (a refused one included, which is not
 * forwarded), `requests` every request as `{ stage, path, bodyHash }`, in order, and `forwarded` each request the endpoint
 * answered, as `{ stage, status }`.
 */
export function liveNode({ fetch, endpoint }) {
  const node = { reply: null, reads: [], confirms: [], broadcasts: [], requests: [], forwarded: [] };
  node.fetch = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null, call = body?.params?.[0];
    const row = { url: String(url), body, headers: { ...init.headers }, redirect: init.redirect, signal: init.signal };
    const stage = call ? call.message || call.extra : null;
    node.requests.push({ stage, path: new URL(String(url), endpoint).pathname, bodyHash: init.body === undefined ? null : sha256Hex(String(init.body)) });
    if (stage) node.reads.push(stage);
    if (call?.extra === 'confirmTx') node.confirms.push(structuredClone(call.data));
    if (call?.extra === 'broadcastTx') node.broadcasts.push(structuredClone(call.data.response.data.transaction));
    const answered = await node.reply?.(row);
    if (answered) return answered;
    const response = await fetch(url, init);
    node.forwarded.push({ stage, status: response.status });
    return response;
  };
  return node;
}

/**
 * Throws unless `node` forwarded at least one request to the live endpoint and got a successful HTTP answer, so a row that was
 * meant to run on a real node cannot pass with every answer made by the test's own seams.
 */
export function assertLiveNodeUsed(node) {
  if (!node.forwarded.some(({ status }) => status >= 200 && status < 300)) throw new Error('the live node answered no forwarded request: the row did not run on the live endpoint');
}

// Throws a TypeError unless `path` names a regular file outside the checkout, owned by this user and readable by nobody else.
function assertPrivateModulePath(path) {
  if (!isAbsolute(path)) throw new TypeError(`${LIVE_NODE_VARIABLE} must be an absolute path`);
  let status;
  try { status = lstatSync(path, { throwIfNoEntry: false }); } catch (cause) { throw new TypeError(`${LIVE_NODE_VARIABLE} must name a regular file that can be inspected`, { cause }); }
  if (!status?.isFile()) throw new TypeError(`${LIVE_NODE_VARIABLE} must name a regular file, not a link or a directory`);
  if (status.uid !== process.getuid()) throw new TypeError(`${LIVE_NODE_VARIABLE} must name a file this user owns`);
  if ((status.mode & 0o777) !== PRIVATE_MODE) throw new TypeError(`${LIVE_NODE_VARIABLE} must name a file of mode 0600`);
  const inside = relative(CHECKOUT, path);
  if (!inside.startsWith('..') && !isAbsolute(inside)) throw new TypeError(`${LIVE_NODE_VARIABLE} must name a file outside the repository checkout`);
}

/**
 * The live run's members `{ endpoint, sellerMnemonic, buyer, pay, startAt }` from the private module `DACS_LIVE_NODE` names, or
 * null when the variable is unset. Rejects with a TypeError naming the failed path check (a path that cannot be inspected keeps
 * the filesystem error as its `cause`), the import that failed (the import's own error is its `cause`) or the missing member.
 */
export async function liveFromEnvironment() {
  const path = process.env[LIVE_NODE_VARIABLE];
  if (path === undefined || path === '') return null;
  assertPrivateModulePath(path);
  let live;
  try { ({ default: live } = await import(pathToFileURL(path).href)); } catch (cause) { throw new TypeError(`the module ${LIVE_NODE_VARIABLE} names cannot be imported`, { cause }); }
  for (const member of LIVE_MEMBERS) if (live?.[member] === undefined) throw new TypeError(`the live module has no ${member}`);
  return live;
}
