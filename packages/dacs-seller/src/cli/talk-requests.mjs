import { lstatSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalize, exclusiveWritePrivateFile, isCanonicalJobId, readPrivateFile } from '@kynesyslabs/dacs';
import { normalizeDemAmount } from '../dacs/listing.mjs';
import { REJECT_REASONS } from '../dacs/negotiation-rules.mjs';
import { snapshotFile } from '../dacs/negotiation/snapshot.mjs';
import { question } from '../dacs/negotiation/view.mjs';
import { syncDirectory } from '../devnet-demo/durable-file.mjs';
import { createPrivateDirectory, isPrivateDirectory } from '../private-directory.mjs';
import { approvalIdOfName } from './approval-files.mjs';
import { APPROVAL_SUMMARY_MAX_BYTES, readBoundedDirectory } from './report-limits.mjs';
import { usageError } from './usage-error.mjs';

const changed = { ok: false, code: 'changed' };
const same = (left, right) => canonicalize(left) === canonicalize(right);
const decisionFile = (directory, id) => join(directory, 'decisions', id + '.json');

export function parseTalkAction([decisionId, verb, ...args]) {
  const [value] = args;
  if (verb === 'stop' && !args.length && isCanonicalJobId(decisionId)) return { kind: 'stop', jobId: decisionId };
  if (typeof decisionId === 'string' && approvalIdOfName(decisionId + '.json') && args.length <= 1) {
    if (verb === 'accept' && !args.length) return { decisionId, kind: 'answer', answer: { action: 'accept' } };
    if (verb === 'decline' && (!args.length || REJECT_REASONS.includes(value))) {
      return { decisionId, kind: 'decline', reason: value ?? 'unspecified' };
    }
    if (verb === 'approveAgreement' && /^[a-f0-9]{64}$/.test(value)) return { decisionId, kind: verb, agreementHash: value };
    if ((verb === 'offer' || verb === 'counter') && typeof value === 'string' && value.length <= 28 && value.split('.')[0].length <= 18) {
      try {
        if (normalizeDemAmount(value).amount === value) return { decisionId, kind: 'answer', answer: { action: verb, amount: value } };
      } catch { /* Report only the usage. */ }
    }
  }
  throw usageError('approvals talk takes <decisionId> offer <amount>, accept, counter <amount>, decline [reason], approveAgreement <hash> or <jobId> stop');
}

function matches(target, action) {
  if (!target || target.decisionId !== action.decisionId) return false;
  const { kind, answer, reason, agreementHash } = action;
  if (kind === 'decline') return same(action, parseTalkAction([action.decisionId, kind, reason]));
  if (target.approval) return kind === 'approveAgreement' && agreementHash === target.approval.agreementHash &&
    same(action, parseTalkAction([action.decisionId, kind, agreementHash]));
  const opening = target.sequence === 0 && target.hash === null;
  if (kind !== 'answer' || opening !== (answer?.action === 'offer')) return false;
  return same(action, parseTalkAction([action.decisionId, answer.action,
    ...(answer.action === 'accept' ? [] : [answer.amount])]));
}

async function read(path, recover = false) {
  let stat;
  try { stat = await lstat(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (recover && stat.nlink === 2 && stat.size <= APPROVAL_SUMMARY_MAX_BYTES) await readPrivateFile(path);
  const text = await snapshotFile(path, 'utf8', APPROVAL_SUMMARY_MAX_BYTES);
  const value = JSON.parse(text);
  if (!value || canonicalize(value) !== text) throw new Error('store');
  return value;
}

export async function readStop(directory, jobId, recover) {
  const stop = await read(join(directory, 'stop.json'), recover);
  if (stop && !same(stop, { kind: 'stop', jobId })) throw new Error('store');
  return stop;
}

// Answers at once, for the key and the send. A Stop that can't be read holds the talk like one that can.
export function stopRequested(directory) {
  try { return lstatSync(join(directory, 'stop.json'), { throwIfNoEntry: false }) !== undefined; } catch { return true; }
}

// The talk's own revision also moves for a signature or a receipt. The decision ID, the offer, the round, the settings, the
// lifecycle revision and the end say what the operator saw.
const seen = target => target && typeof target === 'object' ? { ...target, revision: 0 } : target;

function matchesDecision(saved, target) {
  if (!Object.hasOwn(saved, 'target') || !Object.hasOwn(saved, 'action') || Object.keys(saved).length !== 2 ||
      !saved.action || typeof saved.action !== 'object' || Array.isArray(saved.action)) throw new Error('store');
  if (!same(seen(saved.target), seen(target))) return false;
  try {
    if (matches(target, saved.action)) return true;
  } catch { /* Invalid saved operands. */ }
  throw new Error('store');
}

// A fresh scan for the worker and local reports. Unreadable requests hold the job.
export async function pendingTalkAction(directory, talk, record, now, recover = true) {
  if (!isPrivateDirectory(directory)) throw new Error('store');
  const stop = await readStop(directory, talk.jobId, recover);
  if (stop) return stop;
  const target = question(talk, record, now);
  if (!target || !approvalIdOfName(target.decisionId + '.json')) return null;
  const saved = await read(decisionFile(directory, target.decisionId), recover);
  if (!saved) return null;
  if (!matchesDecision(saved, target)) throw new Error('changed');
  return saved.action;
}

// Saved answers to questions that are no longer open and that the talk hasn't recorded yet. They are never carried out.
export async function outdatedTalkActions(directory, talk) {
  const { state, entries } = await readBoundedDirectory(join(directory, 'decisions'));
  if (state === 'missing') return [];
  if (state !== 'ok') throw new Error('store');
  const known = [talk.reviewTarget?.decisionId, ...(talk.consumed ?? []).map(entry => entry.action.decisionId)];
  const actions = [];
  for (const { name } of entries) {
    const decisionId = approvalIdOfName(name);
    if (!decisionId || known.includes(decisionId)) continue;
    const { action } = await read(decisionFile(directory, decisionId), true) ?? {};
    if (action?.decisionId !== decisionId) throw new Error('store');
    actions.push(action);
  }
  return actions;
}

async function publish(path, value) {
  const text = canonicalize(value);
  try { await exclusiveWritePrivateFile(path, text); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (value.kind === 'stop') {
      if (!await readStop(dirname(path), value.jobId, true)) throw new Error('store');
    } else {
      const saved = await read(path, true);
      if (!saved) throw new Error('store');
      if (!matchesDecision(saved, value.target) || !same(saved.action, value.action)) return changed;
    }
    await syncDirectory(dirname(path));
  }
  return { ok: true };
}

export async function publishTalkAction(directory, talk, record, action, nowMs) {
  try {
    if (!isPrivateDirectory(directory)) throw new Error('store');
    if (action.kind === 'stop') {
      if (!same(action, { kind: 'stop', jobId: talk.jobId })) return changed;
      return await publish(join(directory, 'stop.json'), action);
    }
    const prior = talk.consumed?.find(entry => entry.action.decisionId === action.decisionId);
    if (prior) return same(action, prior.action) ? prior.result : changed;
    const target = question(talk, record, nowMs());
    if (!matches(target, action)) return changed;
    const path = decisionFile(directory, action.decisionId);
    await createPrivateDirectory(dirname(path));
    await syncDirectory(directory);
    if (await readStop(directory, talk.jobId, false) || !question(talk, record, nowMs())) return changed;
    return await publish(path, { target, action });
  } catch { return { ok: false, code: 'store' }; }
}
