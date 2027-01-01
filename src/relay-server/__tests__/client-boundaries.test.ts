import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayBroker, type RelayBrokerOptions } from "../core";

const TOKEN = "example_relay_token_123456789";
const brokers: RelayBroker[] = [];
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
type Frame = { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown };

function setup(options: RelayBrokerOptions = {}) {
  const broker = new RelayBroker({ reapIntervalMs: 0, ...options });
  brokers.push(broker);
  expect(broker.register("example-session", TOKEN)).toEqual({ ok: true });
  const send = (frame: unknown, client?: string) => broker.accept("example-session", TOKEN, "inbound", typeof frame === "string" ? frame : JSON.stringify(frame), { client });
  const reply = (frame: unknown) => broker.accept("example-session", TOKEN, "outbound", typeof frame === "string" ? frame : JSON.stringify(frame));
  const reader = (client?: string, direction: "inbound" | "outbound" = "outbound") => {
    const subscription = broker.subscribe("example-session", TOKEN, direction, { client });
    if (!subscription.ok) throw new Error(subscription.reason);
    const raw: string[] = [];
    void (async () => { for await (const frame of subscription.frames) raw.push(frame); })();
    return { raw, frames: () => raw.map((frame) => JSON.parse(frame) as Frame), close: subscription.unsubscribe };
  };
  return { broker, send, reply, reader };
}

afterEach(() => { for (const broker of brokers.splice(0)) broker.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); });
const request = (id: string | number, extra: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", ...extra });
const answer = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const calls = (frames: Frame[]) => frames.filter((frame) => frame.method === "tools/call");

describe("relay client boundaries", () => {
  it("keeps the exact wire and broadcast for an all-legacy session", async () => {
    const { reader, send, reply } = setup();
    const page = reader(undefined, "inbound"); const first = reader(); const second = reader();
    const raw = '{ "jsonrpc": "2.0", "id": 1, "method": "tools/call" }';
    expect(send(raw)).toEqual({ ok: true }); await turn();
    expect(page.raw).toContain(raw);
    const result = '{ "jsonrpc": "2.0", "id": 1, "result": "ok" }';
    expect(reply(result)).toEqual({ ok: true }); await turn();
    expect(first.raw).toEqual([result]); expect(second.raw).toEqual([result]);
  });

  it("routes an unlabelled request back only to legacy readers in a mixed session", async () => {
    const { reader, send, reply } = setup();
    const page = reader(undefined, "inbound"); const labelled = reader("first"); const legacy = reader();
    expect(send(request(1))).toEqual({ ok: true }); await turn();
    expect(reply(answer(calls(page.frames())[0]!.id, "legacy answer"))).toEqual({ ok: true }); await turn();
    expect(legacy.frames()).toEqual([answer(1, "legacy answer")]); expect(labelled.frames()).toEqual([]);
  });

  it("separates simultaneous identical ids and restores the original ids", async () => {
    const { reader, send, reply } = setup();
    const page = reader(undefined, "inbound"); const first = reader("first"); const second = reader("second");
    send(request(1), "first"); send(request(1), "second"); await turn();
    const frames = calls(page.frames());
    expect(frames).toHaveLength(2); expect(frames[0]!.id).not.toEqual(frames[1]!.id);
    reply(answer(frames[1]!.id, "second")); reply(answer(frames[0]!.id, "first")); await turn();
    expect(first.frames()).toEqual([answer(1, "first")]); expect(second.frames()).toEqual([answer(1, "second")]);
  });

  it("keeps numeric, string, empty and large ids distinct without rounding their bytes", async () => {
    const { reader, send, reply } = setup();
    const page = reader(undefined, "inbound"); const client = reader("first");
    const ids = ["1", '"1"', "0", '""', "9007199254740992", "9007199254740993"];
    for (const id of ids) expect(send(`{"jsonrpc":"2.0","id":${id},"method":"tools/call"}`, "first")).toEqual({ ok: true });
    await turn(); const frames = calls(page.frames());
    expect(new Set(frames.map((frame) => frame.id)).size).toBe(ids.length);
    for (const frame of frames) reply(answer(frame.id, "ok"));
    await turn();
    expect(client.raw).toEqual(ids.map((id) => `{"jsonrpc":"2.0","id":${id},"result":"ok"}`));
  });

  it("splits response batches by owner, retains batch shape and drops unknown ids", async () => {
    const { reader, send, reply } = setup();
    const page = reader(undefined, "inbound"); const first = reader("first"); const second = reader("second"); const legacy = reader();
    send([request(1)], "first"); send([request(1)], "second"); await turn();
    const batches = page.raw.map((raw) => JSON.parse(raw)).filter(Array.isArray);
    reply([answer(batches[1][0].id, "second"), answer("unknown", "none"), answer(batches[0][0].id, "first")]); await turn();
    expect(first.frames()).toEqual([[answer(1, "first")]]); expect(second.frames()).toEqual([[answer(1, "second")]]); expect(legacy.frames()).toEqual([]);
  });

  it("rewrites cancellation only for the caller's own pending request", async () => {
    const { reader, send } = setup();
    const page = reader(undefined, "inbound"); reader("first"); reader("second");
    send(request(1), "first"); send(request(1), "second"); await turn();
    const frames = calls(page.frames());
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, "second");
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: frames[0]!.id } }, "second"); await turn();
    const cancellations = page.frames().filter((frame) => frame.method === "notifications/cancelled");
    expect(cancellations).toEqual([{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: frames[1]!.id } }]);
  });

  it("keeps every response when a host batches replies to separate calls from one client", async () => {
    const { reader, send, reply } = setup(); const page = reader(undefined, "inbound"); const client = reader("first");
    send(request(1), "first"); send(request(2), "first"); await turn(); const frames = calls(page.frames());
    reply(frames.map((frame) => answer(frame.id, "ok"))); await turn();
    expect(client.frames()).toEqual([[answer(1, "ok"), answer(2, "ok")]]);
  });

  it("routes progress only to its caller and restores its progress token", async () => {
    const { reader, send, reply } = setup();
    const page = reader(undefined, "inbound"); const first = reader("first"); const second = reader("second"); const legacy = reader();
    send(request(1, { params: { _meta: { progressToken: "progress" } } }), "first");
    send(request(1, { params: { _meta: { progressToken: "progress" } } }), "second"); await turn();
    const frames = calls(page.frames());
    const token = (frame: Frame) => (frame.params!._meta as Record<string, unknown>).progressToken;
    expect(token(frames[0]!)).not.toEqual(token(frames[1]!));
    reply({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token(frames[0]!), progress: 3 } });
    reply({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "unknown", progress: 4 } }); await turn();
    expect(first.frames()).toEqual([{ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "progress", progress: 3 } }]);
    expect(second.frames()).toEqual([]); expect(legacy.frames()).toEqual([]);
  });

  it("keeps ordinary host notifications broadcast", async () => {
    const { reader, reply } = setup(); const first = reader("first"); const second = reader("second"); const legacy = reader();
    const frame = { jsonrpc: "2.0", method: "notifications/tools/list_changed" }; reply(frame); await turn();
    expect(first.frames()).toEqual([frame]); expect(second.frames()).toEqual([frame]); expect(legacy.frames()).toEqual([frame]);
  });

  it("treats identical labels as the same client, not as authenticated people", async () => {
    const { reader, send, reply } = setup(); const page = reader(undefined, "inbound"); const first = reader("same"); const second = reader("same");
    send(request(1), "same"); await turn(); reply(answer(calls(page.frames())[0]!.id, "shared")); await turn();
    expect(first.frames()).toEqual([answer(1, "shared")]); expect(second.frames()).toEqual([answer(1, "shared")]);
  });

  it("strict mode refuses unlabelled remote subscriptions and sends, but permits the host", () => {
    const { broker, send } = setup({ requireClientLabel: true });
    expect(broker.subscribe("example-session", TOKEN, "outbound")).toMatchObject({ ok: false, reason: "client_label_required" });
    expect(send(request(1))).toMatchObject({ ok: false, reason: "client_label_required" });
    expect(broker.subscribe("example-session", TOKEN, "inbound").ok).toBe(true);
    expect(broker.subscribe("example-session", TOKEN, "outbound", { client: "first" }).ok).toBe(true);
    expect(send(request(1), "first")).toEqual({ ok: true });
  });

  it("strict mode refuses ambiguous host requests and accepts exactly one labelled client", async () => {
    const { reader, reply } = setup({ requireClientLabel: true });
    const frame = { jsonrpc: "2.0", id: "host", method: "sampling/createMessage" };
    expect(reply(frame)).toMatchObject({ ok: false, reason: "ambiguous_client" });
    const first = reader("first"); expect(reply(frame)).toEqual({ ok: true }); await turn();
    expect(first.frames()).toEqual([frame]); const second = reader("second");
    expect(reply({ ...frame, id: "another" })).toMatchObject({ ok: false, reason: "ambiguous_client" });
    await turn(); expect(second.frames()).toEqual([]);
  });

  it("refuses a new request at the configurable pending limit without evicting the first", async () => {
    const { reader, send, reply } = setup({ maxPendingRequests: 1 });
    const page = reader(undefined, "inbound"); const first = reader("first");
    expect(send(request(1), "first")).toEqual({ ok: true });
    expect(send(request(2), "first")).toMatchObject({ ok: false, reason: "pending_request_limit" }); await turn();
    expect(calls(page.frames())).toHaveLength(1);
    reply(answer(calls(page.frames())[0]!.id, "kept")); await turn(); expect(first.frames()).toEqual([answer(1, "kept")]);
    expect(send(request(2), "first")).toEqual({ ok: true });
  });

  it("expires pending correlations and keeps live calls across a disconnect", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const { reader, send, reply } = setup({ maxPendingRequests: 1, pendingRequestTtlMs: 100 });
    const page = reader(undefined, "inbound"); const first = reader("first");
    send(request(1), "first"); await turn(); const old = calls(page.frames())[0]!.id;
    now.mockReturnValue(1101); expect(send(request(2), "first")).toEqual({ ok: true });
    reply(answer(old, "expired")); await turn(); expect(first.frames()).toEqual([]);
    const secondWire = calls(page.frames())[1]!.id;
    first.close(); await turn(); reader("second");
    expect(send(request(3), "second")).toMatchObject({ ok: false, reason: "pending_request_limit" });
    reply(answer(secondWire, "completed")); expect(send(request(3), "second")).toEqual({ ok: true });
    now.mockRestore();
  });

  it("bounds retained request bytes and lets an app raise the budget", async () => {
    const small = setup({ maxPendingRequestBytes: 300 }); const page = small.reader(undefined, "inbound"); small.reader("first");
    expect(small.send(request("long".repeat(100)), "first")).toMatchObject({ ok: false, reason: "pending_request_limit" });
    await turn(); expect(calls(page.frames())).toEqual([]);
    const larger = setup({ maxPendingRequestBytes: 4096 }); larger.reader("first");
    expect(larger.send(request("long".repeat(100)), "first")).toEqual({ ok: true });
  });

  it("clears the pending table on session end, including when the same id is registered again", async () => {
    const { broker, reader, send, reply } = setup({ maxPendingRequests: 1 }); const page = reader(undefined, "inbound"); reader("first");
    send(request(1), "first"); await turn(); const wire = calls(page.frames())[0]!.id;
    broker.unregister("example-session", TOKEN); broker.register("example-session", TOKEN);
    const second = reader("second"); expect(send(request(2), "second")).toEqual({ ok: true });
    reply(answer(wire, "old")); await turn(); expect(second.frames()).toEqual([]);
  });

  it("refuses empty and whitespace labels in strict mode on every remote path", () => {
    const { broker, send } = setup({ requireClientLabel: true });
    for (const client of ["", "  "]) {
      expect(send(request(1), client)).toMatchObject({ ok: false, reason: "client_label_required" });
      expect(broker.subscribe("example-session", TOKEN, "outbound", { client })).toMatchObject({ ok: false, reason: "client_label_required" });
      expect(broker.poll("example-session", TOKEN, "outbound", { client })).toMatchObject({ ok: false, reason: "client_label_required" });
    }
  });

  it("does not allow a poller to read another label's queue with its subscriber id", async () => {
    const { broker, reader, send, reply } = setup(); const page = reader(undefined, "inbound");
    const first = broker.poll("example-session", TOKEN, "outbound", { client: "first" }); if (!first.ok) throw new Error(first.reason);
    send(request(1), "first"); await turn(); reply(answer(calls(page.frames())[0]!.id, "private"));
    expect(broker.poll("example-session", TOKEN, "outbound", { subscriber: first.subscriberId, client: "second" }).ok).toBe(false);
    const own = broker.poll("example-session", TOKEN, "outbound", { subscriber: first.subscriberId, client: "first" });
    expect(own.ok && (await own.wait(0)).map((raw) => JSON.parse(raw))).toEqual([answer(1, "private")]);
  });

  it("removes progress and cancellation correlation when a call completes", async () => {
    const { reader, send, reply } = setup(); const page = reader(undefined, "inbound"); const client = reader("first");
    send(request(1, { params: { _meta: { progressToken: 0 } } }), "first"); await turn(); const call = calls(page.frames())[0]!;
    const progressToken = (call.params!._meta as Record<string, unknown>).progressToken;
    reply(answer(call.id, "done"));
    reply({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: 1 } });
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, "first"); await turn();
    expect(client.frames()).toEqual([answer(1, "done")]);
    expect(page.frames().filter((frame) => frame.method === "notifications/cancelled")).toEqual([]);
  });

  it("accepts a strict host request's answer only from the client that received it", async () => {
    const { reader, send, reply } = setup({ requireClientLabel: true }); const page = reader(undefined, "inbound"); reader("first");
    const host = { jsonrpc: "2.0", id: "host", method: "sampling/createMessage" }; expect(reply(host)).toEqual({ ok: true });
    reader("second"); send(answer("host", "wrong"), "second"); await turn();
    expect(page.frames().filter((frame) => "result" in frame)).toEqual([]);
    send(answer("host", "right"), "first"); await turn();
    expect(page.frames().filter((frame) => "result" in frame)).toEqual([answer("host", "right")]);
  });

  it("leaves custom host requests broadcast when strict mode is off", async () => {
    const { reader, reply } = setup({ requireClientLabel: false }); const first = reader("first"); const second = reader("second"); const legacy = reader();
    const host = { jsonrpc: "2.0", id: "host", method: "elicitation/create" }; expect(reply(host)).toEqual({ ok: true }); await turn();
    expect(first.frames()).toEqual([host]); expect(second.frames()).toEqual([host]); expect(legacy.frames()).toEqual([host]);
  });

  it("preserves unrelated JSON bytes while rewriting an id and a progress token", async () => {
    const { reader, send } = setup(); const page = reader(undefined, "inbound"); reader("first");
    const raw = '{ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "value": 9007199254740993, "text": "id:1", "_meta": { "progressToken": "p" } } }';
    send(raw, "first"); await turn(); const forwarded = page.raw.find((text) => text.includes('"method": "tools/call"'))!;
    expect(forwarded.replace(/"id": "relay:[a-f0-9]+"/, '"id": 1').replace(/"progressToken": "progress:[a-f0-9]+"/, '"progressToken": "p"')).toBe(raw);
  });

  it("does not retain a request whose forwarding was refused by the queue budget", () => {
    const { reader, send } = setup({ maxPendingRequests: 1, maxQueuedBytes: 1024 }); reader("first");
    expect(send(request(1, { params: { text: "x".repeat(2048) } }), "first")).toEqual({ ok: false, reason: "relay_busy" });
    expect(send(request(2), "first")).toEqual({ ok: true });
  });

  it("consumes a response id only once within a batch", async () => {
    const { reader, send, reply } = setup(); const page = reader(undefined, "inbound"); const client = reader("first");
    send(request(1), "first"); await turn(); const id = calls(page.frames())[0]!.id;
    reply([answer(id, "first"), answer(id, "replayed")]); await turn();
    expect(client.frames()).toEqual([answer(1, "first")]);
  });

  it("never hands a held legacy response batch to a later labelled subscriber", async () => {
    const { reader, reply } = setup(); const raw = '[ { "jsonrpc": "2.0", "id": 7, "result": "legacy" } ]';
    reply(raw); const labelled = reader("first"); const legacy = reader(); await turn();
    expect(labelled.frames()).toEqual([]); expect(legacy.raw).toEqual([raw]);
  });
});
