// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSessionState,
  evaluateActivate,
  evaluateConsent,
  evaluateEnd,
  evaluateFollow,
  evaluateIntent,
  evaluateJoin,
  evaluateLeave,
  globMatch,
  holderOf,
  resolveConfig,
  resolveStack,
  type EngineHost,
} from "../engine";
import { createCoworkSession, type CoworkSession, type CoworkSessionOptions } from "../session";
import { bindCoworkDom } from "../dom-binding";
import { createMemoryTransport, createServerTransport, type PresenceChannelLike } from "../transport";
import type { Intent, SessionConfig, SessionConfigInput, SessionState, SessionStatus } from "../types";

/*
 * The security fixes @particle-academy/fancy-cowork made to its engine, on this copy of
 * it, plus what a remote peer can reach through a session.
 */
const host = (config: SessionConfigInput = {}): EngineHost => ({ identity: true, config: resolveConfig(config), members: () => true, authorize: () => true });
const two = (state: SessionStatus = "live"): SessionState =>
  createSessionState({ id: "s", state, starter: "a", participants: [{ ref: "a", route: "/" }, { ref: "b", route: "/" }], now: 0 });
/** The same state as a store hands it back: its maps are ordinary objects. */
const stored = (): SessionState => JSON.parse(JSON.stringify(two())) as SessionState;
const scroll: Intent = { kind: "scroll", y: 1 };
const app: Intent = { kind: "app", topic: "t", payload: 1 };
const IN_USE = { allow: false, reason: "cowork.denied.ref-in-use", status: 409 };
const NOT_MEMBER = { allow: false, reason: "cowork.denied.membership", status: 403 };

describe("one ref, one identity, on every operation", () => {
  const other = { from: "b", actingFor: "account:9", now: 1 };
  const operations = {
    activate: () => evaluateActivate(host(), two("requested"), other),
    consent: () => evaluateConsent(host({ subject: "b" }), two(), other),
    end: () => evaluateEnd(host(), two(), other),
    leave: () => evaluateLeave(host(), two(), other),
    follow: () => evaluateFollow(host(), two(), { ...other, target: "a" }),
    unfollow: () => evaluateFollow(host(), two(), { ...other, target: null }),
  };
  for (const [name, run] of Object.entries(operations)) {
    it(`${name} refuses another account on a live participant's ref`, async () => {
      const result = await run();
      expect(result.decision).toEqual(IN_USE);
      expect(result.events).toEqual([]);
    });
  }
});

describe("globs", () => {
  it("stay fast whatever the value and however many stars", () => {
    const started = performance.now();
    expect(globMatch("*a*a*a*b", `${"a".repeat(250)}c`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });
  it("mean what they meant", () => {
    const cases: Array<[string, string, boolean]> = [
      ["order.*", "order.1", true], ["order.*", "order.", true], ["order.*", "orders", false], ["a", "a", true], ["a", "ab", false],
      ["*", "", true], ["**", "x", true], ["ab*ba", "aba", false], ["ab*ba", "abba", true], ["*.card.*", "x.card.y", true],
      ["*ab*ab", "ab", false], ["a.c", "abc", false], ["a*", "a\nb", true], ["*a*b*c", "xaybzc", true], ["*b*a*c", "abc", false],
    ];
    for (const [glob, value, expected] of cases) expect([glob, value, globMatch(glob, value)]).toEqual([glob, value, expected]);
  });
});

describe("size limits cover everything that is relayed", () => {
  const big = "x".repeat(20_000);
  const send = (intent: unknown, envelope: Record<string, unknown> = {}) =>
    evaluateIntent(host(), two(), { from: "b", envelope: envelope as never, intent: intent as Intent, now: 1 });

  it("counts what sits beside an app payload", async () => {
    expect((await send({ ...app, extra: big })).decision).toEqual({ allow: false, reason: "cowork.denied.size", status: 413 });
    expect((await send({ ...app, payload: "x".repeat(16_000) })).decision).toEqual({ allow: true });
  });
  it("refuses a revision that is not a whole number, on every kind", async () => {
    for (const revision of [big, 1.5, -1, {}, true]) {
      expect((await send(app, { revision })).decision).toEqual({ allow: false, reason: "cowork.invalid.intent", status: 422 });
    }
    for (const revision of [0, 7, null, undefined]) expect((await send(app, { revision })).decision).toEqual({ allow: true });
  });
  it("keeps no route longer than 2048, nor one that is not text", async () => {
    const join = async (route: unknown) => (await evaluateJoin(host(), two(), { from: "c", route: route as string, now: 1 })).state.participants.c?.route;
    expect(await join(`/${"x".repeat(2047)}`)).toHaveLength(2048);
    for (const route of [`/${"x".repeat(2048)}`, 5, null, ["/x"]]) expect(await join(route)).toBe("/");
  });
});

describe("a name every object has is not a participant", () => {
  for (const ref of ["valueOf", "toString"]) {
    it(ref, async () => {
      const free = host({ control: { mode: "free" } });
      expect((await evaluateIntent(free, stored(), { from: "b", envelope: { view: ref, revision: 0 }, intent: scroll, now: 1 })).decision).toEqual(NOT_MEMBER);
      expect((await evaluateIntent(free, stored(), { from: ref, envelope: {}, intent: app, now: 1 })).decision).toEqual(NOT_MEMBER);
      expect((await evaluateFollow(host(), stored(), { from: "b", target: ref, now: 1 })).decision).toEqual(NOT_MEMBER);
      expect((await evaluateLeave(host(), stored(), { from: ref, now: 1 })).decision).toEqual(NOT_MEMBER);
      expect((await evaluateEnd(host(), stored(), { from: ref, now: 1 })).decision).toEqual(NOT_MEMBER);
      expect(holderOf(stored(), ref)).toEqual({ holder: ref, requests: [] });
      const joined = await evaluateJoin(host(), stored(), { from: ref, now: 1 });
      expect(joined.decision).toEqual({ allow: true });
      expect(joined.state.participants[ref]?.ref).toBe(ref);
      expect(() => resolveStack([ref as never])).toThrow(TypeError);
    });
  }
});

describe("a setting nobody knows", () => {
  const bad: Array<[string, unknown]> = [
    ["consent", { consent: "Accept" }],
    ["routing", { routing: "Direct" }],
    ["control.mode", { control: { mode: "Ranked" } }],
    ["control.scope", { control: { mode: "ranked", scope: "Session" } }],
  ];
  for (const [name, config] of bad) {
    it(`${name} throws, in the engine and when a session is created`, () => {
      expect(() => resolveConfig(config as SessionConfigInput)).toThrow(`\`${name}\``);
      const hub = createMemoryTransport();
      expect(() => createCoworkSession({ sessionId: "s", self: { ref: "a" }, transport: hub.connect({ ref: "a" }), config: config as SessionConfigInput, authorize: () => true })).toThrow(`\`${name}\``);
    });
  }
  it("absent, undefined or null is the default", () => {
    for (const none of [undefined, null]) {
      const config = resolveConfig({ consent: none, routing: none, control: none } as never);
      expect([config.consent, config.routing, config.control]).toEqual(["notify", "server", { mode: "baton" }]);
      expect(resolveConfig({ control: { mode: none } } as never).control).toEqual({ mode: "baton" });
    }
    expect(resolveConfig({ control: { mode: "ranked", scope: "session" } }).control).toEqual({ mode: "ranked", scope: "session" });
  });
  it("is refused by the engine too, for a config that skipped resolveConfig", async () => {
    const raw = (over: unknown): EngineHost => ({ ...host(), config: { ...resolveConfig(), ...(over as Partial<SessionConfig>) } });
    await expect(evaluateJoin(raw({ consent: "Accept" }), two(), { from: "c", now: 1 })).rejects.toThrow(TypeError);
    await expect(evaluateActivate(raw({ consent: "Accept" }), two("requested"), { from: "b", now: 1 })).rejects.toThrow(TypeError);
    const drive = { from: "b", envelope: { view: "a", revision: 0 }, intent: scroll, now: 1 };
    await expect(evaluateIntent(raw({ control: { mode: "Ranked" } }), two(), drive)).rejects.toThrow(TypeError);
    await expect(evaluateIntent(raw({ control: { mode: "ranked", scope: "Session" } }), two(), drive)).rejects.toThrow(TypeError);
  });
});

describe("what a remote peer can reach", () => {
  const sessions: CoworkSession[] = [];
  afterEach(() => { for (const s of sessions.splice(0)) s.destroy(); });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const follows = (s: CoworkSession) => Object.fromEntries(s.getSnapshot().peers.map((p) => [p.ref, p.follows]));

  async function direct(options: Partial<CoworkSessionOptions>) {
    const hub = createMemoryTransport();
    const refused: string[] = [];
    const messages: unknown[] = [];
    const s = createCoworkSession({
      sessionId: "s", self: { ref: "a" }, transport: hub.connect({ ref: "a" }), config: { control: { mode: "free" } }, authorize: () => true,
      blockInput: false, onRefused: (r) => refused.push(r.reason), onAppMessage: (m) => messages.push(m), ...options,
    });
    sessions.push(s);
    const peer = hub.connect({ ref: "b" });
    await settle();
    return { s, peer, refused, messages };
  }

  it("direct routing: a name every object has is not a peer to follow", async () => {
    const { s, peer, refused } = await direct({});
    await peer.send({ t: "hello", route: "/", revision: 0, follows: null });
    await peer.send({ t: "follow", target: "valueOf" });
    await settle();
    expect(follows(s)).toEqual({ a: null, b: null });
    expect(refused).toEqual(["cowork.denied.membership"]);
  });

  it("direct routing: an oversized app frame is refused at the receiver", async () => {
    const { peer, refused, messages } = await direct({});
    await peer.send({ t: "intent", envelope: { id: "1" }, intent: { ...app, extra: "x".repeat(20_000) } as Intent });
    await settle();
    expect([messages, refused]).toEqual([[], ["cowork.denied.size"]]);
  });

  it("direct routing: a long handle cannot hold the page in a mask", async () => {
    const { peer, refused } = await direct({ config: { control: { mode: "free" }, limits: { mask: ["*a*a*a*b"] } } });
    const started = performance.now();
    await peer.send({ t: "intent", envelope: { id: "1", view: "b", revision: 0 }, intent: { kind: "field", handle: `${"a".repeat(250)}c`, value: 1 } });
    await settle();
    expect(performance.now() - started).toBeLessThan(300);
    expect(refused).toEqual([]);
  });

  it("server routing: a peer acting for another account can still follow and leave", async () => {
    let whisper: ((data: unknown, meta?: { userId?: string }) => void) | undefined;
    let here: ((members: unknown[]) => void) | undefined;
    let leaving: ((member: unknown) => void) | undefined;
    let listed = ["a", "b"];
    const channel: PresenceChannelLike = {
      here: (cb) => { here = cb; }, joining: () => undefined, leaving: (cb) => { leaving = cb; }, whisper: () => undefined,
      listenForWhisper: (_event, cb) => { whisper = cb; }, listen: () => undefined, stopListening: () => undefined,
    };
    const refused: string[] = [];
    const body = () => ({ session: { participants: listed.map((ref) => ({ ref, route: "/", revision: 0, follows: null, ...(ref === "b" ? { actingFor: "account:9" } : {}) })) } });
    const s = createCoworkSession({
      sessionId: "s", self: { ref: "a" }, config: { control: { mode: "free" } }, authorize: () => true, blockInput: false, onRefused: (r) => refused.push(r.reason),
      transport: createServerTransport({ sessionId: "s", self: "a", channel, fetch: async () => ({ ok: true, status: 200, json: async () => body() }) as unknown as Response }),
    });
    sessions.push(s);
    await settle();
    expect(follows(s)).toEqual({ a: null, b: null });
    // Known from the re-sync, which is where its account comes from, before presence speaks.
    here?.([{ ref: "a" }, { ref: "b" }]);
    await settle();
    whisper?.({ v: 1, frame: { t: "follow", target: "a" } }, { userId: "b" });
    await settle();
    expect(follows(s)).toEqual({ a: null, b: "a" });
    expect(refused).toEqual([]);
    listed = ["a"];
    leaving?.({ ref: "b" });
    await settle();
    expect(follows(s)).toEqual({ a: null });
  });
});

describe("a config given as a function", () => {
  const settle = () => new Promise((done) => setTimeout(done, 20));
  const make = (config: CoworkSessionOptions["config"], over: Partial<CoworkSessionOptions> = {}) => {
    const hub = createMemoryTransport();
    return { hub, s: createCoworkSession({ sessionId: "s", self: { ref: "a" }, transport: hub.connect({ ref: "a" }), config, authorize: () => true, blockInput: false, ...over }) };
  };

  it("is not called while the session is created, so it may read what is not ready yet", async () => {
    const { s } = make(() => settings);
    const settings: SessionConfigInput = { control: { mode: "free" } };
    expect(s.getSnapshot().configured).toBe(true);
    s.destroy();
  });

  it("still fails clearly on a setting nobody knows, at the first use", async () => {
    const { s } = make(() => ({ control: { mode: "Free" } }) as never);
    expect(() => s.getSnapshot()).toThrow("`control.mode`");
    await expect(s.reportVisit("/x")).rejects.toThrow("`control.mode`");
    s.destroy();
  });

  it("says so once, on the console, where nobody is waiting for an answer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const loose: unknown[] = [];
    const onLoose = (reason: unknown) => void loose.push(reason);
    process.on("unhandledRejection", onLoose);
    try {
      const { hub, s } = make(() => ({ control: { mode: "Free" } }) as never);
      const peer = hub.connect({ ref: "b" });
      await settle();
      await peer.send({ t: "hello", route: "/", revision: 0, follows: null });
      await peer.send({ t: "intent", envelope: { id: "1" }, intent: app });
      s.moveCursor({ x: 1, y: 1 });
      await settle();
      expect(loose).toEqual([]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]!.map(String).join(" ")).toContain("`control.mode`");
      s.destroy();
    } finally {
      process.off("unhandledRejection", onLoose);
      error.mockRestore();
    }
  });
});

describe("what a rank, a target and an intent may be", () => {
  it("a rank may come from a class or a proxy", async () => {
    const blocked = async (rank: unknown) => {
      const ranked = host({ control: { mode: "ranked", rank } as never });
      const first = await evaluateIntent(ranked, two(), { from: "a", envelope: { view: "b", revision: 0 }, intent: scroll, now: 1 });
      return !(await evaluateIntent(ranked, first.state, { from: "b", envelope: { view: "b", revision: 0 }, intent: scroll, now: 2 })).decision.allow;
    };
    expect(await blocked(Object.create({ a: 2, b: 1 }))).toBe(true);
    expect(await blocked(new Proxy({}, { get: (_target, key) => (key === "a" ? 2 : 1) }))).toBe(true);
    expect(await blocked({})).toBe(false);
  });

  it("a follow target is a ref or null", async () => {
    for (const target of [["a"], 5, {}, true, "", "__proto__"]) {
      expect((await evaluateFollow(host(), two(), { from: "b", target: target as never, now: 1 })).decision).toEqual({ allow: false, reason: "cowork.invalid.intent", status: 422 });
    }
    expect((await evaluateFollow(host(), two(), { from: "b", target: "a", now: 1 })).decision.allow).toBe(true);
  });

  it("an intent nests at most 62 levels", async () => {
    const send = async (depth: number) =>
      (await evaluateIntent(host(), two(), { from: "b", envelope: {}, intent: { ...app, payload: JSON.parse(`${"[".repeat(depth)}${"]".repeat(depth)}`) } as Intent, now: 1 })).decision;
    expect((await send(61)).allow).toBe(true);
    for (const depth of [62, 5000]) expect(await send(depth)).toEqual({ allow: false, reason: "cowork.invalid.intent", status: 422 });
  });
});

describe("a time that is not a number", () => {
  const options = { sessionId: "s", self: { ref: "a" }, authorize: () => true, config: { consent: "none" as const } };
  const channel = {} as PresenceChannelLike;
  for (const value of [NaN, Infinity, -1, "abc"] as number[]) {
    it(`is refused when it is given: ${value}`, () => {
      for (const name of ["stuckAfterMs", "adapterTimeoutMs", "idleAfterMs", "cursorIntervalMs", "followEchoMs", "heartbeatMs"]) {
        expect(() => createCoworkSession({ ...options, transport: createMemoryTransport().connect({ ref: "a" }), [name]: value } as unknown as CoworkSessionOptions)).toThrow(
          new TypeError(`cowork config: \`${name}\` must be a number, 0 or more.`),
        );
      }
      expect(() => createServerTransport({ sessionId: "s", self: "a", channel, fetch: vi.fn(), requestTimeoutMs: value })).toThrow("`requestTimeoutMs` must be a number, 0 or more.");
      expect(() => bindCoworkDom({ reportField: vi.fn() }, { throttleMs: value })).toThrow("`throttleMs` must be a number, 0 or more.");
    });
  }
});
