// Relay packets and signatures are bounded before encoding.
export const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export function decode(text) {
  if (typeof text !== 'string' || /[^A-Za-z0-9_-]/.test(text)) throw new TypeError('Invalid base64url');
  const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  if (encode(bytes) !== text) throw new TypeError('Invalid base64url');
  return bytes;
}
