// The seller host's accepted connections and the responses each still owes. A connection with no dispatched request cannot be
// drained: a buyer that stops after a partial request line (or, in tls mode, never finishes its handshake) would hold
// server.close() forever, because close() clears Node's connections-checking interval and closeIdleConnections() skips a
// socket with a partial request. Tracking the accepted connections and their owed responses lets shutdown destroy only
// connections with nothing left to answer, and close a connection whose last response has been handed off. A tls connection
// is known to the server twice, as the accepted TCP socket and as the TLS socket a request arrives on; both name it by its
// remote address and port.

const connectionOf = (socket) => `${socket.remoteAddress}|${socket.remotePort}`;

/**
 * Tracks the connections `server` accepts and the responses each owes, counted per request.
 * `closingGate()` answers whether the host has stopped serving: once it does, a connection is destroyed as soon as its last owed
 * response is handed off. `onOwedChange()` is called each time an owed response finishes or its connection closes first.
 * Returns a frozen tracker:
 * - `requestStarted(req, res)` counts `res` as owed on `req`'s connection until it finishes or closes.
 * - `owedCount()` is the number of responses owed over all connections.
 * - `endUnstarted()` and `endIdle()` destroy every connection with no response owed: one that sent no bytes, an incomplete
 *   header or, in tls mode, an unfinished handshake, and an idle keep-alive connection. A drain calls the first, the
 *   server's close the second.
 * - `closeServer()` stops accepting and ends idle connections; each call sweeps once more, since a connection that became
 *   idle while its last response was written could only be seen busy before. It returns the same promise each time,
 *   resolved once the server has closed, which a server that never listened does at once.
 */
export function trackConnections(server, { closingGate, onOwedChange }) {
  const sockets = new Map();
  const owed = new Map();
  let owedResponses = 0;
  server.on('connection', (socket) => {
    const connection = connectionOf(socket);
    sockets.set(connection, socket);
    socket.once('close', () => sockets.delete(connection));
  });
  const requestStarted = (req, res) => {
    const socket = req.socket;
    const connection = connectionOf(socket);
    owed.set(connection, (owed.get(connection) ?? 0) + 1);
    owedResponses += 1;
    let counted = true;
    const answered = () => {
      if (!counted) return;
      counted = false;
      owedResponses -= 1;
      const remaining = (owed.get(connection) ?? 1) - 1;
      if (remaining > 0) owed.set(connection, remaining);
      else {
        owed.delete(connection);
        // The response was handed to the operating system; once the host stops serving, no further request is served on this connection.
        if (closingGate()) socket.destroy();
      }
      onOwedChange();
    };
    res.once('finish', answered);
    res.once('close', answered);
  };
  const endIdle = () => {
    for (const [connection, socket] of sockets) if (!owed.has(connection)) socket.destroy();
  };
  let serverClosed = null;
  const closeServer = () => {
    serverClosed ??= new Promise((resolve) => server.close(resolve));
    server.closeIdleConnections();
    endIdle();
    return serverClosed;
  };
  return Object.freeze({ requestStarted, owedCount: () => owedResponses, endUnstarted: endIdle, endIdle, closeServer });
}
