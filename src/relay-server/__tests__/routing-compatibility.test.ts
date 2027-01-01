import { afterEach, describe, expect, it } from "vitest";
import { RelayBroker, type RelayBrokerOptions } from "../core";

const TOKEN = "example_relay_token_123456789";
const brokers: RelayBroker[] = [];
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
type Frame = { id?: string | number; method?: string; result?: unknown };
function setup(options: RelayBrokerOptions = {}) {
  const broker = new RelayBroker({ reapIntervalMs: 0, ...options }); brokers.push(broker); broker.register("example-session", TOKEN);
  const reader = (direction: "inbound" | "outbound", client?: string, session = "example-session") => {
    const sub = broker.subscribe(session, TOKEN, direction, { client }); if (!sub.ok) throw new Error(sub.reason);
    const frames: Frame[] = []; void (async () => { for await (const raw of sub.frames) frames.push(JSON.parse(raw) as Frame); })();
    return { frames, close: sub.unsubscribe };
  };
  const send = (id: number, client?: string, session = "example-session") => broker.accept(session, TOKEN, "inbound", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" }), { client });
  const reply = (id: unknown, result: unknown) => broker.accept("example-session", TOKEN, "outbound", JSON.stringify({ jsonrpc: "2.0", id, result }));
  return { broker, reader, send, reply };
}
const calls = (frames: Frame[]) => frames.filter((frame) => frame.method === "tools/call");
afterEach(() => { for (const broker of brokers.splice(0)) broker.dispose(); });

describe("published relay compatibility", () => {
  it("A: retains a pending call and its reply across a labelled stream reconnect", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); const client = reader("outbound", "first");
    send(1, "first"); await turn(); client.close(); await turn(); reply(calls(page.frames)[0]!.id, "kept");
    const again = reader("outbound", "first"); await turn(); expect(again.frames).toEqual([{ jsonrpc: "2.0", id: 1, result: "kept" }]);
  });

  it("B: accepts duplicate ids from two legacy clients in a mixed session", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); const labelled = reader("outbound", "first"); const legacy = reader("outbound"); const other = reader("outbound");
    expect(send(1).ok).toBe(true); expect(send(1).ok).toBe(true); await turn();
    const requests = calls(page.frames); expect(requests[0]!.id).not.toEqual(requests[1]!.id);
    reply(requests[0]!.id, "one"); reply(requests[1]!.id, "two"); await turn();
    const expected = [{ jsonrpc: "2.0", id: 1, result: "one" }, { jsonrpc: "2.0", id: 1, result: "two" }];
    expect(legacy.frames).toEqual(expected); expect(other.frames).toEqual(expected); expect(labelled.frames).toEqual([]);
  });

  it("C: permits a fixed label to restart its id sequence while old calls are pending", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); const first = reader("outbound", "same"); const live = reader("outbound", "same");
    expect(send(1, "same").ok).toBe(true); first.close(); expect(send(1, "same").ok).toBe(true); await turn();
    const requests = calls(page.frames); expect(requests).toHaveLength(2); expect(requests[0]!.id).not.toEqual(requests[1]!.id);
    reply(requests[1]!.id, "new"); reply(requests[0]!.id, "old"); await turn();
    expect(live.frames).toEqual([{ jsonrpc: "2.0", id: 1, result: "new" }, { jsonrpc: "2.0", id: 1, result: "old" }]);
  });

  it("D: keeps a send-only label compatible with an unlabelled receive stream", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); const client = reader("outbound");
    expect(send(1, "send-only").ok).toBe(true); await turn(); reply(calls(page.frames)[0]!.id, "answer"); await turn();
    expect(client.frames).toEqual([{ jsonrpc: "2.0", id: 1, result: "answer" }]);
  });

  it("keeps a scoped reply and progress for its owner while a legacy reader remains during reconnect", async () => {
    const { broker, reader, reply } = setup(); const page = reader("inbound"); const legacy = reader("outbound"); const client = reader("outbound", "first");
    broker.accept("example-session", TOKEN, "inbound", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: { progressToken: "p" } } }), { client: "first" }); await turn();
    const call = calls(page.frames)[0]! as Frame & { params: { _meta: { progressToken: string } } }; client.close(); await turn();
    broker.accept("example-session", TOKEN, "outbound", JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: call.params._meta.progressToken, progress: 1 } })); reply(call.id, "kept");
    const again = reader("outbound", "first"); await turn(); expect(legacy.frames).toEqual([]);
    expect(again.frames).toEqual([{ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1 } }, { jsonrpc: "2.0", id: 1, result: "kept" }]);
  });

  it("holds a labelled startup answer for its label when no reader is present", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); send(1, "send-only"); await turn(); reply(calls(page.frames)[0]!.id, "held");
    const legacy = reader("outbound"); const owner = reader("outbound", "send-only"); await turn();
    expect(legacy.frames).toEqual([]); expect(owner.frames).toEqual([{ jsonrpc: "2.0", id: 1, result: "held" }]);
  });

  it("prefers the caller's labelled stream when it opens before the pending answer", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); const legacy = reader("outbound"); send(1, "first"); await turn();
    const later = reader("outbound", "first"); reply(calls(page.frames)[0]!.id, "labelled"); await turn();
    expect(legacy.frames).toEqual([]); expect(later.frames).toEqual([{ jsonrpc: "2.0", id: 1, result: "labelled" }]);
  });

  it("keeps duplicate labelled startup calls compatible with legacy readers when only another label joins", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); const legacy = reader("outbound"); send(1, "first"); send(1, "second"); await turn();
    const later = reader("outbound", "observer"); for (const [index, call] of calls(page.frames).entries()) reply(call.id, index); await turn();
    expect(legacy.frames).toEqual([{ jsonrpc: "2.0", id: 1, result: 0 }, { jsonrpc: "2.0", id: 1, result: 1 }]); expect(later.frames).toEqual([]);
  });

  it("keeps the original caller's cancellation lookup separate from its legacy reply destination", async () => {
    const { broker, reader, send } = setup(); const page = reader("inbound"); reader("outbound"); send(1, "first"); await turn(); reader("outbound", "observer");
    broker.accept("example-session", TOKEN, "inbound", JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }), { client: "first" }); await turn();
    expect(page.frames.find((frame) => frame.method === "notifications/cancelled")).toEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: calls(page.frames)[0]!.id } });
  });

  it("E: never refuses an all-legacy host's repeated request id", async () => {
    const { broker, reader } = setup(); const legacy = reader("outbound");
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    for (let i = 0; i < 2; i++) expect(broker.accept("example-session", TOKEN, "outbound", raw)).toEqual({ ok: true });
    await turn(); expect(legacy.frames).toEqual([JSON.parse(raw), JSON.parse(raw)]);
  });

  it("F: never limits an unlabelled legacy session's unanswered calls", () => {
    const { reader, send } = setup(); reader("inbound"); reader("outbound");
    for (let i = 0; i < 1005; i++) expect(send(i)).toEqual({ ok: true });
  });

  it("G: one legacy session cannot take another session's pending capacity", () => {
    const { broker, reader, send } = setup(); reader("inbound");
    for (let i = 0; i < 1000; i++) expect(send(i).ok).toBe(true);
    broker.register("second-session", TOKEN); expect(send(1, undefined, "second-session")).toEqual({ ok: true });
  });

  it("reserves scoped capacity for another session and separates host accounting", () => {
    const { broker, reader, send } = setup({ maxPendingRequests: 2, maxTotalPendingRequests: 4 });
    reader("inbound"); reader("outbound", "first");
    for (let i = 0; i < 1005; i++) expect(broker.accept("example-session", TOKEN, "outbound", JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" })).ok).toBe(true);
    expect(send(1, "first").ok).toBe(true); expect(send(2, "first").ok).toBe(true);
    expect(send(3, "first")).toMatchObject({ ok: false, reason: "pending_request_limit" });
    broker.register("second-session", TOKEN); reader("inbound", undefined, "second-session"); reader("outbound", "second", "second-session");
    expect(send(1, "second", "second-session").ok).toBe(true); expect(send(2, "second", "second-session").ok).toBe(true);
  });

  it("cancels only the owner's newest duplicate call", async () => {
    const { broker, reader, send } = setup(); const page = reader("inbound"); reader("outbound", "first");
    send(1, "first"); send(1, "first"); await turn(); const requests = calls(page.frames);
    broker.accept("example-session", TOKEN, "inbound", JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }), { client: "first" });
    await turn(); const cancelled = page.frames.find((frame) => frame.method === "notifications/cancelled");
    expect(cancelled).toEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: requests[1]!.id } });
  });

  it("caps a session at half the broker count even when its own bound is higher", () => {
    const { broker, reader, send } = setup({ maxPendingRequests: 100, maxTotalPendingRequests: 4 });
    reader("inbound"); reader("outbound", "first"); expect(send(1, "first").ok).toBe(true); expect(send(2, "first").ok).toBe(true);
    expect(send(3, "first")).toMatchObject({ ok: false, reason: "pending_request_limit" });
    broker.register("second-session", TOKEN); reader("inbound", undefined, "second-session"); reader("outbound", "second", "second-session");
    expect(send(1, "second", "second-session").ok).toBe(true); expect(send(2, "second", "second-session").ok).toBe(true);
  });

  it("reserves broker metadata bytes for another scoped session", () => {
    const { broker, reader, send } = setup({ maxPendingRequestBytes: 32768, maxTotalPendingRequestBytes: 3000 });
    reader("inbound"); reader("outbound", "first"); expect(send(1, "first").ok).toBe(true);
    expect(send(2, "first")).toMatchObject({ ok: false, reason: "pending_request_limit" });
    broker.register("second-session", TOKEN); reader("inbound", undefined, "second-session"); reader("outbound", "second", "second-session");
    expect(send(1, "second", "second-session").ok).toBe(true);
  });

  it("restores both owners after a response batch is refused by the queue budget", async () => {
    const { broker, reader, send } = setup({ maxQueuedBytes: 1500 }); const page = reader("inbound");
    const first = broker.subscribe("example-session", TOKEN, "outbound", { client: "first" });
    const second = broker.subscribe("example-session", TOKEN, "outbound", { client: "second" });
    if (!first.ok || !second.ok) throw new Error("cannot attach clients");
    send(1, "first"); send(1, "second"); await turn(); const requests = calls(page.frames);
    const batch = JSON.stringify(requests.map((request) => ({ jsonrpc: "2.0", id: request.id, result: "x".repeat(700) })));
    expect(broker.accept("example-session", TOKEN, "outbound", batch)).toEqual({ ok: false, reason: "relay_busy" });
    expect(broker.queuedBytes).toBe(0);
    for (const request of requests) expect(broker.accept("example-session", TOKEN, "outbound", JSON.stringify({ jsonrpc: "2.0", id: request.id, result: "kept" })).ok).toBe(true);
    for (const sub of [first, second]) {
      const next = await sub.frames[Symbol.asyncIterator]().next();
      expect(next.done).toBe(false); expect(JSON.parse(next.value!)).toEqual({ jsonrpc: "2.0", id: 1, result: "kept" });
    }
  });
});
