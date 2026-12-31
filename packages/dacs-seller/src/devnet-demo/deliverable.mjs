import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { isNfc } from '../dacs/nfc.mjs';
import { canonicalize, contentHash, isCanonicalJobId } from '@kynesyslabs/dacs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../dacs/wallet-transactions.mjs';
import { isReportableTitle } from '../dacs/listing.mjs';

// A cheap bound on the text, checked before the report is canonicalized. It equals
// the whole-report limit on purpose: the other report fields always take some bytes,
// so the whole-report check in reportFitsOneCreate is the limit that decides how
// large a text can be.
const REPORT_TEXT_MAX_BYTES = MAX_STORAGE_ARTIFACT_BYTES;
const reportTextValid = text => typeof text === 'string' && text.length > 0 && text.length <= REPORT_TEXT_MAX_BYTES &&
  Buffer.byteLength(text, 'utf8') <= REPORT_TEXT_MAX_BYTES && (TP1_PROFILE_REVISION === 'TP-1' ? text.normalize('NFC') === text : isNfc(text)) &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(text);
// A report is published whole in one storage CREATE, so its complete canonical
// bytes, not only its text, must fit that CREATE's limit. Canonicalization itself
// throws on values such as lone UTF-16 surrogates, so a predicate call must answer
// false there rather than propagate the exception.
const reportFitsOneCreate = report => {
  try { return Buffer.byteLength(canonicalize(report), 'utf8') <= MAX_STORAGE_ARTIFACT_BYTES; } catch { return false; }
};

/** Canonical kind string carried by a devnet purchased report. */
export const DEVNET_PURCHASED_REPORT_KIND='dacs-chatgpt-plugin/devnet-purchased-report';

// Shared report object builder used for both exact size calculation and delivered reports.
const purchasedReport = (jobId, agreementHash, listing, title, settlementId, producer, text) => ({
  reportVersion: '1', kind: DEVNET_PURCHASED_REPORT_KIND, jobId, agreementHash, listing, title, settlementId, producer,
  content: { mediaType: 'text/plain; charset=utf-8', text },
});

/**
 * Exact UTF-8 byte length of the canonical purchased report for a Listing's id, title, version and report text.
 * Every per-purchase field has a fixed ASCII encoding, so the size depends only on these values.
 */
export function purchasedReportSize({ listingId, title }, version, text) {
  const hash = '0'.repeat(64);
  const report = purchasedReport('0'.repeat(26), hash, { listingId, version, contentHash: hash }, title,
    `demos:${hash}`, `did:demos:agent:${hash}`, text);
  return Buffer.byteLength(canonicalize(report), 'utf8');
}

// The producer returned something, but it is no publishable report; its own errors keep theirs.
const reportInvalid = (message) => Object.assign(new TypeError(message), { code: 'deliverable_report_invalid' });

// A genuine application producer: the supplied service function creates the
// purchased bytes from the bound purchase facts. No fixture report, success
// Boolean, or seller HTTP response can substitute for these returned bytes.
// Public contract: returns the canonical purchased-report object for one bound
// purchase, or throws TypeError before producing when the Listing is not the
// Agreement's pin, the producer is asynchronous, or the bytes are unbounded.
export function createDevnetPurchasedReportProducer({producer,produce}) {
  if(typeof producer!=='string' || !/^did:demos:agent:[0-9a-f]{64}$/.test(producer) || typeof produce!=='function') throw new TypeError('a seller identity and purchased-content producer are required');
  return ({agreement,listing,settlementId})=>{
    if(!isCanonicalJobId(agreement?.jobId)) throw new TypeError('jobId must be a canonical uppercase ULID');
    // The Agreement signs the Listing pin. Never produce purchased bytes from a
    // different Listing the caller supplies: its title would ride under the paid
    // Agreement hash. Check the pin before invoking the producer at all.
    let pin;
    try { pin={listingId:listing?.listingId,version:listing?.listingVersion,contentHash:contentHash(listing)}; }
    catch { throw new TypeError('the supplied Listing cannot be hashed'); }
    const pinned=agreement.listingRef;
    if(!pinned||pin.listingId!==pinned.listingId||pin.version!==pinned.version||pin.contentHash!==pinned.contentHash) throw new TypeError('the supplied Listing is not the Listing pinned by the Agreement');
    const result=produce(structuredClone({agreement,listing,settlementId}));
    // Own the rejection before refusing the asynchronous result: otherwise the
    // producer's Promise would terminate the process even though the caller
    // caught this synchronous contract error.
    if(result && typeof result.then==='function'){Promise.resolve(result).catch(()=>null);throw Object.assign(new TypeError('the durable seller producer must return deterministic bytes synchronously'),{code:'deliverable_producer_async'});}
    const text=typeof result==='string' ? result : result?.mediaType==='text/plain; charset=utf-8' && typeof result.text==='string' ? result.text : null;
    if(!reportTextValid(text)) throw reportInvalid('the purchased report must be bounded UTF-8 text');
    const report=JSON.parse(canonicalize(purchasedReport(agreement.jobId,contentHash(agreement),{...agreement.listingRef},
      listing.offering.title,settlementId,producer,text)));
    if(!isDevnetPurchasedReport(report,{jobId:agreement.jobId,producer})) throw reportInvalid(`the purchased report must pass the report predicate and fit one storage CREATE (${MAX_STORAGE_ARTIFACT_BYTES} canonical bytes)`);
    return report;
  };
}

// True only for a complete, bounded purchased report; optional jobId,
// agreementHash and producer arguments pin those fields. Never throws.
export function isDevnetPurchasedReport(value,{jobId,agreementHash,producer}={}) {
  return value?.reportVersion==='1' && value.kind===DEVNET_PURCHASED_REPORT_KIND
    && value!==null && typeof value==='object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',')==='agreementHash,content,jobId,kind,listing,producer,reportVersion,settlementId,title'
    && isCanonicalJobId(value.jobId) && typeof value.agreementHash==='string' && /^[0-9a-f]{64}$/.test(value.agreementHash)
    && value.listing!==null && typeof value.listing==='object' && !Array.isArray(value.listing)
    && Object.keys(value.listing).sort().join(',')==='contentHash,listingId,version'
    && typeof value.listing.listingId==='string' && /^[A-Za-z0-9._~-]{1,128}$/.test(value.listing.listingId) && Number.isSafeInteger(value.listing.version) && value.listing.version>0 && typeof value.listing.contentHash==='string' && /^[0-9a-f]{64}$/.test(value.listing.contentHash)
    && typeof value.settlementId==='string' && value.settlementId.length>0
    && isReportableTitle(value.title)
    && typeof value.producer==='string' && /^did:demos:agent:[0-9a-f]{64}$/.test(value.producer)
    && value.content?.mediaType==='text/plain; charset=utf-8' && Object.keys(value.content).sort().join(',')==='mediaType,text'
    && reportTextValid(value.content.text) && reportFitsOneCreate(value)
    && (jobId===undefined || value.jobId===jobId) && (agreementHash===undefined || value.agreementHash===agreementHash) && (producer===undefined || value.producer===producer);
}
