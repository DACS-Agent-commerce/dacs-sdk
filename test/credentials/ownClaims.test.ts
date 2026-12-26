import { describe, expect, test } from "vitest";

import {
  domainLinkNotices,
  formatUtcDate,
  ownCredentialClaims,
} from "../../src/credentials/ownClaims.js";

const DAY_MS = 86_400_000;
const ACCOUNT = "a".repeat(64);
const OTHER_ACCOUNT = "b".repeat(64);
const TX_1 = "1".repeat(64);
const TX_2 = "2".repeat(64);
const LINK_AT = Date.UTC(2026, 7, 5, 0, 0, 0); // 5 August 2026 -> +90 days = 3 November 2026

describe("ownCredentialClaims", () => {
  test("emits only ticked canonical claims without verifiedBy", () => {
    const record = {
      result: 200,
      response: {
        web2: {
          domain: [
            {
              username: "Example.COM",
              sourceTransaction: { txHash: TX_1, blockNumber: 10 },
              recordedAt: LINK_AT,
            },
          ],
          twitter: [{ username: "alice", userId: "1" }],
          github: [{ username: "alice-dev", userId: "2" }],
        },
      },
    };

    const oneSocial = ownCredentialClaims({
      account: ACCOUNT,
      record,
      chosen: ["cci-web2:twitter:alice"],
    });
    expect(oneSocial).toEqual([{ ref: "cci-web2:twitter:alice" }]);
    expect(oneSocial[0]?.verifiedBy).toBeUndefined();

    const domainOnly = ownCredentialClaims({
      account: ACCOUNT,
      record,
      chosen: [
        "domain:example.com",
        "domain:example.com",
        "web2:domain:example.com",
        "domain:Example.COM",
      ],
    });
    expect(domainOnly).toEqual([
      {
        ref: "domain:example.com",
        metadata: {
          demosGcrDomain: {
            context: "web2.domain",
            hostname: "example.com",
            account: ACCOUNT,
            proofUrl: "https://example.com/.well-known/demos-cci.txt",
            sourceTransaction: { txHash: TX_1, blockNumber: 10 },
            recordedAt: LINK_AT,
          },
        },
      },
    ]);
    expect(domainOnly[0]?.verifiedBy).toBeUndefined();
  });

  test("never emits legacy web2:domain spelling", () => {
    const record = {
      result: 200,
      response: {
        web2: {
          domain: [
            {
              username: "example.com",
              sourceTransaction: { txHash: TX_1, blockNumber: 10 },
              recordedAt: LINK_AT,
            },
          ],
        },
      },
    };

    expect(
      ownCredentialClaims({
        account: ACCOUNT,
        record,
        chosen: ["web2:domain:example.com"],
      }),
    ).toEqual([]);
  });

  test("omits domain links missing transaction, block, time or matching account", () => {
    const record = {
      result: 200,
      response: {
        web2: {
          domain: [
            { username: "no-tx.example", recordedAt: LINK_AT },
            {
              username: "no-block.example",
              sourceTransaction: { txHash: TX_1 },
              recordedAt: LINK_AT,
            },
            {
              username: "no-time.example",
              sourceTransaction: { txHash: TX_1, blockNumber: 10 },
            },
            {
              username: "other-account.example",
              account: OTHER_ACCOUNT,
              sourceTransaction: { txHash: TX_1, blockNumber: 10 },
              recordedAt: LINK_AT,
            },
            {
              username: "bad-proof.example",
              proofUrl: "https://evil.example/.well-known/demos-cci.txt",
              sourceTransaction: { txHash: TX_1, blockNumber: 10 },
              recordedAt: LINK_AT,
            },
          ],
        },
      },
    };

    expect(
      ownCredentialClaims({
        account: ACCOUNT,
        record,
        chosen: [
          "domain:no-tx.example",
          "domain:no-block.example",
          "domain:no-time.example",
          "domain:other-account.example",
          "domain:bad-proof.example",
        ],
      }),
    ).toEqual([]);
  });

  test("picks the newest link for a domain that was linked more than once", () => {
    const newer = LINK_AT + 50 * DAY_MS;
    const record = {
      result: 200,
      response: {
        web2: {
          domain: [
            {
              username: "example.com",
              sourceTransaction: { txHash: TX_1, blockNumber: 10 },
              recordedAt: LINK_AT,
            },
            {
              username: "example.com",
              sourceTransaction: { txHash: TX_2, blockNumber: 20 },
              recordedAt: newer,
            },
          ],
        },
      },
    };

    const claims = ownCredentialClaims({
      account: ACCOUNT,
      record,
      chosen: ["domain:example.com"],
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]?.metadata).toEqual({
      demosGcrDomain: {
        context: "web2.domain",
        hostname: "example.com",
        account: ACCOUNT,
        proofUrl: "https://example.com/.well-known/demos-cci.txt",
        sourceTransaction: { txHash: TX_2, blockNumber: 20 },
        recordedAt: newer,
      },
    });
  });

  test("throws TypeError for a malformed account key and handles bad records", () => {
    expect(() =>
      ownCredentialClaims({ account: "not-a-key", record: {}, chosen: [] }),
    ).toThrow(TypeError);
    expect(
      ownCredentialClaims({ account: ACCOUNT, record: null, chosen: ["domain:example.com"] }),
    ).toEqual([]);
  });

  test("reports conflicting own record entries without silently dropping ticked claims", () => {
    const longLabel = "a".repeat(60);
    const longHost = `${longLabel}.${longLabel}.example`;
    const record = {
      result: 200,
      response: {
        web2: {
          domain: [
            {
              username: "conflict.example",
              proofUrl: "https://conflict.example/.well-known/demos-cci.txt",
              sourceTransaction: { txHash: TX_1, blockNumber: 1 },
              recordedAt: LINK_AT,
            },
            {
              username: "conflict.example",
              proofUrl: "https://conflict.example/.well-known/other.txt",
              sourceTransaction: { txHash: TX_2, blockNumber: 2 },
              recordedAt: LINK_AT,
            },
          ],
          twitter: [{ username: "alice", userId: "1" }],
        },
      },
    };

    expect(() =>
      ownCredentialClaims({
        account: ACCOUNT,
        record,
        chosen: ["domain:conflict.example", "cci-web2:twitter:alice"],
      }),
    ).toThrow(
      "Your Demos account record has conflicting entries for conflict.example. Fix the link before showing it.",
    );

    expect(() =>
      ownCredentialClaims({
        account: ACCOUNT,
        record,
        chosen: ["cci-web2:twitter:alice"],
      }),
    ).toThrow(
      "Your Demos account record has conflicting entries for a claim. Nothing from it can be shown until that is fixed.",
    );

    const longRecord = {
      result: 200,
      response: {
        web2: {
          domain: [
            {
              username: longHost,
              proofUrl: `https://${longHost}/.well-known/demos-cci.txt`,
              sourceTransaction: { txHash: TX_1, blockNumber: 1 },
              recordedAt: LINK_AT,
            },
            {
              username: longHost,
              proofUrl: `https://${longHost}/.well-known/other.txt`,
              sourceTransaction: { txHash: TX_2, blockNumber: 2 },
              recordedAt: LINK_AT,
            },
          ],
        },
      },
    };

    expect(() =>
      ownCredentialClaims({
        account: ACCOUNT,
        record: longRecord,
        chosen: [`domain:${longHost}`],
      }),
    ).toThrow(`${longHost.slice(0, 63)}…`);

    const socialRecord = {
      result: 200,
      response: {
        web2: {
          twitter: [
            { username: "alice", proofUrl: "https://x.example/1" },
            { username: "alice", proofUrl: "https://x.example/2" },
          ],
        },
      },
    };

    expect(() =>
      ownCredentialClaims({
        account: ACCOUNT,
        record: socialRecord,
        chosen: ["cci-web2:twitter:alice"],
      }),
    ).toThrow(
      "Your Demos account record has conflicting entries for a claim. Nothing from it can be shown until that is fixed.",
    );
  });
});

describe("domainLinkNotices", () => {
  test("warns from day 76 through day 90, uses the past tense after day 90, and warns on missing time", () => {
    const dueDate = "3 November 2026";
    const fromText = `Your domain link for example.com reaches the default age limit of 90 days on ${dueDate}. Link the domain again. A buyer may ask for a fresher link.`;
    const sinceText = `Your domain link for example.com reached the default age limit of 90 days on ${dueDate}. Link the domain again. A buyer may ask for a fresher link.`;
    const unreadableText =
      "This program couldn't read when example.com was linked. A buyer who asks for a domain may refuse a link without a date.";

    expect(domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT }], LINK_AT + 75 * DAY_MS)).toEqual([]);
    expect(domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT }], LINK_AT + 76 * DAY_MS - 1)).toEqual([]);
    expect(domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT }], LINK_AT + 76 * DAY_MS)).toEqual([fromText]);
    expect(domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT }], LINK_AT + 90 * DAY_MS)).toEqual([fromText]);
    expect(domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT }], LINK_AT + 90 * DAY_MS + 1)).toEqual([sinceText]);
    expect(domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT }], LINK_AT + 91 * DAY_MS)).toEqual([sinceText]);
    expect(domainLinkNotices([{ host: "example.com", recordedAt: null }], LINK_AT)).toEqual([unreadableText]);
    // Relinked after the warning clears it.
    expect(domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT + 91 * DAY_MS }], LINK_AT + 91 * DAY_MS)).toEqual([]);
  });

  test("rejects non-canonical hostnames and invalid now", () => {
    expect(() =>
      domainLinkNotices([{ host: "Example.com", recordedAt: LINK_AT }], LINK_AT),
    ).toThrow(TypeError);
    expect(() =>
      domainLinkNotices([{ host: "<script>alert(1)</script>", recordedAt: null }], LINK_AT),
    ).toThrow(TypeError);
    expect(() =>
      domainLinkNotices([{ host: "example.com", recordedAt: LINK_AT }], Number.NaN),
    ).toThrow(TypeError);
  });

  test("formats UTC dates at day boundaries identically", () => {
    expect(formatUtcDate(Date.UTC(2026, 10, 3, 0, 0, 0))).toBe("3 November 2026");
    expect(formatUtcDate(Date.UTC(2026, 10, 3, 23, 59, 59, 999))).toBe("3 November 2026");
  });
});
