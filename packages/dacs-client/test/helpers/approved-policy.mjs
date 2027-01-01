// The product approves no policy record. Only this process lends its list a digest, so import this file before the SDK.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

export const approved = globalThis.approvedPolicies ??= [];
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/ingress/v1/contract/compatibility.js')) return result;
  const empty = 'APPROVED_POLICY_DIGESTS = Object.freeze([])', source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
  assert.equal(source.split(empty).length, 2, 'the product approves no policy record');
  return { ...result, source: source.replace(empty, 'APPROVED_POLICY_DIGESTS = globalThis.approvedPolicies') };
} });
const { BASE_REQUIREMENT, canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { PHASE1_POLICY } = await import('../../../../dist/ingress/v1/profile/policy.js');

export const policy = { versions: PHASE1_POLICY.active, jobIds: 'JID-1', sellerRequirement: BASE_REQUIREMENT, maxClockError: 1, maxFutureSkewMs: 1,
  signing: { shardSize: 1, commitLock: true, widePoolFrom: null }, maxEncodedWriteBytes: 65536, finalResultFrom: 'not-active' };
export const digestOf = record => sha256Hex(canonicalize(record));
