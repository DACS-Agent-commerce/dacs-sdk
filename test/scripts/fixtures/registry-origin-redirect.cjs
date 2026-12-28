// Test-only preload for npm, loaded with `--require` after the bounded transport. HTTPS requests to registry.npmjs.org go
// to the loopback origin in DACS_TEST_REGISTRY_ORIGIN_REDIRECT (exactly `http://127.0.0.1:<port>/`) over plain HTTP, with
// the method, path, headers and body unchanged, so npm writes canonical registry URLs into its lock while every byte comes
// from the loopback registry. The redirected request goes through the bounded `http.request`, keeping its deadline and
// byte limits. An HTTPS request to any other host throws, so nothing in the npm process reaches the network. Plain HTTP
// requests are left alone.
"use strict";
const http = require("node:http");
const https = require("node:https");
const { syncBuiltinESMExports } = require("node:module");

const CANONICAL_HOST = "registry.npmjs.org";
const TARGET = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/;

function loopbackPort(value) {
  const match = TARGET.exec(value ?? "");
  const port = match === null ? 0 : Number(match[1]);
  if (port < 1 || port > 65_535) throw new Error(`registry-origin-redirect: DACS_TEST_REGISTRY_ORIGIN_REDIRECT must be http://127.0.0.1:<port>/, not ${JSON.stringify(value)}`);
  return port;
}

const port = loopbackPort(process.env.DACS_TEST_REGISTRY_ORIGIN_REDIRECT);
const agent = new http.Agent({ keepAlive: true });

// The request options of an https.request or https.get call, whichever form its first arguments take.
function requestArguments(args) {
  const [first, ...rest] = args;
  if (typeof first === "string" || first instanceof URL) {
    const url = new URL(first);
    const extra = rest[0] !== null && typeof rest[0] === "object" ? rest.shift() : {};
    return [{ protocol: url.protocol, hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, ...extra }, rest];
  }
  return [{ ...first }, rest];
}

const hostOf = (options) => (options.hostname ?? options.host ?? "").replace(/:\d+$/, "");
const canonicalPort = (options) => options.port === undefined || options.port === null || options.port === "" || Number(options.port) === 443;

function redirectedRequest(...args) {
  const [options, rest] = requestArguments(args);
  const host = hostOf(options);
  if (host !== CANONICAL_HOST || !canonicalPort(options)) throw new Error(`registry-origin-redirect: refused https request to ${host}`);
  return http.request({ ...options, protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", port, agent }, ...rest);
}

https.request = redirectedRequest;
https.get = function redirectedGet(...args) {
  const pending = redirectedRequest(...args);
  pending.end();
  return pending;
};
syncBuiltinESMExports();
