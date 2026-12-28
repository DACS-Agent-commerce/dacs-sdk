// A DEM delivery context readback for tests whose provider keeps no seller Vet records to read back.

/** Answers that every retained seller Vet record of the job reads back; it reads, signs and sends nothing. */
export const presentReadBack = async () => ({ disposition: 'present', reason: 'TEST every retained record reads back' });
