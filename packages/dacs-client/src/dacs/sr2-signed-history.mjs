import { createEffectHistory, nativeWalletLaneKey } from '../wallet/effect-history.mjs';
import { endedWrite } from '../wallet/create-end.mjs';
import { DemosSr2Error } from './demos-sr2-adapter.mjs';

// Each `signed` record of this wallet's lane that is not a transfer, from the wallet journal and then the source's own. The bytes are
// recorded before the node sees them, so a history that can't be read, or that keeps another record of a write without its bytes, throws.
export async function* signedCreateRecords({ journal, sourceCapability }, address) {
  const lane = nativeWalletLaneKey(sourceCapability.pins, address);
  for (const source of new Set([journal, sourceCapability.journal])) {
    const records = (await createEffectHistory({ journal: source }).readLane({ lane })).filter((record) => record.kind !== 'native');
    const signed = records.filter((record) => record.state === 'signed'), kept = new Set(signed.map((record) => record.artifactHash));
    if (records.some((record) => !kept.has(record.artifactHash))) throw new DemosSr2Error('indeterminate', 'the wallet history is missing the signed bytes of a write; it is unknown what was signed');
    yield* signed;
  }
}
export const signedTransactionOf = (record) => JSON.parse(Buffer.from(record.bytes, 'base64').toString('utf8'));
export const namesLogicalAddress = (metadata, plan) => typeof plan.logicalAddress === 'string' && plan.logicalAddress.length > 0 && metadata?.logicalAddress === plan.logicalAddress;
export const namesAddress = ({ content }, plan) => typeof content.to !== 'string' || content.to === plan.nativeAddress || namesLogicalAddress(content.data?.[1]?.metadata, plan);
// Account use must also respect another target's reservation of this number.
export const conflictsWithPlan = (signed, plan) => namesAddress(signed, plan) || !Number.isSafeInteger(signed.content.nonce) || signed.content.nonce === plan.nonce;
export { conflictsWithPlan as namesPlan };
// Whether the dispatch history shows a signed CREATE that `names` this plan: by its addresses, or also by its nonce. Bytes that
// can't be read, or that don't say which address or nonce they use, count as signed; an unreadable history throws.
// Only a proven end excludes a matching write.
export async function hasSignedCopy(config, plan, names) {
  for await (const record of signedCreateRecords(config, plan.owner)) {
    let signed;
    try { signed = signedTransactionOf(record); } catch { return true; }
    if (!signed?.content || (await names(signed, plan, record) && !await endedWrite(config.sourceCapability, signed, record))) return true;
  }
  return false;
}
