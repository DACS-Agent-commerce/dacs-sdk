import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { verifySessionAnswer } from '../../src/dacs/session-answer-proof.mjs';

export function answerProof(strict) {
  test('signed session answer bytes on ' + TP1_PROFILE_REVISION, () => {
    assert.equal(TP1_PROFILE_REVISION !== 'TP-1', strict);
    const wallet = createEphemeralWallet();
    const bodyBytes = Buffer.from('not JSON'), requestBytes = Buffer.from('{}');
    const signed = { version: '1', seller: wallet.claim, endpoint: 'https://seller.example.invalid', path: '/test',
      status: 200, requestId: 'TEST', issuedAt: 100, expiresAt: 200,
      requestHash: sha256Hex(requestBytes), bodyHash: sha256Hex(bodyBytes) };
    const signature = wallet.signBytes('dacs-session-answer:v1:' + canonicalize(signed)).toString('base64url');
    const header = canonicalize({ ...signed, signature });
    const check = () => verifySessionAnswer({ ...signed, header, bodyBytes, requestBytes, now: () => 110 });
    if (strict) assert.throws(check, { code: 'seller_session_answer_invalid' });
    else {
      const result = check();
      assert.deepEqual(result.bodyBytes, Uint8Array.from(bodyBytes));
      bodyBytes.fill(0);
      assert.equal(Buffer.from(result.bodyBytes).toString(), 'not JSON');
      assert.throws(check, { code: 'seller_session_answer_invalid' });
    }
  });
}

import { signatureCommitmentAnchor } from '../../src/dacs/commit-on-signature.mjs';

export function authorizationHook(strict) {
  test('early commitment hook failure and cleanup on ' + TP1_PROFILE_REVISION, async () => {
    const calls = [];
    const submit = onCreateAuthorized => signatureCommitmentAnchor({
      onCreateAuthorized, anchorAgreement: () => { calls.push('anchor'); return 'ok'; },
    }, {}, true).anchorAgreement({});
    const failure = new Error('test refusal');
    const failed = submit(() => { throw failure; });
    if (strict) assert.equal(await failed, 'ok');
    else await assert.rejects(failed, failure);
    assert.deepEqual(calls.splice(0), strict ? ['anchor'] : []);
    assert.equal(await submit(() => () => calls.push('cancel')), 'ok');
    assert.deepEqual(calls, strict ? ['anchor', 'cancel'] : ['anchor']);
  });
}

import { registerHooks } from 'node:module';
import { duringPaidRequest, signingReadFailed } from '../../src/wallet/key-calls.mjs';

export function feeRead(strict) {
  test('the session records fee read failures on ' + TP1_PROFILE_REVISION, async t => {
    // Expose just this class factory in the test process. No wallet session or key is opened.
    const target = new URL('../../src/wallet/node-wallet-session.mjs?fees', import.meta.url).href;
    const hook = registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (url !== target) return loaded;
      return { ...loaded, source: Buffer.from(loaded.source).toString() + '\nexport { nodeDemosClass };' };
    } });
    t.after(() => hook.deregister());
    const { nodeDemosClass } = await import(target);
    class StandIn { storagePrograms = {}; crypto = {}; }
    let response;
    const rpcUrl = 'https://node.example.invalid';
    const Node = nodeDemosClass(StandIn, { rpcUrl, attempts: { run: (_, work) => work() },
      transport: { rpc: async () => ({ result: 200, response }) } });
    const instance = new Node();
    const failed = fees => duringPaidRequest({}, async () => {
      response = fees;
      await instance._doPost(rpcUrl, { method: 'nodeCall', params: [{ message: 'getNetworkParameters', data: {} }] }, {});
      return signingReadFailed();
    });
    assert.equal(await failed({ networkFee: 1, rpcFee: 0 }), false);
    assert.equal(await failed({ networkFee: 1 }), true);
    assert.equal(await failed({ networkFee: NaN, rpcFee: 0 }), strict);
    assert.equal(await failed({ networkFee: 1, rpcFee: Infinity }), strict);
  });
}

import { anchorJson } from '../../src/wallet/payload-helpers.mjs';

export function anchorText(strict) {
  test('anchor text normalization on ' + TP1_PROFILE_REVISION, t => {
    const input = 'cafe\u0301';
    const normalize = t.mock.method(String.prototype, 'normalize');
    assert.equal(anchorJson([input]), '["café"]');
    const visits = normalize.mock.calls.filter(call => String(call.this) === input).length;
    if (!strict) assert.equal(visits, 1);
    assert.throws(() => anchorJson('\ud800'), { code: 'invalid_params' });
  });
}
