import { buyer, digest, other, signText, transfer } from './unpaid-world.mjs';

const stages = [
  ['pending', 'present'], ['broadcast-started', 'present'], ['broadcast-answered', 'present'],
  ['broadcast-accepted', 'present'], ['observed', 'none'], ['failed', 'none'],
];
const superseded = { blockNumber: 2, supersededByHash: 'b'.repeat(64) };
const fenced = { blockNumber: 2, nonceFence: 1 };

function contradictions(row) {
  const { signedTransaction, networkBinding, receipt, stage, failure } = row;
  return {
    stage: stage === 'observed' ? 'failed' : 'observed',
    signedTransaction: { ...signedTransaction, hash: 'd'.repeat(64) },
    networkBinding: { ...networkBinding, network: 'another' },
    hash: 'd'.repeat(64),
    nonce: row.nonce + 1,
    receipt: { ...receipt, payer: other },
    failure: failure?.nonceFence === undefined ? { ...superseded, supersededByHash: row.hash } : { ...fenced, nonceFence: 0 },
    storageWriteReferenceBlock: 2,
    storageWriteGas: { fees: { network_fee: '1', rpc_fee: '0', additional_fee: '0' } },
    storageWriteTries: { lastAt: 1, count: -1 },
    storageWriteSubmission: stage === 'broadcast-accepted' ? 'unknown' : 'accepted',
    storageWriteSubmissionProfile: 'hash-or-validator-relay/v2',
  };
}

function* variations(row, signed) {
  yield ['complete', row, signed];
  const conflicts = contradictions(row);
  for (const field of Object.keys(row)) {
    const partial = { ...row };
    delete partial[field];
    yield [`missing ${field}`, partial];
    yield [`empty ${field}`, { ...row, [field]: '' }];
    yield [`damaged ${field}`, { ...row, [field]: [] }];
    yield [`conflicting ${field}`, { ...row, [field]: conflicts[field] }];
  }
  yield ['extra field', { ...row, unexpected: 1 }];
  yield ['other outcome', row.stage === 'failed' ? { ...row, receipt: transfer('observed').receipt } : { ...row, failure: fenced }];
  const unsigned = structuredClone(row);
  delete unsigned.signedTransaction.signature;
  yield ['missing signature', unsigned];
}

function changed(value) {
  if (Array.isArray(value)) return [...value].reverse();
  if (value && typeof value === 'object') {
    const first = Object.keys(value)[0];
    return { ...value, [first]: changed(value[first]) };
  }
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  return value === buyer ? other : 'different';
}

function conflict(row, path, value) {
  const { networkBinding: binding, nonce } = row;
  if (path === 'signedTransaction.signature.data') return signText(buyer, digest({ ...row.signedTransaction.content, nonce: nonce + 1 }));
  const paths = {
    'signedTransaction.hash': 'd'.repeat(64),
    'signedTransaction.blockNumber': 2,
    'signedTransaction.signature.type': 'other',
    'networkBinding.connectionId': ' ',
    'networkBinding.observedAt': binding.expiresAt,
    'networkBinding.expiresAt': binding.observedAt,
    'networkBinding.source': { ...binding.source, blockHash: 'd'.repeat(64) },
    'networkBinding.source.kind': 'confirmed-block-one-predecessor',
    'networkBinding.source.blockHash': 'd'.repeat(64),
    'receipt.hash': 'd'.repeat(64),
    'receipt.blockNumber': -1,
    'receipt.blockHash': row.hash.slice(1),
    'failure.blockNumber': -1,
    'failure.supersededByHash': row.hash,
    'storageWriteTries.count': -1,
    'storageWriteTries.lastAt': -1,
  };
  return paths[path] ?? changed(value);
}

function* members(row, part, path) {
  const name = path.join('.');
  function vary(edit) {
    const copy = structuredClone(row);
    edit(path.reduce((object, key) => object[key], copy));
    if (name.startsWith('signedTransaction.content')) {
      copy.hash = copy.signedTransaction.hash = digest(copy.signedTransaction.content);
      if (copy.receipt) copy.receipt.hash = copy.hash;
    }
    return copy;
  }
  for (const [field, value] of Object.entries(part)) {
    const label = `${name}.${field}`;
    yield [`missing ${label}`, vary(obj => { if (Array.isArray(obj)) obj.splice(Number(field), 1); else delete obj[field]; })];
    yield [`empty ${label}`, vary(obj => { obj[field] = value === '' ? null : ''; })];
    yield [`damaged ${label}`, vary(obj => { obj[field] = Array.isArray(value) ? {} : []; })];
    yield [`conflicting ${label}`, vary(obj => { obj[field] = conflict(row, label, value); })];
    if (value && typeof value === 'object') yield* members(row, value, [...path, field]);
  }
  yield [`extra in ${name}`, vary(obj => { if (Array.isArray(obj)) obj.push(true); else obj.unexpected = true; })];
}

function* signatures(stage, type, from, answer) {
  const row = transfer(stage, type, from, 'Listing');
  if (stage === 'failed') row.failure = type === 'native' ? fenced : superseded;
  const { hash, signedTransaction: tx } = row;
  const substitute = data => ({ ...row, signedTransaction: { ...tx, signature: { ...tx.signature, data } } });
  yield ['changed signature', substitute('cd'.repeat(64))];
  yield ['other content', substitute(signText(from, digest({ ...tx.content, timestamp: tx.content.timestamp + 1 })))];
  yield ['other signer', substitute(signText(from === buyer ? other : buyer, hash))];
  yield ['other domain', substitute(signText(from, `demos-tx:v1:17:${hash}`))];
  yield ['unknown algorithm', { ...row, signedTransaction: { ...tx, signature: { ...tx.signature, type: 'other' } } }];
  const active = { ...substitute(signText(from, `demos-tx:v1:17:${hash}`)), signatureChainId: 17 };
  yield ['active domain', active, type === 'native' && from === buyer ? answer : 'none'];
  for (const id of ['', [], 18]) yield ['inconsistent domain', { ...active, signatureChainId: id }];
}

export function* records(storage) {
  for (const [stage, answer] of stages) {
    const row = storage ? transfer(stage, 'storageProgram', buyer, 'Listing') : transfer(stage);
    if (stage === 'failed') row.failure = storage ? superseded : fenced;
    for (const from of [buyer, other]) {
      for (const [label, value, signed = 'unknown'] of signatures(stage, row.signedTransaction.content.type, from, answer)) {
        yield [`${stage} ${from === buyer ? 'buyer' : 'other'} ${label}`, value, signed];
      }
    }
    for (const [label, value, signed = 'unknown'] of variations(row, storage ? 'none' : answer)) {
      yield [`${stage} ${label}`, value, signed];
    }
    const full = JSON.parse(JSON.stringify(row));
    if (storage) full.storageWriteGas = { fees: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0' } };
    yield [`${stage} full`, full, storage ? 'none' : answer];
    for (const [field, value] of Object.entries(full)) {
      if (!value || typeof value !== 'object') continue;
      for (const [label, copy] of members(full, value, [field])) yield [`${stage} ${label}`, copy, 'unknown'];
    }
    if (stage === 'failed') {
      for (const failure of storage ? [{ withheld: true }] : [{ withheld: true }, superseded]) {
        for (const [label, copy] of members({ ...row, failure }, failure, ['failure'])) yield [`${stage} ${label}`, copy, 'unknown'];
      }
    }
    if (!storage) yield [`${stage} short`, { stage, signedTransaction: { content: { type: 'native', from: buyer } } }, 'unknown'];
  }
  if (storage) {
    const accepted = transfer('broadcast-accepted', 'storageProgram', buyer, 'SettlementEvidence');
    yield ['one resend', { ...accepted, storageWriteResends: 1 }, 'none'];
    for (const count of ['', [], 0]) yield ['invalid resend', { ...accepted, storageWriteResends: count }, 'unknown'];
    yield ['two resends', { ...accepted, storageWriteResends: 2 }, 'unknown'];
    yield ['unconfirmed resend', { ...accepted, storageWriteResends: 1, storageWriteSubmission: 'unknown' }, 'unknown'];
    yield ['storage withheld', transfer('failed', 'storageProgram'), 'none'];
    yield ['storage observed', transfer('observed', 'storageProgram'), 'none'];
    return;
  }
  yield ['withheld', transfer('failed'), 'present'];
  yield ['superseded', { ...transfer('failed'), failure: superseded }, 'none'];
  const observed = transfer('observed');
  for (const data of ['', null, 'a'.repeat(127), 'g'.repeat(128)]) {
    const copy = structuredClone(observed);
    copy.signedTransaction.signature.data = data;
    yield ['damaged signature', copy, 'unknown'];
  }
  yield ['extra signed content', { ...observed, signedTransaction: { ...observed.signedTransaction,
    content: { ...observed.signedTransaction.content, extra: true } } }, 'unknown'];
}

export function* restartRecords(storage, written) {
  for (const [stage, answer] of stages) {
    const row = structuredClone(written.get(stage === 'pending' ? 'broadcast-started' : stage));
    row.stage = stage;
    if (stage === 'failed' && !storage) row.failure = fenced;
    if (stage === 'broadcast-accepted') {
      yield [`${stage} active domain`, row, storage ? 'none' : answer];
    } else {
      row.signedTransaction.signature.data = 'cd'.repeat(64);
      yield [`${stage} changed signature`, row, 'unknown'];
    }
  }
}
