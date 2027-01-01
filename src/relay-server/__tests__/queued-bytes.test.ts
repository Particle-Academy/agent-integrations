// @vitest-environment node
import { forwardedId } from "./forwarded-request";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayBroker, type RelayBrokerOptions } from "../core";
import { call, openStream, post, register, sleep, startRelay, TOKEN, until, type RunningRelay } from "./http";

/**
 * How much a stranger can make the relay keep.
 *
 * `register` asks for no credentials, so a limit on the NUMBER of held frames alone
 * left memory open: 64 frames of 256 KB, times two sides, times any number of
 * sessions. Unread queues of connected subscribers had no limit of any kind.
 */

const KB = 1024;
let broker: RelayBroker;
afterEach(() => {
  broker?.dispose();
  vi.useRealTimers();
});

function start(options: RelayBrokerOptions = {}, sessions = ["sess"]) {
  broker = new RelayBroker({ reapIntervalMs: 0, ...options });
  for (const id of sessions) expect(broker.register(id, TOKEN).ok).toBe(true);
}

/** A notification of about `size` bytes, named so that a test can tell which one it got. */
const frame = (name: string, size = 100 * KB) =>
  JSON.stringify({ jsonrpc: "2.0", method: `notifications/${name}`, params: { pad: "x".repeat(size) } });
const nameOf = (payload: string) => (JSON.parse(payload).method as string).replace("notifications/", "");
const inbox = (id: string, payload: string, client?: string) => broker.accept(id, TOKEN, "inbound", payload, { client });

async function poll(id: string, direction: "inbound" | "outbound" = "inbound", subscriber?: string, client?: string) {
  const attached = broker.poll(id, TOKEN, direction, { subscriber, client });
  if (!attached.ok) throw new Error(attached.reason);
  return { id: attached.subscriberId, names: (await attached.wait(0)).map(nameOf) };
}

describe("one session", () => {
  it("drops its own oldest held frames beyond maxQueuedBytesPerSession", async () => {
    start({ maxQueuedBytesPerSession: 350 * KB });
    for (const n of ["a", "b", "c", "d", "e"]) expect(inbox("sess", frame(n))).toEqual({ ok: true });
    expect(broker.queuedBytes).toBeLessThanOrEqual(350 * KB);
    expect((await poll("sess")).names).toEqual(["c", "d", "e"]);
  });

  it("is limited to about 1 MB by default, and the relay to 32", () => {
    const ids = Array.from({ length: 40 }, (_, i) => `sess-${i}`);
    start({}, ids);
    for (let i = 0; i < 15; i++) inbox("sess-0", frame("x"));
    expect(broker.queuedBytes).toBeGreaterThan(900 * KB);
    expect(broker.queuedBytes).toBeLessThanOrEqual(1024 * KB);
    for (const id of ids) for (let i = 0; i < 15; i++) inbox(id, frame("x"));
    expect(broker.queuedBytes).toBeGreaterThan(31 * 1024 * KB);
    expect(broker.queuedBytes).toBeLessThanOrEqual(32 * 1024 * KB);
  });

  it("counts both directions together, and drops the oldest of either", async () => {
    start({ maxQueuedBytesPerSession: 250 * KB });
    broker.accept("sess", TOKEN, "outbound", frame("out"));
    inbox("sess", frame("in-1"));
    inbox("sess", frame("in-2"));
    expect((await poll("sess", "outbound")).names).toEqual([]);
    expect((await poll("sess")).names.filter((n) => n.startsWith("in"))).toEqual(["in-1", "in-2"]);
  });

  it("bounds the unread queue of a connected subscriber too", async () => {
    start({ maxQueuedBytesPerSession: 250 * KB });
    const page = await poll("sess");
    for (const n of ["a", "b", "c", "d"]) inbox("sess", frame(n));
    expect(broker.queuedBytes).toBeLessThanOrEqual(250 * KB);
    expect((await poll("sess", "inbound", page.id)).names).toEqual(["c", "d"]);
  });

  it("bounds a stream nobody reads from", async () => {
    start({ maxQueuedBytesPerSession: 250 * KB });
    const page = broker.subscribe("sess", TOKEN, "inbound");
    for (const n of ["a", "b", "c", "d"]) inbox("sess", frame(n));
    expect(broker.queuedBytes).toBeLessThanOrEqual(250 * KB);
    if (page.ok) page.unsubscribe();
  });

  it("counts a frame once however many subscribers wait for it", async () => {
    start({ maxQueuedBytesPerSession: 250 * KB });
    const ids = [];
    for (let i = 0; i < 10; i++) ids.push((await poll("sess")).id);
    inbox("sess", frame("a"));
    inbox("sess", frame("b"));
    for (const id of ids) expect((await poll("sess", "inbound", id)).names).toEqual(["a", "b"]);
    expect(broker.queuedBytes).toBe(0);
  });

  it("refuses a frame larger than the whole limit instead of emptying itself for it", async () => {
    start({ maxQueuedBytesPerSession: 150 * KB });
    inbox("sess", frame("a"));
    expect(inbox("sess", frame("big", 200 * KB))).toEqual({ ok: false, reason: "relay_busy" });
    expect((await poll("sess")).names).toEqual(["a"]);
  });

  it("does not get tiny frames for free", () => {
    start({ maxQueuedBytesPerSession: 10 * KB, maxHeldFrames: 100_000 });
    for (let i = 0; i < 1000; i++) inbox("sess", '{"jsonrpc":"2.0","method":"a"}');
    expect(broker.queuedBytes).toBeGreaterThan(9 * KB);
    expect(broker.queuedBytes).toBeLessThanOrEqual(10 * KB);
  });
});

describe("the whole relay", () => {
  const full = () => {
    start({ maxQueuedBytes: 250 * KB }, ["mine", "stranger"]);
    expect(inbox("mine", frame("a")).ok).toBe(true);
    expect(inbox("stranger", frame("s")).ok).toBe(true);
  };

  it("refuses a frame it has no room for, and leaves every other session's alone", async () => {
    full();
    expect(inbox("stranger", frame("t"))).toEqual({ ok: false, reason: "relay_busy" });
    expect(broker.inbox("stranger", TOKEN, frame("t"))).toBe(false);
    expect((await poll("mine")).names).toEqual(["a"]);
    // Which made room, so the same frame is taken now.
    expect(inbox("stranger", frame("t")).ok).toBe(true);
    expect((await poll("stranger")).names).toEqual(["s", "t"]);
  });

  it("still passes a frame to readers that are waiting for it", async () => {
    full();
    broker.register("live", TOKEN);
    const stream = broker.subscribe("live", TOKEN, "inbound");
    const poller = broker.poll("live", TOKEN, "inbound");
    if (!stream.ok || !poller.ok) throw new Error("not attached");
    const next = stream.frames.next();
    const polled = poller.wait(1000);
    await sleep(0);
    expect(inbox("live", frame("now")).ok).toBe(true);
    expect(nameOf((await next).value as string)).toBe("now");
    expect((await polled).map(nameOf)).toEqual(["now"]);
    stream.unsubscribe();
  });

  it("keeps a refused reply addressed, so sending it again still reaches the asker", async () => {
    start({ maxQueuedBytes: 250 * KB }, ["mine", "stranger"]);
    const alice = await poll("mine", "outbound", undefined, "alice");
    const page = await poll("mine");
    broker.accept("mine", TOKEN, "inbound", '{"jsonrpc":"2.0","id":7,"method":"tools/call"}', { client: "alice" });
    const received = broker.poll("mine", TOKEN, "inbound", { subscriber: page.id });
    if (!received.ok) throw new Error(received.reason);
    const wire = (await received.wait(0)).map((raw) => JSON.parse(raw)).find((frame: { method?: string }) => frame.method === "tools/call").id;
    inbox("stranger", frame("s", 200 * KB));

    const reply = JSON.stringify({ jsonrpc: "2.0", id: 7, result: "x".repeat(100 * KB) });
    const wireReply = JSON.stringify({ jsonrpc: "2.0", id: wire, result: "x".repeat(100 * KB) });
    expect(broker.accept("mine", TOKEN, "outbound", wireReply)).toEqual({ ok: false, reason: "relay_busy" });
    broker.unregister("stranger", TOKEN);
    expect(broker.accept("mine", TOKEN, "outbound", wireReply)).toEqual({ ok: true });

    const again = broker.poll("mine", TOKEN, "outbound", { subscriber: alice.id, client: "alice" });
    expect(again.ok && (await again.wait(0))).toEqual([reply]);
  });
});

describe("the count returns to zero", () => {
  const busySession = async () => {
    const page = await poll("sess");
    const stream = broker.subscribe("sess", TOKEN, "inbound");
    broker.accept("sess", TOKEN, "outbound", frame("held", KB));
    for (const n of ["a", "b"]) inbox("sess", frame(n, KB));
    expect(broker.queuedBytes).toBeGreaterThan(3 * KB);
    if (!stream.ok) throw new Error(stream.reason);
    return { page, stream };
  };

  it("when everything is delivered", async () => {
    start();
    const { page, stream } = await busySession();
    await stream.frames.next();
    await stream.frames.next();
    await poll("sess", "inbound", page.id);
    await poll("sess", "outbound");
    await stream.frames.next(); // peer_joined, for the outbound poll
    await poll("sess", "inbound", page.id);
    expect(broker.queuedBytes).toBe(0);
  });

  it("when frames are dropped", () => {
    start({ maxHeldFrames: 1, maxQueuedBytesPerSession: 3 * KB });
    for (let i = 0; i < 50; i++) inbox("sess", frame("x", KB));
    expect(broker.queuedBytes).toBeLessThanOrEqual(3 * KB);
    broker.unregister("sess", TOKEN);
    expect(broker.queuedBytes).toBe(0);
  });

  it.each<[string, () => void]>([
    ["unregistered", () => void broker.unregister("sess", TOKEN)],
    ["dropped", () => broker.dropSession("sess")],
    ["disposed of", () => broker.dispose()],
  ])("when the session is %s, and leaving afterwards does not count twice", async (_how, end) => {
    start();
    const { stream } = await busySession();
    end();
    expect(broker.queuedBytes).toBe(0);
    stream.unsubscribe();
    expect(broker.queuedBytes).toBe(0);
  });

  it("when the session expires", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    start({ reapIntervalMs: 1000, ttlMs: 10_000 });
    await busySession();
    vi.advanceTimersByTime(12_000);
    expect(broker.queuedBytes).toBe(0);
  });

  it("when frames were handed back, held again and put back on the way", async () => {
    start();
    const { page, stream } = await busySession();
    const taken = (await stream.frames.next()).value as string;
    stream.requeue(taken);
    stream.unsubscribe();
    const again = broker.poll("sess", TOKEN, "inbound", { subscriber: page.id });
    if (!again.ok) throw new Error(again.reason);
    const got = await again.wait(0);
    again.requeue(got);
    expect(broker.queuedBytes).toBeGreaterThan(0);
    again.requeue(got); // once is enough
    expect((await again.wait(0)).map(nameOf)).toEqual(["a", "b"]);
    await poll("sess", "outbound");
    await poll("sess", "inbound", page.id);
    expect(broker.queuedBytes).toBe(0);
  });
});

describe("over HTTP", () => {
  let running: RunningRelay | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it("answers 503 relay_busy with a Retry-After a page on another origin can read", async () => {
    running = await startRelay({ maxQueuedBytes: 150 * KB, retryAfterSeconds: 3 });
    await register(running.base, "full-1");
    const url = `${running.base}/full-1/inbox?token=${TOKEN}`;
    expect((await post(url, frame("a"))).status).toBe(200);
    const refused = await post(url, frame("b"));
    expect(refused.status).toBe(503);
    expect(refused.json).toEqual({ error: "relay_busy" });
    expect(refused.headers["retry-after"]).toBe("3");
    expect(refused.headers["access-control-expose-headers"]).toBe("Retry-After, WWW-Authenticate");
  });

  it("exposes Retry-After on every route that answers with CORS headers", async () => {
    running = await startRelay();
    await register(running.base, "cors-1");
    for (const path of ["register", "cors-1/inbox", "cors-1/outbox", "cors-1/events", "cors-1/poll", "cors-1/unregister"]) {
      const res = await call(`${running.base}/${path}`, { method: "OPTIONS", headers: { origin: "https://a.example" } });
      expect(res.headers["access-control-expose-headers"], path).toBe("Retry-After, WWW-Authenticate");
    }
  });

  it("serves a connected stream while the relay is full, and counts nothing for it afterwards", async () => {
    running = await startRelay({ maxQueuedBytes: 150 * KB });
    await register(running.base, "full-2");
    await register(running.base, "live-1");
    await post(`${running.base}/full-2/inbox?token=${TOKEN}`, frame("a", 140 * KB));
    const page = await openStream(`${running.base}/live-1/events?token=${TOKEN}&direction=inbound`);
    for (let i = 0; i < 5; i++) {
      expect((await post(`${running.base}/live-1/inbox?token=${TOKEN}`, frame(`n${i}`, 20 * KB))).status).toBe(200);
      expect(await until(() => page.frames().length === i + 1)).toBe(true);
    }
    page.close();
    await post(`${running.base}/full-2/unregister?token=${TOKEN}`, "");
    expect(await until(() => running!.relay.broker.queuedBytes === 0)).toBe(true);
  });
});

it("bounds wire lookup keys and retained bytes for long ids and labels, while restoring the original id", async () => {
  start();
  const id = "i".repeat(200 * KB);
  const client = "c".repeat(5000);
  const agent = await poll("sess", "outbound", undefined, client);
  inbox("sess", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" }), client);
  const routing = (broker as unknown as { routing: { sessions: Map<string, { clientIndexes: { wire: Map<string, unknown> } }>; bytes: number } }).routing;
  for (const key of routing.sessions.get("sess")!.clientIndexes.wire.keys()) expect(key.length).toBeLessThan(200);
  expect(routing.bytes).toBeLessThan(1024 * KB);
  const wire = await forwardedId(broker, "sess", TOKEN);

  broker.accept("sess", TOKEN, "outbound", JSON.stringify({ jsonrpc: "2.0", id: wire, result: {} }));
  const mine = broker.poll("sess", TOKEN, "outbound", { subscriber: agent.id, client });
  if (!mine.ok) throw new Error(mine.reason);
  const delivered = await mine.wait(0);
  expect(delivered).toHaveLength(1);
  expect(JSON.parse(delivered[0]!).id).toBe(id);
});
