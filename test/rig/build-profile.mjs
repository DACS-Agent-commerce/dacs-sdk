// A signed own-network profile whose deployment record names a chosen node build. A node on this machine only, no funds.
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { makeProfile } from '../../scripts/rig/make-profile.mjs';
import { fakeNode } from './fake-node.mjs';

/** The legacy build for which the shared proof has no last execution block. */
export const TWO_BLOCK_BUILD = 'e6af8f4023fa4e77f482503dae97f1ca00834bf9';

/**
 * Resolves to `run(work, select)`: runs `work` with the profile selected through `select`. `build` replaces members of the
 * node's version answer, which the deployment record repeats.
 */
export async function buildProfile(t, build = {}) {
  const node = await fakeNode(t, {}, { generate: false });
  Object.assign(node.info.nodeVersion, build);
  await makeProfile(node.options);
  return (work, select = withRigProfile) => select(node.options.out, work, { write() {} });
}
