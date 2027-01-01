import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { readBuyerRows, readTally } from './mutual-presentations-world.mjs';

const INSTALLED_TEST_TIMEOUT_MS = 900_000;
const GOOD = {
  wallet: { begin: 1, delegation: 1, identity: 1, record: 1, agreement: 1, other: 0 },
  questions: { challenge: 1, record: 1, identity: 1 },
  presentations: { buyer: 1, seller: 1 },
  buyerChallenges: ['accepted'], sellerChallenges: ['accepted'],
  refusedAtBuyer: { connection: 0, job: 0 }, refusedAtSeller: { connection: 0, job: 0 },
  records: { aboutBuyer: 1, aboutSeller: 1 }, payments: 0,
  told: { buyer: 'bad_signature', seller: 'settled' },
};
const EARLY = {
  wallet: { ...GOOD.wallet, record: 0, agreement: 0 },
  questions: { challenge: 0, record: 0, identity: 0 },
  presentations: { buyer: 1, seller: 0 }, buyerChallenges: [],
  records: { aboutBuyer: 0, aboutSeller: 0 },
  told: { buyer: 'seller_session_request_conflict', seller: 'none' },
};
const path = (step) => (m) => m.path === `/dacs/v1/sessions/${step}`;
const kind = (step) => (m) => path('replies')(m) && m.kind === step;
const reply = (n) => (m) => m.requestId.endsWith(`-reply-${n}`);
const json = (bytes) => JSON.parse(bytes.toString());
const bytes = (value) => Buffer.from(canonicalize(value));
const unknown = 'f'.repeat(64);
const questions = ['challenge', 'record', 'identity'];
const once = (job) => ({ job, connection: 1 - job });

function checkReply(m, status, code, signed = true) {
  assert.equal(m.reply.status, status);
  assert.equal(json(m.reply.body).error, code);
  assert.equal(Boolean(m.reply.header), signed);
}

function repeated(messages, fits, answered = true) {
  const [first, second] = messages.filter(fits);
  assert.ok(first && second, 'request repeated');
  assert.deepEqual(second.request, first.request);
  if (answered) {
    assert.deepEqual(second.reply.body, first.reply.body);
    assert.ok(second.reply.header);
    assert.notEqual(second.reply.header, first.reply.header);
  }
}

// The same cases take the installed pair's opener in CI. Only the loopback suite supplies simulated proofs.
// The opener restarts the buyer at identity-asked, identity-answered or record-asked (one record request
// before restart), and the seller at before-save. On older-issued it sets world.older to the job and nonce,
// advances the clocks past expiry and resumes the buyer.
export function registerMutualPresentations(openWorld) {
  function scenario(title, run, { perWorld = 5, ...options } = {}) {
    test(title, { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
      let world, purchaseNumber = 0;
      await run(async (configure = () => {}, input = {}) => {
        if (purchaseNumber % perWorld === 0) world = await openWorld(t, { relay: true, ...options });
        const w = world, since = w.offsets(), pending = [];
        const walletLog = join(w.directory, `wallet-${++purchaseNumber}.log`);
        const next = (at, fits, act) => {
          const hook = w.relay.next(at, fits, act);
          hook.catch(() => {});
          pending.push(hook);
        };
        const before = w.ownLists();
        configure(w, next);
        const result = await w.identify({ purchaseNumber, walletLog, ...input });
        const messages = w.relay.passed.slice(since.passedFrom);
        await Promise.all(pending.map(async (hook) => {
          assert.ok(await Promise.race([hook, Promise.resolve(null)]), 'expected relay event before completion');
        }));
        assert.deepEqual(w.ownLists(), before);
        const tally = () => readTally(w, { jobId: result.jobId, buyerOutcome: result.outcome, walletLog, since });
        return { w, messages, walletLog, tally, check: (changes = {}) => assert.deepEqual(tally(), { ...GOOD, ...changes }) };
      });
    });
  }

  scenario('a buyer and a seller show each other who they are, each asked and checked once', async (purchase) => {
    const { check, messages } = await purchase();
    check();
    const begin = messages.find(path('begin')).requestId;
    assert.deepEqual(messages.filter(path('replies')).map((m) => m.requestId), [1, 2, 3, 4].map((n) => `${begin}-reply-${n}`));
  });

  scenario('a reply that is lost on the way asks nobody twice', async (purchase) => {
    for (const fits of [path('identity'), ...questions.map(kind)]) {
      const { check, messages } = await purchase((w, next) => next('reply', fits, () => 'lose'));
      check();
      repeated(messages, fits);
    }
  });

  scenario('a reply the seller did not sign for this very request changes nothing', async (purchase) => {
    for (const change of ['foreign', 'unsigned', 'first']) {
      const { check, messages } = await purchase((w, next) => {
        let first;
        next('reply', kind('challenge'), (m) => { first = m.reply; return 'pass'; });
        next('reply', kind('identity'), async (m) => ({ reply: change === 'first' ? first :
          { ...m.reply, header: change === 'unsigned' ? null : await w.signOtherAnswer(m) } }));
        next('request', reply(3), () => 'pass');
        next('request', reply(3), (m) => {
          assert.deepEqual(readBuyerRows(w.paths.dbPath, json(m.request).jobId).buyerChallenges, ['issued']);
          return 'pass';
        });
      });
      check({ refusedAtBuyer: once(change === 'first' ? 0 : 1) });
      repeated(messages, reply(3));
    }
  }, { perWorld: 1 });

  scenario("another wallet's answer uses the seller's challenge up and ends the unpaid purchase", async (purchase) => {
    for (const at of ['request', 'reply']) {
      const { check, messages } = await purchase((w, next) => next(at, path('identity'), async (m) => {
        const other = await w.otherBuyer(json(m.request));
        assert.notEqual(other.requestId, m.requestId);
        assert.notEqual(other.buyerIdentityBundle.presentedBy, json(m.request).buyerIdentityBundle.presentedBy);
        const request = bytes(other);
        assert.ok(request.equals(bytes(Object.fromEntries(Object.entries(other).reverse()))));
        checkReply(await w.relay.straight(m.path, request), 409, 'peer_context_mismatch');
        return 'pass';
      }));
      if (at === 'request') {
        checkReply(messages.find(path('identity')), 409, 'seller_session_request_conflict');
        check({ ...EARLY, sellerChallenges: ['failed:context_challenge_mismatch'], refusedAtSeller: { job: 1, connection: 1 } });
      } else check({ refusedAtSeller: once(0) });
    }
  }, { perWorld: 1 });

  scenario('an answer after its deadline is refused and ends the unpaid purchase', async (purchase) => {
    const early = await purchase((w, next) => next('request', path('identity'), () => { w.moveClocks(600_001); return 'pass'; }));
    checkReply(early.messages.find(path('identity')), 409, 'seller_session_request_conflict');
    early.check({ ...EARLY, sellerChallenges: ['failed:context_challenge_expired'], refusedAtSeller: once(1) });
    const { check, messages, w, tally } = await purchase((world, next) => {
      let until;
      next('reply', path('bootstrap'), (m) => { until = json(m.reply.body).expiresAt; return 'pass'; });
      next('reply', kind('identity'), () => { world.moveClocks(until - world.now() - 10_000); return 'lose'; });
      next('reply', kind('identity'), () => { world.moveClocks(50_000); return 'pass'; });
    });
    const seller = tally().told.seller;
    assert.notEqual(seller, 'settled');
    check({ wallet: EARLY.wallet, records: { aboutBuyer: 1, aboutSeller: 0 }, buyerChallenges: ['failed:late'],
      refusedAtBuyer: once(1), told: { buyer: 'late', seller } });
    const last = messages.filter(kind('identity')).at(-1);
    checkReply(await w.relay.straight(last.path, last.request), 408, 'seller_session_capability_expired', false);
    assert.deepEqual(tally().refusedAtSeller, once(0));
  }, { clocks: true, perWorld: 1 });

  scenario("twenty refused messages from elsewhere do not keep the buyer's genuine requests out", async (purchase) => {
    const { check, messages } = await purchase((w, next) => next('request', path('identity'), async (m) => {
      const original = json(m.request);
      for (let i = 0; i < 21; i++) {
        const fake = { ...original, requestId: `probe-${i}`, sessionNonce: unknown,
          buyerIdentityBundle: { ...original.buyerIdentityBundle, sessionNonce: unknown } };
        const response = await w.relay.straight(m.path, bytes(fake));
        if (i < 20) checkReply(response, 409, 'peer_context_mismatch', false);
        else checkReply(response, 503, 'refused_message_limit', false);
      }
      return 'pass';
    }));
    assert.equal(messages.find(path('identity')).reply.status, 200);
    check({ refusedAtSeller: { job: 0, connection: 20 } });
  });

  scenario('a program that is stopped and started again asks for nothing twice', async (purchase) => {
    const sessions = ['begin', 'bootstrap', 'identity'].map(path);
    for (const fits of [...sessions, ...questions.map(kind)]) {
      const { check, messages } = await purchase((w, next) => next('reply', fits, async () => {
        await w.restartBuyer();
        return 'lose';
      }));
      check();
      repeated(messages, fits);
    }
    for (const n of [2, 3, 4]) {
      const { check, messages } = await purchase((w, next) => next('request', reply(n), async () => {
        await w.restartBuyer();
        return 'lose';
      }));
      check();
      repeated(messages, reply(n), false);
    }
    for (const pause of ['identity-asked', 'identity-answered', 'record-asked']) {
      const { check, walletLog } = await purchase(undefined, { pause });
      if (pause === 'record-asked') {
        const records = readFileSync(walletLog, 'utf8').trim().split('\n').map(JSON.parse)
          .filter((e) => e.event === 'asked' && e.prefix.startsWith('dacs-composite:v1:'));
        assert.equal(records.length, 2);
        assert.equal(records[0].digest, records[1].digest);
        check({ wallet: { ...GOOD.wallet, record: 2 } });
      } else {
        check({ ...EARLY, presentations: { buyer: 0, seller: 0 }, sellerChallenges: ['issued'],
          told: { buyer: 'identity_signature_unknown', seller: 'none' } });
      }
    }
    for (const fits of sessions) {
      const { check, messages } = await purchase((w, next) => next('reply', fits, async () => {
        await w.restartSeller();
        return 'lose';
      }));
      check();
      repeated(messages, fits);
    }
    const beforeSave = await purchase(undefined, { pause: 'before-save' });
    beforeSave.check();
    for (const m of beforeSave.messages.filter(path('replies'))) assert.equal(Object.hasOwn(json(m.request), 'pause'), false);
    for (const question of questions) {
      const { check, messages } = await purchase((w, next) => next('reply', kind(question), async () => {
        await w.restartSeller();
        w.moveClocks(300_001);
        return 'lose';
      }));
      check();
      repeated(messages, kind(question));
    }
  }, { clocks: true });

  describe('follow-up', () => {
    scenario('an answer to an older challenge is refused and the newer one is still answered', async (purchase) => {
      for (const point of ['issued', 'accepted', 'unknown']) {
        const olderChallenge = point !== 'unknown';
        const { check } = await purchase((w, next) => {
          let answer;
          const replace = async (m) => {
            const nonce = olderChallenge ? w.older.nonce : unknown;
            const body = bytes({ ...answer, identityBundle: { ...answer.identityBundle, sessionNonce: nonce } });
            const header = await w.signSellerAnswer({ ...m, status: 200, body, jobId: answer.jobId, buyer: answer.buyer });
            return { reply: { status: 200, body, header } };
          };
          next('reply', kind('identity'), (m) => {
            answer = json(m.reply.body);
            return point === 'accepted' ? 'pass' : replace(m);
          });
          if (point === 'accepted') {
            const retry = Promise.withResolvers();
            next('reply', path('commands'), async () => { await retry.promise; return 'pass'; });
            next('reply', reply(4), replace);
            next('reply', reply(4), () => { retry.resolve(); return 'pass'; });
          }
        }, { olderChallenge });
        check({ buyerChallenges: olderChallenge ? ['failed:late', 'accepted'] : ['accepted'], refusedAtBuyer: once(olderChallenge ? 1 : 0) });
      }
    }, { clocks: true, perWorld: 1 });

    scenario("twenty refused replies do not keep the seller's genuine answer out", async (purchase) => {
      const { check, messages } = await purchase((w, next) => {
        for (let i = 0; i < 21; i++) next('reply', kind('record'), async (m) => {
          const value = json(m.reply.body);
          const body = bytes({ ...value, identityBundle: { ...value.identityBundle, sessionNonce: unknown } });
          return { reply: { ...m.reply, body, header: await w.signOtherAnswer({ ...m, reply: { ...m.reply, body } }) } };
        });
        next('reply', kind('identity'), (m) => {
          assert.deepEqual(readBuyerRows(w.paths.dbPath, json(m.request).jobId).buyerChallenges, ['issued']);
          return 'pass';
        });
        next('reply', kind('none'), () => 'pass');
        next('reply', kind('none'), () => { w.moveClocks(60_001); return 'pass'; });
      });
      assert.equal(messages.filter(kind('record')).length, 22);
      assert.equal(messages.filter(kind('none')).length, 2);
      check({ refusedAtBuyer: { job: 0, connection: 20 } });
    }, { clocks: true, retryAfterMs: 0 });
  });

  scenario('a signed identity may be shown to others only when its challenge is used up', async (purchase) => {
    for (const expire of [false, true]) {
      let jobId, c2, c1;
      const { check } = await purchase((w, next) => {
        const privateUntilUsed = (nonce) => assert.equal(w.publicOutput().includes(nonce), false, 'open nonce stays private');
        const buyerGate = async (used) => {
          assert.equal((await w.standing({ jobId, nonce: c2 })).buyerNonceIsUsedUp, used);
          assert.equal(await w.buyerBundleMayLeave(c2), used);
          privateUntilUsed(c2);
        };
        next('reply', path('identity'), async (m) => {
          const request = json(m.request);
          jobId = request.scope.jobId;
          c2 = request.buyerIdentityBundle.sessionNonce;
          await buyerGate(false);
          return 'pass';
        });
        next('reply', kind('challenge'), async () => { await buyerGate(true); return 'pass'; });
        next('reply', kind('record'), async (m) => {
          c1 = json(m.reply.body).identityBundle.sessionNonce;
          privateUntilUsed(c1);
          assert.equal((await w.standing({ jobId, nonce: c1 })).nonceStanding, 'open');
          if (expire) {
            w.moveClocks(600_001);
            assert.equal((await w.standing({ jobId, nonce: c1 })).nonceStanding, 'open');
            privateUntilUsed(c1);
            await w.stopBuyer();
            return 'lose';
          }
          return 'pass';
        });
        if (!expire) next('request', reply(4), async () => {
          assert.equal((await w.standing({ jobId, nonce: c1 })).nonceStanding, 'used-up');
          privateUntilUsed(c1);
          return 'pass';
        });
      });
      if (!expire) check();
    }
  }, { clocks: true });
}
