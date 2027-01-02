// Simulated release for the installed price-talk purchase only. The shipped build
// keeps an empty declared list, no release block and the buyer switch off.
import { register, registerHooks } from 'node:module';
import '../wire/privateProfile.mjs';
import { simulatedBuild } from './price-talk-rc35-build.mjs';

const off = 'const BUYER_TALKS = false;';
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/packages/dacs-client/src/dacs/negotiation-switch.mjs')) return loaded;
  const source = Buffer.from(loaded.source).toString('utf8');
  if (source.split(off).length !== 2) throw new Error('expected one buyer switch');
  return { ...loaded, source: source.replace(off, 'const BUYER_TALKS = true;') };
} });
// The seller writes only to a reviewed build. The shipped builds stay in the list: the packaged record names one of them.
const builds = 'export const QUALIFIED_NODE_BUILDS = deepFreeze([';
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs')) return loaded;
  const source = Buffer.from(loaded.source).toString('utf8');
  if (source.split(builds).length !== 2) throw new Error('expected one list of reviewed builds');
  return { ...loaded, source: source.replace(builds, `${builds}${JSON.stringify(simulatedBuild)},`) };
} });
register('./whole-purchase-mode.mjs', import.meta.url);
register('./whole-purchase-inputs.mjs', import.meta.url);
// Fills the release block and the declared list with the same simulated values.
register('../../packages/dacs-client/test/helpers/approval-release.mjs', import.meta.url, { data: { omit: 'complete', early: true } });
