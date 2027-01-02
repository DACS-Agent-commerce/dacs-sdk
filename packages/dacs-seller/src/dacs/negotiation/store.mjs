import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  atomicWritePrivateFile, canonicalize, createFsDurableRfqLifecycleStore, exclusiveWritePrivateFile,
  durableRfqLifecycleRecordViolation, isCanonicalJobId, preparePrivateStoreDirectory, readPrivateFile, sha256Hex, signedBytes,
} from '@kynesyslabs/dacs';
import { parseTurnPacket } from './order.mjs';
import { savedLifecycle, snapshotFile } from './snapshot.mjs';
import {
  bindingAdvances, hasOpeningValue, hasSignedOpening, intentAdvances, submissionsAdvance, TALK_MONOTONIC_FIELDS, TALK_RETAINED_FIELDS,
  validSecrets, validTalkShape, savedTalkShape,
} from './talk-schema.mjs';

const unavailable = Object.freeze({ status: 'unavailable', reason: 'store' });
const corrupt = Object.freeze({ status: 'corrupt', reason: 'store' });
const conflict = Object.freeze({ status: 'conflict', reason: 'changed' });
const held = Object.freeze({ ok: false, code: 'store' });
const missing = Object.freeze({ status: 'missing' });
const digest = (jobId) => sha256Hex(`seller\0${jobId}`);
const same = (left, right) => canonicalize(left) === canonicalize(right);
const hashName = /^[a-f0-9]{64}$/;
const keyTemporary = (entry) => entry.isFile() && /^\.integrity\.key\.[a-f0-9]{48}\.tmp$/.test(entry.name);
const secretsTemp = (entry) => entry.isFile() && /^\.secrets\.json\.[a-f0-9]{48}\.tmp$/.test(entry.name);
const talkTemp = (entry) => entry.isFile() && /^\.talk\.json\.[a-f0-9]{48}\.tmp$/.test(entry.name);
const entryDomain = 'dacs-x-rfq-entry:v1:';
const plainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const uint = (value) => Number.isSafeInteger(value) && value >= 0;

// The host holds the process lease. All handles in that host share these queues.
const queues = new Map();
const current = new AsyncLocalStorage();

async function serial(name, run) {
  const previous = queues.get(name);
  /** @type {() => void} */
  let resolve;
  const promise = new Promise(done => { resolve = () => done(undefined); });
  queues.set(name, promise);
  await previous;
  try { return await run(); } finally {
    if (queues.get(name) === promise) queues.delete(name);
    resolve();
  }
}

function locked(root, jobId, run) {
  const outer = current.getStore();
  if (outer?.active && (outer.root !== root || outer.jobId !== null || jobId === null)) throw new Error('store');
  const scope = { root, jobId, capacity: outer?.active ? outer : null, active: true };
  return serial(join(root, jobId ?? 'capacity'), async () => {
    try { return await current.run(scope, run); } finally { scope.active = false; }
  });
}

async function absent(path, mode = 0o600) {
  try {
    const stat = await lstat(path);
    if ((stat.mode & 0o777) !== mode || (mode === 0o600 ? !stat.isFile() : !stat.isDirectory())) throw new Error('store');
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

async function integrity(root, initialize = false, readFile = readPrivateFile) {
  const path = join(root, 'integrity.key');
  if (await absent(root, 0o700)) throw new Error('store');
  if (await absent(path)) {
    if (!initialize || !(await readdir(root, { withFileTypes: true })).every(keyTemporary)) throw new Error('store');
    await exclusiveWritePrivateFile(path, randomBytes(32));
  }
  const bytes = Buffer.from(await readFile(path, 'hex'), 'hex');
  if (bytes.length !== 32) throw new Error('store');
  return bytes;
}

const nonempty = (value) => typeof value === 'string' && value.length > 0;
const completeReply = ({ entry, openings, secrets }) =>
  nonempty(entry?.buyerBox) && nonempty(entry?.sealedReply) && nonempty(secrets?.talkKey)
  && hasOpeningValue(openings?.buyer) && hasOpeningValue(openings?.seller);
// The entry secret goes only once both openings are signed. A draft is a valid record that still needs it.
const canPrune = (record) => completeReply(record)
  && hasSignedOpening(record.openings.buyer) && hasSignedOpening(record.openings.seller);

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validTalk(record, jobId, shape = validTalkShape) {
  if (!shape(record) || record.jobId !== jobId || record.binding.jobId !== jobId) return false;
  if (record.entry?.sealedReply && !completeReply(record)) return false;
  if (Boolean(record.signatureSlots.agreement) !== Boolean(record.agreementApproval)) return false;
  if (record.revision === 0 && record.agreementApproval) return false;
  if (record.closedAt !== undefined && !record.agreementApproval) return false;
  const { purchase } = record;
  return !purchase || (record.closedAt !== undefined && purchase.jobId === jobId && purchase.operationId === jobId
    && purchase.agreementHash === record.agreementApproval.agreementHash);
}

// Slots can gain a signature and staged packets can gain a verdict. Saved values and positions stay fixed.
function retains(before, after) {
  if (Array.isArray(before)) return Array.isArray(after) && before.every((item, index) => retains(item, after[index]));
  if (!object(before)) return before === after;
  return object(after) && Object.entries(before).every(([name, item]) => Object.hasOwn(after, name) && retains(item, after[name]));
}

// A queued turn can leave its slot only with a durable disposition or the same packet in evidence.
function settledTurn(packet, after) {
  const turn = parseTurnPacket(packet);
  return Boolean(turn && (after.processedMessages?.some(item =>
    item.sequence === turn.unsigned.sequence && item.messageHash === turn.messageHash)
    || after.evidence?.some(item => retains(packet, item.packet))));
}

function stagedAdvance(before, after) {
  let index = 0;
  for (const packet of before.staged) {
    if (retains(packet, after.staged?.[index])) index++;
    else if (!settledTurn(packet, after)) return false;
  }
  return Array.isArray(after.staged);
}

// The seller's draft can become the same opening with its signature. Every other saved opening stays fixed.
function openingsAdvance(before, after) {
  return object(after) && Object.entries(before).every(([role, value]) => {
    if (!Object.hasOwn(after, role)) return false;
    if (same(value, after[role])) return true;
    if (role !== 'seller' || !value.unsigned || !hasSignedOpening(after[role])) return false;
    const signed = { ...after[role] };
    delete signed.signature;
    return same(signed, value.unsigned);
  });
}

export function advances(before, after) {
  if (before.stopped && !after.stopped) return false;
  if (before.outboxExhausted && !after.outboxExhausted) return false;
  if (before.placeReleased && !after.placeReleased) return false;
  // The binding gains its later facts only in the write that first saves the admission. Neither changes afterwards.
  if (!bindingAdvances(before.binding, after.binding)) return false;
  if (!same(before.binding, after.binding) && (before.admission !== undefined || after.admission === undefined)) return false;
  if (before.admission !== undefined && (after.admission === undefined || !same(before.admission, after.admission))) return false;
  if (!intentAdvances(before.commitmentIntent, after.commitmentIntent)) return false;
  if (before.commitmentIntent?.finalized !== undefined && !same(before.commitmentIntent.finalized, after.commitmentIntent?.finalized)) return false;
  const halted = after.stopped || after.terminalCause !== undefined;
  if (halted && !before.agreementApproval && after.agreementApproval) return false;
  // A contradiction or held abort bars closure too, so on a closed talk each of them was saved later.
  if (before.closedAt === undefined && after.closedAt !== undefined
      && (halted || after.heldAbort || after.contradictions?.length)) return false;
  // A stopped talk cannot close and a transfer needs closure, so a saved stop came after closure and is evidence only.
  // The revision that records the stop cannot also transfer the deal.
  const stoppedLater = before.stopped && after.terminalCause === undefined;
  if (halted && !stoppedLater && !before.purchase && after.purchase) return false;
  for (const name of TALK_MONOTONIC_FIELDS) {
    if (before[name] !== undefined && !(after[name] >= before[name])) return false;
  }
  const replacingEntry = canReplaceEntrySecret(before, after);
  return TALK_RETAINED_FIELDS
    .every((name) => {
      if (before[name] === undefined) return true;
      if (name === 'staged') return stagedAdvance(before, after);
      if (name === 'heldAbort' && !retains(before.heldAbort, after.heldAbort)) {
        return settledTurn(before.heldAbort, after)
          || Boolean(after.staged?.some(packet => retains(before.heldAbort, packet)));
      }
      if (name === 'submissions') return submissionsAdvance(before.submissions, after.submissions);
      if (name === 'openings') return openingsAdvance(before.openings, after.openings);
      if (replacingEntry && name === 'entry') return true;
      if (replacingEntry && name === 'signatureSlots') {
        const rest = { ...before.signatureSlots };
        delete rest.entry;
        return retains(rest, after.signatureSlots);
      }
      return retains(before[name], after[name]);
    });
}

function validUnsignedEntrySlot(record) {
  const slot = record?.signatureSlots?.entry;
  const target = record?.entry?.unsigned;
  if (!plainRecord(slot) || !plainRecord(target)) return false;
  if (!same(Object.keys(slot).sort(), ['approval', 'bytes', 'domain', 'signer', 'target'])) return false;
  if (slot.domain !== entryDomain || slot.signer !== record.binding?.seller || !same(slot.target, target)) return false;
  if (!plainRecord(slot.approval) || !same(Object.keys(slot.approval), ['entryHash'])) return false;
  const entryHash = sha256Hex(canonicalize(target));
  return slot.approval.entryHash === entryHash
    && typeof slot.bytes === 'string'
    && slot.bytes === Buffer.from(signedBytes(entryDomain, entryHash)).toString();
}

function canReplaceEntrySecret(previous, record) {
  if (!previous || !plainRecord(previous.signatureSlots) || !plainRecord(record.signatureSlots)) return false;
  if (Object.hasOwn(previous.signatureSlots, 'entry') && !validUnsignedEntrySlot(previous)) return false;
  if (Object.hasOwn(record.signatureSlots, 'entry')) return false;
  return Boolean(
    !previous.entry?.sealedReply
    && plainRecord(record.entry) && plainRecord(record.entry.unsigned)
    && previous.closedAt === undefined && !previous.purchase && record.closedAt === undefined && !record.purchase
    && (!previous.entry
      ? (!previous.secrets || !Object.hasOwn(previous.secrets, 'entrySecret'))
      : plainRecord(previous.entry)
        && plainRecord(previous.entry.unsigned)
        && typeof previous.entry.bindingIdentity === 'string'
        && previous.entry.bindingIdentity.length > 0
        && typeof previous.entry.identity === 'string'
        && previous.entry.identity.length > 0
        && previous.entry.bindingIdentity === record.entry.bindingIdentity
        && previous.entry.identity !== record.entry.identity
        && uint(previous.entry.requestExpiresAt)
        && uint(previous.lastClock)
        && uint(record.lastClock)
        && record.lastClock >= previous.lastClock
        && record.lastClock >= previous.entry.requestExpiresAt),
  );
}

function atMaxDepth(json, limit = 128) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const ch = json.charCodeAt(i);
    if (inString) { if (ch === 0x5c) i++; else if (ch === 0x22) inString = false; }
    else if (ch === 0x22) inString = true;
    else if ((ch === 0x7b || ch === 0x5b) && ++depth >= limit) return true;
    else if (ch === 0x7d || ch === 0x5d) depth--;
  }
  return false;
}

function talkFiles(directory, key, readFile = readPrivateFile) {
  const path = join(directory, 'talk.json');
  const privatePath = join(directory, 'secrets.json');
  const macText = (kind, bodyText) => createHmac('sha256', key).update(`seller-talk:${kind}:v1:`).update(bodyText).digest('hex');
  const mac = (kind, body) => macText(kind, canonicalize(body));
  const encode = (kind, body) => {
    const bodyText = canonicalize(body);
    if (atMaxDepth(bodyText)) return canonicalize({ body, mac: macText(kind, bodyText) });
    return `{"body":${bodyText},"mac":"${macText(kind, bodyText)}"}`;
  };
  async function read(file, kind) {
    if (await absent(file)) throw new Error('store');
    const text = await readFile(file);
    const { body } = JSON.parse(text);
    if (encode(kind, body) !== text) throw new Error('store');
    return body;
  }
  async function material(jobId) {
    const saved = await read(privatePath, 'secrets');
    if (saved.jobId !== jobId || !validSecrets(saved.secrets)
        || (Object.hasOwn(saved, 'replacement') && (typeof saved.replacement !== 'string' || !saved.replacement.length))) throw new Error('store');
    return saved;
  }

  function writeMaterial(jobId, secrets, fresh = false) {
    const write = fresh ? exclusiveWritePrivateFile : atomicWritePrivateFile;
    return write(privatePath, encode('secrets', { jobId, secrets }));
  }

  async function load(jobId) {
    if (await absent(directory, 0o700)) return missing;
    try {
      const { record, refs } = await read(path, 'record');
      jobId ??= record.jobId;
      if (record.jobId !== jobId || Object.hasOwn(record, 'secrets') || typeof record.storeVersion !== 'number') return corrupt;
      if (record.storeVersion !== 1) return { status: 'unsupported', version: record.storeVersion };
      let saved;
      if (refs.length) {
        saved = await material(jobId);
        const pick = (replacement) => Object.fromEntries(refs.map((name) => [name,
          name === 'entrySecret' && replacement !== undefined ? replacement : saved.secrets[name]]));
        record.secrets = pick();
        if (record.secretRef !== mac('reference', { jobId, secrets: record.secrets })) {
          if (!Object.hasOwn(saved, 'replacement')) return corrupt;
          record.secrets = pick(saved.replacement);
          if (record.secretRef !== mac('reference', { jobId, secrets: record.secrets })) return corrupt;
        }
        delete record.secretRef;
      }
      if (!validTalk(record, jobId, savedTalkShape)) return corrupt;
      // The reply can be durable while the final private replacement is still pending.
      if (saved?.secrets?.entrySecret && !record.secrets?.entrySecret && record.entry?.sealedReply) {
        if (!canPrune(record)) return corrupt;
        // A passive snapshot can validate the pending prune but only the owner may finish it.
        if (readFile === readPrivateFile) {
          delete saved.secrets.entrySecret;
          try { await writeMaterial(jobId, saved.secrets); } catch { return unavailable; }
        }
      }
      return { status: 'ok', record };
    } catch { return corrupt; }
  }

  async function save(candidate, previous) {
    const { secrets = {}, ...record } = candidate;
    const { jobId } = record;
    const refs = Object.keys(secrets);
    if (refs.length) record.secretRef = mac('reference', { jobId, secrets });
    const prune = previous?.secrets?.entrySecret !== undefined && !secrets.entrySecret;
    if (prune && !canPrune(candidate)) return corrupt;
    if (previous?.entry && !previous.secrets?.entrySecret && secrets.entrySecret) return corrupt;
    if (previous && Object.hasOwn(previous.signatureSlots, 'entry') && !Object.hasOwn(record.signatureSlots, 'entry')
        && !canReplaceEntrySecret(previous, record)) return corrupt;
    const recordText = encode('record', { record, refs });
    const initialSecrets = !previous && refs.length ? encode('secrets', { jobId, secrets }) : null;
    if (!previous) await preparePrivateStoreDirectory(directory);
    const fresh = await absent(privatePath);
    const loaded = fresh ? { secrets: {} } : await material(jobId);
    const saved = loaded.secrets;
    const hasReplacement = Object.hasOwn(loaded, 'replacement');
    const committed = hasReplacement && previous?.secrets?.entrySecret === loaded.replacement
      ? { ...saved, entrySecret: loaded.replacement } : saved;
    // Only the last published revision binds a value. A private write can be ahead of it.
    let replacing = false;
    for (const [name, value] of Object.entries(previous?.secrets ?? {})) {
      const current = name === 'entrySecret' && hasReplacement && previous?.secrets?.entrySecret === loaded.replacement
        ? loaded.replacement : value;
      if (committed[name] !== value) return corrupt;
      if (secrets[name] !== current) {
        if (name === 'entrySecret' && !secrets[name] && (prune || previous?.entry?.sealedReply)) continue;
        // A fresh request may replace an expired unsigned entry secret, or an orphan first write.
        if (name === 'entrySecret' && secrets.entrySecret && canReplaceEntrySecret(previous, record)) {
          replacing = true;
          continue;
        }
        return corrupt;
      }
    }
    const combined = { ...committed, ...secrets };
    if (replacing && previous?.entry) {
      await atomicWritePrivateFile(privatePath, encode('secrets', { jobId, secrets: committed, replacement: secrets.entrySecret }));
    } else if (initialSecrets && fresh) {
      await exclusiveWritePrivateFile(privatePath, initialSecrets);
    } else if (!same(committed, combined)) {
      await writeMaterial(jobId, combined, fresh);
    }
    await (previous ? atomicWritePrivateFile : exclusiveWritePrivateFile)(path, recordText);
    if (replacing || hasReplacement || !same(combined, secrets)) {
      await writeMaterial(jobId, secrets);
    }
    return { status: previous ? 'written' : 'created', record: candidate };
  }
  // Only a reservation review can confirm that a saved ending frees a place.
  // Keep the result outside the talk so reporting never advances its revision.
  const placePath = join(directory, 'place.json');
  const placeReport = ({ jobId, revision }, free) => encode('place', { jobId, revision, free });
  async function reportedFree(row) {
    if (await absent(placePath)) return false;
    return await snapshotFile(placePath, 'utf8', 512) === placeReport(row, true);
  }
  async function reportPlace(row, free) {
    if (await reportedFree(row) !== free) await atomicWritePrivateFile(placePath, placeReport(row, free));
  }
  return { load, save, reportedFree, reportPlace };
}

/** Open under the seller's account lease. A job directory witnesses creation even if a record goes missing. */
export async function createTalkStore(account) {
  try {
    const { dataDirectory } = account;
    if (!isAbsolute(dataDirectory)) return held;
    const root = await preparePrivateStoreDirectory(join(dataDirectory, 'seller', 'negotiation'));
    const key = await serial(root, () => integrity(root, true));
    const jobPath = (jobId) => join(root, digest(jobId));
    const withJob = (jobId, run) => {
      if (!isCanonicalJobId(jobId)) throw new Error('store');
      return locked(root, jobId, run);
    };

    async function access(role, jobId, run, creating) {
      if (role !== 'seller' || !isCanonicalJobId(jobId)) return corrupt;
      const directory = jobPath(jobId);
      const perform = () => serial(directory, async () => {
        if (!key.equals(await integrity(root))) return unavailable;
        const files = talkFiles(directory, key);
        return run(await files.load(jobId), files);
      });
      try {
        const scope = current.getStore();
        if (creating && !scope?.active) return await locked(root, null, () => withJob(jobId, perform));
        return await (scope?.active && scope.root === root && scope.jobId === jobId ? perform() : withJob(jobId, perform));
      } catch { return unavailable; }
    }

    function store(lifecycle) {
      async function apply(role, jobId, operation, input, expected) {
        let candidate;
        if (operation !== 'load') {
          try { candidate = JSON.parse(canonicalize(input)); } catch { return corrupt; }
          if (candidate?.role !== 'seller' || candidate.jobId !== jobId) return corrupt;
          if (lifecycle ? durableRfqLifecycleRecordViolation(candidate) !== null : !validTalk(candidate, jobId, operation === 'create' ? validTalkShape : savedTalkShape)) return corrupt;
          if (operation === 'create' && candidate.revision !== 0) return corrupt;
        }
        return access(role, jobId, async (loaded, files) => {
          let disk;
          if (lifecycle) {
            if (loaded.status !== 'ok') return loaded.status === 'missing' && candidate ? unavailable : loaded;
            const { buyer, seller } = loaded.record.binding;
            const matches = (session) => buyer === session.buyer.primaryClaim && seller === session.seller.primaryClaim;
            if (candidate && !matches(candidate.session)) return corrupt;
            const dir = join(jobPath(jobId), 'lifecycle');
            const fresh = await absent(dir, 0o700);
            if (fresh && operation !== 'create') return missing;
            if (!fresh && (await absent(join(dir, 'records'), 0o700) || await absent(join(dir, 'records', digest(jobId) + '.json')))) return corrupt;
            disk = await createFsDurableRfqLifecycleStore({ dir, role, integrityKey: key });
            loaded = await disk.load(role, jobId);
            if (loaded.status === 'missing' && !fresh) return corrupt;
            if (loaded.status === 'ok' && !matches(loaded.record.session)) return corrupt;
          }
          if (operation === 'load') return loaded;
          if (operation === 'create') {
            if (loaded.status === 'ok') return same(candidate, loaded.record) ? { ...loaded, status: 'existing' } : conflict;
            if (loaded.status !== 'missing') return loaded;
            if (disk) return disk.create(candidate);
            if (!current.getStore().capacity?.active) return unavailable;
            return files.save(candidate);
          }
          if (loaded.status !== 'ok') return loaded;
          if (loaded.record.revision !== expected) return { status: 'stale' };
          if (candidate.revision !== expected + 1) return corrupt;
          if (disk) return disk.compareAndSwap(role, jobId, expected, candidate);
          if (!validTalkShape(candidate) && !same(loaded.record.staged, candidate.staged)) return corrupt;
          if (!advances(loaded.record, candidate)) return corrupt;
          return files.save(candidate, loaded.record);
        }, !lifecycle && operation === 'create');
      }
      return {
        load: (role, jobId) => apply(role, jobId, 'load'),
        create: (record) => apply(record?.role, record?.jobId, 'create', record),
        compareAndSwap: (role, jobId, expected, record) => apply(role, jobId, 'swap', record, expected),
      };
    }

    const talk = store(false);
    const lifecycle = store(true);
    talk.withCapacity = (run) => locked(root, null, run);
    talk.withJob = withJob;
    talk.directoryOf = jobPath; // The operator's requests lie beside the record.
    talk.reportPlace = (row, free) => {
      const scope = current.getStore();
      if (!scope?.active || scope.root !== root || scope.jobId !== row.jobId || !scope.capacity?.active) throw new Error('store');
      return talkFiles(jobPath(row.jobId), key).reportPlace(row, free);
    };
    const noted = new Set();
    const note = (tag, message) => {
      if (noted.has(tag)) return;
      noted.add(tag);
      process.stderr.write(`seller-state: ${message}\n`);
    };
    const isRegularPrivate = async (file, singleLink = false) => {
      const stat = await lstat(file);
      return stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && (!singleLink || stat.nlink === 1);
    };
    async function unfinishedFirstWrite(directory, name) {
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) return false;
      let entries = await readdir(directory, { withFileTypes: true });
      if (entries.some(item => item.name === 'talk.json')) return false;
      const hasSecrets = entries.some(item => item.name === 'secrets.json');
      if (hasSecrets) {
        const secretsPath = join(directory, 'secrets.json');
        if (!await isRegularPrivate(secretsPath)) return false;
        const text = await readPrivateFile(secretsPath);
        const { body } = JSON.parse(text);
        const mac = createHmac('sha256', key).update('seller-talk:secrets:v1:').update(canonicalize(body)).digest('hex');
        if (canonicalize({ body, mac }) !== text || !isCanonicalJobId(body?.jobId) || digest(body.jobId) !== name
            || !validSecrets(body.secrets) || Object.hasOwn(body, 'replacement')
            || Object.keys(body.secrets).length !== 1 || !Object.hasOwn(body.secrets, 'entrySecret')) return false;
        entries = await readdir(directory, { withFileTypes: true });
      }
      for (const item of entries) {
        if (item.name === 'secrets.json') continue;
        if (hasSecrets && secretsTemp(item)) return false;
        if (!secretsTemp(item) && !talkTemp(item)) return false;
        if (!await isRegularPrivate(join(directory, item.name), true)) return false;
      }
      return true;
    }
    async function scan() {
      const value = [];
      if (!key.equals(await integrity(root))) {
        note('integrity', 'price talks held: integrity.key changed or could not be verified; new price talks stay closed');
        return held;
      }
      for (const item of await readdir(root, { withFileTypes: true })) {
        const { name } = item;
        if (name === 'integrity.key' || keyTemporary(item)) continue;
        if (!item.isDirectory() || !hashName.test(name)) {
          note(`entry:${name}`, `price talks held: unexpected entry ${name} in negotiation store; new price talks stay closed`);
          return held;
        }
        const directory = join(root, name);
        let text;
        try { text = await readPrivateFile(join(directory, 'talk.json')); }
        catch (error) {
          if (error?.code === 'ENOENT' && await unfinishedFirstWrite(directory, name).catch(() => false)) {
            note(`unfinished:${name}`, `unfinished price talk folder ${name} (first write stopped before talk.json; kept on disk, counts as no talk and no place)`);
            continue;
          }
          note(`held:${name}`, `price talks held: damaged or incomplete talk folder ${name} (${error?.code === 'ENOENT' ? 'talk.json missing with other files' : 'talk.json unreadable or invalid'}; new price talks stay closed)`);
          return held;
        }
        let jobId;
        try { ({ jobId } = JSON.parse(text).body.record); } catch {
          note(`held:${name}`, `price talks held: damaged talk folder ${name} (talk.json malformed; new price talks stay closed)`);
          return held;
        }
        if (!isCanonicalJobId(jobId) || digest(jobId) !== name) {
          note(`held:${name}`, `price talks held: damaged talk folder ${name} (talk.json jobId mismatch; new price talks stay closed)`);
          return held;
        }
        const record = await withJob(jobId, async () => {
          const result = await talk.load('seller', jobId);
          if (result.status !== 'ok' || !['missing', 'ok'].includes((await lifecycle.load('seller', jobId)).status)) return null;
          return result.record;
        });
        if (!record) {
          note(`held:${name}`, `price talks held: damaged or incomplete talk folder ${name} (talk or lifecycle record could not be proven; new price talks stay closed)`);
          return held;
        }
        value.push(record);
      }
      return { ok: true, value };
    }
    talk.inventory = async () => {
      try {
        const scope = current.getStore();
        if (!scope?.active) return await talk.withCapacity(scan);
        return scope.root === root && scope.jobId === null ? await scan() : held;
      } catch { return held; }
    };
    return { lifecycle, talk };
  } catch { return held; }
}

// Stop and decision lookup need only the authenticated talk. Publication reopens the matching job.
export async function readTalkSnapshot(root, name, decisionId) {
  const stop = isCanonicalJobId(name);
  if (!stop && !hashName.test(name)) throw new Error('store');
  const directory = join(root, stop ? digest(name) : name);
  const key = await integrity(root, false, snapshotFile);
  const files = talkFiles(directory, key, snapshotFile);
  const { record: talk } = await files.load(stop ? name : undefined);
  if (!isCanonicalJobId(talk?.jobId) || (!stop && digest(talk.jobId) !== name)) throw new Error('store');
  if (decisionId !== undefined && talk.reviewTarget?.decisionId !== decisionId &&
      !talk.consumed?.some(entry => entry.action.decisionId === decisionId)) return null;
  if (stop || decisionId !== undefined) return { directory, talk, record: null };
  const placeFree = talk.terminalCause !== undefined && !talk.purchase && await files.reportedFree(talk);
  return { directory, talk, record: await savedLifecycle(directory, key, talk), placeFree };
}
