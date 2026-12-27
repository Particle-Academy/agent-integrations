import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelaySendError, SseRelayTransport, type RelayState, type SseRelayOptions } from "../index";
import { MicroMcpServer } from "../../mcp/server";
import type { JsonRpcMessage } from "../../mcp/types";
import { peerPost, peerUnregister, type PeerPostOptions } from "./peer-post";

/**
 * What happens to a frame the relay does not accept.
 *
 * The transport POSTed and never looked at the answer, so a refused tool reply was
 * gone and nobody was told. `503 {"error":"relay_busy"}` is the one answer that says
 * the frame was NOT accepted; only that one is sent again.
 */

// Drive a header-capable peer's receive callbacks; the production transport
// cannot use a query-token EventSource fallback.
vi.mock("@particle-academy/fancy-cf-relay", () => ({
  supportsHeaderTokens: true,
  createRelayChannel: (options: PeerPostOptions & { onOpen(): void; onFrame(raw: string): void; onError(): void }) => {
    let stream: FakeEventSource;
    return {
      postFrame: peerPost(options),
      unregister: peerUnregister(options),
      start: async () => {
        stream = new FakeEventSource();
        stream.addEventListener("open", () => options.onOpen());
        stream.addEventListener("mcp", (event) => options.onFrame((event as { data: string }).data));
        stream.addEventListener("error", () => options.onError());
      },
      stop: () => stream?.close(),
    };
  },
}));

class FakeEventSource {
  static last: FakeEventSource;
  private listeners: Record<string, (ev: unknown) => void> = {};
  constructor() {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, listener: (ev: unknown) => void) {
    this.listeners[type] = listener;
  }
  fire(type: string, data?: unknown) {
    this.listeners[type]?.({ data: JSON.stringify(data) });
  }
  close() {}
}

type Answer = () => Promise<Response>;
const ok: Answer = async () => new Response('{"ok":true}', { status: 200 });
const busy: Answer = async () =>
  new Response('{"error":"relay_busy"}', { status: 503, headers: { "Retry-After": "1" } });

const frame = (name: string): JsonRpcMessage => ({ jsonrpc: "2.0", method: name });

async function open(answers: Answer[], options: Partial<SseRelayOptions> = {}, before: JsonRpcMessage[] = []) {
  const posted: string[] = [];
  const errors: RelaySendError[] = [];
  const states: RelayState[] = [];
  const transport = new SseRelayTransport({
    baseUrl: "/agent-relay",
    sessionId: "s1",
    token: "tok",
    fetch: ((_url: unknown, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)).method);
      return (answers.shift() ?? ok)();
    }) as typeof fetch,
    onError: (e) => errors.push(e),
    ...options,
  });
  transport.bindServer(new MicroMcpServer({ info: { name: "t", version: "1" } }));
  transport.start();
  for (const message of before) transport.send(message);
  await vi.waitFor(() => expect(FakeEventSource.last).toBeDefined());
  transport.onStateChange((s) => states.push(s));
  return { transport, posted, errors, states, es: FakeEventSource.last };
}

beforeEach(() => {
  FakeEventSource.last = undefined as never;
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SseRelayTransport sending", () => {
  it("sends a relay_busy frame again after Retry-After, and no later frame overtakes it", async () => {
    const r = await open([busy, busy]);
    r.es.fire("open");
    for (const f of ["a", "b", "c"]) r.transport.send(frame(f));
    await vi.advanceTimersByTimeAsync(999);
    expect(r.posted).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.posted).toEqual(["a", "a", "a", "b", "c"]);
    expect(r.errors).toEqual([]);
    expect(r.states).not.toContain("error");
  });

  it("reports a frame that stays refused, and recovers with the next accepted one", async () => {
    const r = await open([busy, busy], { sendRetry: { attempts: 2 } });
    r.es.fire("open");
    r.transport.send(frame("a"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toBeInstanceOf(RelaySendError);
    expect(r.errors[0]).toMatchObject({ code: "relay_busy", status: 503, attempts: 2 });
    expect(r.states.at(-1)).toBe("error");

    r.transport.send(frame("b"));
    await vi.advanceTimersByTimeAsync(0);
    expect(r.posted).toEqual(["a", "a", "b"]);
    expect(r.states.at(-1)).toBe("open");
  });

  it("does not report the channel open because a POST worked while the receive leg is down", async () => {
    const r = await open([]);
    r.es.fire("open");
    r.es.fire("error");
    r.transport.send(frame("a"));
    await vi.advanceTimersByTimeAsync(0);
    expect(r.posted).toEqual(["a"]);
    expect(r.states.at(-1)).toBe("error");
  });

  it.each<[string, Answer, object]>([
    ["another status", async () => new Response('{"error":"invalid_token"}', { status: 401 }), { code: "rejected", status: 401 }],
    ["a proxy's 503", async () => new Response("<html>", { status: 503 }), { code: "rejected", status: 503 }],
    ["a network error", () => Promise.reject(new TypeError("reset")), { code: "network" }],
    ["no answer", () => new Promise(() => {}), { code: "timeout" }],
  ])("never sends a frame twice after %s", async (_name, answer, expected) => {
    const r = await open([answer]);
    r.es.fire("open");
    r.transport.send(frame("a"));
    r.transport.send(frame("b"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(r.posted).toEqual(["a", "b"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ ...expected, attempts: 1 });
  });

  it("sends what waited for the channel before what an open listener sends", async () => {
    const r = await open([], {}, [frame("first"), frame("second")]);
    r.transport.onStateChange((state) => {
      if (state === "open") r.transport.send(frame("from-listener"));
    });
    r.es.fire("open");
    await vi.advanceTimersByTimeAsync(0);
    expect(r.posted).toEqual(["first", "second", "from-listener"]);
  });

  it("reports a frame that cannot be written as JSON", async () => {
    const r = await open([]);
    r.es.fire("open");
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    r.transport.send({ jsonrpc: "2.0", method: "x", params: loop } as JsonRpcMessage);
    expect(r.errors[0]).toMatchObject({ code: "invalid_frame", attempts: 0 });
  });

  it("keeps the state closed when a frame fails after close()", async () => {
    const r = await open([async () => new Response("", { status: 410 })]);
    r.es.fire("open");
    r.transport.send(frame("a"));
    r.transport.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.errors).toHaveLength(1);
    expect(r.states.at(-1)).toBe("closed");
  });
});

describe("SseRelayTransport.onFrame", () => {
  it("sees every received frame until it is removed, and cannot break the server", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await open([]);
    r.es.fire("open");
    const seen: unknown[] = [];
    const listenerError = new Error("a log that breaks");
    const off = r.transport.onFrame((m) => {
      seen.push(m);
      throw listenerError;
    });
    r.es.fire("mcp", { jsonrpc: "2.0", id: 1, method: "ping" });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(r.posted).toHaveLength(1); // the server still answered
    expect(logged).toHaveBeenCalledWith("[relay] an onFrame listener threw", listenerError);

    off();
    r.es.fire("mcp", { jsonrpc: "2.0", id: 2, method: "ping" });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
    logged.mockRestore();
  });
});
