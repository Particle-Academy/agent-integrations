import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = resolve(tmpdir());
const npm = process.env.npm_execpath;
assert(npm, "Run this check through npm so its own CLI path is available");
const folder = await mkdtemp(join(tempRoot, "relay-packed-"));
assert.equal(dirname(folder), tempRoot);
const runNpm = (args, cwd) => execFileSync(process.execPath, [npm, ...args], {
  cwd, encoding: "utf8", stdio: "pipe", timeout: 90_000,
  env: { ...process.env, npm_config_ignore_scripts: "true" },
});
let server;
let transport;
let timer;
try {
  const packed = JSON.parse(runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", folder], root));
  const entries = Array.isArray(packed) ? packed : Object.values(packed);
  assert.equal(entries.length, 1);
  const filename = entries[0].filename;
  assert.equal(basename(filename), filename);
  const artifact = join(folder, filename);
  await writeFile(join(folder, "package.json"), JSON.stringify({ private: true, type: "module",
    dependencies: { "@particle-academy/agent-integrations": "file:" + artifact },
  }));
  runNpm(["install", "--ignore-scripts", "--no-audit", "--no-fund"], folder);
  const app = createRequire(join(folder, "package.json"));
  const fromAgent = createRequire(app.resolve("@particle-academy/agent-integrations"));
  const relayEntry = fromAgent.resolve("@particle-academy/fancy-cf-relay");
  const relay = await import(pathToFileURL(relayEntry).href);
  assert.equal(relay.supportsHeaderTokens, true, "the clean consumer must receive the header-capable dependency");
  const cleanupProbe = relay.createRelayChannel({ baseUrl: "https://example.test/relay", session: "probe", token: "invented-probe", onFrame() {} });
  assert.equal(typeof cleanupProbe.unregister, "function", "the clean consumer must receive the shared teardown API");
  cleanupProbe.stop();
  const { SseRelayTransport } = await import(pathToFileURL(app.resolve("@particle-academy/agent-integrations/sharing")).href);
  const token = "made-up-packed-consumer-token";
  const requests = [];
  let posted;
  const receivedPost = new Promise((done) => { posted = done; });
  server = createServer(async (request, response) => {
    requests.push({ address: request.url, authorization: request.headers.authorization });
    assert(!request.url.includes("token="));
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    if (request.url.endsWith("/unregister")) {
      assert.equal(request.headers["x-csrf-token"], "invented-csrf");
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      assert.equal(JSON.parse(body).method, "notifications/packed-consumer");
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      posted();
    } else {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": ready\n\n");
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  globalThis.window = {};
  const errors = [];
  let opened;
  const open = new Promise((done, reject) => {
    opened = done;
    timer = setTimeout(() => reject(new Error("packed consumer did not open its relay")), 10_000);
  });
  transport = new SseRelayTransport({ baseUrl: `http://127.0.0.1:${server.address().port}/relay`,
    sessionId: "packed-session", token, onReceiveError: (error) => errors.push(error), onError: (error) => errors.push(error),
  });
  transport.onStateChange((state) => { if (state === "open") opened(); });
  transport.start();
  await open;
  clearTimeout(timer);
  transport.send({ jsonrpc: "2.0", method: "notifications/packed-consumer" });
  await Promise.race([receivedPost, new Promise((_done, reject) => {
    timer = setTimeout(() => reject(new Error("packed consumer did not post its frame")), 10_000);
  })]);
  assert.equal(errors.length, 0);
  assert(requests.some((request) => request.address.endsWith("/outbox")));
  transport.close();
  await transport.unregister({ "x-csrf-token": "invented-csrf", authorization: "Bearer ignored" });
  await transport.unregister();
  assert.equal(requests.filter((request) => request.address.endsWith("/unregister")).length, 1);
  console.log(JSON.stringify({ onlyDependency: "@particle-academy/agent-integrations", headerCapableRelay: true, received: true, posted: true, unregistered: true }));
} finally {
  clearTimeout(timer);
  transport?.close();
  if (server) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
  assert.equal(dirname(folder), tempRoot);
  await rm(folder, { recursive: true, force: true });
}
