import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { privateModule } from '../../../dacs-seller/test/helpers/private-module.mjs';
import { inspect } from './purchase-start-files.mjs';

// Simulate the later build's current revision only. Each caller chooses the continuation list.
export const later = await privateModule(new URL('../../src/dacs/buyer-start.mjs', import.meta.url), [], source =>
  source.replace('TP1_PROFILE_ID, TP1_PROFILE_REVISION, TP1_PROFILE_REVISIONS', 'TP1_PROFILE_ID, TP1_PROFILE_REVISIONS')
    + '\nconst TP1_PROFILE_REVISION = ' + JSON.stringify(PHASE1_PROFILE_REVISION) + ';\n');

export const inspectLaterBuyer = (dir, kept) => inspect('buyer', dir, Date.now, kept, later.checkBuyerFiles);
