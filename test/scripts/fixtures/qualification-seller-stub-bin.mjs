import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";

const args = process.argv.slice(2), directory = args[2];
if (args.length !== 3 || args[0] !== "start" || args[1] !== "--data-dir" || !isAbsolute(directory)) process.exit(2);
const scenario = readFileSync(join(directory, "scenario"), "utf8");
if (scenario === "exit-early") {
  writeFileSync(join(directory, "early"), String(process.pid));
  process.exit(1);
}
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
const server = createServer((request, response) => {
  if (request.method !== "GET" || request.url !== "/ready") return response.writeHead(404).end();
  if (scenario === "bad-body") return response.end(JSON.stringify({ ready: true, causes: [] }).padEnd(70000));
  if (scenario === "bad-status") response.statusCode = 503;
  if (scenario === "extra") return response.end('{"ready":true,"causes":[],"other":0}');
  if (scenario === "duplicate") return response.end('{"ready":false,"ready":true,"causes":[]}');
  const ready = scenario !== "not-ready";
  response.end(JSON.stringify({ ready, causes: ready ? [] : ["starting"] }));
});
process.once("SIGTERM", () => { server.close(); server.closeAllConnections(); });
server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(directory, "pending"), JSON.stringify({ args, cwd: process.cwd(), options: process.env.NODE_OPTIONS,
    pid: process.pid, child: child.pid, port: server.address().port }));
  renameSync(join(directory, "pending"), join(directory, "listener"));
});
