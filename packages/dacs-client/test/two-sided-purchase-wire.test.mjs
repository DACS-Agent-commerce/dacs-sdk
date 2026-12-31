import '../../../test/wire/privateProfile.mjs';
const { answerProof, authorizationHook, feeRead, anchorText } = await import('./helpers/purchase-wire-cases.mjs');
answerProof(true);
authorizationHook(true);
feeRead(true);
anchorText(true);
