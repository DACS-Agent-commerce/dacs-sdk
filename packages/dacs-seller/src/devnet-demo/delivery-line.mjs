// A dispatch can use the closing block of its own saved transport proof.
// The approval still needs the wallet history and the full locked window, with a prefix only after its own timeout.
import { isDeepStrictEqual } from 'node:util';
import { isReleasedRow } from './wallet-lane-hold.mjs';

export const deliveryLine = Object.freeze({
  closed(line, records, rows, lane, pins, { neverTransmitted = false } = {}) {
    const { artifactKind, jobId, logicalAddress } = line.request.content;
    const prefix = artifactKind === 'Deliverable' ? 'deliverable' : artifactKind === 'SettlementEvidence' ? 'evidence' : null;
    if (!neverTransmitted && (!prefix || logicalAddress !== `dacs4:${prefix}:${jobId}` || !records.some(record => record.state === 'dispatch-started'))) return null;
    const first = records.find(record => record.state === 'signed');
    if (!first?.artifactHash || records.some(record => record.operationId !== line.operationId || record.artifactHash !== first.artifactHash)) return null;
    const tx = JSON.parse(Buffer.from(first.bytes, 'base64').toString('utf8'));
    const { metadata, data } = tx.content.data[1], binding = metadata.artifactBinding;
    if (binding?.jobId !== jobId || data.jobId !== jobId || binding.artifactKind !== artifactKind || binding.logicalAddress !== logicalAddress ||
        metadata.artifactKind !== artifactKind || metadata.logicalAddress !== logicalAddress || tx.content.reference_block !== line.referenceBlock) return null;
    const saved = rows.find(([key]) => key === `devnet/native-transfer/${tx.hash}`)?.[1];
    if (!isReleasedRow(saved) || !isDeepStrictEqual(saved.signedTransaction, tx) ||
        saved.networkBinding?.chainIdentity !== pins.chainIdentity || saved.networkBinding.network !== pins.network ||
        saved.networkBinding.pinVersion !== first.pinVersion) return null;
    const current = rows.find(([key]) => key === lane)?.[1];
    if (current?.hash === tx.hash && !isDeepStrictEqual(current, saved)) return null;
    const { storageWriteReferenceBlock: height, closing: { block, build: version } } = saved, reference = neverTransmitted && height === null ? line.referenceBlock : height;
    if (!Number.isSafeInteger(reference) || reference < 0) return null;
    // A closing block the ledger saved too must be the same one and name its own build.
    if (line.closingBlock && (!line.closingBlock.build || line.closingBlock.number !== block.number || line.closingBlock.hash !== block.hash)) return null;
    return { block, version, reference, hash: tx.hash };
  },
});
