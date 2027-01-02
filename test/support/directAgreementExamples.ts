// Synthetic test data only (public DIDs, hashes, and signatures; no real keys).
import type { AgreementSignature, PayeeBoundAgreementDocument } from "../../src/artifacts/types.js";

const parties: PayeeBoundAgreementDocument["parties"] = [
  {
    role: "buyer", primaryClaim: "did:demos:agent:8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c",
    bundleHash: "77731f69d4e0cec481fe65483f9dce17dc6c78497d4e5aebaf13fb18be37e362",
    vetRecordRef: { anchor: { kind: "storage-program", locator: "stor:vet-b40f6f5c" }, contentHash: "a".repeat(64) },
  },
  {
    role: "seller", primaryClaim: "did:demos:agent:8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394",
    bundleHash: "fb7b7b73a30e93a5530501cba6471d8708bdc991cb9092be2243da5ce62606d0",
    vetRecordRef: { anchor: { kind: "storage-program", locator: "stor:vet-8fc9b394" }, contentHash: "a".repeat(64) },
  },
];

function example(contentHash: string, subnet: string, lastMessageHash: string, amount: string, deadline: number,
  buyer: string, seller: string) {
  const draft: Omit<PayeeBoundAgreementDocument, "signatures"> = {
    payeeBoundAgreementVersion: "1", jobId: "01KD9Q0V3M0000000000000001", parties,
    listingRef: { contentHash, listingId: "example-item", version: 3 },
    derivedFromPattern: "rfq", derivedFromChannel: { subnet, lastMessageHash }, generatedAt: 1798243204000,
    terms: {
      deliverable: {
        deliverableType: "storage-program", schemaUrl: "https://seller.example/schema",
        hash: "bd1d47f4d49249f053042cebd6f3cafa48166e2c431442d20501579503d213c3",
      },
      price: { amount, currency: "DEM" }, rail: { railId: "demos-native:DEM", railVersion: 1 }, deadline,
      payoutBindings: [{
        payeeAddress: "0x8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394",
        phaseIndex: 2, railId: "demos-native:DEM",
      }],
    },
  };
  const signatures: AgreementSignature[] = [
    { party: parties[0]!.primaryClaim, algorithm: "ed25519", value: buyer },
    { party: parties[1]!.primaryClaim, algorithm: "ed25519", value: seller },
  ];
  return { draft, signatures };
}

export const rules = {
  ...example(
    "7bca9425a5e90e9fb722064d922d5b9179f2488f41467872641d85b37de29422",
    "eee73b2121134247d485b95475dd55617481489497799d2645ddc0808a07b246",
    "fa11623f056160607f487c2e8b2e150f8d1d24d47ecc435ec50f099c9a46c61d", "9", 1798246804000,
    "0Q2ibanCclpwmAQGmcqKPJRFNtJe6J65J2-4vLg8nXfyZqcMnaPF3mTgHbjhyeqv1ypz9hG2A3pYsBuLCrB5Bw",
    "O85GVcaLIhu7voERZlvyCrJpbhuTU2cLvtUSdAAOLFvQnJ24ymtZdEvNQVsyEG9ve7MoguRTCZs2Yjg4Mj8zBw",
  ),
  agreementHash: "11dfdd85e6aba86bb91c30ad5a5d473346e9d13d35beac6fa2fe6517a589db83",
  planHash: "26d6564c8666210c74019f4eae0444ed93c8466c5467b1aafe45455c5debba20",
  buyerHash: "5a774fae57ce48f32329cbdc8ad18a8825310c6f35a6b9057ac87663cafcc254",
  sellerHash: "c6a7b720aa7a7370f19ebe78a87133ab872d0443901560ad0aa4d9a4b4c4aa7c",
  proposalId: "6df9cc203784aec25df54dd87ee745e62a301df4412d4b2b9acf2f4373467106",
  responseId: "cfc2d18ad6a8dbca60c1a0caa46ffe8aad86bcd8cdef398c23a2affc307a2b5a",
  propose: "81a16361e4ebf66085074075333d5469eff20eba338f78e7eec3ebaa50c97470",
  complete: "20fe81e95700c2b75dfc3815bdc2e869813a43294ce8ab39047dec4876a6f9fc",
};

export const purchase = {
  ...example(
    "949960198d45983fb4e170c565f7073063f80a76e2f7b7e8c47f205acdbd7fd2",
    "3642f7b6821ee0fdaedd36327d266a578a603e9868ab2074e45b913339cc006a",
    "1b669dcb9ea0d4130aafef689276cdda5ff6493d3b3985679c69e9183b3bbf1f", "2.3", 1798246804000,
    "1CwMSn5hOqyR_HFIbe8DMfIxZW3WVTSejEMP9rh-8716-ctBqu8sXxUkKYiuhSeSD1vimhWeLpkZELWYTtQYCw",
    "4xwR9HsI7j5lCs9VOv4e9PG0d8cFNniKmcx8PhJ6vp1Dw-f5IAarwk9gLYSpEglAhJMLQE8CVJ72MSHQFO75Bg",
  ),
  agreementHash: "f2644476778bb87f984b3cab18dad259ff2594b6aed175cb2981a10cf7e43fcb",
  planHash: "611de66f79d5401f4a187e910e3ce61d7ed8263ee9f8f07760b5522889470b4e",
  buyerHash: "826777674fc03baa7bdb20e211e70c10bd6b2abcf4a90672de0da7c89f8ed9e4",
  sellerHash: "8b20ac12f898d29f2a6bece203bc0a28f77b4d1322cbd76831fa8ca00732540c",
  proposalId: "d6f1f1382100e382cc3e8eb6506269bf99ced2ea1ad1006b05c784ae5bba92c9",
  responseId: "4917a0e62fcc3c6643e1a6025e6146aa29bc64d77305a9254a43dbec50ba90c4",
  propose: "0001b0c9d7a20fcbffe180930885287c3cb09dc8b41ecf2c8509c62ff829f378",
  complete: "85c6a5f03b2f7d9a6b2d61a1fec7dbbbac6d41a0874301f16026e7f823bfd80f",
};

export const sixHours = {
  ...example(
    "26b1efc1e533a8db453017b4204345131c6ba5d50eec1dde7ff529ad9b8111b7",
    "4dce40fd2a8975aa270717d2d111ff4b0cbe4a7dbc6ecbaafdb408ae1a6005dd",
    "e5247e9d65848bb6d284ac2cd0f4de16b6ef35a690b300c92734844656fad2be", "2.3", 1798264804000,
    "cmsYieD9kvAKpZjWegd-RFc_GhUktMBj-E7CPMckZx73FCyJmUNMDObQ4gkhTZ8IMZ234IlHQiBVI1Vx3m8rCQ",
    "gpIpBZ2vxph6mDd-e2lDJjiTg4UCud0FPmXo0TUSOsrm3nNiNnZPWS_pKKh00HW3UwNbr1M05lARB78FjFMrBQ",
  ),
  agreementHash: "9b7ad78d25d66de63d5995750ca8fb9a4748b552c3495a4bb4ec19c5b6d7232b",
  planHash: "cec4280f9ca155cbc6f505a6bba8fb0787525fef7b2221984daeeaab581678bf",
  buyerHash: "53ca515b9ef731bc66470993e65bcfe39c66f4d658cd3e42045ef33107de1a20",
  sellerHash: "cbcaa735e8a8d7f34b6ba8caafe42586e007fc49ee6cb3bb017e5e4c43a76fb7",
  proposalId: "cc51e309523d0eae2c868c0b6cca7e1308a250a699ac139a4a775ab52f8f28a8",
  responseId: "a983a1eb0a021c8a42732a04b36894e3f243f5f9c08865e0c39ce74a1a2f4394",
  propose: "834c1312d3d00b0eb2f0e19638c650741dae90b89c9c66be47a3f24cee77b24f",
  complete: "31b7a907fe2adae016af2b73d5a2722df1a873dcfdd02e36260504c261d53c75",
};
