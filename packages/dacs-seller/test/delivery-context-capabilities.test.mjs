import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemDeliveryContext, resolveDemDeliverySellerContext, demDeliveryContextConfig, demDeliveryContextHost, releaseDemDeliveryContext } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { createNativeDemDeliveryCapability, nativeDemDeliveryConfig, submitNativeDemDelivery, readNativeDemDelivery, verifyNativeDemDeliveryReceipt, provenUnsignedAbsence, isProvenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { buyer, seller, protocolFixture, NOW, JOB } from './helpers/protocol-fixture.mjs';

test('invalid context and release job IDs reach no provider callback', async () => {
  const f = await protocolFixture(); let calls = 0;
  const capability = createDemDeliveryContext({ authority: 'TEST-context', resolveBuyer: async () => null,
    resolveSeller: async () => { calls++; return { disposition: 'absent' }; }, release: () => { calls++; } });
  for (const jobId of ['bad:job', JOB.toLowerCase(), undefined]) {
    await assert.rejects(resolveDemDeliverySellerContext(capability, { ...f, jobId, generatedAt: NOW }));
    assert.throws(() => releaseDemDeliveryContext(capability, { jobId }));
  }
  assert.equal(calls, 0);
});

function preparedInput(f) {
  const input = structuredClone(f.input);
  input.buyer.vetRecordRef.signer = seller.claim; input.seller.vetRecordRef.signer = buyer.claim;
  return input;
}

test('present context replies bind exact input and reject copied capabilities or substitutions', async () => {
  const f = await protocolFixture(); let input = preparedInput(f);
  const capability = createDemDeliveryContext({ authority: 'TEST-context', resolveBuyer: async () => null,
    resolveSeller: async () => ({ disposition: 'present', value: { input, vetRequirements: [] } }) });
  assert.throws(() => demDeliveryContextConfig({ ...capability }));
  const request = { ...f, jobId: JOB, generatedAt: NOW };
  assert.equal((await resolveDemDeliverySellerContext(capability, request)).disposition, 'present');
  input = structuredClone(input); input.payoutBindings[0].payeeAddress = buyer.address;
  assert.equal((await resolveDemDeliverySellerContext(capability, request)).disposition, 'rejected');
});

for (const member of ['input', 'vetRequirements']) test(`malformed present ${member} stays held without throwing`, async () => {
  const f = await protocolFixture(), value = { input: preparedInput(f), vetRequirements: [] };
  if (member === 'input') value.input.cycle = value.input; else value.vetRequirements.push(value.vetRequirements);
  const capability = createDemDeliveryContext({ authority: 'TEST-context', resolveBuyer: async () => null, resolveSeller: async () => ({ disposition: 'present', value }) });
  const result = await resolveDemDeliverySellerContext(capability, { ...f, jobId: JOB, generatedAt: NOW });
  assert.notEqual(result.disposition, 'present');
});

test('native capabilities and unsigned-absence proofs cannot be copied or forged', async () => {
  const capability = createNativeDemDeliveryCapability({ authority: 'TEST-native', submit: async () => ({ status: 'accepted' }), reconcile: async () => ({ status: 'complete' }), read: async () => ({ status: 'present' }), verifyReceipt: async () => 'valid' });
  assert.throws(() => nativeDemDeliveryConfig({ ...capability }));
  await assert.rejects(submitNativeDemDelivery({ ...capability }, {}));
  const absent = provenUnsignedAbsence('TEST no signature'); assert.equal(isProvenUnsignedAbsence(absent), true); assert.equal(isProvenUnsignedAbsence({ ...absent }), false);
  assert.equal((await readNativeDemDelivery(capability, {})).status, 'present'); assert.equal(await verifyNativeDemDeliveryReceipt(capability, {}), 'valid');
});

test('guarded native submission refuses ordinary-only or malformed operations before any effect', async () => {
  let calls = 0;
  const operations = { authority: 'TEST-native', submit: async () => { calls++; return { status: 'accepted' }; },
    reconcile: async () => ({ status: 'absent' }), read: async () => ({ status: 'absent' }), verifyReceipt: async () => 'valid' };
  for (const submitAuthorized of [undefined, true]) {
    const capability = createNativeDemDeliveryCapability({ ...operations, submitAuthorized });
    assert.equal((await submitNativeDemDelivery(capability, {}, () => true)).status, 'indeterminate');
  }
  assert.equal(calls, 0);
});

test('guarded native submission isolates data while preserving the live authorization callback', async () => {
  let checked = 0;
  const authorize = () => { checked++; return true; }, input = { value: { retained: true } };
  const capability = createNativeDemDeliveryCapability({ authority: 'TEST-native',
    submit: async () => { assert.fail('ordinary submit must not run'); },
    submitAuthorized: async (copy, guard) => { assert.equal(guard, authorize); copy.value.retained = false; assert.equal(guard(), true); return { status: 'accepted' }; },
    reconcile: async () => ({ status: 'absent' }), read: async () => ({ status: 'absent' }), verifyReceipt: async () => 'valid' });
  assert.equal((await submitNativeDemDelivery(capability, input, authorize)).status, 'accepted');
  assert.deepEqual(input, { value: { retained: true } });
  assert.equal(checked, 1);
});

test('the host view of a capability built with withheldVet and resumeWithheldVet exposes both: resumeWithheldVet needs the attempt\'s writable check and signal and passes admitResume to the provider unchanged, withheldVet needs a job id and no attempt; a capability built without them exposes neither, and a non-function member is refused at construction', async () => {
  const recovery = { recoverBuyer: async () => null, resumableBuyer: async () => null, bindRetainedScope: () => ({ sellerBundlePresentedBy: seller.claim }) };
  const base = { authority: 'TEST-context', resolveBuyer: async () => null, resolveSeller: async () => null, ...recovery };
  const resumed = [], asked = [];
  const capability = createDemDeliveryContext({ ...base,
    resumeWithheldVet: async (input, options) => { resumed.push({ input, options }); return 'sent'; },
    withheldVet: async (input) => { asked.push(input); return input.jobId === JOB ? true : 'yes'; } });
  const host = demDeliveryContextHost(capability);
  assert.deepEqual(Object.keys(host).sort(), ['bindRetainedScope', 'recoverBuyer', 'resolveBuyer', 'resumableBuyer', 'resumeWithheldVet', 'withheldVet']);

  const admitResume = async () => ({ jobId: JOB }), writable = () => true, signal = new AbortController().signal, input = { scope: { jobId: JOB } };
  await assert.rejects(host.resumeWithheldVet(input, { signal, admitResume }), TypeError, 'no writable check');
  await assert.rejects(host.resumeWithheldVet(input, { writable, admitResume }), TypeError, 'no abort signal');
  assert.equal(resumed.length, 0);
  const options = { writable, signal, admitResume, expectedAgreementHash: 'a'.repeat(64) };
  assert.equal(await host.resumeWithheldVet(input, options), 'sent');
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].input, input);
  assert.equal(resumed[0].options, options, 'the options object reaches the provider unchanged');
  assert.equal(resumed[0].options.admitResume, admitResume);

  await assert.rejects(host.withheldVet({}), TypeError);
  await assert.rejects(host.withheldVet(null), TypeError);
  assert.equal(asked.length, 0);
  assert.equal(await host.withheldVet({ jobId: JOB }), true);
  assert.equal(await host.withheldVet({ jobId: `${JOB.slice(0, -1)}Z` }), false, 'only a true answer counts');
  assert.deepEqual(asked, [{ jobId: JOB }, { jobId: `${JOB.slice(0, -1)}Z` }]);

  assert.deepEqual(Object.keys(demDeliveryContextHost(createDemDeliveryContext(base))).sort(), ['bindRetainedScope', 'recoverBuyer', 'resolveBuyer', 'resumableBuyer']);
  for (const member of ['withheldVet', 'resumeWithheldVet']) {
    assert.throws(() => createDemDeliveryContext({ ...base, [member]: 'not a function' }), TypeError, member);
  }
});
