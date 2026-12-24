import * as wire from '@kynesyslabs/dacs/wire';

/** The signed request payload of a seller POST. */
export const payloadOf = (init) => JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url')).payload;
/** True for a refusal with `code`, raised directly or kept as the cause of an unsent seller error. */
export const refusal = (code) => (error) => [error, error?.cause].some((value) => value?.code === code);
/** A seller answer that is lost after the seller accepted the request: unsigned, so its outcome stays unknown. */
export const LOST_ANSWER = () => new Response('TEST lost answer', { status: 503 });

