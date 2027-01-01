import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';

import { digest } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';

const worker = fileURLToPath(new URL('./profile-start-child.mjs', import.meta.url));
// The Phase 1 profile is switched off in the shipped wire. This selects it, as a later version will.
const phase1 = new URL('../wire/privateProfile.mjs', import.meta.url).href;
const unreadable = 'An unreadable purchase record must be finished or ended with the previous version first. Nothing was changed.\n';
const buyerRefusal = /^Open purchase pur_[A-Za-z0-9_-]{16} \([^)]+\) must be finished or ended with the previous version first\. Nothing was changed\.\n$/;

/**
 * Starts the shipped version, the Phase 1 one and a later one over `root` and expects no change. The shipped version goes on with a
 * TP-1 purchase; a buyer of a later one is stopped while the purchase is `held`, and every version stops at a `damaged` record. The
 * seller start checks two-sided orders only and leaves these ordinary ones to their own reader.
 */
export function checkStart(side, root, held, damaged = false) {
  const before = digest(root);
  for (const revision of ['TP-1', PHASE1_PROFILE_REVISION, 'TEST-next']) {
    const stop = side === 'buyer' && (damaged || (revision !== 'TP-1' && held));
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA',
      ...(revision === 'TP-1' ? [] : ['--import', phase1]), worker, side, root, revision], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.deepEqual(digest(root), before);
    assert.equal(result.stdout, '');
    if (stop && !damaged) assert.match(result.stderr, buyerRefusal);
    else assert.equal(result.stderr, stop ? unreadable : '');
    if (stop) assert.ok(result.status > 0);
    else assert.equal(result.status, 0);
  }
}
