import { expect, it, vi } from "vitest";

it.each([false, true])("commitment signatures and receipt checks with Phase 1 = %s", async phaseOneWire => {
  vi.resetModules();
  vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
  const signing = await import("../../src/ingress/v1/signing/record-signing-bytes.js");
  const capture = vi.spyOn(signing, "signingBytesFor");
  const { acceptedPurchase, commitPurchase, WIDE_VALIDITY, validReceipt } = await import("./commitmentFixture.js");
  const { committedPurchase, JOB, NOW, COMMITTED_AT, bytes } = await import("./committedPurchaseFixture.js");
  const { admitWireArtifact, commitmentReceiptTime } = await import("../../src/wire/commitment.js");
  const purchase = await acceptedPurchase({
    jobId: JOB, generatedAt: NOW, validity: { ...WIDE_VALIDITY }, publicEndpoint: "https://seller.example.invalid",
  });
  capture.mockClear();
  const result = await commitPurchase(purchase, COMMITTED_AT);
  expect(result.agreementHash).toBe(purchase.agreementHash);
  const kinds = () => capture.mock.calls.map(([, kind]) => kind);
  if (phaseOneWire) {
    expect(kinds()).toContain("PayeeBoundAgreementDocument");
    expect(kinds().filter(kind => kind === "FinalityCommitmentRecord").length).toBeGreaterThanOrEqual(2);
  } else expect(kinds()).toEqual([]);

  const { anchored, agreement, listing, scope } = await committedPurchase();
  capture.mockClear();
  const admitted = (value: object) => admitWireArtifact(bytes(value));
  expect(await commitmentReceiptTime(admitted(anchored), admitted(agreement), admitted(listing), validReceipt, scope))
    .toBe(COMMITTED_AT);
  expect(kinds()).toEqual(phaseOneWire ? ["Listing", "FinalityCommitmentRecord", "PayeeBoundAgreementDocument"] : []);
  capture.mockRestore();
}, 30_000);
