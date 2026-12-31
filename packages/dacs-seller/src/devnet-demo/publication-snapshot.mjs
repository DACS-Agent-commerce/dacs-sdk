// What the seller's two wallet journals hold of its own CREATEs, from one read of both: which addresses were signed for, which rows
// still hold the wallet, and each signed transaction by its hash. It reads, signs and sends nothing itself.
import { indexKeptSignatureDomains } from './artifact-projection-check.mjs';
import { OPERATOR_CLOSING } from './operator-approval.mjs';
import { unanswered } from './retained-create-recovery.mjs';
import { artifactRowSuppression, expiredCommitment, isReleasedRow, retiredVet } from './wallet-lane-hold.mjs';

// The durable wallet outcome is independent of readback stage. Older readers
// could promote a rejected row to 'issued' while keeping this error marker.
export const broadcastRejected=(row)=>row?.error==='broadcast_rejected';
// One successfully read snapshot supplies unsignedness, projection identity and
// nonce reservations. Index historical evidence once, never inside a row loop.
export function publicationSnapshot(sourceRows,walletRows) {
  const addresses=new Set(), projections=new Map(), addressHashes=new Map();
  // A replacement intent names the dead CREATE it supersedes: that CREATE no
  // longer counts for its address and its lane is released like a refused one.
  const {superseded,rejected}=artifactRowSuppression(walletRows);
  for(const [,row] of [...sourceRows,...walletRows.filter(([key])=>key.startsWith('demo/wallet/'))]) {
    if(superseded.has(row?.hash)) continue;
    const tx=row?.signedTransaction, address=tx?.content?.data?.[1]?.metadata?.logicalAddress;
    if(address) addresses.add(address);
    if(address && typeof row.hash==='string') {
      if(!addressHashes.has(address)) addressHashes.set(address,new Set());
      addressHashes.get(address).add(row.hash);
    }
  }
  for(const [,row] of [...sourceRows,...walletRows]) {
    if(!row?.signedTransaction || typeof row.hash!=='string') continue;
    const prior=projections.get(row.hash), text=JSON.stringify(row.signedTransaction);
    projections.set(row.hash,prior===undefined?text:prior===text?prior:null);
  }
  const classify=(address,row,{reaskDenied=false}={})=>{
    if(broadcastRejected(row)) return 'rejected';
    if(row?.error==='user_rejected'&&!reaskDenied) return 'denied';
    const unsigned=row && !Object.hasOwn(row,'hash') && !Object.hasOwn(row,'signedTransaction')
      && row.transaction?.content?.data?.[1]?.metadata?.logicalAddress===address
      && (['intent','unsigned'].includes(row.stage) || row.stage==='closing'&&row.error===OPERATOR_CLOSING || reaskDenied&&row.stage==='denied');
    return !addresses.has(address)&&(!row||unsigned)?'unsigned':'signed';
  };
  const unused=new Set(sourceRows.filter(([key,row])=>key===`devnet/native-transfer/${row?.hash}` && isReleasedRow(row) && row.failure.nonceFence!==undefined).map(([,row])=>row.hash));
  const live=rows=>rows.filter(([,row])=>{
    if(retiredVet(row)||(row?.stage==='expired'&&expiredCommitment(row))) return false;
    const address=row?.transaction?.content?.data?.[1]?.metadata?.logicalAddress;
    const hashes=addressHashes.get(address);
    if(!['observed','verified'].includes(row?.stage) && !row?.included
      && (unused.has(row?.hash) || (!row?.hash && hashes?.size===1 && unused.has([...hashes][0])))) return false;
    return row?.signedTransaction || row?.hash || unanswered(row) || classify(address,row)!=='unsigned' && row?.error!=='user_rejected' && !['closing','unsigned','rejected'].includes(row?.stage);
  });
  return {classify,live,addresses,addressHashes,sourceRows,walletRows,unused,keptDomains:indexKeptSignatureDomains(sourceRows,walletRows),superseded,rejected,projection:hash=>{const text=projections.get(hash);return text?JSON.parse(text):null;}};
}
