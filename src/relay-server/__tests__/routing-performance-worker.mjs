import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
const [modulePath, mode, sizeText, pattern] = process.argv.slice(2);
const size = Number(sizeText);
const { RelayBroker } = await import(pathToFileURL(modulePath).href);
const broker = new RelayBroker({ reapIntervalMs: 0, maxPendingRequests: 50000, maxTotalPendingRequests: 100000, maxPendingRequestBytes: 64 * 1024 * 1024, maxTotalPendingRequestBytes: 128 * 1024 * 1024, maxQueuedBytesPerSession: 64 * 1024 * 1024, maxQueuedBytes: 128 * 1024 * 1024 });
const token = "example_relay_token_123456789";
const turn = () => new Promise(resolve => setImmediate(resolve));
const calls = [];
let responses = 0;
let cancellations = 0;
const accept = (direction, raw) => {
  const result = broker.accept("example-session", token, direction, raw, { client: "first" });
  if (!result.ok) throw new Error(result.reason);
};
try {
  broker.register("example-session", token);
  const page = broker.subscribe("example-session", token, "inbound");
  const client = broker.subscribe("example-session", token, "outbound", { client: "first" });
  if (!page.ok || !client.ok) throw new Error("Cannot attach readers");
  void (async () => { for await (const raw of page.frames) for (const frame of [JSON.parse(raw)].flat()) {
    if (frame.method === "tools/call") calls.push(frame);
    if (frame.method === "notifications/cancelled") cancellations++;
  } })();
  void (async () => { for await (const raw of client.frames) responses += [JSON.parse(raw)].flat().length; })();
  const long = pattern === "exponent" ? `1e${"9".repeat(size)}` : `1${"0".repeat(size)}1`;
  const longMode = pattern !== "batch";
  const request = longMode
    ? `{"jsonrpc":"2.0","id":${mode === "progress" ? "1" : long},"method":"tools/call","params":{"_meta":{"progressToken":${mode === "progress" ? long : "1"}}}}`
    : `[${Array.from({ length: size }, (_, i) => JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { _meta: { progressToken: i } } })).join(",")}]`;
  let began = performance.now(); accept("inbound", request); const requestMs = performance.now() - began;
  await turn();
  if (calls.length !== (longMode ? 1 : size)) throw new Error("Missing forwarded requests");
  let payload;
  if (mode === "responses") payload = JSON.stringify(calls.map(call => ({ jsonrpc: "2.0", id: call.id, result: "ok" })));
  else if (mode === "cancel") payload = longMode
    ? `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":${long}}}`
    : JSON.stringify(calls.map((_, id) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })));
  else if (mode === "progress") payload = JSON.stringify(calls.map(call => ({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: call.params._meta.progressToken, progress: 1 } })));
  began = performance.now();
  if (payload) accept(mode === "cancel" ? "inbound" : "outbound", payload);
  const operationMs = mode === "requests" ? requestMs : performance.now() - began;
  await turn();
  if ((mode === "responses" || mode === "progress") && responses !== calls.length) throw new Error("Missing responses");
  if (mode === "cancel" && cancellations !== calls.length) throw new Error("Missing cancellations");
  console.log(JSON.stringify({ mode, pattern, size, requestMs, operationMs, count: calls.length, cancellations, responses, peakBytes: process.resourceUsage().maxRSS * 1024 }));
} finally { broker.dispose(); }
