// Makes any outbound network call from this process fail and be recorded: fetch, a socket connecting (net, tls and http
// all go through it), a datagram socket being created, and a datagram socket sending or connecting however it was made.
// Returns the recorded calls and a restore function.
import dns from 'node:dns';
import net from 'node:net';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';

const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];

// The destination of a `net.Socket.prototype.connect` call, from any of its argument forms: `(options, cb)`, `(port, host, cb)`
// or the normalized `[options, cb]` array that net.connect and tls.connect pass. An options object with no `path` (the http and
// https agents pass `path: null`) is a TCP connection; any other `path` is a socket path, which has no host.
function connectTarget(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === 'object') return { host: first.path == null ? first.host ?? 'localhost' : null, port: Number(first.port), path: first.path };
  return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(first) };
}

// Replaces dns.lookup, dns.promises.lookup and every dns.resolve* and dns.promises.resolve* with a refusal recorded by `refuse`.
// A lookup of an IP literal makes no DNS query (a listening server looks up its own host this way), so it runs and is recorded
// by `admit`.
function trapLookups(refuse, admit) {
  const replaced = [];
  for (const [module, promises] of [[dns, false], [dns.promises, true]]) {
    for (const name of Object.keys(module).filter((key) => (key === 'lookup' || key.startsWith('resolve')) && typeof module[key] === 'function')) {
      const original = module[name];
      replaced.push([module, name, original]);
      module[name] = (hostname, ...rest) => {
        const call = `dns.${promises ? 'promises.' : ''}${name}`;
        if (name === 'lookup' && net.isIP(String(hostname)) !== 0) {
          admit(call, { hostname: String(hostname) });
          return Reflect.apply(original, module, [hostname, ...rest]);
        }
        const error = refuse(call, { hostname: String(hostname) });
        if (promises) return Promise.reject(error);
        const callback = rest.findLast((value) => typeof value === 'function');
        if (callback === undefined) throw error;
        process.nextTick(callback, error);
        return undefined;
      };
    }
  }
  return () => { for (const [module, name, original] of replaced) module[name] = original; };
}

/**
 * Installs the trap. With no options every fetch and socket connection is refused at once and recorded by name. With
 * `allowLoopbackPorts`, fetch is kept and a socket connection is admitted only to an exact listed port on 127.0.0.1 or ::1; any
 * other destination is refused before it connects. `trapDns` refuses every lookup and resolve call except a lookup of an IP
 * literal, which needs no DNS query and is admitted. In either option mode each
 * call is recorded as `{ call, admitted, ...destination }`. Returns `{ calls, restore }`.
 */
export function installNoNetworkTrap({ allowLoopbackPorts = [], trapDns = false } = {}) {
  const calls = [];
  const recordsDestinations = allowLoopbackPorts.length > 0 || trapDns;
  const datagram = dgram.Socket.prototype;
  const original = {
    fetch: globalThis.fetch,
    connect: net.Socket.prototype.connect,
    createSocket: dgram.createSocket,
    send: datagram.send,
    datagramConnect: datagram.connect,
  };
  const refused = (name, destination) => {
    calls.push(recordsDestinations ? { call: name, admitted: false, ...destination } : name);
    return new Error(`no-network trap: ${name} was called`);
  };
  const refuse = (name) => { throw refused(name); };
  if (allowLoopbackPorts.length === 0) {
    globalThis.fetch = async () => refuse('fetch');
    net.Socket.prototype.connect = function connect() { return refuse('net.Socket.connect'); };
  } else {
    net.Socket.prototype.connect = function connect(...args) {
      const destination = connectTarget(args);
      if (!LOOPBACK_HOSTS.includes(destination.host) || !allowLoopbackPorts.includes(destination.port)) {
        // Refused the way a failed connection is, so a caller's error handling sees it rather than a synchronous throw.
        const error = refused('net.Socket.connect', destination);
        process.nextTick(() => this.destroy(error));
        return this;
      }
      calls.push({ call: 'net.Socket.connect', admitted: true, host: destination.host, port: destination.port });
      return Reflect.apply(original.connect, this, args);
    };
  }
  dgram.createSocket = function createSocket() { return refuse('dgram.createSocket'); };
  datagram.send = function send() { return refuse('dgram.Socket.send'); };
  datagram.connect = function connect() { return refuse('dgram.Socket.connect'); };
  const restoreLookups = trapDns ? trapLookups(refused, (name, destination) => calls.push({ call: name, admitted: true, ...destination })) : () => {};
  syncBuiltinESMExports();
  const restore = () => {
    globalThis.fetch = original.fetch;
    net.Socket.prototype.connect = original.connect;
    dgram.createSocket = original.createSocket;
    datagram.send = original.send;
    datagram.connect = original.datagramConnect;
    restoreLookups();
    syncBuiltinESMExports();
  };
  return { calls, restore };
}
