import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import { installNoNetworkTrap } from './helpers/no-network-trap.mjs';

test('the no-network trap refuses and records fetch, a socket connect and a datagram socket, and restore puts them back', async t => {
  const { fetch, createSocket } = { fetch: globalThis.fetch, createSocket: dgram.createSocket };
  const connect = net.Socket.prototype.connect;
  const { send, connect: datagramConnect } = dgram.Socket.prototype;
  const trap = installNoNetworkTrap();
  t.after(trap.restore);
  await assert.rejects(globalThis.fetch('http://127.0.0.1:1/'), /no-network trap: fetch/);
  assert.throws(() => net.connect(1, '127.0.0.1'), /no-network trap: net\.Socket\.connect/);
  assert.throws(() => dgram.createSocket('udp4'), /no-network trap: dgram\.createSocket/);
  assert.deepEqual(trap.calls, ['fetch', 'net.Socket.connect', 'dgram.createSocket']);
  trap.restore();
  assert.equal(globalThis.fetch, fetch);
  assert.equal(net.Socket.prototype.connect, connect);
  assert.equal(dgram.createSocket, createSocket);
  assert.equal(dgram.Socket.prototype.send, send);
  assert.equal(dgram.Socket.prototype.connect, datagramConnect);
});

test('the no-network trap refuses and records a send or connect on a datagram socket built without createSocket', t => {
  const socket = new dgram.Socket({ type: 'udp4' });
  t.after(() => socket.close());
  const trap = installNoNetworkTrap();
  t.after(trap.restore);
  assert.throws(() => socket.send(Buffer.from('x'), 9, '127.0.0.1'), /no-network trap: dgram\.Socket\.send/);
  assert.throws(() => socket.connect(9, '127.0.0.1'), /no-network trap: dgram\.Socket\.connect/);
  assert.deepEqual(trap.calls, ['dgram.Socket.send', 'dgram.Socket.connect']);
});

test('with allowed loopback ports a request through an unpooled http agent to an allowed port is admitted and recorded as such, while another port, another loopback address and a socket path are refused', async t => {
  const server = http.createServer((request, reply) => reply.end('served'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const trap = installNoNetworkTrap({ allowLoopbackPorts: [port] });
  t.after(trap.restore);
  const get = (options) => new Promise((resolve) => {
    http.get({ agent: false, ...options }, (reply) => { reply.resume(); resolve(reply.statusCode); }).on('error', (error) => resolve(error.message));
  });
  assert.equal(await get({ host: '127.0.0.1', port }), 200);
  assert.match(await get({ host: '127.0.0.1', port: port + 1 }), /no-network trap/);
  assert.match(await get({ host: '127.0.0.2', port }), /no-network trap/);
  assert.match(await get({ socketPath: '/nonexistent.sock' }), /no-network trap/);
  assert.deepEqual(trap.calls, [{ call: 'net.Socket.connect', admitted: true, host: '127.0.0.1', port },
    { call: 'net.Socket.connect', admitted: false, host: '127.0.0.1', port: port + 1, path: null },
    { call: 'net.Socket.connect', admitted: false, host: '127.0.0.2', port, path: null },
    { call: 'net.Socket.connect', admitted: false, host: null, port: 80, path: '/nonexistent.sock' }]);
});

test('with the DNS trap a lookup of an IP literal is answered and recorded as admitted, as a listening server makes for its own host, while a lookup of a name is refused', async t => {
  const trap = installNoNetworkTrap({ allowLoopbackPorts: [1], trapDns: true });
  t.after(trap.restore);
  assert.deepEqual(await dns.promises.lookup('127.0.0.1'), { address: '127.0.0.1', family: 4 });
  await assert.rejects(dns.promises.lookup('outside.invalid'), /no-network trap: dns\.promises\.lookup/);
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await new Promise((resolve) => server.close(resolve));
  assert.deepEqual(trap.calls, [{ call: 'dns.promises.lookup', admitted: true, hostname: '127.0.0.1' }, { call: 'dns.promises.lookup', admitted: false, hostname: 'outside.invalid' },
    { call: 'dns.lookup', admitted: true, hostname: '127.0.0.1' }]);
});
