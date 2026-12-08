// Unshipped preload for a `dacs-seller start` child that runs from a test copy of the package (cli-start-child.mjs). Loaded with
// --import, it admits the copy's operation guard and the client's purchase actions, pins the clock (pinned-deployment-clock.mjs)
// and points a few of the copy's own imports at recording stand-ins, each of which calls the real export. Each recorder appends
// one JSON line to the record file; a failure the test names makes one step fail. Its options are the JSON of
// DACS_SELLER_TEST_START_CHILD:
// `{ kit, recordFile, failures, advanceAtFirstAskMs, haltAt }`, `kit` being the copy's root URL and `failures` a list of:
// - 'demDeliveryContext': building the DEM delivery context throws, after the approvers exist;
// - 'ledgerReleaseAfterStop': after the first SIGTERM, every append to the approval ledger fails;
// - 'operatorAbortThrows': the host's operator-abort entry throws instead of compensating;
// - 'killAfterOperatorAbort': the process is killed (SIGKILL) once the operator-abort entry first answered;
// - 'killAfterAdmission': the process is killed (SIGKILL) once a context request's admission row is first admitted, before its
//   context work runs.
// With `advanceAtFirstAskMs`, the pinned clock moves that many milliseconds forward as the manual approver is first asked, so
// time passes between the start's evidence load and the write the ask is for. Each `manualAsk` record carries the clock's `nowMs`.
// With `haltAt`, the first write to reach that point stops there for good, ignoring the stop, and a `halted` record names it:
// - 'signature': after the operator's answer, as a signing pass enters its wallet lane, before the key signs;
// - a client journal record's state or stage ('signed', 'dispatch-started', 'dispatch-unknown', ...): once that record is written;
// - 'commitment-readback': the artifact anchor's readback of a Finality Commitment, before anything of it is written.
import './pinned-deployment-clock.mjs';
import fs, { appendFileSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { registerKitGuardFixture } from './kit-guard-fixture.mjs';
import { redirectImport } from './cli-start-hooks.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from '../../../dacs-client/test/helpers/purchase-admission-hook.mjs';

const { kit, recordFile, failures, advanceAtFirstAskMs = 0, haltAt = null } = JSON.parse(process.env.DACS_SELLER_TEST_START_CHILD);
const LEDGER_FILE = 'seller-approvals.jsonl';
const LOCK_FILE = 'seller-state.lock';
// The objects a later record compares: the lease the factory ran on, the manual approver's signal, the verified deployment reader.
const seen = {};
// Whether the first ask has moved the pinned clock (advanceAtFirstAskMs).
let clockAdvanced = false;
// Whether the manual approver was asked, and whether the write has halted at `haltAt`.
let asked = false, halted = false;

// Records the halt at `where` and answers a promise that never settles: the write stops there for good, and nothing it would do
// next happens in this process.
const halt = (where) => {
  halted = true;
  record({ event: 'halted', ...where });
  return new Promise(() => {});
};

registerKitGuardFixture([new URL('src/kit-operation-guard.mjs', kit).href]);
// The client holds purchase actions until a release admits them; the child lifts that hold through the client's own test hook,
// as the in-process purchase world does.
installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const record = (entry) => appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);

// Each transaction the seller key signs is recorded when its signature completes. With 'signature', the first transaction to sign
// after the operator's answer halts before the key signs it.
const { Demos } = await (await import(new URL('./node-demos-loading.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')).href)).loadNodeDemos();
const patched = new WeakSet(), connectWallet = Demos.prototype.connectWallet;
Demos.prototype.connectWallet = function connectWalletWithSigningHook(...args) {
  const prototype = Object.getPrototypeOf(this);
  if (prototype !== Demos.prototype && !patched.has(prototype)) {
    patched.add(prototype);
    const sign = prototype.sign;
    prototype.sign = async function signWithHook(transaction, ...rest) {
      if (haltAt === 'signature' && asked && !halted) return halt({ step: 'signature', nonce: transaction.content.nonce });
      const signed = await Reflect.apply(sign, this, [transaction, ...rest]);
      record({ event: 'transactionSigned', nonce: transaction.content.nonce });
      return signed;
    };
  }
  return Reflect.apply(connectWallet, this, args);
};

// Each recorder, by the export it stands in for: given the real export, it returns the stand-in.
const recorders = {
  startSellerHost: (real) => (options) => {
    record({ event: 'startSellerHost', dataDirectory: options.dataDirectory });
    return real(options);
  },
  createSellerCapabilityFactory: (real) => (config, options) => {
    const build = real(config, options);
    return async (lease) => {
      seen.lease = lease;
      const lockHeld = existsSync(join(lease.dataDirectory, LOCK_FILE));
      const result = await build(lease);
      record({ event: 'factoryResult', lockHeld, members: Object.keys(result).sort(), signerRoles: ['sign', 'readOnlyAnswerSigner', 'integritySigner'].filter((role) => result.signer[role]),
        receiptFeeCeilings: { ...result.receiptFeeCeilings } });
      return result;
    };
  },
  createExactOperatorApproval: (real) => (options) => {
    if (options.sellerApproval.mode !== 'manual') return real(options);
    seen.manualSignal = options.signal;
    // Each ask the manual approver makes of the approval channel.
    const authorize = (shown) => {
      if (advanceAtFirstAskMs > 0 && !clockAdvanced) {
        clockAdvanced = true;
        const later = Date.now() + advanceAtFirstAskMs;
        Date.now = () => later;
      }
      asked = true;
      record({ event: 'manualAsk', approvalHash: shown.approvalHash, nowMs: Date.now() });
      return options.authorize(shown);
    };
    return real({ ...options, authorize });
  },
  createSellerApprovers: (real) => async (options) => {
    const approvers = await real(options);
    const stop = () => {
      record({ event: 'approversStop', lockHeld: existsSync(join(options.dataDirectory, LOCK_FILE)) });
      return approvers.stop();
    };
    const bindSourceBinding = (binding) => {
      record({ event: 'sourceBinding', binding });
      return approvers.bindSourceBinding(binding);
    };
    return { ...approvers, bindSourceBinding, stop };
  },
  createDemDeliveryContext: (real) => (...args) => {
    if (failures.includes('demDeliveryContext')) throw new TypeError('TEST the DEM delivery context cannot be built');
    return real(...args);
  },
  // The reader the loader builds; each of its reads that refuses is recorded with the clock it read.
  createVerifiedDeploymentEvidenceReader: (real) => (options) => {
    const read = real(options);
    seen.deploymentReader = async (...args) => {
      try { return await read(...args); } catch (error) {
        record({ event: 'deploymentRefused', code: error?.code ?? null, details: error?.details ?? null, nowMs: Date.now() });
        throw error;
      }
    };
    record({ event: 'deploymentReader', recordSha256: createHash('sha256').update(options.recordBytes).digest('hex'), evidenceMaxAgeMs: options.evidenceMaxAgeMs });
    return seen.deploymentReader;
  },
  createSellerWalletSession: (real) => (options) => {
    record({ event: 'walletSession', signerKeys: Object.keys(options.signer).sort(), deploymentReaderIsLoaded: options.readDeploymentEvidence === seen.deploymentReader });
    return real(options);
  },
  // The host's operator-abort entry: each answer is recorded.
  createOperatorAbort: (real) => (admission) => {
    const requestAdmissionCompensation = real(admission);
    return async (jobId, options) => {
      if (failures.includes('operatorAbortThrows')) throw new Error('TEST the compensation entry failed');
      const answer = await requestAdmissionCompensation(jobId, options);
      record({ event: 'operatorAbort', jobId, code: answer.code });
      if (failures.includes('killAfterOperatorAbort')) process.kill(process.pid, 'SIGKILL');
      return answer;
    };
  },
  // The host's admission transaction: with 'killAfterAdmission', each admitted row is recorded and the process dies there.
  createContextAdmissionTransaction: (real) => (options) => {
    const admission = real(options);
    if (!failures.includes('killAfterAdmission')) return admission;
    const begin = async (input) => {
      const answer = await admission.begin(input);
      record({ event: 'admitted', jobId: input.jobId, state: admission.admissionRecord(input.jobId)?.state ?? null });
      process.kill(process.pid, 'SIGKILL');
      return answer;
    };
    return Object.freeze({ ...admission, begin });
  },
  // The abort server start runs: its stop, its first pass's outcome and its close, each with whether the lock was still held.
  serveApprovalAborts: (real) => (options) => {
    const lockHeld = () => existsSync(join(options.dataDirectory, LOCK_FILE));
    options.signal.addEventListener('abort', () => record({ event: 'abortsStop', lockHeld: lockHeld() }), { once: true });
    const served = real(options);
    served.initial.then(() => record({ event: 'abortsInitial', code: null }),
      (error) => record({ event: 'abortsInitial', code: error.code, cause: error.cause?.message ?? null }));
    served.closed.then(() => record({ event: 'abortsClosed', lockHeld: lockHeld() }));
    return served;
  },
  // The client journals the seller wallet opens, for the write halts of `haltAt`.
  openDurableWalletJournal: (real) => (options) => {
    const journal = real(options), name = options.path.split('/').at(-1);
    const halting = (write) => async (...args) => {
      const [key, value] = args.slice(-2), step = value?.state ?? value?.stage;
      const written = await write(...args);
      return step === haltAt && !halted ? halt({ name, key, step }) : written;
    };
    return { ...journal, put: halting(journal.put), appendUnderLock: halting(journal.appendUnderLock) };
  },
  // The artifact anchor, whose fresh readback of a Finality Commitment halts with 'commitment-readback'.
  createDevnetDemoArtifactAnchor: (real) => (...args) => {
    const anchor = real(...args);
    const readRetained = async (query, ...rest) => (haltAt === 'commitment-readback' && query?.artifactKind === 'FinalityCommitmentRecord' && !halted
      ? halt({ key: query.logicalAddress, step: 'commitment-readback' }) : anchor.readRetained(query, ...rest));
    return Object.freeze({ ...anchor, readRetained });
  },
  createTestnetAdmission: (real) => (options) => {
    const port = options.sessionAdmission;
    const readRevocationSurfaces = async (...args) => {
      const surfaces = await port.readRevocationSurfaces(...args);
      record({ event: 'revocationSurfaces', surfaces });
      return surfaces;
    };
    return real({ ...options, sessionAdmission: { ...port, readRevocationSurfaces } });
  },
};

/** The stand-in module source's entry: the recorder of `name` over the real export. */
export const standIn = (name, real) => recorders[name](real);

// [importing module, imported module, export] for each recorder; each imported module is the copy's own, but the client's durable
// journal, which the copy imports from the client package.
const CLIENT_JOURNAL = '/dacs-client/src/wallet/durable-journal.mjs';
const RECORDED = [
  ['/src/cli/start.mjs', '/src/host.mjs', 'startSellerHost'],
  ['/src/cli/start.mjs', '/src/cli/seller-composition.mjs', 'createSellerCapabilityFactory'],
  ['/src/cli/start.mjs', '/src/cli/testnet-admission.mjs', 'createTestnetAdmission'],
  ['/src/cli/start.mjs', '/src/cli/approval-channel.mjs', 'serveApprovalAborts'],
  ['/src/host.mjs', '/src/dacs/operator-abort.mjs', 'createOperatorAbort'],
  ['/src/host.mjs', '/src/dacs/seller-admission-transaction.mjs', 'createContextAdmissionTransaction'],
  ['/src/cli/seller-approvers.mjs', '/src/devnet-demo/operator-approval.mjs', 'createExactOperatorApproval'],
  ['/src/cli/seller-composition.mjs', '/src/cli/seller-approvers.mjs', 'createSellerApprovers'],
  ['/src/cli/seller-composition.mjs', '/src/devnet-demo/deployment-qualification.mjs', 'createVerifiedDeploymentEvidenceReader'],
  ['/src/cli/seller-composition.mjs', '/src/devnet-demo/seller-wallet-session.mjs', 'createSellerWalletSession'],
  ['/src/devnet-demo/seller-wallet-session.mjs', '/src/devnet-demo/artifact-anchor.mjs', 'createDevnetDemoArtifactAnchor'],
  ['/src/devnet-demo/seller-node-wallet.mjs', CLIENT_JOURNAL, 'openDurableWalletJournal'],
  ['/src/cli/testnet-capabilities.mjs', '/src/dacs/dem-delivery-context-consumer.mjs', 'createDemDeliveryContext'],
];
for (const [from, target, name] of RECORDED) {
  const realUrl = JSON.stringify(target === CLIENT_JOURNAL ? import.meta.resolve('@kynesyslabs/dacs-client/wallet/durable-journal') : new URL(`.${target}`, kit).href);
  const source = `import * as real from ${realUrl};\nexport * from ${realUrl};\nimport { standIn } from ${JSON.stringify(import.meta.url)};\n`
    + `export const ${name} = standIn(${JSON.stringify(name)}, real.${name});\n`;
  redirectImport({ target, from, replacement: `data:text/javascript,${encodeURIComponent(source)}` });
}

process.on('exit', () => {
  record({ event: 'exit', manualSignalIsLeaseSignal: seen.manualSignal !== undefined && seen.manualSignal === seen.lease?.manualApprovalSignal,
    manualSignalAborted: seen.manualSignal?.aborted ?? null });
});

// From the first SIGTERM on, every approval-ledger append fails: both the manual approver's release, whose failure it ignores,
// and the stop's own release. Start's handler, added later, runs after this one.
if (failures.includes('ledgerReleaseAfterStop')) {
  process.once('SIGTERM', () => {
    const { openSync } = fs;
    fs.openSync = (path, flags, ...rest) => {
      if (flags === 'a+' && String(path).endsWith(LEDGER_FILE)) throw Object.assign(new Error('TEST the approval ledger append failed'), { code: 'EIO' });
      return openSync(path, flags, ...rest);
    };
    syncBuiltinESMExports();
  });
}
