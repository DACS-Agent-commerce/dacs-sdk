import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { readTalkSnapshot } from '../dacs/negotiation/store.mjs';
import { talkView } from '../dacs/negotiation/view.mjs';
import { isPrivateDirectory } from '../private-directory.mjs';
import { readBoundedDirectory } from './report-limits.mjs';
import { pendingTalkAction, publishTalkAction } from './talk-requests.mjs';

const rootOf = dataDirectory => join(dataDirectory, 'seller', 'negotiation');
const jobName = /^[a-f0-9]{64}$/;
const keyFile = name => name === 'integrity.key' || /^\.integrity\.key\.[a-f0-9]{48}\.tmp$/.test(name);
const unreadable = { state: 'unreadable', cause: 'store' };
const changed = { ok: false, code: 'changed' };
const unavailable = { ok: false, code: 'store' };

// A missing store on a fixed-price installation leaves its report unchanged.
export async function talkReport(dataDirectory, now, config) {
  const root = rootOf(dataDirectory);
  const listing = await readBoundedDirectory(root);
  const entries = [];
  if (listing.state === 'missing') {
    return config.negotiation ? { state: 'ok', open: 0, questions: 0, held: 0, entries } : null;
  }
  if (listing.state === 'incomplete') return listing;
  if (listing.state !== 'ok' || !isPrivateDirectory(root)) return unreadable;
  let open = 0, held = 0, questions = 0;
  for (const { name, kind } of listing.entries) {
    if (kind === 'file' && keyFile(name)) continue;
    if (!jobName.test(name)) return unreadable;
    try {
      const { directory, talk, record, placeFree } = await readTalkSnapshot(root, name);
      const pending = await pendingTalkAction(directory, talk, record, now, false);
      const view = talkView(talk, record, pending, now);
      if (!talk.purchase && !placeFree) open++;
      if (view.decisionId) questions++;
      entries.push(view);
    } catch {
      // Keep uncertain jobs counted without exposing unauthenticated fields.
      open++;
      held++;
      entries.push({ state: 'held', sentence: 'Check the saved job.' });
    }
  }
  if (held && held === entries.length) return unreadable;
  return { state: 'ok', open, questions, held, entries };
}

// The display bound must not hide a second decision with the same ID. Stream
// the whole directory and reopen the one matching job before publication.
async function findDecision(root, id) {
  let match, damaged = false;
  for await (const entry of await opendir(root)) {
    if (entry.isFile() && keyFile(entry.name)) continue;
    if (!entry.isDirectory() || !jobName.test(entry.name)) { damaged = true; continue; }
    let candidate;
    try { candidate = await readTalkSnapshot(root, entry.name, id); }
    catch { damaged = true; continue; }
    if (!candidate) continue;
    if (match) return changed;
    match = entry.name;
  }
  if (!match) return damaged ? unavailable : changed;
  const fresh = await readTalkSnapshot(root, match, id);
  if (!fresh) return changed;
  if (fresh.talk.consumed?.some(item => item.action.decisionId === id)) return fresh;
  return readTalkSnapshot(root, match);
}

export async function requestTalkAction(dataDirectory, action) {
  const root = rootOf(dataDirectory);
  if (!isPrivateDirectory(root)) return unavailable;
  try {
    const target = action.kind === 'stop' ? await readTalkSnapshot(root, action.jobId)
      : await findDecision(root, action.decisionId);
    if (target.ok === false) return target;
    return await publishTalkAction(target.directory, target.talk, target.record, action, Date.now);
  } catch { return unavailable; }
}
