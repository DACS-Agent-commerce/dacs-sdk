type DemosPost = (
  url: string,
  request: unknown,
  headers: unknown,
  opts?: { retries?: number; baseSleepMs?: number },
) => Promise<{ data: unknown }>;

/**
 * Connection errors raised before a connection exists, so before any byte of
 * the request is written: the connect was refused, or the host name did not
 * resolve to an address.
 */
const NOT_CONNECTED_CODES: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
]);

/**
 * Thrown by a {@link createDemosClient} client instead of demosdk's transport
 * error when a transaction post never connected to the node, so the signed
 * transaction was not submitted. `cause` is the transport error.
 */
export class TransactionPostNotSentError extends Error {
  override readonly name = "TransactionPostNotSentError";
}

/**
 * A post that submits a transaction: `execute` (confirmTx and broadcastTx) or
 * the `broadcastNativeTransaction` node call.
 */
function isTransactionPost(request: unknown): boolean {
  const { method, params } = (request ?? {}) as {
    method?: unknown;
    params?: unknown;
  };
  if (method === "execute") return true;
  const content: unknown = Array.isArray(params) ? params[0] : undefined;
  return method === "nodeCall" &&
    typeof content === "object" && content !== null &&
    (content as { message?: unknown }).message === "broadcastNativeTransaction";
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

/**
 * How many redirects axios followed. axios posts through follow-redirects,
 * which re-posts the body on a 307 or 308; a connection error carries its
 * request, and an HTTP answer carries the native request that links back to
 * it. Undefined when the count is not there.
 */
function redirectsFollowed(axiosError: unknown): unknown {
  const request = field(axiosError, "request");
  return field(field(request, "_redirectable") ?? request, "_redirectCount");
}

/**
 * True only when demosdk's transport error shows the one attempt never
 * connected: one attempt, no redirect, no response, and a refused connection
 * or an unresolved host name. Everything else, including any HTTP answer
 * (502 to 504, 521 and 523 too, since any server can send those) and a reset
 * or timeout after connect, may have been received and stays unknown.
 */
function provesNotSent(error: unknown): boolean {
  if (field(error, "attempts") !== 1) return false;
  const axiosError = field(error, "cause");
  const redirects = redirectsFollowed(axiosError);
  // Broadcast uses axios's native Node transport with redirects disabled.
  // It has no follow-redirects counter, unlike confirmation and other posts.
  const directBroadcast = redirects === undefined &&
    field(error, "name") === "TransportError" &&
    field(axiosError, "isAxiosError") === true &&
    field(field(axiosError, "config"), "maxRedirects") === 0 &&
    typeof field(field(axiosError, "request"), "getHeader") === "function";
  if (redirects !== 0 && !directBroadcast) return false;
  if (field(axiosError, "response") !== undefined) return false;
  return NOT_CONNECTED_CODES.has(field(axiosError, "code"));
}

/** How many transaction posts a watched client began, and how many of them never connected. */
interface TransactionPostWatch {
  begun: number;
  neverSent: number;
}

const postWatches = new WeakMap<object, TransactionPostWatch>();

/**
 * Watches the transaction posts of a {@link createDemosClient} client from now
 * on, in place of its earlier watch. The returned function is true only when
 * the client began at least one and every one of them never connected; one that
 * has no result yet may have been sent. This is the transport's own finding,
 * so it holds whatever error demosdk makes of it for its caller.
 */
export function watchTransactionPosts(client: object): () => boolean {
  const watch: TransactionPostWatch = { begun: 0, neverSent: 0 };
  postWatches.set(client, watch);
  return () => watch.begun > 0 && watch.neverSent === watch.begun;
}

/**
 * A Demos client that requests zero transport retries for transaction posts.
 * In the pinned demosdk, broadcastTx already makes one POST; this wrapper also
 * covers other transaction post paths through `_doPost`. An ambiguous failure
 * takes the caller's unknown-outcome path. When the failure proves the post never
 * reached the node, the client throws {@link TransactionPostNotSentError}
 * instead, and demosdk's `call` hands it back as the answer's `response`.
 * Reads keep demosdk's retries.
 *
 * Takes the `Demos` class so callers that load demosdk lazily keep doing so.
 */
export function createDemosClient<C extends new () => object>(
  Demos: C,
): InstanceType<C> {
  const demos = new Demos() as InstanceType<C>;
  const client = demos as unknown as { _doPost: DemosPost };
  const post = client._doPost.bind(demos);
  client._doPost = async (url, request, headers, opts = {}) => {
    if (!isTransactionPost(request)) return post(url, request, headers, opts);
    const watch = postWatches.get(client);
    if (watch) watch.begun += 1;
    try {
      return await post(url, request, headers, { ...opts, retries: 0 });
    } catch (error) {
      if (!provesNotSent(error)) throw error;
      if (watch) watch.neverSent += 1;
      throw new TransactionPostNotSentError(
        `Demos transaction post to ${url} never reached the node`,
        { cause: error },
      );
    }
  };
  return demos;
}
