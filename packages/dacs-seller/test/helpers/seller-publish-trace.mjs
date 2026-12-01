// Unshipped test helper: one ordered event log of what a seller world does that a test can observe from outside the host:
// its replay node's reads, its payment reads, its approvals and their settlements, its transaction signatures and the
// test's own marks.
import { spyTransactionSignatures } from './seller-node-wallet-world.mjs';

// The nodeCall message, or the execute stage, of a request row of the replay node.
const messageOf = (row) => row.body?.params?.[0]?.message || row.body?.params?.[0]?.extra;

/**
 * A new trace. Its members:
 * - `events()`: the log so far, a new array of strings in log order: `mark:<name>`, `node:<message>`, `pay:<message>`, `sign`,
 *   `approve` and `settle`;
 * - `mark(name)` appends `mark:<name>`;
 * - `watchNode(node)` appends `node:<message>` for each read a `replayNode` records in `node.reads`, in that order, or
 *   `pay:<message>` when a predicate given to `payReads` accepts the read's request row; the returned `unwatch()` ends it;
 * - `payReads(predicate)`: `predicate(row)` is asked for each watched read with the request row the node answers
 *   (`{ url, body, headers, signal }`); the returned `unregister()` ends it;
 * - `approval(inner)` returns an approval double that appends `approve`, then calls `inner` and returns or throws what it
 *   does. It keeps `inner.retained` and `inner.confirm`, and has a `settle` only when `inner` has one: each call of it awaits
 *   `inner.settle` with the same arguments, then appends `settle`;
 * - `spySignatures(mocker)` (await it) appends `sign` after each transaction signature of a Node composition built after
 *   the call, through `spyTransactionSignatures`, and resolves that spy's list of signed nonces;
 * - `wrapSigner(sign)` returns a function that returns or throws what `sign` does for the same bytes; it logs nothing.
 */
export function createPublishTrace() {
  const log = [], payPredicates = new Set();
  const classOf = (row) => ([...payPredicates].some((predicate) => predicate(row)) ? 'pay' : 'node');
  const approval = (inner) => {
    const approve = (...args) => { log.push('approve'); return inner(...args); };
    approve.retained = inner.retained;
    approve.confirm = inner.confirm;
    if (typeof inner.settle === 'function') {
      approve.settle = async (...args) => { try { return await inner.settle(...args); } finally { log.push('settle'); } };
    }
    return approve;
  };
  return Object.freeze({
    events: () => [...log],
    mark: (name) => { log.push(`mark:${name}`); },
    // The replay node records a read synchronously when its intercept is called, so the entries it added are known at once.
    watchNode(node) {
      const intercept = node.intercept;
      let watching = true;
      node.intercept = (row) => {
        const recorded = node.reads.length, answer = intercept(row);
        if (watching && node.reads.length > recorded) log.push(`${classOf(row)}:${messageOf(row)}`);
        return answer;
      };
      return () => { watching = false; };
    },
    payReads(predicate) {
      payPredicates.add(predicate);
      return () => { payPredicates.delete(predicate); };
    },
    approval,
    spySignatures: (mocker) => spyTransactionSignatures(mocker, () => { log.push('sign'); }),
    wrapSigner: (sign) => (bytes) => sign(bytes),
  });
}
