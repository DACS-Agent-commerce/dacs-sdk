// The host supplies the authenticated seller session for each job. A commitment carries
// its Agreement hash, but the deadline belongs to the Agreement itself.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

const MARGIN_MS = 60_000;
const windows = new WeakMap();
const unavailable = () => Object.assign(new Error('the retained commitment has no current Agreement'), { code: 'not-authorized' });
const ended = () => Object.assign(new Error('too little time remains to record the commitment before the Agreement deadline'), { code: 'agreement_deadline_passed' });

export function bindCommitmentWindow(journal, sessionOf, now) {
  windows.set(journal, { sessionOf, now });
}

export function commitmentWindow(journal, artifact) {
  const host = windows.get(journal);
  const remaining = () => {
    const session = host?.sessionOf(artifact.jobId);
    const deadline = session?.agreement?.terms?.deadline ?? session?.proposal?.plan?.draft?.terms?.deadline;
    const time = host?.now();
    if (!session || !Number.isSafeInteger(time) || !Number.isSafeInteger(deadline) || !artifact.agreementHash
      || session.agreementHash !== artifact.agreementHash) throw unavailable();
    return deadline - MARGIN_MS - time;
  };
  return { bound: host !== undefined, remaining, check() { if (remaining() <= 0) throw ended(); return true; } };
}

export function commitmentKey(content) {
  const { logicalAddress, artifactBinding } = content.data[1].metadata;
  const scope = [content.network, content.chainIdentity, artifactBinding.writer, logicalAddress];
  return 'demo/artifact/' + createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

// Every native CREATE pass appends its start while holding the wallet lane. Read
// the intent here, even on a repeat with a different operation id. The broadcast
// keeps the same lock through the send. Its final synchronous gate checks time
// again, after any waits between the append and transmission.
export function guardCommitmentPasses(journal, artifacts, history) {
  const passes = new AsyncLocalStorage();
  async function appendUnderLock(lane, key, record) {
    if (record.kind === 'create' && record.state.endsWith('-started')) {
      const records = await history.read({ lane, artifactHash: record.artifactHash });
      const signed = records.find((r) => r.state === 'signed' && r.passId === record.passId);
      if (!signed) throw unavailable();
      const { content } = JSON.parse(Buffer.from(signed.bytes, 'base64').toString('utf8'));
      const create = content.data[1];
      if (create?.metadata?.artifactKind === 'FinalityCommitmentRecord') {
        const row = await artifacts.get(commitmentKey(content));
        if (!row || row.input?.logicalAddress !== create.metadata.logicalAddress
          || row.input?.artifact?.jobId !== create.data.jobId || row.input.artifact.agreementHash !== create.data.agreementHash) throw unavailable();
        if (row.commitmentClose) throw ended();
        const pass = passes.getStore();
        if (!pass) throw unavailable();
        pass.window = commitmentWindow(artifacts, create.data);
        pass.window.check();
      }
    }
    return journal.appendUnderLock(lane, key, record);
  }
  return {
    journal: { ...journal, appendUnderLock },
    run: (work) => passes.run({}, work),
    check: () => passes.getStore()?.window?.check(),
  };
}
