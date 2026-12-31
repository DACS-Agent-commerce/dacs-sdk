import { PHASE1_PROFILE_REVISION } from "@kynesyslabs/dacs/ingress/v1";
import { TP1_PROFILE_REVISION } from "@kynesyslabs/dacs/wire";

/** Whether this build makes two-sided orders. An ordinary build keeps the Phase 0 behaviour. */
export const TWO_SIDED_BUILD = TP1_PROFILE_REVISION === PHASE1_PROFILE_REVISION;
