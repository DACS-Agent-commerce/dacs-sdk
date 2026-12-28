import { createHash, generateKeyPairSync, sign } from "node:crypto";

export const getNetworkInfo = async () => ({ forks: { signatureDomain: { activated: false } } });

export function payDemSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const address = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return {
    address,
    payment<T>(content: T) {
      const hash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
      const data = sign(null, Buffer.from(hash), privateKey).toString("hex");
      return { hash, content, signature: { type: "ed25519", data } };
    },
  };
}
