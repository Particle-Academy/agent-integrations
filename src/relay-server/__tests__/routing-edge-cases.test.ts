import { afterEach, describe, expect, it } from "vitest";
import { RelayBroker } from "../core";
import { RequestRouting } from "../request-routing";

const TOKEN = "example_relay_token_123456789";
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const call = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { _meta: { progressToken: id } } });
const cancel = (id: number) => JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
const clients = new Set(["label:first"]);
function accepted<T>(plan: { ok: true; value: T; commit(): void; rollback(): void } | { ok: false }) {
  if (!plan.ok) throw new Error("unexpected refusal"); return plan;
}
function request(routing: RequestRouting, id: number, session = "session") {
  const plan = accepted(routing.inbound(session, call(id), "first", true)); plan.commit(); return JSON.parse(plan.value!) as { id: string; params: { _meta: { progressToken: string } } };
}
const brokers: RelayBroker[] = [];
afterEach(() => { for (const broker of brokers.splice(0)) broker.dispose(); });

describe("J: cancellation capacity", () => {
  it("keeps late replies and progress private until the cancelled entry needs eviction", () => {
    const routing = new RequestRouting({ maxPendingRequests: 1 }); const first = request(routing, 1);
    const cancelled = accepted(routing.inbound("session", cancel(1), "first", true)); cancelled.commit();
    const progress = accepted(routing.outbound("session", JSON.stringify({ method: "notifications/progress", params: { progressToken: first.params._meta.progressToken, progress: 1 } }), new Set(["label:first", "label:second"]), false));
    expect(progress.value).toEqual([{ to: "label:first", payload: JSON.stringify({ method: "notifications/progress", params: { progressToken: 1, progress: 1 } }) }]); progress.commit();
    const reply = accepted(routing.outbound("session", JSON.stringify({ id: first.id, result: "late" }), clients, false));
    expect(reply.value).toEqual([{ to: "label:first", payload: JSON.stringify({ id: 1, result: "late" }) }]); reply.commit();
  });

  it("reuses cancelled client slots rather than exhausting a labelled session", () => {
    const routing = new RequestRouting({ maxPendingRequests: 2 });
    for (let id = 0; id < 1005; id++) { request(routing, id); const plan = accepted(routing.inbound("session", cancel(id), "first", true)); plan.commit(); }
    expect(routing.inbound("session", call(1006), "first", true).ok).toBe(true);
  });

  it("undoes a cancellation mark when its forwarding transaction rolls back", () => {
    const routing = new RequestRouting({ maxPendingRequests: 1 }); request(routing, 1);
    const plan = accepted(routing.inbound("session", cancel(1), "first", true)); plan.rollback();
    expect(routing.inbound("session", call(2), "first", true)).toEqual({ ok: false, reason: "pending_request_limit" });
    accepted(routing.inbound("session", cancel(1), "first", true)).commit(); expect(routing.inbound("session", call(2), "first", true).ok).toBe(true);
  });

  it("evicts the oldest cancellation first and preserves uncancelled calls", () => {
    const routing = new RequestRouting({ maxPendingRequests: 3 }); const first = request(routing, 1); const second = request(routing, 2); const third = request(routing, 3);
    accepted(routing.inbound("session", cancel(1), "first", true)).commit(); accepted(routing.inbound("session", cancel(2), "first", true)).commit(); request(routing, 4);
    for (const [item, expected] of [[first, 0], [second, 1], [third, 1]] as const) {
      const reply = accepted(routing.outbound("session", JSON.stringify({ id: item.id, result: "late" }), clients, false)); expect(reply.value).toHaveLength(expected); reply.commit();
    }
  });

  it("uses cancelled entries across sessions when the broker total fills", () => {
    const routing = new RequestRouting({ maxPendingRequests: 2, maxTotalPendingRequests: 4 });
    request(routing, 1, "first-session"); request(routing, 2, "first-session"); request(routing, 3, "second-session"); request(routing, 4, "second-session");
    accepted(routing.inbound("first-session", cancel(1), "first", true)).commit();
    expect(routing.inbound("third-session", call(5), "first", true).ok).toBe(true);
  });

  it("evicts a cancellation before live best-effort legacy metadata", () => {
    const routing = new RequestRouting({ maxPendingRequests: 2 }); accepted(routing.inbound("session", call(9), undefined, false)).commit();
    const cancelled = request(routing, 1); accepted(routing.inbound("session", cancel(1), "first", true)).commit(); request(routing, 2);
    const legacy = accepted(routing.outbound("session", JSON.stringify({ id: 9, result: "kept" }), clients, false)); expect(legacy.value).toHaveLength(1); legacy.commit();
    const late = accepted(routing.outbound("session", JSON.stringify({ id: cancelled.id, result: "late" }), clients, false)); expect(late.value).toEqual([]); late.commit();
  });

  it("releases cancellation indexes when the session ends", () => {
    const routing = new RequestRouting({}); request(routing, 1); accepted(routing.inbound("session", cancel(1), "first", true)).commit(); routing.clear("session");
    expect(routing.bytes).toBe(0); expect((routing as unknown as { cancelled: { client: { size: number }; host: { size: number } } }).cancelled.client.size).toBe(0);
  });

  it("reuses cancelled metadata bytes at the session and broker bounds", () => {
    const routing = new RequestRouting({ maxPendingRequestBytes: 1500, maxTotalPendingRequestBytes: 2300 });
    request(routing, 1, "first-session"); request(routing, 2, "second-session");
    accepted(routing.inbound("first-session", cancel(1), "first", true)).commit();
    expect(routing.inbound("third-session", call(3), "first", true).ok).toBe(true);
    accepted(routing.inbound("second-session", cancel(2), "first", true)).commit();
    expect(routing.inbound("second-session", call(4), "first", true).ok).toBe(true);
  });

  it.each(["inbound", "outbound"] as const)("reuses a strict host slot after a %s cancellation", (direction) => {
    const routing = new RequestRouting({ maxPendingRequests: 1 });
    accepted(routing.outbound("session", call(10), clients, true)).commit();
    const plan = direction === "inbound" ? accepted(routing.inbound("session", cancel(10), "first", true, true)) : accepted(routing.outbound("session", cancel(10), clients, true)); plan.commit();
    expect(routing.outbound("session", call(11), clients, true).ok).toBe(true);
  });
});

describe("K: unlabelled legacy id compatibility", () => {
  const odd = [true, { a: 1 }, [1]];
  const frames = [
    (id: unknown) => ({ jsonrpc: "2.0", id, method: "tools/call" }),
    (id: unknown) => ({ jsonrpc: "2.0", id, result: "legacy" }),
    (id: unknown) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }),
    (id: unknown) => ({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: id, progress: 1 } }),
  ];
  it.each(["inbound", "outbound"] as const)("forwards odd ids unchanged and unrecorded in the %s direction", async (direction) => {
    const broker = new RelayBroker({ reapIntervalMs: 0 }); brokers.push(broker); broker.register("example-session", TOKEN);
    const sub = broker.subscribe("example-session", TOKEN, direction); if (!sub.ok) throw new Error(sub.reason);
    const received: string[] = []; void (async () => { for await (const raw of sub.frames) received.push(raw); })();
    for (const id of odd) for (const frame of frames) {
      const raw = JSON.stringify(frame(id)); expect(broker.accept("example-session", TOKEN, direction, raw)).toEqual({ ok: true }); await turn(); expect(received.at(-1)).toBe(raw);
    }
    expect((broker as unknown as { routing: { bytes: number } }).routing.bytes).toBe(0);
  });

  it.each([false, true])("still refuses odd ids when a label is sent (strict=%s)", (strict) => {
    const routing = new RequestRouting({});
    for (const id of odd) for (const frame of frames) expect(routing.inbound("session", JSON.stringify(frame(id)), "first", false, strict)).toEqual({ ok: false, reason: "invalid_frame" });
  });

  it("refuses odd host ids in strict mode without changing pending state", () => {
    const routing = new RequestRouting({});
    for (const id of odd) for (const frame of frames) expect(routing.outbound("session", JSON.stringify(frame(id)), clients, true)).toEqual({ ok: false, reason: "invalid_frame" });
    expect(routing.bytes).toBe(0);
  });

  it("keeps refusing an unlabelled odd id in a mixed session", () => {
    const routing = new RequestRouting({}); expect(routing.inbound("session", JSON.stringify({ jsonrpc: "2.0", id: true, method: "tools/call" }), undefined, true)).toEqual({ ok: false, reason: "invalid_frame" }); expect(routing.bytes).toBe(0);
  });
});

describe("L: cancellation after disconnect", () => {
  it("restores the recorded wire id even when only a legacy reader remains", async () => {
    const broker = new RelayBroker({ reapIntervalMs: 0 }); brokers.push(broker); broker.register("example-session", TOKEN);
    const page = broker.subscribe("example-session", TOKEN, "inbound"); const labelled = broker.subscribe("example-session", TOKEN, "outbound", { client: "first" }); const legacy = broker.subscribe("example-session", TOKEN, "outbound");
    if (!page.ok || !labelled.ok || !legacy.ok) throw new Error("cannot attach readers");
    const received: Record<string, unknown>[] = []; void (async () => { for await (const raw of page.frames) received.push(JSON.parse(raw) as Record<string, unknown>); })();
    broker.accept("example-session", TOKEN, "inbound", call(1), { client: "first" }); await turn(); const wire = received.find((frame) => frame.method === "tools/call")!.id;
    labelled.unsubscribe(); broker.accept("example-session", TOKEN, "inbound", cancel(1), { client: "first" }); await turn();
    expect(received.find((frame) => frame.method === "notifications/cancelled")?.params).toEqual({ requestId: wire }); expect(wire).not.toBe(1);
  });
});
