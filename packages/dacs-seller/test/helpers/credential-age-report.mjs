import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';

export const DEFAULT_AGE_REPORT = 'Accept credential checks up to 90 days old. Shorter is safer; longer means fewer checks.\n'
  + '90 days is the default; seller.json sets no age for all checks.\n'
  + 'A credential that was withdrawn or sold within this time can still show as proven.\n'
  + "For now this only changes what you see. It can't stop a purchase yet.\n"
  + 'A change counts for new purchases only.\n';

// `start` prints it only in the two-sided build. The ordinary build prints what Phase 0 did.
export const START_AGE_REPORT = TP1_PROFILE_REVISION === 'TP-1' ? '' : DEFAULT_AGE_REPORT;
