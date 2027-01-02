// Ends one side of the talk like a killed process. Its files are copied at the moment its next box would leave, so the restart
// sees exactly what was on disk then. What the old program still does afterwards reaches neither the relay nor the kept files.
import { AsyncLocalStorage } from 'node:async_hooks';
import { cpSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseTurnPacket } from '../../packages/dacs-seller/src/dacs/negotiation/order.mjs';
import { SELLER_STATE_LOCK_FILE } from '../../packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs';
import { line } from './price-talk-relay-fixture.mjs';

/** The buyer's saved talk and lifecycle, read only. */
export function buyerTalk(stateDir, jobId) {
  const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
  try {
    const row = db.prepare(`SELECT t.talk, t.lifecycle, o.status FROM buyer_talks t JOIN operations o ON o.job_id = t.job_id WHERE t.job_id = ?`).get(jobId);
    return row && { talk: JSON.parse(row.talk), life: row.lifecycle && JSON.parse(row.lifecycle), status: row.status };
  } finally { db.close(); }
}

// The signed acceptance that waits in a side's saved outbox. The record says "accepted" only once the other side has confirmed it.
const waiting = life => (life?.outbox ?? []).filter(entry => ['pending', 'indeterminate'].includes(entry.state))
  .map(entry => parseTurnPacket(entry.packet)).find(turn => turn?.unsigned.type === 'accept')?.messageHash;
const unsent = {
  buyer: (directory, jobId) => waiting(buyerTalk(directory, jobId)?.life),
  seller(directory) {
    const root = join(directory, 'seller', 'negotiation');
    return readdirSync(root, { recursive: true, withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith('.json'))
      .map(file => waiting(JSON.parse(readFileSync(join(file.parentPath, file.name), 'utf8')).record)).find(Boolean);
  },
};

/** Cuts `account` off at the first box it sends once its own files hold its signed acceptance. Answers with what was saved then. */
export function killAfterAcceptance(side, account, directory, jobId) {
  const kept = { acceptance: null };
  line.cut = from => {
    const acceptance = from === account && unsent[side](directory, jobId);
    if (!acceptance) return false;
    cpSync(directory, directory + '.kept', { recursive: true });
    kept.acceptance = acceptance;
    return true;
  };
  return kept;
}

const programs = new AsyncLocalStorage();
/** Everything that `run` starts belongs to this one start of the buyer's program. */
export const inProgram = (program, run) => programs.run(program, run);

/**
 * Lets a test kill one side at a chosen moment of the purchase, not close it. At that moment its files are copied. From then on
 * the old program reaches neither the node, nor the other side, nor the relay, and what it still saves is thrown away.
 * `arm.buyer({ account, directory, before })` looks before each request of the buyer's program, `after` looks after its answer has
 * been made and before the program gets it. `arm.seller` looks after each transaction that the node took.
 */
export function killSwitch(world) {
  const { options, node, config, signer } = world, send = options.fetchImpl, prior = node.intercept;
  const armed = {};
  let sellerGone = false;
  const lost = () => { throw new TypeError('fetch failed'); };
  function end(side) {
    const kill = armed[side];
    cpSync(kill.directory, kill.directory + '.kept', { recursive: true });
    line.ended.add(kill.account);
    kill.done = true;
    armed[side] = undefined;
  }
  options.fetchImpl = async (url, init) => {
    const program = programs.getStore();
    if (program?.ended) lost();
    if (program && armed.buyer?.before?.()) { program.ended = true; end('buyer'); lost(); }
    const answer = await send(url, init);
    if (program?.ended || (sellerGone && new URL(url).origin === config.publicOrigin)) lost();
    if (program && armed.buyer?.after?.()) { program.ended = true; end('buyer'); lost(); }
    return answer;
  };
  globalThis.__dacsTestnetBuyFetchImpl = options.fetchImpl;
  node.intercept = async row => {
    const call = row.body?.params?.[0], tx = call?.extra === 'broadcastTx' ? call.data.response.data.transaction : null;
    if (sellerGone && tx?.content.from === signer.address) lost();
    const answer = await prior(row);
    if (tx && armed.seller?.after(tx)) {
      sellerGone = true;
      end('seller');
      if (tx.content.from === signer.address) lost();
    }
    return answer;
  };
  return { arm: Object.fromEntries(['buyer', 'seller'].map(side => [side, kill => armed[side] = kill])), sellerStarts() { sellerGone = false; } };
}

/**
 * Call this once the old program is closed. A killed process leaves its state lock behind and the next one takes it over, because
 * the holder has exited. Here the holder is this test's own process and lives on, so the lock of the kept files is taken away.
 */
export function restoreKept(account, directory) {
  rmSync(directory, { recursive: true, force: true });
  renameSync(directory + '.kept', directory);
  rmSync(join(directory, SELLER_STATE_LOCK_FILE), { force: true });
  line.ended.delete(account);
}
