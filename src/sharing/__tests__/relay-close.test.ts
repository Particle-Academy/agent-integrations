import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachSseRelay, type RelayState, type SseRelayOptions } from "../sse-relay";
import { MicroMcpServer, textResult } from "../../mcp/server";
import type { JsonRpcMessage } from "../../mcp/types";
import { emitActivity, onActivity } from "../../presence/registry";
import { peerPost, peerUnregister, type PeerPostOptions } from "./peer-post";

/**
 * A closed relay is closed.
 *
 * `start()` opened a second receive channel when it was called again before the first
 * had connected, and `close()` stopped only the last one. The other kept running tools
 * after the human had stopped sharing. Every channel ever created is recorded here, so
 * that a leftover one is seen, and each is driven after `close()` as a late callback would.
 */

type Leg = { open(): void; error(): void; deliver(raw: string): void; readonly live: boolean };

const relay = vi.hoisted(() => ({
  installed: true,
  stream: false,
  created: [] as unknown[],
  /** Holds `start()` back, as fancy-cf-relay does while it looks for Cloudflare. */
  startGate: undefined as Promise<void> | undefined,
}));

vi.mock("@particle-academy/fancy-cf-relay", () => ({
  supportsHeaderTokens: true,
  get createRelayChannel() {
    if (!relay.installed) throw new Error("not installed");
    return (options: PeerPostOptions & { onFrame(raw: string): void; onOpen(): void; onError(): void }) => {
      if (relay.stream) {
        const stream = new FakeEventSource();
        stream.addEventListener("open", () => options.onOpen());
        stream.addEventListener("error", () => options.onError());
        stream.addEventListener("mcp", (event) => options.onFrame((event as { data: string }).data));
        return { start: async () => {}, stop: () => stream.close(), postFrame: peerPost(options), unregister: peerUnregister(options) };
      }
      let live = false;
      relay.created.push({
        open: () => options.onOpen(),
        error: () => options.onError(),
        deliver: (raw: string) => options.onFrame(raw),
        get live() {
          return live;
        },
      });
      return {
        postFrame: peerPost(options),
        unregister: peerUnregister(options),
        // As the real one: `stop()` has no hold on a start that is still under way.
        start: async () => {
          if (relay.startGate) await relay.startGate;
          live = true;
        },
        stop: () => void (live = false),
      };
    };
  },
}));

let sourceFails = false;
class FakeEventSource {
  private on: Record<string, (ev: unknown) => void> = {};
  constructor() {
    if (sourceFails) throw new Error("refused");
    let live = true;
    this.close = () => void (live = false);
    relay.created.push({
      open: () => this.on.open?.({}),
      error: () => this.on.error?.({}),
      deliver: (data: string) => this.on.mcp?.({ data }),
      get live() {
        return live;
      },
    });
  }
  addEventListener(type: string, listener: (ev: unknown) => void) {
    this.on[type] = listener;
  }
  close: () => void;
}

const legs = () => relay.created as Leg[];
/** Long enough for the dynamic imports and everything they set off. */
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const call = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "act" } });
const peer = (method: string) => JSON.stringify({ jsonrpc: "2.0", method: `notifications/${method}`, params: { subscriberId: "p1" } });
const frame = (method: string): JsonRpcMessage => ({ jsonrpc: "2.0", method });

function share(options: Partial<SseRelayOptions> = {}, act: () => unknown = () => {}) {
  const server = new MicroMcpServer({ info: { name: "t", version: "1" } });
  const ran = vi.fn();
  server.registerTool({ name: "act", description: "", inputSchema: { type: "object" } }, async () => {
    ran();
    await act();
    return textResult("done");
  });
  const posted: Array<{ id?: number; method?: string }> = [];
  const states: RelayState[] = [];
  const transport = attachSseRelay(server, {
    baseUrl: "/agent-relay",
    sessionId: "s1",
    token: "tok",
    fetch: (async (_url: unknown, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)));
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch,
    ...options,
  });
  transport.onStateChange((s) => states.push(s));
  return { server, transport, ran, posted, states };
}

beforeEach(() => {
  relay.created = [];
  relay.installed = true;
  relay.stream = false;
  relay.startGate = undefined;
  sourceFails = false;
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([
  ["poll-style peer channel", false],
  ["fetch-stream-style peer channel", true],
])("%s", (_name, stream) => {
  beforeEach(() => {
    relay.stream = stream;
  });

  it("start() again opens nothing more, and close() leaves no channel that runs a tool", async () => {
    const s = share(); // attachSseRelay has already called start()
    s.transport.start(); // same tick, before the import resolves
    await settle();
    s.transport.start(); // the channel is there and has not opened
    await settle();
    s.transport.close();

    for (const leg of legs()) {
      leg.open();
      leg.deliver(call(1));
    }
    await settle();
    expect(s.ran).not.toHaveBeenCalled();
    expect(legs().map((leg) => leg.live)).toEqual([false]);
  });

  it("runs a call once after start() was called twice", async () => {
    const s = share();
    s.transport.start();
    await settle();
    for (const leg of legs()) leg.open();
    for (const leg of legs()) leg.deliver(call(1)); // the relay gives it to every subscriber
    await settle();
    expect(s.ran).toHaveBeenCalledTimes(1);
    expect(s.posted.filter((f) => f.id === 1)).toHaveLength(1);
    s.transport.close();
  });

  it("ignores everything a channel says after close()", async () => {
    const s = share();
    await settle();
    s.transport.send(frame("queued before it opened"));
    const heard = vi.fn();
    s.transport.onFrame(heard);
    const peers: number[] = [];
    s.transport.onPeersChange((n) => peers.push(n));
    s.transport.close();
    const before = { states: s.states.length, peers: peers.length };
    const activity = vi.fn();
    const off = onActivity(activity);
    activity.mockClear();

    for (const leg of legs()) {
      leg.open();
      leg.error();
      leg.deliver(peer("peer_joined"));
      leg.deliver(peer("peer_left"));
      leg.deliver(call(1));
    }
    s.transport.send(frame("sent after close"));
    await settle();
    off();

    expect(s.ran).not.toHaveBeenCalled();
    expect(heard).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(peers).toHaveLength(before.peers);
    expect(s.states).toHaveLength(before.states);
    expect(s.states.at(-1)).toBe("closed");
    expect(s.posted).toEqual([]);
  });

  it("closed before the import resolves: no channel is left, and no activity is listened to", async () => {
    const activityFilter = vi.fn(() => true);
    const s = share({ activityFilter });
    s.transport.close();
    await settle();
    emitActivity({ agentId: "a", action: "x", timestamp: Date.now() } as never);
    await settle();

    expect(legs().filter((leg) => leg.live)).toEqual([]);
    expect(activityFilter).not.toHaveBeenCalled();
    expect(s.states.at(-1)).toBe("closed");
  });

  it("does not post the answer of a call that finishes after close()", async () => {
    let finish!: () => void;
    const s = share({}, () => new Promise<void>((r) => (finish = r)));
    await settle();
    legs()[0]!.open();
    legs()[0]!.deliver(call(1));
    await settle();
    expect(s.ran).toHaveBeenCalledTimes(1);

    s.transport.close();
    legs()[0]!.open(); // late
    finish();
    await settle();
    expect(s.posted).toEqual([]);
  });

  it("does not run the call when a frame listener closes the relay", async () => {
    const s = share();
    await settle();
    legs()[0]!.open();
    s.transport.onFrame(() => s.transport.close());
    const second = vi.fn();
    s.transport.onFrame(second);
    legs()[0]!.deliver(call(1));
    await settle();
    expect(s.ran).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });

  it("start() after close() does nothing", async () => {
    const s = share();
    s.transport.close();
    s.transport.start();
    await settle();
    expect(legs()).toEqual([]);
    expect(s.states.at(-1)).toBe("closed");
  });
});

it("stops a channel whose start finishes after close()", async () => {
  let go!: () => void;
  relay.startGate = new Promise((r) => (go = r));
  const s = share();
  await settle();
  s.transport.close();
  go();
  await settle();
  expect(legs().map((leg) => leg.live)).toEqual([false]);
});

it("a start that fails is an error, and is not tried again", async () => {
  relay.installed = false;
  sourceFails = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  const s = share();
  await settle();
  expect(s.states.at(-1)).toBe("error");

  sourceFails = false;
  s.transport.start();
  await settle();
  expect(legs()).toEqual([]);
  s.transport.close();
});

it("drops the frames still waiting to be sent, retries included", async () => {
  const posted: string[] = [];
  const s = share({
    sendRetry: { baseDelayMs: 20 },
    fetch: (async (_url: unknown, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)).method);
      return new Response('{"error":"relay_busy"}', { status: 503 });
    }) as typeof fetch,
  });
  await settle();
  legs()[0]!.open();
  s.transport.send(frame("a"));
  s.transport.send(frame("b"));
  await settle(5);
  expect(posted).toEqual(["a"]);
  s.transport.close();
  await settle(200);
  expect(posted).toEqual(["a"]);
});

it("deliverFromRemote() runs nothing after close()", async () => {
  const s = share();
  await settle();
  s.transport.close();
  await s.transport.deliverFromRemote(call(1), "tok");
  await s.transport.deliverFromRemote("not even json");
  expect(s.ran).not.toHaveBeenCalled();
});

it("a state listener that closes the relay leaves every listener at closed", async () => {
  const s = share();
  await settle();
  s.transport.onStateChange((state) => {
    if (state === "open") s.transport.close();
  });
  const last: RelayState[] = [];
  s.transport.onStateChange((state) => last.push(state));
  legs()[0]!.open();
  expect(last.at(-1)).toBe("closed");
});

it("close() takes the transport off the server, and is safe twice", async () => {
  const s = share();
  await settle();
  const send = vi.spyOn(s.transport, "send");
  s.transport.close();
  s.transport.close();
  s.server.notify(frame("notifications/x"));
  expect(send).not.toHaveBeenCalled();
  expect(s.states.filter((state) => state === "closed")).toHaveLength(1);
});

it("server.detach() closes it just the same", async () => {
  const s = share();
  await settle();
  s.server.detach(s.transport);
  for (const leg of legs()) {
    leg.open();
    leg.deliver(call(1));
  }
  await settle();
  expect(s.ran).not.toHaveBeenCalled();
  expect(s.states.filter((state) => state === "closed")).toHaveLength(1);
});
