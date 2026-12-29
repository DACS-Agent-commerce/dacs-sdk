import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';

// An unreadable signature needs an independent binding to another publication.
// The effect reader checks the history key against the lane, hash, pass and state.
export function maySignAddress(key, row, { address, bytes, artifactHash, lane, pins, seller, owner, intents }) {
  if (row?.state !== 'signed' || row.bytes === bytes) return false;
  let tx, saved;
  try {
    saved = Buffer.from(row.bytes, 'base64');
    tx = JSON.parse(saved.toString('utf8'));
  } catch { /* use the intent below */ }
  const named = tx?.content?.data?.[1]?.metadata?.logicalAddress;
  if (typeof named === 'string' && named) return named === address || sha256Hex(saved) !== row.artifactHash;
  if (tx?.content?.type && tx.content.type !== 'storageProgram' && sha256Hex(saved) === row.artifactHash) return false;

  if (row.lane !== lane || row.artifactHash === artifactHash || !/^[0-9a-f]{64}$/.test(row.artifactHash)) return true;
  if (key !== `eb/${encodeURIComponent(lane)}/${row.artifactHash}/${encodeURIComponent(row.passId)}/signed`) return true;
  const intent = intents.find(([name]) => name === row.operationId)?.[1];
  const other = intent?.input?.logicalAddress;
  if (typeof other !== 'string' || !other || other === address || intent.input.writer !== seller
      || intent.transaction?.content?.from !== owner || intent.transaction.content.data?.[1]?.metadata?.logicalAddress !== other) return true;
  return row.operationId !== 'demo/artifact/' + sha256Hex(canonicalize([pins.network, pins.chainIdentity, seller, other]));
}
