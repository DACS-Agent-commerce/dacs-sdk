// Module-customization hook behind installed-seller-module-preload.mjs. It serves three installed modules changed, each in a line
// that must occur exactly once:
// - the session-answer module and the seller-key role, so the begin answer is signed under the connection binding alone. A begin
//   answer precedes any admission, so a seller in its own process holds no request-local bootstrap scope for that job; the
//   in-process test worlds get one from a sibling request. Later session answers name the job and its buyer as shipped;
// - the SR-2 adapter, whose content check accepts the node's executed Agreement content when the command body's canonical JSON
//   changed a signed CREATE's member order. The node's content is canonically equal and hashes to the same transaction hash.
// Every other line and module runs as shipped.
const EARLY_PATHS = "path === '/dacs/v1/sessions/begin' || path === '/dacs/v1/sessions/identity'";
const EARLY_EVIDENCE = 'jobId: row.request.jobId, buyer: row.request.buyer, now';
const EARLY_EVIDENCE_REPLACED = `jobId: ${EARLY_PATHS} ? null : row.request.jobId, buyer: ${EARLY_PATHS} ? null : row.request.buyer, now`;
const EARLY_JOB = '(success && evidence.jobId === null)';
const EARLY_JOB_REPLACED = "(success && evidence.jobId === null && evidence.path !== '/dacs/v1/sessions/begin' && evidence.path !== '/dacs/v1/sessions/identity')";
const PROJECTION_HASH = 'sha256Hex(JSON.stringify(signed.content)) !== txHash';
const PROJECTION_HASH_REPLACED = '(sha256Hex(JSON.stringify(signed.content)) !== txHash && sha256Hex(JSON.stringify(c)) !== txHash)';
let urls = null;

/** Receives the URLs of the installed modules this hook serves. */
export async function initialize({ sessionAnswer, sellerKey, adapter }) {
  urls = { sessionAnswer, sellerKey, adapter };
}

// `source` with its one match of `before` replaced by `after`; throws TEST-installed-seller-module:<where> unless it occurs once.
function replaceOnce(source, before, after, where) {
  if (source.split(before).length !== 2) throw new Error(`TEST-installed-seller-module:${where}`);
  return source.replace(before, after);
}

/** Serves the three installed modules with their one line changed; every other module loads unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url === urls.sessionAnswer) return { ...loaded, source: replaceOnce(String(loaded.source), EARLY_EVIDENCE, EARLY_EVIDENCE_REPLACED, 'early-evidence') };
  if (url === urls.sellerKey) return { ...loaded, source: replaceOnce(String(loaded.source), EARLY_JOB, EARLY_JOB_REPLACED, 'early-job') };
  if (url === urls.adapter) return { ...loaded, source: replaceOnce(String(loaded.source), PROJECTION_HASH, PROJECTION_HASH_REPLACED, 'projection-hash') };
  return loaded;
}
