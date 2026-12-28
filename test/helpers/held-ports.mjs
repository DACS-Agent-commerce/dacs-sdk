// Loopback ports a test keeps for itself, whatever other processes do.
import { connect, createServer } from 'node:net';

/**
 * Opens one loopback connection and leaves it open until this process ends; it does not keep the process running. Its two ends hold
 * two ports, which the system then gives to no other program that asks for a free one. A connection to either is refused while no
 * program listens there. Resolves `{ closed, reserved }`: no program can listen on `closed`; a program that is told the number
 * `reserved` can listen there, stop and listen again.
 */
export async function holdPorts() {
  const listener = createServer();
  await new Promise((resolve, reject) => { listener.once('error', reject).listen(0, '127.0.0.1', resolve); });
  const { port: reserved } = listener.address();
  const near = connect(reserved, '127.0.0.1');
  const far = await new Promise((resolve, reject) => {
    near.once('error', reject);
    // Another process may connect here too; only this helper's own connection is kept.
    listener.on('connection', (socket) => { if (socket.remotePort === near.localPort) resolve(socket); else socket.destroy(); });
  });
  near.unref();
  far.unref();
  // Ends the listening only: `far` keeps the port. The close completes when `far` does, so nothing waits for it.
  listener.close();
  return { closed: near.localPort, reserved };
}
