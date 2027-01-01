// @vitest-environment node
import { forwardedReply } from "./forwarded-request";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayBroker, type RelayBrokerOptions } from "../core";
import { sleep, TOKEN } from "./http";

/**
 * Who gets the frames a leaving subscriber never read.
 *
 * They were dropped as soon as anyone else was listed, on the reasoning that the other
 * one had its own copy. One that joined after the frame was sent has none: a client that
 * reconnected before the relay noticed its first stream was dead lost the reply it was
 * waiting for. What counts is who was SENT the frame, not who is there.
 */

const request = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" });
const reply = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, result: { for: id } });
const note = (name: string) => JSON.stringify({ jsonrpc: "2.0", method: `notifications/${name}` });

let broker: RelayBroker;
function start(options: RelayBrokerOptions = {}) {
  broker?.dispose();
  broker = new RelayBroker({ reapIntervalMs: 0, ...options });
  expect(broker.register("sess", TOKEN).ok).toBe(true);
}
beforeEach(() => start());
afterEach(() => {
  broker.dispose();
  vi.useRealTimers();
});

const send = (payload: string) => expect(broker.outbox("sess", TOKEN, payload)).toBe(true);

type Reader = { read: () => Promise<string[]>; leave: () => void };

function stream(client?: string) {
  const sub = broker.subscribe("sess", TOKEN, "outbound", { client });
  if (!sub.ok) throw new Error(sub.reason);
  let next: Promise<IteratorResult<string, void>> | undefined;
  return {
    ...sub,
    read: async () => {
      const out: string[] = [];
      for (;;) {
        next ??= sub.frames.next();
        const got = await Promise.race([next, sleep(20).then(() => null)]);
        if (got === null) return out;
        next = undefined;
        if (got.done) return out;
        out.push(got.value);
      }
    },
    leave: () => sub.unsubscribe(),
  };
}

function poller(client?: string) {
  const attach = (subscriber?: string) => {
    const poll = broker.poll("sess", TOKEN, "outbound", { subscriber, client });
    if (!poll.ok) throw new Error(poll.reason);
    return poll;
  };
  const { subscriberId } = attach();
  return { attach: () => attach(subscriberId), read: () => attach(subscriberId).wait(0) };
}

/** Streams leave by closing; pollers by going quiet until the reaper prunes them. */
const KINDS: Array<{ kind: string; setUp: () => { join: (client?: string) => Reader } }> = [
  { kind: "streams", setUp: () => ({ join: stream }) },
  {
    kind: "pollers",
    setUp: () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      start({ reapIntervalMs: 1000, pollIdleMs: 60_000 });
      const active = new Set<ReturnType<typeof poller>>();
      return {
        join: (client) => {
          const p = poller(client);
          active.add(p);
          return {
            read: p.read,
            leave: () => {
              active.delete(p);
              vi.setSystemTime(Date.now() + 59_000);
              // The others are still polling: a poll is seen as it starts, without taking anything.
              for (const other of active) other.attach();
              vi.advanceTimersByTime(3000);
            },
          };
        },
      };
    },
  },
];

describe.each(KINDS)("$kind: the unread frames of one that leaves", ({ setUp }) => {
  it("go to the one that joined after they were sent", async () => {
    const { join } = setUp();
    const a = join();
    broker.inbox("sess", TOKEN, request(1));
    send(reply(1));
    const b = join();
    expect(await b.read()).toEqual([]);

    a.leave();
    expect(await b.read()).toEqual([reply(1)]);
    b.leave();
    expect(await join().read()).toEqual([]);
  });

  it("arrive exactly once when two dead ones both had them", async () => {
    const { join } = setUp();
    const a1 = join();
    const a2 = join();
    send(reply(1));
    const b = join();

    a1.leave();
    expect(await b.read()).toEqual([]); // a2 still has it
    a2.leave();
    expect(await b.read()).toEqual([reply(1)]);
  });

  it("go to nobody when one that has left received them", async () => {
    const { join } = setUp();
    const a = join();
    const c = join();
    send(reply(1));
    const b = join();
    expect(await c.read()).toEqual([reply(1)]);
    c.leave();

    a.leave();
    expect(await b.read()).toEqual([]);
    b.leave();
    expect(await join().read()).toEqual([]);
  });

  it("go to the earliest to join, and to that one only", async () => {
    const { join } = setUp();
    const a = join();
    send(reply(1));
    const b = join();
    const late = join();

    a.leave();
    expect(await late.read()).toEqual([]);
    expect(await b.read()).toEqual([reply(1)]);
  });

  it("move on when that one leaves without reading them either", async () => {
    const { join } = setUp();
    const a = join();
    send(reply(1));
    const b = join();
    const c = join();
    a.leave();
    b.leave();
    expect(await c.read()).toEqual([reply(1)]);
  });

  it("are read in the order they were sent, before the newer ones", async () => {
    const { join } = setUp();
    const a = join();
    send(note("1"));
    send(note("2"));
    const b = join();
    send(note("3"));
    a.leave();
    expect(await b.read()).toEqual([note("1"), note("2"), note("3")]);
  });

  it("keep an addressed reply for its client", async () => {
    const { join } = setUp();
    const alice = join("alice");
    broker.inbox("sess", TOKEN, request(7), { client: "alice" });
    send(await forwardedReply(broker, "sess", TOKEN, reply(7)));
    const mallory = join("mallory");
    const nameless = join();
    const again = join("alice");

    alice.leave();
    expect(await mallory.read()).toEqual([]);
    expect(await nameless.read()).toEqual([]);
    expect(await again.read()).toEqual([reply(7)]);
  });

  it("never give a reply without a known asker to a client that has a name", async () => {
    const { join } = setUp();
    const a = join();
    send(reply(8));
    const mallory = join("mallory");
    a.leave();
    expect(await mallory.read()).toEqual([]);
  });

  it("are told apart by the frame, not by its text", async () => {
    const { join } = setUp();
    const a = join();
    const c = join();
    send(note("same"));
    expect(await c.read()).toEqual([note("same")]); // C had the first of the two
    c.leave();
    send(note("same"));
    const b = join();

    a.leave();
    expect(await b.read()).toEqual([note("same")]);
  });

  it("leave nothing behind in the byte count", async () => {
    const { join } = setUp();
    const a = join();
    const a2 = join();
    send(reply(1));
    send(note("n"));
    const b = join();
    a.leave();
    a2.leave();
    expect(await b.read()).toHaveLength(2);
    b.leave();
    // What is left is the page's: joins and departures nobody was there to read.
    const page = broker.subscribe("sess", TOKEN, "inbound");
    if (!page.ok) throw new Error(page.reason);
    while (broker.queuedBytes > 0) {
      const got = await Promise.race([page.frames.next(), sleep(20).then(() => null)]);
      if (got === null) break;
    }
    expect(broker.queuedBytes).toBe(0);
  });
});

it("wakes the stream it hands a frame to", async () => {
  const a = stream();
  send(reply(1));
  const b = stream();
  const parked = b.frames.next();
  await sleep(0);
  a.unsubscribe();
  expect(await Promise.race([parked, sleep(100).then(() => "still asleep")])).toEqual({ done: false, value: reply(1) });
});

it("wakes the poll it hands a frame to", async () => {
  const a = stream();
  send(reply(1));
  const parked = poller().attach().wait(2000);
  await sleep(0);
  a.unsubscribe();
  expect(await Promise.race([parked, sleep(100).then(() => "still parked")])).toEqual([reply(1)]);
});

describe("requeue", () => {
  it("hands on a frame its stream took and could not write, when the stream has already left", async () => {
    const a = stream();
    send(reply(1));
    const taken = (await a.frames.next()).value as string;
    const b = stream();
    a.unsubscribe();
    expect(await b.read()).toEqual([]);

    a.requeue(taken);
    a.requeue(taken); // once is enough
    expect(await b.read()).toEqual([reply(1)]);
  });

  it("gives nothing to a session that was registered again under the same id", async () => {
    const a = stream();
    send(reply(1));
    const taken = (await a.frames.next()).value as string;
    broker.unregister("sess", TOKEN);
    broker.register("sess", TOKEN);
    a.requeue(taken);
    expect(await stream().read()).toEqual([]);
    expect(broker.queuedBytes).toBeLessThan(1000); // the join announcement, held for the page
  });

  it("makes an unwritten frame count as not received", async () => {
    const a = stream();
    const c = stream();
    send(reply(1));
    const b = stream();
    c.requeue((await c.frames.next()).value as string);
    c.unsubscribe();
    a.unsubscribe();
    expect(await b.read()).toEqual([reply(1)]);
  });

  it("puts back as many frames as it is given, also when they read the same", async () => {
    const a = poller();
    send(note("same"));
    send(note("same"));
    const poll = a.attach();
    const taken = await poll.wait(0);
    expect(taken).toHaveLength(2);
    poll.requeue(taken.slice(1)); // the first one was written
    expect(await a.read()).toEqual([note("same")]);
  });

  it("puts back the end of what was taken", async () => {
    const a = poller();
    for (const n of ["1", "2", "3"]) send(note(n));
    const poll = a.attach();
    poll.requeue((await poll.wait(0)).slice(1));
    expect(await a.read()).toEqual([note("2"), note("3")]);
  });
});
