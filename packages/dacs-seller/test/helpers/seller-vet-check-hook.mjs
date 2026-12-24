// Module-customization hook behind seller-vet-check-fixture.mjs: the checkout's agreement-context.mjs is served with one
// change, so the Vet artifact CREATE of one role is published without its pass check. In `produce`'s one `anchor.publish`
// call, only the `...vetCreatePass(job)` spread is replaced, by `{ operationClass: 'job-create' }` for the selected role and
// by the unchanged spread for the other role. Every other module, and every other line of that one, loads as read.
// Unshipped, like the guard hook.
const AGREEMENT_CONTEXT_URL = new URL('../../src/devnet-demo/agreement-context.mjs', import.meta.url).href;
const ROLES = Object.freeze(['seller', 'buyer']);
const PUBLISH_CALL = "anchor.publish({logicalAddress,artifact,artifactKind:'CompositeVerificationRecord',authorize,authorizeSigning:authorizeSigningFor(job),awaitInclusion:true,...vetCreatePass(job)})";
const PASS_SPREAD = '...vetCreatePass(job)';
let mutatedUrl = null, role = null;

/** Receives the Vet role whose CREATE loses its pass check from `register(..., { data: { role } })`. */
export async function initialize(data) {
  if (!ROLES.includes(data?.role)) throw new TypeError(`the Vet check hook needs the role seller or buyer, not ${String(data?.role)}`);
  role = data.role;
  mutatedUrl = `${AGREEMENT_CONTEXT_URL}?vet-missing-check=${role}`;
}

/** Resolves the checkout's agreement-context.mjs, from every importer, to the one changed copy; everything else unchanged. */
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  return resolved.url === AGREEMENT_CONTEXT_URL ? { ...resolved, url: mutatedUrl, shortCircuit: true } : resolved;
}

/** Serves the changed copy; throws unless the publish call is found exactly once. Every other URL loads unchanged. */
export async function load(url, context, nextLoad) {
  if (url !== mutatedUrl) return nextLoad(url, context);
  const loaded = await nextLoad(AGREEMENT_CONTEXT_URL, { ...context, format: 'module' });
  const source = Buffer.from(loaded.source).toString('utf8');
  const found = source.split(PUBLISH_CALL).length - 1;
  if (found !== 1) throw new Error(`the Vet check hook found the Vet publish call ${found} times in agreement-context.mjs, not once`);
  const changed = PUBLISH_CALL.replace(PASS_SPREAD, `...(role===${JSON.stringify(role)}?{operationClass:'job-create'}:vetCreatePass(job))`);
  return { format: 'module', source: source.replace(PUBLISH_CALL, changed), shortCircuit: true };
}
