import { PURCHASE_ADMISSION } from './purchase-admission-state.mjs';

// Listing checks need the admission state before the payment modules load.
export const purchaseActionsAdmitted = () => PURCHASE_ADMISSION === 'testnet-tp1';
