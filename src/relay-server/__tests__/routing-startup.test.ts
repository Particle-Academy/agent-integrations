import { afterEach, describe, expect, it } from "vitest";
import { RelayBroker, type RelayBrokerOptions } from "../core";

const TOKEN = "example_relay_token_123456789";
const SESSION = "example-session";
const brokers: RelayBroker[] = [];
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
type Frame = { id?: string | number; method?: string; params?: { _meta?: { progressToken: string | number }; progressToken?: string | number }; result?: unknown };
function setup(options: RelayBrokerOptions = {}) {
  const broker = new RelayBroker({ reapIntervalMs: 0, ...options }); brokers.push(broker); broker.register(SESSION, TOKEN);
  const reader = (direction: "inbound" | "outbound", client?: string) => {
    const sub = broker.subscribe(SESSION, TOKEN, direction, { client }); if (!sub.ok) throw new Error(sub.reason);
    const frames: Frame[] = []; void (async () => { for await (const raw of sub.frames) {
      const frame = JSON.parse(raw) as Frame; if (!frame.method?.startsWith("notifications/peer")) frames.push(frame);
    } })();
    return { frames, close: sub.unsubscribe };
  };
  const send = (id: number, client?: string, progress?: string) => broker.accept(SESSION, TOKEN, "inbound", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", ...(progress === undefined ? {} : { params: { _meta: { progressToken: progress } } }) }), { client });
  const reply = (id: unknown, result = "answer") => broker.accept(SESSION, TOKEN, "outbound", JSON.stringify({ jsonrpc: "2.0", id, result }));
  const progress = (progressToken: unknown) => broker.accept(SESSION, TOKEN, "outbound", JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: 1 } }));
  return { broker, reader, send, reply, progress };
}
const calls = (frames: Frame[]) => frames.filter((frame) => frame.method === "tools/call");
const answer = (id: number, result = "answer") => ({ jsonrpc: "2.0", id, result });
const update = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1 } };
afterEach(() => { for (const broker of brokers.splice(0)) broker.dispose(); });

describe("labelled calls before their receive stream", () => {
  it.each([false, true])("P/R: replies to the stream opened after sending, legacy reader=%s", async (withLegacy) => {
    const { reader, send, reply } = setup(); const page = reader("inbound"); const legacy = withLegacy ? reader("outbound") : undefined;
    expect(send(1, "first").ok).toBe(true); await turn(); const call = calls(page.frames)[0]!;
    expect(call.id).not.toBe(1);
    const first = reader("outbound", "first"); expect(reply(call.id).ok).toBe(true); await turn();
    expect(first.frames).toEqual([answer(1)]); expect(legacy?.frames ?? []).toEqual([]);
  });

  it("Q: holds early progress and the answer for the label, including after a legacy reader joins", async () => {
    const { reader, send, reply, progress } = setup(); const page = reader("inbound");
    expect(send(1, "first", "p").ok).toBe(true); await turn(); const call = calls(page.frames)[0]!;
    expect(progress(call.params!._meta!.progressToken).ok).toBe(true); expect(reply(call.id).ok).toBe(true);
    const legacy = reader("outbound"); await turn(); expect(legacy.frames).toEqual([]);
    const first = reader("outbound", "first"); await turn(); expect(first.frames).toEqual([update, answer(1)]);
  });

  it.each([false, true])("T: translates progress and cancellation before and after opening the stream, legacy reader=%s", async (withLegacy) => {
    const { broker, reader, send, reply, progress } = setup(); const page = reader("inbound"); const legacy = withLegacy ? reader("outbound") : undefined;
    expect(send(1, "first", "p").ok).toBe(true); await turn(); const call = calls(page.frames)[0]!;
    expect(call.params!._meta!.progressToken).not.toBe("p");
    expect(broker.accept(SESSION, TOKEN, "inbound", JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }), { client: "first" }).ok).toBe(true); await turn();
    expect(page.frames.find((frame) => frame.method === "notifications/cancelled")).toEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: call.id } });
    const first = reader("outbound", "first"); expect(progress(call.params!._meta!.progressToken).ok).toBe(true); expect(reply(call.id).ok).toBe(true); await turn();
    expect(first.frames).toEqual([update, answer(1)]); expect(legacy?.frames ?? []).toEqual([]);
  });

  it("keeps two labels using id zero distinct before either receive stream exists", async () => {
    const { reader, send, reply } = setup(); const page = reader("inbound");
    expect(send(0, "first").ok).toBe(true); expect(send(0, "second").ok).toBe(true); await turn(); const requests = calls(page.frames);
    expect(requests).toHaveLength(2); expect(requests[0]!.id).not.toEqual(requests[1]!.id);
    const first = reader("outbound", "first"); const second = reader("outbound", "second");
    expect(reply(requests[1]!.id, "second").ok).toBe(true); expect(reply(requests[0]!.id, "first").ok).toBe(true); await turn();
    expect(first.frames).toEqual([answer(0, "first")]); expect(second.frames).toEqual([answer(0, "second")]);
  });

  it("protects labelled startup calls from capacity eviction and refuses another before forwarding", async () => {
    const { reader, send, reply } = setup({ maxPendingRequests: 2, maxTotalPendingRequests: 4 }); const page = reader("inbound");
    expect(send(1, "first").ok).toBe(true); expect(send(2, "first").ok).toBe(true);
    expect(send(3, "first")).toEqual({ ok: false, reason: "pending_request_limit" });
    for (let i = 0; i < 10; i++) expect(send(100 + i).ok).toBe(true); await turn();
    expect(calls(page.frames)).toHaveLength(12);
    const first = reader("outbound", "first"); for (const call of calls(page.frames).slice(0, 2)) expect(reply(call.id).ok).toBe(true); await turn();
    expect(first.frames).toEqual([answer(1), answer(2)]);
  });

  it("does not count another label's stream as this caller's previous receive connection", async () => {
    const { reader, send, reply, progress } = setup(); const page = reader("inbound"); const other = reader("outbound", "other");
    expect(send(1, "first", "p").ok).toBe(true); await turn(); const call = calls(page.frames)[0]!;
    const legacy = reader("outbound"); expect(progress(call.params!._meta!.progressToken).ok).toBe(true); expect(reply(call.id).ok).toBe(true); await turn();
    expect(legacy.frames).toEqual([update, answer(1)]); expect(other.frames).toEqual([]);
    const first = reader("outbound", "first"); await turn(); expect(first.frames).toEqual([]);
  });
});
