// @vitest-environment node
import { forwardedReply } from "./forwarded-request";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayBroker, type RelayBrokerOptions } from "../core";
import { call, openStream, post, register, sleep, startRelay, TOKEN, until, type RunningRelay } from "./http";

/**
 * Frames nobody was there to read.
 *
 * `fanOut` discarded them after their sender was told `{ok: true}`, so an agent that
 * posted `initialize` before the page's receive leg had connected waited for a reply
 * that could never come. And a stream that closed took its unread queue with it. The
 * behaviour is the PHP relay's (px-ui-sandbox `RelayQueues`).
 */

const note = (name: string | number) => JSON.stringify({ jsonrpc: "2.0", method: `notifications/${name}` });
const request = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" });
const reply = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, result: { for: id } });

let broker: RelayBroker;
function start(options: RelayBrokerOptions = {}) {
  broker?.dispose();
  broker = new RelayBroker({ reapIntervalMs: 0, ...options });
  expect(broker.register("sess", TOKEN).ok).toBe(true);
}
beforeEach(() => start());
afterEach(() => broker.dispose());

function join(direction: "inbound" | "outbound", client?: string) {
  const sub = broker.subscribe("sess", TOKEN, direction, { client });
  if (!sub.ok) throw new Error(sub.reason);
  return sub;
}

/** Everything a stream has to give right now, without ending it. */
async function drain(sub: { frames: AsyncGenerator<string, void, void> }): Promise<string[]> {
  const out: string[] = [];
  for (;;) {
    const next = await Promise.race([sub.frames.next(), sleep(20).then(() => null)]);
    if (next === null || next.done) return out;
    out.push(next.value);
  }
}

async function pollOnce(direction: "inbound" | "outbound", subscriber?: string) {
  const poll = broker.poll("sess", TOKEN, direction, { subscriber });
  if (!poll.ok) throw new Error(poll.reason);
  return { ...poll, frames: await poll.wait(0) };
}

describe("a frame sent while nobody listens", () => {
  it("goes to the first subscriber that arrives, in order, and to it only", async () => {
    broker.inbox("sess", TOKEN, note("a"));
    broker.inbox("sess", TOKEN, note("b"));

    const first = join("inbound");
    const second = join("inbound");

    expect(await drain(first)).toEqual([note("a"), note("b")]);
    expect(await drain(second)).toEqual([]);
  });

  it("goes to a long-poll subscriber just the same", async () => {
    broker.inbox("sess", TOKEN, note("a"));
    expect((await pollOnce("inbound")).frames).toEqual([note("a")]);
    expect((await pollOnce("inbound")).frames).toEqual([]);
  });

  it("is not given to a subscriber on the other side", async () => {
    broker.inbox("sess", TOKEN, note("a"));
    expect(await drain(join("outbound"))).toEqual([]);
    expect(await drain(join("inbound"))).toContain(note("a"));
  });

  it("comes before the frames sent after the subscriber arrived", async () => {
    broker.inbox("sess", TOKEN, note("held"));
    const page = join("inbound");
    broker.inbox("sess", TOKEN, note("live"));
    expect(await drain(page)).toEqual([note("held"), note("live")]);
  });

  it("is dropped oldest first beyond 64 by default", async () => {
    for (let i = 0; i < 70; i++) broker.inbox("sess", TOKEN, note(i));
    const got = await drain(join("inbound"));
    expect(got).toHaveLength(64);
    expect(got[0]).toBe(note(6));
    expect(got[63]).toBe(note(69));
  });

  it.each([
    [2, ["1", "2"]],
    [0, []],
  ])("holds maxHeldFrames: %i", async (maxHeldFrames, expected) => {
    start({ maxHeldFrames });
    for (const n of ["0", "1", "2"]) broker.inbox("sess", TOKEN, note(n));
    expect(await drain(join("inbound"))).toEqual(expected.map(note));
  });

  it("does not outlive its session", async () => {
    broker.inbox("sess", TOKEN, note("old"));
    broker.unregister("sess", TOKEN);
    broker.register("sess", TOKEN);
    expect(await drain(join("inbound"))).toEqual([]);
  });

  it("reaches a page that opens its stream after the agent spoke, over HTTP", async () => {
    const running = await startRelay();
    try {
      await register(running.base, "late-1");
      expect((await post(`${running.base}/late-1/inbox?token=${TOKEN}`, request(1))).status).toBe(200);
      const page = await openStream(`${running.base}/late-1/events?token=${TOKEN}&direction=inbound`);
      expect(await until(() => page.frames().length === 1)).toBe(true);
      page.close();
    } finally {
      await running.close();
    }
  });
});

describe("a held reply keeps to the client that asked", () => {
  it("waits for that client when another arrives first", async () => {
    const alice = join("outbound", "alice");
    broker.inbox("sess", TOKEN, request(7), { client: "alice" });
    alice.unsubscribe();
    broker.outbox("sess", TOKEN, await forwardedReply(broker, "sess", TOKEN, reply(7)));

    expect(await drain(join("outbound", "mallory"))).toEqual([]);
    expect(await drain(join("outbound"))).toEqual([]);
    expect(await drain(join("outbound", "alice"))).toEqual([reply(7)]);
  });

  it("is held while its client is between two streams and others are there", async () => {
    const bob = join("outbound", "bob");
    broker.inbox("sess", TOKEN, request(7), { client: "alice" });
    broker.outbox("sess", TOKEN, await forwardedReply(broker, "sess", TOKEN, reply(7)));

    expect(await drain(bob)).toEqual([]);
    expect(await drain(join("outbound", "alice"))).toEqual([reply(7)]);
  });

  it("from an unknown asker reaches an unlabelled client, never a labelled one", async () => {
    broker.outbox("sess", TOKEN, reply(8));
    expect(await drain(join("outbound"))).toEqual([reply(8)]);

    start();
    broker.outbox("sess", TOKEN, reply(9));
    expect(await drain(join("outbound", "mallory"))).toEqual([]);
  });
});

describe("a subscriber that leaves with frames unread", () => {
  it("gives them back for the next one, without the frame it had already taken", async () => {
    const page = join("inbound");
    for (const n of ["a", "b", "c"]) broker.inbox("sess", TOKEN, note(n));
    expect((await page.frames.next()).value).toBe(note("a"));
    page.unsubscribe();
    broker.inbox("sess", TOKEN, note("d"));

    expect(await drain(join("inbound"))).toEqual([note("b"), note("c"), note("d")]);
  });

  it("gives back a frame that arrived while its stream was parked", async () => {
    const page = join("inbound");
    const parked = page.frames.next();
    await sleep(0);
    broker.inbox("sess", TOKEN, note("a"));
    page.unsubscribe(); // the same tick: the stream never got to it

    expect((await parked).done).toBe(true);
    expect(await drain(join("inbound"))).toEqual([note("a")]);
  });

  it("gives nothing back while another subscriber has its own copy", async () => {
    const one = join("inbound");
    const two = join("inbound");
    broker.inbox("sess", TOKEN, note("a"));
    one.unsubscribe();
    expect(await drain(two)).toEqual([note("a")]);
    two.unsubscribe();
    expect(await drain(join("inbound"))).toEqual([]);
  });

  it("gives back a reply addressed to it alone, whoever else is there", async () => {
    const alice = join("outbound", "alice");
    const bob = join("outbound", "bob");
    broker.inbox("sess", TOKEN, request(7), { client: "alice" });
    broker.outbox("sess", TOKEN, await forwardedReply(broker, "sess", TOKEN, reply(7)));
    alice.unsubscribe();

    expect(await drain(bob)).toEqual([]);
    expect(await drain(join("outbound", "alice"))).toEqual([reply(7)]);
  });

  it("can put back a frame it took and did not write", async () => {
    const page = join("inbound");
    broker.inbox("sess", TOKEN, note("a"));
    broker.inbox("sess", TOKEN, note("b"));
    const taken = (await page.frames.next()).value as string;
    page.requeue(taken);
    page.requeue(taken); // once is enough
    page.unsubscribe();
    expect(await drain(join("inbound"))).toEqual([note("a"), note("b")]);
  });

  it("keeps the bound", async () => {
    start({ maxHeldFrames: 2 });
    const page = join("inbound");
    for (const n of ["a", "b", "c"]) broker.inbox("sess", TOKEN, note(n));
    page.unsubscribe();
    expect(await drain(join("inbound"))).toEqual([note("b"), note("c")]);
  });

  it("does so when it is a poller that stopped polling, too", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      start({ reapIntervalMs: 1000, pollIdleMs: 60_000 });
      await pollOnce("inbound");
      broker.inbox("sess", TOKEN, note("a"));
      vi.advanceTimersByTime(62_000);
      expect((await pollOnce("inbound")).frames).toEqual([note("a")]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("over HTTP, a stream whose client stopped reading", () => {
  let running: RunningRelay | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it("hands the frames it never wrote to the next one, none of them twice", async () => {
    running = await startRelay({ maxHeldFrames: 1000 });
    await register(running.base, "stall-1");
    const { hostname, port } = new URL(running.base);

    // A raw socket that reads the headers and then nothing.
    let first = "";
    const socket = connect(Number(port), hostname);
    socket.on("data", (chunk) => (first += chunk.toString("utf8")));
    socket.on("error", () => {});
    socket.write(`GET /stall-1/events?token=${TOKEN}&direction=inbound HTTP/1.1\r\nHost: x\r\n\r\n`);
    expect(await until(() => first.includes("retry:"))).toBe(true);
    socket.pause();

    // Far more than the kernel buffers of both ends hold.
    const total = 160;
    const padding = "x".repeat(200_000);
    for (let i = 0; i < total; i++) {
      running.relay.broker.inbox("stall-1", TOKEN, JSON.stringify({ jsonrpc: "2.0", method: "notifications/n", params: { i, padding } }));
      if (i % 10 === 0) await sleep(1);
    }
    await sleep(100);
    socket.destroy();
    await sleep(100);

    const second = await call(`${running.base}/stall-1/poll?token=${TOKEN}&direction=inbound&wait=0`);
    const handedOn: number[] = second.json.frames.map((f: string) => JSON.parse(f).params.i);
    expect(handedOn.length).toBeGreaterThan(0);
    // In order, up to the newest, and nothing the first client had been sent.
    expect(handedOn).toEqual(Array.from({ length: handedOn.length }, (_, k) => total - handedOn.length + k));
    const seen = [...first.matchAll(/"i":(\d+)/g)].map((m) => Number(m[1]));
    expect(seen.filter((i) => handedOn.includes(i))).toEqual([]);
  });
});
