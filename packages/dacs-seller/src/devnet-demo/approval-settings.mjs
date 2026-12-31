import { canonicalize } from '@kynesyslabs/dacs';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';

const POSITIVE_OS=/^[1-9][0-9]*$/;
export const SELLER_POLICY_MAX_WRITES=6;
// Preserve the before-payment ceilings when the CLI passes validated settings to the policy.
const beforeLimits=new WeakMap();
export const SELLER_POLICY_DEFAULTS=Object.freeze({maxWriteTotalOs:'50000000000',maxWritesPerHour:24,maxTotalOsPerHour:'1200000000000'});

export const beforePaymentLimits = limits => beforeLimits.get(limits);

// The seller kit has one purchase source. Reject stale app configuration.
export function sellerPurchaseSource(value){
  if(value!==undefined&&value!=='seller')throw new TypeError('sellerApproval.purchaseSource must be "seller"');
  return 'seller';
}

// Validates the optional operator config field. Absent, it is seller policy
// with the limits above. Manual stays exactly {mode:'manual'}; policy may set
// its limits, each defaulting as above. purchaseSource is validated on its own
// and is not part of the settings.
export function sellerApprovalSettings(value){
  if(value===undefined)value={mode:'policy'};
  if(beforeLimits.has(value))return value;
  if(value&&typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,'purchaseSource')){const{purchaseSource,...rest}=value;sellerPurchaseSource(purchaseSource);value=rest;}
  if(!value||typeof value!=='object'||Array.isArray(value)||!['manual','policy'].includes(value.mode)||(value.mode==='manual'&&canonicalize(Object.keys(value).sort())!==canonicalize(['mode'])))throw new TypeError('sellerApproval must name exact manual or policy mode');
  if(value.mode==='manual')return Object.freeze({mode:'manual'});
  if(Object.keys(value).some(key=>key!=='mode'&&!Object.hasOwn(SELLER_POLICY_DEFAULTS,key)))throw new TypeError('sellerApproval policy accepts only maxWriteTotalOs, maxWritesPerHour and maxTotalOsPerHour');
  const limits={mode:'policy',...SELLER_POLICY_DEFAULTS,...value};
  if(typeof limits.maxWriteTotalOs!=='string'||!POSITIVE_OS.test(limits.maxWriteTotalOs))throw new TypeError('sellerApproval.maxWriteTotalOs must be a positive canonical OS string');
  if(!Number.isSafeInteger(limits.maxWritesPerHour)||limits.maxWritesPerHour<1||limits.maxWritesPerHour>1000)throw new TypeError('sellerApproval.maxWritesPerHour must be an integer from 1 to 1000');
  if(typeof limits.maxTotalOsPerHour!=='string'||!POSITIVE_OS.test(limits.maxTotalOsPerHour)||BigInt(limits.maxTotalOsPerHour)<BigInt(limits.maxWriteTotalOs))throw new TypeError('sellerApproval.maxTotalOsPerHour must be a positive canonical OS string of at least maxWriteTotalOs');
  const cap=BigInt(limits.maxWriteTotalOs),total=BigInt(limits.maxTotalOsPerHour);
  if(TP1_PROFILE_REVISION===PHASE1_PROFILE_REVISION&&sellerStartsPerHour(limits)<1)
    throw new TypeError('sellerApproval.maxWritesPerHour and sellerApproval.maxTotalOsPerHour must allow six writes per hour for one whole purchase');
  const configured=Object.keys(SELLER_POLICY_DEFAULTS).some(key=>Object.hasOwn(value,key));
  beforeLimits.set(limits,Object.freeze({
    limitStarts:!Object.hasOwn(value,'maxWritesPerHour'),
    maxWritesPerHour:configured&&limits.maxWritesPerHour>=SELLER_POLICY_MAX_WRITES?limits.maxWritesPerHour-3:limits.maxWritesPerHour,
    maxTotalOsPerHour:configured&&total>=cap*BigInt(SELLER_POLICY_MAX_WRITES)?total-3n*cap:total,
  }));
  return Object.freeze(limits);
}

/** Writes after observed payment get half of each hourly limit, rounded up. */
export function hourlyShare({maxWritesPerHour,maxTotalOsPerHour},paid){
  const total=BigInt(maxTotalOsPerHour),writes=Math.floor(maxWritesPerHour/2),totalOs=total/2n;
  return paid?{writes:maxWritesPerHour-writes,totalOs:total-totalOs}:{writes,totalOs};
}

/** Each start needs room for two Vet writes and a commitment at the per-write ceiling. */
export function sellerStartsPerHour(limits){
  const{writes,totalOs}=hourlyShare(limits,false),byDem=totalOs/(3n*BigInt(limits.maxWriteTotalOs));
  return byDem<BigInt(Math.floor(writes/3))?Number(byDem):Math.floor(writes/3);
}
