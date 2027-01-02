// dacs-seller-http/v1 route table.
//
// The signed routes include the context challenge and negotiation entry.
// The five session routes' requests carry no signed envelope header: the
// table lists them so the buyer's connector admits them, and the seller's
// session handlers authenticate each request themselves.
// Paths are matched exactly against the raw request target: no query string,
// alternate spelling or encoded alias reaches a handler.

import { phaseOneWire } from "./revision.js";

export const DACS_SELLER_HTTP_V1 = "dacs-seller-http/v1";
/** Header carrying the base64url signed envelope (the plugin's header name). */
export const DACS_SELLER_HTTP_HEADER = "x-dacs-seller-peer";
/** Header carrying the explicit-resume proof of one CREATE (explicitResume.ts). */
export const DACS_SELLER_RESUME_HEADER = "x-dacs-seller-resume";
export const DACS_SELLER_DISCOVERY_PATH = "/.well-known/dacs-seller.json";

/**
 * Signing domains: the signed bytes are the domain followed by the canonical
 * payload. These are new SDK wire domains, not DACS-Standard artifact domains
 * (CORE §B.7's registry), and they replace the plugin's
 * `dacs-chatgpt-plugin:loopback-seller-peer:v1:` and
 * `dacs-chatgpt-plugin:seller-session-delegation:v1:` with no compatibility arm.
 */
export const DACS_SELLER_HTTP_DOMAINS = Object.freeze({
  request: "dacs-seller-http:v1:request:",
  response: "dacs-seller-http:v1:response:",
  delegation: "dacs-seller-http:v1:delegation:",
  discovery: "dacs-seller-http:v1:discovery:",
  explicitCreateResume: "dacs-seller-http:v1:explicit-create-resume:",
});

export const DACS_SELLER_HTTP_PATHS = Object.freeze({
  proposals: "/dacs/v1/agreements/proposals",
  state: "/dacs/v1/agreements/state",
  context: "/dacs/v1/agreements/context",
  contextChallenge: "/dacs/v1/agreements/context/challenge",
  ...(phaseOneWire ? { entry: "/dacs/v1/negotiations/entry" as const } : {}),
  commitments: "/dacs/v1/commitments",
  commitmentSignature: "/dacs/v1/commitments/signature",
  payments: "/dacs/v1/payments",
  bundleRequest: "/dacs/v1/bundles/request",
  bundleCountersignature: "/dacs/v1/bundles/countersignature",
  bundleBuyerCopy: "/dacs/v1/bundles/buyer-copy",
} as const);

export type DacsSellerHttpPath = NonNullable<(typeof DACS_SELLER_HTTP_PATHS)[keyof typeof DACS_SELLER_HTTP_PATHS]>;

/**
 * The seller's delegated session routes: a session claim (`begin`), the
 * buyer's delegation (`bootstrap`), its identity (`identity`) and the
 * commands sent under the session (`commands`). They are not signed wire
 * routes, so they are kept apart from `DACS_SELLER_HTTP_PATHS`.
 */
export const DACS_SELLER_SESSION_PATHS = Object.freeze({
  begin: "/dacs/v1/sessions/begin",
  bootstrap: "/dacs/v1/sessions/bootstrap",
  identity: "/dacs/v1/sessions/identity",
  commands: "/dacs/v1/sessions/commands",
  replies: "/dacs/v1/sessions/replies",
} as const);

export type DacsSellerSessionPath = (typeof DACS_SELLER_SESSION_PATHS)[keyof typeof DACS_SELLER_SESSION_PATHS];

/** Longest request body of any route; also the body cap of each session route. */
const MAX_REQUEST_BODY_BYTES = 64 * 1024;

export interface DacsSellerHttpRoute {
  readonly path: DacsSellerHttpPath | DacsSellerSessionPath | typeof DACS_SELLER_DISCOVERY_PATH;
  readonly method: "POST" | "GET";
  /**
   * `signed`: request and response carry signed envelopes. `discovery`: the
   * body is a signed document. `session`: a category for the buyer's transport
   * to admit; the request carries no signed envelope header and is not a
   * signed wire read.
   */
  readonly auth: "signed" | "discovery" | "session";
  /**
   * `read` routes never start a seller effect (as in the plugin): they have no
   * journal operation. That is not `isReadRoute`, which also says a route is
   * answered as readback. On a session route `read` means only that the route
   * has no wire journal operation; the seller keeps its own records for it.
   */
  readonly effect: "effect" | "read";
  /** A seller option the route is mounted under; `null` means always mounted. */
  readonly option: "commit-on-signature" | "context-route" | null;
  /** The route's own request body cap in bytes, checked before any connection; set only on session routes. */
  readonly maxRequestBodyBytes?: number;
}

const route = (
  path: DacsSellerHttpPath,
  effect: DacsSellerHttpRoute["effect"],
  option: DacsSellerHttpRoute["option"] = null,
): DacsSellerHttpRoute => Object.freeze({ path, method: "POST", auth: "signed", effect, option });

const sessionRoute = (path: DacsSellerSessionPath): DacsSellerHttpRoute =>
  Object.freeze({ path, method: "POST", auth: "session", effect: "read", option: null, maxRequestBodyBytes: MAX_REQUEST_BODY_BYTES });

export const DACS_SELLER_HTTP_ROUTES: readonly DacsSellerHttpRoute[] = Object.freeze([
  route(DACS_SELLER_HTTP_PATHS.proposals, "effect"),
  route(DACS_SELLER_HTTP_PATHS.state, "read"),
  route(DACS_SELLER_HTTP_PATHS.commitments, "effect"),
  route(DACS_SELLER_HTTP_PATHS.payments, "effect"),
  route(DACS_SELLER_HTTP_PATHS.bundleRequest, "effect"),
  route(DACS_SELLER_HTTP_PATHS.bundleCountersignature, "effect"),
  route(DACS_SELLER_HTTP_PATHS.bundleBuyerCopy, "read"),
  route(DACS_SELLER_HTTP_PATHS.commitmentSignature, "effect", "commit-on-signature"),
  route(DACS_SELLER_HTTP_PATHS.context, "effect", "context-route"),
  route(DACS_SELLER_HTTP_PATHS.contextChallenge, "read", "context-route"),
  ...(DACS_SELLER_HTTP_PATHS.entry ? [route(DACS_SELLER_HTTP_PATHS.entry, "effect", "context-route")] : []),
  Object.freeze({ path: DACS_SELLER_DISCOVERY_PATH, method: "GET", auth: "discovery", effect: "read", option: null }),
  sessionRoute(DACS_SELLER_SESSION_PATHS.begin),
  sessionRoute(DACS_SELLER_SESSION_PATHS.bootstrap),
  sessionRoute(DACS_SELLER_SESSION_PATHS.identity),
  sessionRoute(DACS_SELLER_SESSION_PATHS.commands),
  // Only a two-sided purchase asks this route. The table names it once the Phase 1 revision is selected.
  ...(phaseOneWire ? [sessionRoute(DACS_SELLER_SESSION_PATHS.replies)] : []),
]);

/** Find the route for an exact method and raw request target, or null. */
export function findDacsSellerHttpRoute(method: string, target: string): DacsSellerHttpRoute | null {
  return DACS_SELLER_HTTP_ROUTES.find((r) => r.method === method && r.path === target) ?? null;
}

const PRE_AGREEMENT_PATHS: readonly string[] = Object.freeze([
  DACS_SELLER_HTTP_PATHS.contextChallenge, DACS_SELLER_HTTP_PATHS.context,
  ...(DACS_SELLER_HTTP_PATHS.entry ? [DACS_SELLER_HTTP_PATHS.entry] : []),
]);

/**
 * Only `admitPreAgreementRequest` admits these routes. They use scope
 * hashes before any Agreement exists and never allow readback.
 */
export const isPreAgreementRoute = (path: string): boolean => PRE_AGREEMENT_PATHS.includes(path);

/**
 * Whether a signed route is a readback route: answered as readback, including
 * under an expired delegation. The context challenge has no journal operation
 * and still requires live authority.
 */
export const isReadRoute = (path: string): boolean =>
  !isPreAgreementRoute(path) && DACS_SELLER_HTTP_ROUTES.some((r) => r.path === path && r.auth === "signed" && r.effect === "read");

/** Limits kept from the plugin (pinned by test/wire/wire.test.ts). */
export const DACS_SELLER_HTTP_LIMITS = Object.freeze({
  maxRequestBodyBytes: MAX_REQUEST_BODY_BYTES,
  maxResponseBodyBytes: 512 * 1024,
  /** Widest window a receiver accepts: expiresAt at most this after its own clock. */
  maxMessageLifetimeMs: 60_000,
  /**
   * Clock difference tolerated between two parties (signer and receiver, a
   * worker and its journal). Every limit below that compares one party's
   * timestamp with another party's clock leaves this much room. A
   * delegation's expiry leaves none on purpose: no effect starts after it by
   * the seller's clock. A read route there is answered as readback by either
   * party's clock (checkWireRequest).
   */
  maxClockSkewMs: 30_000,
  /**
   * Longest lifetime a signer gives a request or response (expiresAt - its
   * own now): the receiver's window less the skew, so a signer clock up to
   * maxClockSkewMs ahead of or behind the receiver's still passes.
   */
  maxSignedLifetimeMs: 30_000,
  /** Longest base64url envelope header (the plugin's limit). */
  maxHeaderLength: 4096,
  /** Longest seller session delegation (the plugin's limit). */
  maxDelegationLifetimeMs: 24 * 60 * 60 * 1000,
  /** Longest signed discovery document, and its longest validity. */
  maxDiscoveryBytes: 16 * 1024,
  maxDiscoveryLifetimeMs: 10 * 60 * 1000,
});
