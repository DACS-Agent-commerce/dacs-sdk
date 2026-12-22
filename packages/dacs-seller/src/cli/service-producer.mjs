// The deliverable producer `dacs-seller start` builds from seller.json's `service`: a fixed text, or the text a module's default
// export returns for each purchase. Both go through createDevnetPurchasedReportProducer, which checks every call's result.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDevnetPurchasedReportProducer } from '../devnet-demo/deliverable.mjs';

/**
 * Resolves the deliverable producer for `service`, with `producerClaim` as the report's producer. `{ kind: 'fixed-text', text }`
 * answers `text` for every purchase. `{ kind: 'text-module', modulePath }` imports the module once and calls its default export
 * with a copy of `{ agreement, listing, settlementId }` for each purchase. Loading checks that `modulePath` is absolute, that the
 * module imports and that its default export is a function. The producer refuses, at each call, a result that is a promise or
 * not bounded text (createDevnetPurchasedReportProducer). Rejects TypeError for another kind, a relative path or a default
 * export that is not a function, and the import's own error for a module that does not load.
 */
export async function loadServiceProducer(service, producerClaim) {
  if (service?.kind === 'fixed-text') return createDevnetPurchasedReportProducer({ producer: producerClaim, produce: () => service.text });
  if (service?.kind !== 'text-module') throw new TypeError('service must be { kind: "fixed-text", text } or { kind: "text-module", modulePath }');
  if (typeof service.modulePath !== 'string' || !isAbsolute(service.modulePath)) throw new TypeError('service.modulePath must be an absolute path');
  const module = await import(pathToFileURL(service.modulePath).href);
  if (typeof module.default !== 'function') throw new TypeError('the text module\'s default export must be a function');
  return createDevnetPurchasedReportProducer({ producer: producerClaim, produce: module.default });
}
