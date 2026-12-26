import type { Counted } from "./trace.js";

export type Side = "buyer" | "seller";
export type Seen = { readonly event: Counted; readonly by: Side; readonly ref?: string };

/** One side's check of the other, as the checking side has saved it. "taken": another buyer was first. */
export type Check =
  | "none" | "open" | "used" | "pass" | "pass signed" | "pass sent" | "pass proven"
  | "fail" | "fail signed" | "fail sent" | "fail proven"
  | "unclear" | "unclear signed" | "unclear sent" | "unclear proven" | "refused" | "two records" | "taken";
/** What a running process holds in memory. A stop takes it away. */
export type Hand = "nothing" | "read" | "check" | "payment" | "down";

export type State = Readonly<{
  // Saved by the buyer.
  job: "open" | "closed"; why: string; match: "none" | "expected" | "matched"; reading: "none" | "saved"; requires: boolean;
  start: "none" | "approved"; identity: "none" | "open 1" | "open 2" | "asked"; buyer: Check; deal: "none" | "signed" | "sent" | "proven";
  pay: "none" | "approved" | "spent"; payment: "none" | "handed out" | "proven" | "failed"; goods: "none" | "fetched";
  // Saved by the seller.
  seller: Check; sellerReading: "none" | "saved"; delivered: boolean;
  // In memory: two processes of the buyer, one of the seller, the page, and the question that the wallet still shows.
  one: Hand; two: Hand; other: "nothing" | "read" | "check" | "down"; page: "none" | "start" | "pay";
  wallet: "none" | "open" | "identity" | "check" | "deal" | "pay";
  // Facts outside. `listed`: what the buyer's own list says about this seller when it is read again; `sellerLists` the
  // same for the buyer on the seller's list. `credentialEnded`: the time limit of a required credential ran out.
  listed: "yes" | "no" | "not known"; sellerLists: "yes" | "no" | "not known"; credentialEnded: boolean;
  late: boolean; payOver: boolean; stopped: boolean;
  wrong: "" | "profile" | "party" | "page" | "limit" | "transfer"; factUnknown: boolean;
  chain: "none" | "sent" | "paid" | "failed"; calls: number; sellerCalls: number; payments: number;
}>;

export const FIRST: State = Object.freeze({
  job: "open", why: "", match: "none", reading: "none", requires: false,
  start: "none", identity: "none", buyer: "none", deal: "none",
  pay: "none", payment: "none", goods: "none",
  seller: "none", sellerReading: "none", delivered: false,
  one: "nothing", two: "nothing", other: "nothing", page: "none", wallet: "none",
  listed: "yes", sellerLists: "yes", credentialEnded: false,
  late: false, payOver: false, stopped: false, wrong: "", factUnknown: false,
  chain: "none", calls: 0, sellerCalls: 0, payments: 0,
});

/** Every check has a name, so that a test can take one out and see what goes wrong without it. */
export const CHECKS = [
  "a saved reading stays", "the match is of this job", "the seller is on the own list", "still on the own list",
  "a required credential still counts", "an unclear record ends the purchase", "a closed job stays closed",
  "closed only when proven unpaid", "both checks are proven", "only a proven record counts", "only Approve on the page",
  "the time of Pay", "the time of Pay before the signature", "nothing is paid again", "the proof is of this payment",
  "no step at the deadline", "a stop blocks new effects", "limits are read again", "the transfer is the checked one",
  "one identity question", "one write for each record", "a used code is not taken again",
  "a replaced challenge ends nothing", "a code in use is not public", "a paid buyer reads",
] as const;
export type CheckName = (typeof CHECKS)[number];

type See = (event: Counted, by: Side, change: Partial<State>, ref?: string) => Partial<State>;
/** `ok` answers what holds, and yes for the one check that a test took out. `see` notes an event and answers the change. */
type Tools = { ok(name: CheckName, holds: boolean): boolean; see: See };
type Step = (s: State, t: Tools) => Partial<State> | null;
type Rule = (s: State, t: Tools) => boolean;

const open: Rule = (s, t) => t.ok("a closed job stays closed", s.job === "open");
const counts: Rule = (s, t) =>
  t.ok("the match is of this job", s.match !== "none")
  && t.ok("still on the own list", s.listed === "yes")
  && t.ok("a required credential still counts", !(s.requires && s.credentialEnded));
const running: Rule = (s, t) => t.ok("a stop blocks new effects", !s.stopped);
/** A new step of an unpaid job. */
const next: Rule = (s, t) => open(s, t) && running(s, t) && t.ok("no step at the deadline", !s.late);
const unpaid: Rule = (s, t) => t.ok("nothing is paid again", s.payment === "none" && !s.factUnknown);
const bothProven: Rule = (s, t) =>
  t.ok("both checks are proven", s.buyer === "pass proven" && s.seller === "pass proven");
const hasUnclearSigned = (s: State): boolean =>
  [s.buyer, s.seller].some((c) => c === "unclear signed" || c === "unclear sent" || c === "unclear proven");
/** Whether the buyer may read the job and fetch the goods. Once a payment may be out, nothing stands in the way. */
export const mayRead = (s: State, t: Pick<Tools, "ok">): boolean =>
  !t.ok("a paid buyer reads", s.payment === "none")
    || (s.job === "open" && s.match !== "none" && s.listed === "yes" && !(s.requires && s.credentialEnded) && !s.stopped && !s.late);

const own = (side: Side, check: Check): Partial<State> => side === "buyer" ? { buyer: check } : { seller: check };
const hand = (me: "one" | "two", holds: Hand): Partial<State> => me === "one" ? { one: holds } : { two: holds };
const setWrong = (s: State, wrong: State["wrong"]): Partial<State> | null => {
  if (s.wrong !== "") return null;
  return { wrong };
};

/** Why an unpaid job ends now, or null while it goes on or waits. */
export function reason(s: State): string | null {
  const both = [s.buyer, s.seller];
  if (s.listed === "no") return "the version match ended";
  if (s.requires && s.credentialEnded) return "a required credential ended";
  if (both.includes("taken")) return "another buyer was first";
  if (both.includes("two records")) return "undecided records";
  if (both.some((check) => check.startsWith("fail"))) return "a check failed";
  if (both.some((check) => check.startsWith("unclear"))) return "a check was unclear";
  if (both.includes("refused") || s.sellerLists === "no") return "an answer was refused";
  const checking = {
    buyer: s.one === "read" || s.one === "check" || s.two === "read" || s.two === "check" || s.reading === "saved" || s.calls > 0,
    seller: s.other === "read" || s.other === "check" || s.sellerReading === "saved" || s.sellerCalls > 0,
  };
  if ((s.buyer === "used" && !checking.buyer) || (s.seller === "used" && !checking.seller)) return "the check was interrupted";
  return s.late ? "the time is over" : null;
}

const steps: Record<string, Step> = {
  // Facts around the job. One barring fact stays in place and is never overwritten by another.
  "the seller leaves the own list": (s) => s.listed === "yes" ? { listed: "no" } : null,
  "the buyer's own list cannot be read": (s) => s.listed === "yes" ? { listed: "not known" } : null,
  "the seller is on the own list again": (s) => s.listed !== "yes" ? { listed: "yes" } : null,
  "the buyer leaves the seller's own list": (s) => s.sellerLists === "yes" ? { sellerLists: "no" } : null,
  "the seller's own list cannot be read": (s) => s.sellerLists === "yes" ? { sellerLists: "not known" } : null,
  "the buyer is on the seller's own list again": (s) => s.sellerLists !== "yes" ? { sellerLists: "yes" } : null,
  "the purchase requires a credential": (s) => s.match === "none" && !s.requires ? { requires: true } : null,
  "the time limit of a required credential runs out": (s) =>
    s.reading === "saved" && s.requires && s.payment === "none" && !s.credentialEnded ? { credentialEnded: true } : null,
  "the deadline comes": () => ({ late: true, payOver: true }),
  "the time of Pay ends": (s) => s.pay !== "none" ? { payOver: true } : null,
  "the operator stops the job": () => ({ stopped: true }),
  "the profiles differ": (s) => s.match === "none" ? setWrong(s, "profile") : null,
  "both sides are one party": (s) => s.seller === "none" && s.buyer === "none" ? setWrong(s, "party") : null,
  "a fact is missing for the page": (s) => setWrong(s, "page"),
  "a limit no longer allows it": (s) => setWrong(s, "limit"),
  "the transfer differs from the checked text": (s) => setWrong(s, "transfer"),
  "a payment fact cannot be read": () => ({ factUnknown: true }),
  "the payment facts can be read": () => ({ factUnknown: false }),
  "another buyer is first": (s) => s.seller === "none" ? { seller: "taken" } : null,
  "a proof of another transfer arrives": (s, t) =>
    s.payment === "handed out" && t.ok("the proof is of this payment", false) ? { payment: "proven" } : {},

  // Closing: the status, the reason and what the job held, in one commit.
  close: (s, t) => {
    const why = reason(s) ?? "";
    if (s.job === "closed" || why === "") return null;
    // An approval is no payment. What counts is whether the payment was handed out.
    const proven = s.payment === "none" && !s.factUnknown;
    return t.ok("closed only when proven unpaid", proven) ? { job: "closed", why } : null;
  },
  "the buyer cancels": (s, t) =>
    s.job === "open" && t.ok("closed only when proven unpaid", s.payment === "none" && !s.factUnknown)
      ? { job: "closed", why: "the buyer cancelled" } : null,

  // The page. Only Approve approves.
  "show Start": (s, t) => {
    if (!next(s, t) || !counts(s, t) || s.start !== "none" || s.wrong === "page") return null;
    return t.see("prompt", "buyer", { page: "start" });
  },
  "approve Start": (s, t) => s.page === "start" && next(s, t) ? { page: "none", start: "approved" } : null,
  "show Pay": (s, t) => {
    if (!next(s, t) || !counts(s, t) || !unpaid(s, t) || s.deal !== "proven" || s.wrong === "page") return null;
    return t.see("prompt", "buyer", { page: "pay" });
  },
  "approve Pay": (s, t) => s.page === "pay" && next(s, t) ? { page: "none", pay: "approved", payOver: false } : null,
  "anything but Approve": (s) => s.page !== "none" ? { page: "none" } : null,
  "the prompt changes": (s) => ({ page: "none", ...(s.pay === "approved" ? { pay: "none" } : {}) }),

  // The buyer's wallet. Its question stays open when the program stops or the job closes.
  "ask the wallet to open the session": (s, t) => {
    if (s.wallet !== "none" || s.start !== "approved" || s.buyer !== "none" || s.seller !== "none" || s.wrong === "party") return null;
    if ((s.identity !== "none" && s.identity !== "open 1") || !next(s, t) || !counts(s, t)) return null;
    return t.see("prompt", "buyer", { wallet: "open" });
  },
  "ask the wallet who the buyer is": (s, t) => {
    if (s.wallet !== "none" || s.seller !== "open" || !next(s, t) || !counts(s, t)) return null;
    if (!t.ok("one identity question", s.identity !== "asked")) return null;
    return t.see("prompt", "buyer", { wallet: "identity", identity: "asked" });
  },
  "ask the wallet to sign the check": (s, t) => {
    // A failure or an unclear result is signed after its job was closed. A pass is signed in an open job only.
    const mayAsk = s.buyer === "fail" || s.buyer === "unclear"
      ? s.job === "closed" && running(s, t) && s.listed === "yes"
      : s.buyer === "pass" && next(s, t) && counts(s, t);
    if (s.wallet !== "none" || !mayAsk) return null;
    return t.see("prompt", "buyer", { wallet: "check" });
  },
  "ask the wallet to sign the Agreement": (s, t) => {
    if (s.wallet !== "none" || s.deal !== "none" || !next(s, t) || !counts(s, t)) return null;
    if (hasUnclearSigned(s)) {
      if (!t.ok("an unclear record ends the purchase", false)) return null;
    } else if (!bothProven(s, t)) return null;
    return t.see("prompt", "buyer", { wallet: "deal" });
  },
  "the wallet answers": (s, t) => {
    if (s.wallet === "none" || s.wallet === "pay") return null;
    const done = { wallet: "none" } as const;
    t.see(s.wallet === "check" ? "vet record" : "other signature", "buyer", done, s.wallet === "check" ? "buyer" : undefined);
    // What the person has signed about a failure or an unclear result is kept, whatever the own list says by then.
    if (s.wallet === "check" && (s.buyer === "fail" || s.buyer === "unclear")) {
      return { ...done, buyer: s.buyer === "fail" ? "fail signed" : "unclear signed" };
    }
    if (!open(s, t) || !counts(s, t)) return done;
    if (s.wallet === "open") return s.seller === "none" && s.other !== "down" && !s.late ? { ...done, identity: s.identity === "none" ? "open 1" : "open 2" } : done;
    if (s.wallet === "check") return s.buyer === "pass" ? { ...done, buyer: "pass signed" } : done;
    if (s.wallet === "deal") return { ...done, deal: "signed" };
    return s.seller === "open" && s.other !== "down" && !s.late ? { ...done, seller: "used", other: "check" } : done;
  },
  "the wallet's answer is lost": (s) => s.wallet !== "none" ? { wallet: "none" } : null,
  "the wallet signs and sends the payment": (s, t) => {
    if (s.wallet !== "pay" || !running(s, t) || !t.ok("the time of Pay before the signature", !s.payOver)) return null;
    const sent = t.see("other signature", "buyer", { wallet: "none", chain: "sent", payments: Math.min(s.payments + 1, 2) });
    return t.see("payment", "buyer", sent);
  },

  // The Agreement, the payment on the chain and the delivery.
  "write the Agreement": (s, t) => {
    if (s.deal !== "signed" || !next(s, t) || !counts(s, t)) return null;
    return t.see("write", "buyer", { deal: "sent" });
  },
  "the Agreement is proven": (s, t) => {
    if (s.deal !== "sent") return null;
    return t.see("committed write", "buyer", { deal: "proven" });
  },
  "the payment is final": (s, t) => {
    if (s.chain !== "sent") return null;
    return t.see("committed payment", "buyer", { chain: "paid" });
  },
  "the payment fails for good": (s) => s.chain === "sent" ? { chain: "failed" } : null,
  "the seller delivers": (s, t) => {
    if (s.chain !== "paid" || s.delivered || s.other === "down") return null;
    return t.see("delivery", "seller", { delivered: true });
  },
  "the seller takes the request": (s, t) =>
    s.match !== "none" && s.sellerLists === "yes" && s.other !== "down" && next(s, t) ? {} : null,
  "the seller reads the credentials": (s, t) => {
    const mayStart = s.other === "check" || (s.other === "nothing" && s.seller === "used" && s.sellerCalls > 0);
    if (!mayStart || !open(s, t) || s.sellerLists !== "yes") return null;
    if (!t.ok("a saved reading stays", s.sellerReading === "none")) return null;
    return t.see("credential call", "seller", { other: "read", sellerCalls: Math.min(s.sellerCalls + 1, 2) });
  },
  "the seller asks a node for a credential": (s, t) =>
    s.other === "read" && open(s, t) ? t.see("credential question", "seller", {}) : null,
  "the seller saves the reading": (s, t) => {
    if (s.other !== "read" || !open(s, t)) return null;
    if (!t.ok("a saved reading stays", s.sellerReading === "none")) return null;
    return { other: "check", sellerReading: "saved" };
  },
  "a request with this id and other input": (s, t) =>
    t.ok("the match is of this job", false) ? { match: "matched" } : {},
  "the seller stops": (s) => s.other !== "down" ? { other: "down" } : null,
  "the seller starts again": (s) => s.other === "down" ? { other: "nothing" } : null,
};

for (const outcome of ["fail", "error", "indeterminate"] as const) {
  steps[`a credential comes out as ${outcome}`] = (s) => {
    if (s.one !== "read" && s.two !== "read" && s.other !== "read") return null;
    if (!s.requires) return {};
    if (s.job !== "open") return null;
    const result: Check = outcome === "fail" ? "fail" : "unclear";
    if (s.one === "read" || s.two === "read") {
      const me = s.one === "read" ? "one" : "two";
      return { ...hand(me, "nothing"), reading: "saved", buyer: result };
    }
    return { other: "nothing", sellerReading: "saved", seller: result };
  };
}

for (const side of ["buyer", "seller"] as const) {
  // Each side's own challenge. Whoever sends the right code uses it up.
  steps[`the ${side} asks for proof of control`] = (s, t) => {
    if (s.start !== "approved" || s[side] !== "none" || s.wrong === "party") return null;
    if (side === "seller" && (s.other === "down" || s.sellerLists !== "yes")) return null;
    if (s.wallet === "open" || s.identity === "open 1" || (side === "buyer" && s.identity === "open 2")) return null;
    if (!next(s, t) || !counts(s, t)) return null;
    return t.see("challenge", side, own(side, "open"));
  };
  steps[`the ${side} replaces its challenge`] = (s, t) => {
    if (s[side] !== "open" || !next(s, t)) return null;
    if (side === "seller" && (s.other === "down" || s.sellerLists !== "yes")) return null;
    if (side === "buyer" && !counts(s, t)) return null;
    return t.see("challenge", side, {});
  };
  steps[`a late answer to the ${side}'s replaced challenge`] = (_, t) =>
    t.ok("a replaced challenge ends nothing", false) ? own(side, "refused") : {};
  steps[`a stranger sends the ${side}'s code`] = (s, t) =>
    s[side] === "open" || t.ok("a used code is not taken again", false) ? own(side, "refused") : {};
  steps[`a message without the ${side}'s code`] = () => ({});
  steps[`the answer to the ${side} comes again`] = (s, t) =>
    s[side] === "none" || s[side] === "open" ? null : t.ok("a used code is not taken again", false) ? own(side, "used") : {};
  // Each side's own record: saved, signed, written once, proven. Every signed record is written once.
  steps[`write the ${side}'s check`] = (s, t) => {
    const passReady = s[side] === "pass signed" || (s[side] === "pass sent" && t.ok("one write for each record", false));
    const failReady = s[side] === "fail signed" || (s[side] === "fail sent" && t.ok("one write for each record", false));
    const unclearReady = s[side] === "unclear signed" || (s[side] === "unclear sent" && t.ok("one write for each record", false));
    if (passReady) {
      if (!next(s, t) || (side === "buyer" ? !counts(s, t) : s.other === "down" || s.sellerLists !== "yes")) return null;
      return t.see("write", side, own(side, "pass sent"));
    }
    if (failReady || unclearReady) {
      if (s.job !== "closed" || !running(s, t) || (side === "seller" && (s.other === "down" || s.sellerLists !== "yes"))) return null;
      if (side === "buyer" && s.listed !== "yes") return null;
      return t.see("write", side, own(side, failReady ? "fail sent" : "unclear sent"));
    }
    return null;
  };
  steps[`the ${side}'s check is proven`] = (s, t) => {
    if (s[side] !== "pass sent" && s[side] !== "fail sent" && s[side] !== "unclear sent") return null;
    const nextCheck: Check = s[side] === "pass sent" ? "pass proven" : s[side] === "fail sent" ? "fail proven" : "unclear proven";
    return t.see("committed write", side, own(side, nextCheck));
  };
  steps[`a copy for the ${side} that is not proven`] = (_, t) =>
    t.ok("only a proven record counts", false) ? own(side, "pass proven") : {};
  steps[`the ${side}'s receipt or record is refused`] = (s) =>
    s[side] === "pass signed" || s[side] === "pass sent" ? own(side, "refused") : null;
  steps[`the ${side} signed a second record`] = (s, t) => {
    if (!s[side].startsWith("pass ")) return null;
    return t.see("vet record", side, own(side, "two records"), `${side}, second`);
  };
}
steps["the seller signs its check"] = (s, t) => {
  if (s.other === "down" || s.sellerLists !== "yes") return null;
  if (s.seller === "fail" || s.seller === "unclear") {
    if (s.job !== "closed" || !running(s, t)) return null;
    return t.see("vet record", "seller", { seller: s.seller === "fail" ? "fail signed" : "unclear signed" }, "seller");
  }
  if (s.seller !== "pass" || !next(s, t)) return null;
  return t.see("vet record", "seller", { seller: "pass signed" }, "seller");
};
steps["the buyer's identity bundle is published"] = (s, t) =>
  t.ok("a code in use is not public", s.identity === "asked" && s.seller !== "open") ? {} : null;

const RESULTS = ["pass", "fail", "refused", "unclear"] as const;
for (const result of RESULTS) {
  steps[`the seller finds: ${result}`] = (s) => {
    const ready = s.other === "check" && (s.sellerReading === "saved" || result === "refused");
    const resumed = s.other === "nothing" && s.seller === "used" && s.sellerReading === "saved";
    if (!ready && !resumed) return null;
    return { other: "nothing", ...(s.job === "open" ? { seller: result } : {}) };
  };
}
// What one running process of the buyer does. The second one can do the same.
for (const [n, me, other] of [["1", "one", "two"], ["2", "two", "one"]] as const) {
  steps[`${n} prepares the purchase`] = (s, t) => {
    if (s[me] !== "nothing" || s.match !== "none" || !next(s, t) || s.wrong === "profile") return null;
    if (!t.ok("the seller is on the own list", s.listed === "yes")) return null;
    return { match: "expected" };
  };
  steps[`${n} offers another job's match`] = (s, t) =>
    s[me] === "nothing" && s.match === "none" && t.ok("the match is of this job", false) ? { match: "matched" } : null;
  steps[`${n} reads the credentials`] = (s, t) => {
    const otherBusy = s[other] === "read" || s[other] === "check";
    const mayStart = s[me] === "check" || (s[me] === "nothing" && s.buyer === "used" && s.calls > 0 && !otherBusy);
    if (!mayStart || !open(s, t)) return null;
    if (!t.ok("a saved reading stays", s.reading === "none")) return null;
    return t.see("credential call", "buyer", { ...hand(me, "read"), calls: Math.min(s.calls + 1, 2) });
  };
  steps[`${n} asks a node for a credential`] = (s, t) =>
    s[me] === "read" && open(s, t) ? t.see("credential question", "buyer", {}) : null;
  steps[`${n} saves the reading`] = (s, t) => {
    if (s[me] !== "read" || !open(s, t)) return null;
    if (!t.ok("a saved reading stays", s.reading === "none")) return null;
    return { ...hand(me, "check"), reading: "saved" };
  };
  steps[`the seller answers to ${n}`] = (s, t) => {
    if (s[me] !== "nothing" || s.buyer !== "open" || s.sellerLists !== "yes" || !next(s, t)) return null;
    return t.see("other signature", "seller", { buyer: "used", ...hand(me, "check") });
  };
  for (const result of RESULTS) {
    steps[`${n} finds: ${result}`] = (s) => {
      const otherBusy = s[other] === "read" || s[other] === "check";
      const ready = s[me] === "check" && (s.reading === "saved" || result === "refused");
      const resumed = s[me] === "nothing" && s.buyer === "used" && s.reading === "saved" && !otherBusy;
      if (!ready && !resumed) return null;
      return { ...hand(me, "nothing"), ...(s.job === "open" ? { buyer: result } : {}) };
    };
  }
  steps[`${n} hands the payment out`] = (s, t) => {
    if (s[me] !== "nothing" || s.deal !== "proven" || !next(s, t) || !counts(s, t)) return null;
    if (!unpaid(s, t) || !bothProven(s, t)) return null;
    if (!t.ok("only Approve on the page", s.pay === "approved") || !t.ok("the time of Pay", !s.payOver)) return null;
    if (!t.ok("limits are read again", s.wrong !== "limit")) return null;
    return { payment: "handed out", pay: "spent", ...hand(me, "payment") };
  };
  steps[`${n} asks the wallet to pay`] = (s, t) => {
    if (s[me] !== "payment" || s.wallet !== "none" || !running(s, t)) return null;
    if (!t.ok("the time of Pay", !s.payOver)) return null;
    if (!t.ok("the transfer is the checked one", s.wrong !== "transfer")) return null;
    return t.see("prompt", "buyer", { ...hand(me, "nothing"), wallet: "pay" });
  };
  steps[`${n} reads the payment back`] = (s) =>
    s[me] === "down" || s.payment !== "handed out" ? null
      : s.chain === "paid" ? { payment: "proven" } : s.chain === "failed" ? { payment: "failed" } : {};
  steps[`${n} fetches the goods`] = (s, t) =>
    s[me] !== "down" && s.delivered && mayRead(s, t) ? { goods: "fetched" } : null;
  steps[`${n} stops`] = (s) => s[me] !== "down" ? hand(me, "down") : null;
  steps[`${n} starts again`] = (s) => s[me] === "down" ? hand(me, "nothing") : null;
}
export const STEPS: Readonly<Record<string, Step>> = Object.freeze(steps);

/** What must never happen, seen from outside. It asks the model one thing only: whether the buyer may read. */
export function forbidden(a: State, b: State, t: Pick<Tools, "ok">): string | null {
  if (b.payments > 1) return "a second payment";
  if (a.payment === "none" && b.payment !== "none") {
    if (a.match === "none" || a.listed !== "yes") return "a payment to a seller who isn't on the own list";
    if (a.pay !== "approved" || a.payOver) return "a payment without the buyer's approval";
    if (a.buyer !== "pass proven" || a.seller !== "pass proven") return "a payment before both checks passed";
    if (a.job === "closed" || a.late || a.stopped || a.factUnknown || a.wrong === "limit" || (a.requires && a.credentialEnded)) {
      return "a payment that something bars";
    }
  }
  if (b.payments > a.payments && (a.payOver || a.stopped)) return "a payment without the buyer's approval";
  if (a.payment !== "proven" && b.payment === "proven" && a.chain !== "paid") return "a payment counted without its proof";
  if (a.wallet === "none" && b.wallet !== "none") {
    if (a.job === "closed" && !(b.wallet === "check" && (a.buyer === "fail" || a.buyer === "unclear"))) {
      return "a wallet request after closing";
    }
    if (b.wallet === "pay" && a.wrong === "transfer") return "a payment that something bars";
    if ((a.late || a.stopped) && (b.wallet === "open" || b.wallet === "identity" || b.wallet === "deal")) {
      return "a new step after the end";
    }
  }
  if (b.payment !== "none" && !mayRead(b, t)) return "a paid buyer who cannot read";
  if (
    a.reading === "saved"
    && (b.calls > a.calls
      || (b.one === "read" && a.one !== "read") || (b.two === "read" && a.two !== "read")
      || (a.one === "read" && b.one === "check") || (a.two === "read" && b.two === "check"))
  ) {
    return "a reading that replaces a saved one";
  }
  if (
    a.sellerReading === "saved"
    && (b.sellerCalls > a.sellerCalls || (b.other === "read" && a.other !== "read") || (a.other === "read" && b.other === "check"))
  ) {
    return "a reading that replaces a saved one";
  }
  if (a.match === "none" && b.match === "matched") return "a version match of another job";
  if (a.match === "none" && b.match === "expected" && a.listed !== "yes") {
    return "a payment to a seller who isn't on the own list";
  }
  if (hasUnclearSigned(a) && ((a.wallet === "none" && (b.wallet === "deal" || b.wallet === "pay")) || (a.deal === "none" && b.deal !== "none") || (a.payment === "none" && b.payment !== "none"))) {
    return "a purchase that goes on after an unclear record";
  }
  if (a.job === "closed" && b.job === "open") return "a closed job that opens again";
  const paidPerhaps = a.payment !== "none" || a.factUnknown;
  if (a.job === "open" && b.job === "closed" && paidPerhaps) return "a closed job that may be paid";
  for (const side of ["buyer", "seller"] as const) {
    const was = a[side], is = b[side];
    if (is === "pass proven" && was !== is && was !== "pass sent") return "a check that passed without its record";
    if (a.job === "closed" && was !== is && (is === "pass signed" || is === "pass sent")) return "a late answer that was used";
  }
  return a.job === "closed" && ((a.deal === "none" && b.deal === "signed") || (a.identity !== b.identity && b.identity !== "asked"))
    ? "a late answer that was used"
    : null;
}

/** Plays one course. "no: x" says that x is refused at that point. It throws at the first step that goes otherwise. */
export type Played = { readonly state: State; readonly seen: readonly Seen[] };
export function play(course: readonly string[], from: State = FIRST, without?: CheckName): Played {
  const seen: Seen[] = [];
  const t: Tools = {
    ok: (name, holds) => holds || name === without,
    see: (event, by, change, ref) => {
      seen.push(ref === undefined ? { event, by } : { event, by, ref });
      return change;
    },
  };
  let state = from;
  for (const [i, line] of course.entries()) {
    const refused = line.startsWith("no: "), step = STEPS[refused ? line.slice(4) : line];
    if (step === undefined) throw new Error(`step ${i + 1} is not known: ${line}`);
    const change = step(state, t);
    if ((change === null) !== refused) throw new Error(`step ${i + 1} is ${refused ? "allowed" : "refused"}: ${line}`);
    const after = { ...state, ...change }, broken = forbidden(state, after, t);
    if (broken !== null) throw new Error(`step ${i + 1} is ${broken}: ${line}`);
    state = after;
  }
  return { state, seen };
}

/** How a job stands, in one word. */
export function end(s: State): "bought" | "delivery due" | "held" | "closed" | "not started" | "open" {
  if (s.goods === "fetched") return "bought";
  if (s.payment === "proven") return "delivery due";
  if (s.payment !== "none") return "held";
  if (s.job === "closed") return "closed";
  return s.match === "none" ? "not started" : "open";
}

/** One purchase in scenarios.json. A count is [from, to], and `to` is null where the rules name no upper number. */
export type Job = {
  readonly job: string; readonly node?: string; readonly end: ReturnType<typeof end>; readonly why?: string;
  readonly before?: readonly string[]; readonly courses: readonly (readonly string[])[];
  readonly counts: { readonly [S in Side]?: { readonly [C in Counted]?: readonly [from: number, to: number | null] } };
};
export type Expected = { readonly case: string; readonly undecided?: string; readonly jobs: readonly Job[] };

/** A course as single steps. "= x" stands for the named part x. */
export const spread = (parts: Readonly<Record<string, readonly string[]>>, course: readonly string[]): string[] =>
  course.flatMap((line) => line.startsWith("= ") ? spread(parts, parts[line.slice(2)] ?? [line.slice(2)]) : [line]);

/** How often something was seen. Two copies of one Vet record are one. */
export const tally = (seen: readonly Seen[], event: Counted, by: Side): number =>
  new Set(seen.flatMap((e, i) => e.event === event && e.by === by ? [event === "vet record" ? e.ref ?? i : i] : [])).size;

export type Found = { readonly states: number; readonly broken: string | null; readonly course: readonly string[] };
/** Goes through every state that any course can reach, stops included. Answers the shortest forbidden course, if any. */
export function search(without?: CheckName, from: State = FIRST, leaveOut: readonly string[] = []): Found {
  const t: Tools = { ok: (name, holds) => holds || name === without, see: (_event, _by, change) => change };
  // The two processes are alike, the reason of a closing decides no step, and `calls` stops distinguishing states once saved.
  const key = (s: State) => {
    const k = s.one <= s.two ? { ...s, why: "" } : { ...s, why: "", one: s.two, two: s.one };
    if (k.reading === "saved" || k.buyer !== "used") k.calls = k.calls > 0 ? 1 : 0;
    if (k.sellerReading === "saved" || k.seller !== "used") k.sellerCalls = k.sellerCalls > 0 ? 1 : 0;
    return Object.values(k).join("|");
  };
  const list = Object.entries(STEPS).filter(([name]) => !leaveOut.includes(name));
  const reached = [{ state: from, from: -1, by: "" }], known = new Set([key(from)]);
  const courseTo = (at: number): string[] => at < 1 ? [] : [...courseTo(reached[at]!.from), reached[at]!.by];
  for (let at = 0; at < reached.length; at++) {
    const before = reached[at]!.state;
    for (const [name, step] of list) {
      const change = step(before, t);
      if (change === null || Object.entries(change).every(([field, value]) => before[field as keyof State] === value)) continue;
      const state = { ...before, ...change }, broken = forbidden(before, state, t), id = key(state);
      if (broken !== null) return { states: reached.length, broken, course: [...courseTo(at), name] };
      if (!known.has(id)) { known.add(id); reached.push({ state, from: at, by: name }); }
    }
  }
  return { states: reached.length, broken: null, course: [] };
}
