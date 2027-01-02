// A person at the terminal of `testnet-buy.mjs talk`, in the world of the joined walk: the real command, the real client and seller,
// a stand-in chain, relay and clock. The wallet is the encrypted fixture file, so every signature comes from it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { claimForAddress } from '../../packages/dacs-client/src/signatures.mjs';
import { openOwnerLimits, ownerLimitsFile } from '../../packages/dacs-client/src/host/owner-limits.mjs';
import { createOwnListStore } from '../../packages/dacs-seller/src/dacs/own-list-store.mjs';
import { readPassphrase } from '../../scripts/testnet-buy.mjs';
import { TEXT, runTalk } from '../../scripts/testnet-buy/talk.mjs';
import { writtenOnce } from './price-talk-evidence.mjs';
import { createScriptedTerminal } from './testnet-buy-terminal.mjs';
import { mark, screen } from './price-talk-course-log.mjs';
import { courseChecks } from './price-talk-course-checks.mjs';

const PASS = /Keystore passphrase: $/, FIRST = /Your first offer in DEM: $/, TOP = /The most you would pay in DEM, without fees: $/;
const START = /Type yes to put this seller on your own list .*: $/, ASKS = /The seller asks 2\.4 DEM\.[^]*to end the talk: $/;
const APPROVE = /Type APPROVE ([0-9a-f]{64}) to approve; anything else refuses: $/, RESUME = /Type yes to go on with the talk, .*: $/;
const PAY_ON = /Type yes to go on to the payment, or stop to end this purchase now\. .*: $/, AGAIN = /Type yes to try the payment again\. .*: $/;

export async function commandWalk({ step, t, world, release, trustedNode, variant }) {
  const plain = variant === 'command-plain';
  const { stateDir, rpcUrl, keystorePath, buyerAddress, directoryOrigin, paymentInclusionMarginMs } = world.options;
  const { listingId, version, seller, listing } = world.verification, configPath = join(world.root, 'buyer.json');
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(configPath, JSON.stringify({ buyerKeystorePath: keystorePath, buyerAddress, buyerPassphraseFd: '3', durableStoreDir: stateDir,
    chainRpcOrigin: new URL(rpcUrl).origin, directoryOrigin, publicOrigin: 'https://buyer.test', listingId, trustedNode,
    buyerMandateCapOs: '100000000000', paymentInclusionMarginMs }), { mode: 0o600 });
  t.mock.method(globalThis, 'fetch', world.options.fetchImpl);
  const own = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'));
  try { createOwnListStore({ db: own }).add(claimForAddress(buyerAddress), Date.now()); } finally { own.close(); }
  // The clock follows the command's own waiting, so a slow machine does not spend the walk on repeats that became due while it
  // worked. Once the talk is closed the command only waits for blocks, and then the clock goes faster.
  async function pause(ms) {
    const closed = Boolean(saved()[0]?.closed);
    await new Promise(resolve => setTimeout(resolve, closed ? 100 : ms));
    world.clock.advance(world.nativeSignatures.length ? 15_000 : closed ? 5_000 : ms);
  }

  /** Runs the command once. `script` lists what the person types at each question, in order; the last screen comes back. */
  async function run(argv, script = [], outcome = {}) {
    const terminal = createScriptedTerminal(), { input, output } = terminal, { write } = output, answers = [...script];
    input.isTTY = output.isTTY = true;
    let from = 0, problem;
    const extras = outcome.extras = [];
    output.write = chunk => {
      write(chunk);
      if (plain) screen(String(chunk));
      const shown = terminal.written().slice(from);
      if (!/: $/.test(shown)) return true;
      from = terminal.written().length;
      if (answers[0]?.[2] === 'repeated' && !answers[0][0].test(shown)) answers.shift();
      const [question, answer, repeated] = answers[0] ?? [];
      if (!repeated) answers.shift();
      // Measurement only: the program asks again. The person goes on, and the run counts it as a question too many.
      const again = plain && !question?.test(shown) && extras.length < 5 && [AGAIN, PAY_ON, RESUME, APPROVE].find(known => known.test(shown));
      if (again) {
        if (question && !repeated) answers.unshift([question, answer, repeated]);
        extras.push(shown.trim().split('\n').at(-1).replace(/[0-9a-f]{64}/, '<hash>'));
        mark('asked again: ' + extras.at(-1));
        setImmediate(() => terminal.send(again === APPROVE ? 'APPROVE ' + APPROVE.exec(shown)[1] : 'yes'));
        return true;
      }
      if (!question?.test(shown)) {
        problem ??= new Error('unexpected question: ' + shown);
        setImmediate(terminal.end);
        return true;
      }
      // A failed check of the shown facts ends the input, as an unexpected question does.
      let line;
      try { line = typeof answer === 'function' ? answer(shown) : answer; } catch (error) { if (!plain) throw error; problem ??= error; line = null; }
      if (plain) mark('question answered: ' + shown.trim().split('\n').at(-1).replace(/[0-9a-f]{64}/, '<hash>'));
      setImmediate(line === null ? terminal.end : () => terminal.send(line));
      return true;
    };
    const exit = await runTalk({ argv, io: { stdin: input, stdout: output, now: Date.now }, readPassphrase, release, ...(plain ? {} : { pause }) });
    Object.assign(outcome, { exit, text: terminal.written(), left: answers.filter(([, , repeated]) => !repeated).map(([question]) => String(question)) });
    process.send({ screen: [`$ testnet-buy.mjs ${argv.join(' ').replace(configPath, '<config>').replace(seller, '<seller>')}`, terminal.written(), `exit ${exit}`].join('\n') });
    if (problem) throw problem;
    assert.deepEqual(answers.map(([question]) => String(question)), [], 'questions that never came');
    return { exit, text: terminal.written() };
  }
  const argvWith = file => ['talk', '--config', configPath, '--seller-claim', seller, '--listing-version', String(version), '--seller-enrollment-file', file];
  const argv = argvWith(world.options.sellerEnrollmentFile), talk = script => run(argv, script);
  const limits = (...amounts) => run(['limits', '--config', configPath, ...['--day', '--purchase', '--fees'].flatMap((name, i) => amounts[i] ? [name, amounts[i]] : [])]);
  const saved = () => {
    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
    try {
      return db.prepare(`SELECT o.id, o.status, o.created_at, o.expires_at, o.handoff_expires_at, json_extract(t.talk, '$.closedAt') AS closed
        FROM operations o LEFT JOIN buyer_talks t ON t.job_id = o.job_id ORDER BY o.created_at`).all();
    } finally { db.close(); }
  };
  // Every yes stands under the same five facts.
  const seen = [];
  const facts = amount => shown => {
    const block = shown.slice(shown.lastIndexOf('Service: '));
    assert.ok(block.includes('Service:      ' + listing.offering.title), block);
    assert.ok(block.includes('Seller:       ' + seller), block);
    assert.match(block, amount);
    assert.match(block, /\nHighest fee: {2}[0-9.]+ DEM/);
    assert.match(block, /\nTime left: {4}[0-9]+ min [0-9]+ s \(until /);
    return shown;
  };
  const yes = amount => shown => { facts(amount)(shown); return 'yes'; };
  const approve = (amount, kind) => shown => {
    facts(amount)(shown);
    seen.push(kind);
    return 'APPROVE ' + APPROVE.exec(shown)[1];
  };
  // The seller asks 2.4 DEM. The walk that pays offers that at once, so it has one round less.
  const opening = variant === 'command-wait' ? '2.4' : '2.1', offered = new RegExp(`first offer ${opening.replace('.', '\\.')} DEM, at most 2\\.45 DEM`);
  const begin = [[PASS, PASSPHRASE], [FIRST, opening], [TOP, '2.45'], [START, yes(offered)]];
  // The session's signatures and the publication of the buyer's own check, as with a fixed price. Only the last one costs a fee.
  const publish = [new RegExp(`${offered.source}[^]*${APPROVE.source}`), approve(offered, 'session'), 'repeated'];

  if (variant === 'command-fixed') {
    await step('a seller enrollment file that is missing, unusable or without this seller starts nothing', async () => {
      await limits('60', '40', '20');
      const file = join(world.root, 'sellers.json');
      for (const [content, sentence] of [[null, TEXT.badEnrollment], ['{', TEXT.badEnrollment], ['{"entries":[]}', TEXT.notEnrolled]]) {
        if (content) writeFileSync(file, content, { mode: 0o600 });
        // An empty script: a question for the passphrase would fail the run.
        const { exit, text } = await run(argvWith(file));
        assert.deepEqual([exit, text], [1, sentence + '\n']);
      }
      assert.equal(existsSync(join(stateDir, 'purchases.sqlite')), false);
    });
    return step('a fixed price has no talk', async () => {
      await limits('60', '40', '20');
      const { exit, text } = await talk();
      assert.deepEqual([exit, text], [1, TEXT.noTalk + '\n']);
    });
  }

  // Measurement only: the same person, questions and answers, but one program from the offer to the end. Nothing closes, nothing is
  // refused, no clock is moved, and the command waits with its own default pause.
  if (variant === 'command-plain') {
    await step('limits saved', async () => assert.equal((await limits('60', '40', '20')).exit, 0));
    mark('limits saved');
    const script = [...begin, publish, [ASKS, yes(/2\.4 DEM, asked by the seller/)], [APPROVE, approve(/Amount: {7}2\.4 DEM\n/, 'agreement')],
      [APPROVE, approve(/Amount: {7}2\.4 DEM\n/, 'purchase')],
      [APPROVE, approve(/Amount: {7}2\.4 DEM\n/, 'transfer')]];
    const outcome = { text: '', left: [], exit: null };
    try { Object.assign(outcome, await run(argv, script, outcome)); }
    catch (error) { outcome.problem = error; }
    mark('the command ended');
    return step('what the run shows at its end', () => courseChecks({ world, stateDir, keystorePath, outcome, seen }));
  }

  await step('no limits, then a limit that is too small', async () => {
    const first = await talk();
    assert.deepEqual([first.exit, first.text], [1, `No spending limits are saved. Nothing was signed.\n${TEXT.setLimits}\n`]);
    assert.equal((await limits('3', '3', '1')).exit, 0);
    const { exit, text } = await talk([[PASS, PASSPHRASE], [FIRST, '2.1'], [TOP, '2.45']]);
    assert.equal(exit, 1);
    assert.match(text, /Your limit is used up\. This needs up to 3\.45 DEM with fees\. Left for one purchase: 3 DEM\./);
    assert.deepEqual(saved(), []);
    assert.equal((await limits('60', '40', '20')).exit, 0);
  });
  if (variant !== 'command-wait') await step('question, offer and a closed program', async () => {
    // The input ends at the seller's price, as when the window is closed.
    const { exit } = await talk([...begin, publish, [ASKS, shown => { facts(/2\.4 DEM, asked by the seller/)(shown); return null; }]]);
    assert.equal(exit, 1);
    const [order, ...more] = saved();
    assert.deepEqual([order.status, more.length], ['agreement_pending', 0]);
    assert.equal(order.handoff_expires_at, order.expires_at, 'the access ends with the purchase');
    assert.ok(Date.parse(order.expires_at) - Date.parse(order.created_at) > 1_800_000, 'longer than a fixed price');
    assert.ok(Date.parse(order.expires_at) - Date.parse(order.created_at) <= 7_200_000);
    assert.equal(world.nativeSignatures.length, 0);
  });
  if (variant === 'command-late') {
    return step('time over', async () => {
      world.clock.advance(7_200_000);
      const { exit, text } = await talk([[PASS, PASSPHRASE]]);
      assert.equal(exit, 1);
      assert.ok(text.endsWith(`${TEXT.closed}\n${TEXT.late}\n`), text);
      assert.ok(['cancelled', 'expired'].includes(saved()[0].status), saved()[0].status);
      const next = await talk([[PASS, PASSPHRASE], [FIRST, '']]);
      assert.equal(next.exit, 1);
      assert.equal(world.nativeSignatures.length, 0);
    });
  }
  const agree = [...(variant === 'command' ? [[ASKS, yes(/2\.4 DEM, asked by the seller/)]] : []), [APPROVE, approve(/Amount: {7}2\.4 DEM\n/, 'agreement')]];
  const buy = [[APPROVE, approve(/Amount: {7}2\.4 DEM\n/, 'purchase')], [APPROVE, approve(/Amount: {7}2\.4 DEM\nHighest fee: {2}2 DEM\nTime left: {4}2 min 0 s /, 'transfer')]];
  const refuse = [APPROVE, shown => { facts(/Amount: {7}2\.4 DEM\n/)(shown); assert.equal(world.nativeSignatures.length, 0); return 'no'; }];
  if (variant === 'command') {
    await step('started again, price agreed, closed before the payment', async () => {
      // A minute later the closed program no longer holds the checks.
      world.clock.advance(60_000);
      const { exit, text } = await talk([[PASS, PASSPHRASE], [RESUME, yes(/at most 2\.45 DEM/)], ...agree, refuse, [AGAIN, null]]);
      assert.equal(exit, 1);
      assert.ok(text.includes(TEXT.closed));
      assert.equal(saved()[0].status, 'awaiting_approval');
    });
    const goOn = [PAY_ON, yes(/Amount: {7}2\.4 DEM\n/)];
    await step('started again after both have signed, purchase approved, closed before the transfer', async () => {
      const { exit, text } = await talk([[PASS, PASSPHRASE], goOn, buy[0], refuse, [AGAIN, null]]);
      assert.equal(exit, 1);
      assert.ok(text.includes(`${TEXT.closed}\n${TEXT.agreedBefore}\n`), text);
      assert.deepEqual([saved()[0].status, world.nativeSignatures], ['approved', []]);
    });
  }
  // The third program asks only for the transfer: the approval of the purchase was saved and still stands.
  const paid = variant === 'command' ? await step('started once more, only the transfer is asked, paid', () => {
    world.clock.advance(60_000);
    return talk([[PASS, PASSPHRASE], [PAY_ON, yes(/Amount: {7}2\.4 DEM\n/)], buy[1]]);
  }) : await step('price agreed, both approvals refused once, paid later than a fixed price allows', () => {
    const later = [AGAIN, shown => { world.clock.advance(35 * 60_000); return yes(/Amount: {7}2\.4 DEM\n/)(shown); }];
    // After a refused transfer the approval of the purchase still stands, so only the transfer is asked again.
    return talk([...begin, publish, ...agree, refuse, later, buy[0], refuse, [AGAIN, yes(/Amount: {7}2\.4 DEM\n/)], buy[1]]);
  });
  await step('one payment and one delivery', async () => {
    const { exit, text } = paid;
    assert.ok(text.includes(TEXT.delivered), text);
    assert.equal(exit, 0);
    assert.deepEqual(seen.filter(kind => kind !== 'session'), ['agreement', 'purchase', 'transfer']);
    const transfer = writtenOnce(world, 'native');
    assert.deepEqual([transfer.content.amount, world.nativeSignatures], ['2400000000', [transfer.hash]]);
    assert.ok(text.includes('Payment: ' + transfer.hash));
    writtenOnce(world, 'Deliverable');
    assert.equal(saved()[0].status, 'settled_verified');
  });
  await step('the payment counts against the limits', async () => {
    const open = openOwnerLimits({ file: ownerLimitsFile(keystorePath), wallet: buyerAddress, now: Date.now });
    try { assert.ok(BigInt(open.remaining('other').dayRemainingOs) < 60_000_000_000n - 2_400_000_000n); } finally { open.close(); }
    assert.equal((await limits('5', '5', '1')).exit, 0);
    const { exit, text } = await talk([[PASS, PASSPHRASE], [FIRST, '2.1'], [TOP, '2.45']]);
    assert.equal(exit, 1);
    assert.ok(text.includes(TEXT.used), text);
    assert.equal(saved().length, 1);
  });
}
