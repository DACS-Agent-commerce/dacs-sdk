import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';

import { digest } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';

const worker = fileURLToPath(new URL('./profile-start-child.mjs', import.meta.url));
const refusal = 'An open purchase has to be finished with the previous version first. Nothing was changed.\n';
const buyerRefusal = /^Open purchase pur_[A-Za-z0-9_-]{16} \([^)]+\) must be finished or ended with the previous version first\. Nothing was changed\.\n$/;

export function checkStart(side, root, held) {
  const before = digest(root);
  for (const revision of [PHASE1_PROFILE_REVISION, 'TEST-next']) {
    const stop = revision !== PHASE1_PROFILE_REVISION && held;
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA',
      worker, side, root, revision, stop ? 'cli' : 'inspect'], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.deepEqual(digest(root), before);
    assert.equal(result.stdout, '');
    if (side === 'buyer' && stop) assert.match(result.stderr, buyerRefusal);
    else assert.equal(result.stderr, stop ? refusal : '');
    if (stop) assert.ok(result.status > 0);
    else assert.equal(result.status, 0);
  }
}
