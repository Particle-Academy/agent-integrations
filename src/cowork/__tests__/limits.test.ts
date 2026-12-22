import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import * as cowork from "../index";
import { DEFAULT_CONFIG, createSessionState, evaluateIntent, isSameOriginPath, resolveConfig, type Intent, type SessionConfigInput } from "../index";
import { FIXTURES_PATH, sha256 } from "./fixtures";

/*
 * What a visit may carry, how route rules read a route, and which intents a rule covers:
 * one list of cases in the PHP, Node, browser and Python engines, pinned in each.
 */
const RAW = readFileSync(FIXTURES_PATH.replace("cowork-v1", "cowork-limits-v1"));
const CASES = JSON.parse(RAW.toString("utf8")) as {
  urls: Array<{ url: string; opens: string | null; accepted: boolean }>;
  rules: Array<{ glob: string; route: string; matches: boolean }>;
  limits: Array<{ name: string; route: string; limits: SessionConfigInput["limits"]; intent: Intent; allowed: boolean }>;
  channels: Array<{ ref: string; channel: string }>;
  config: Array<{ config: SessionConfigInput; resolved?: object; error?: string }>;
};

async function decide(route: string, limits: SessionConfigInput["limits"], intent: Intent) {
  const config = resolveConfig({ limits, control: { mode: intent.kind === "control" ? "baton" : "free" } });
  const state = createSessionState({ id: "s", state: "live", starter: "a", participants: [{ ref: "a", route }, { ref: "b", route }], now: 0 });
  const viewless = ["app", "cursor", "activity"].includes(intent.kind);
  const host = { identity: true, config, members: () => true, authorize: () => true };
  return (await evaluateIntent(host, state, { from: "b", envelope: viewless ? {} : { view: "b", revision: 0 }, intent, now: 1 })).decision;
}

describe("the shared limits cases", () => {
  it("are the pinned file, byte for byte", () => {
    expect(sha256(RAW)).toBe("81ee61fc2e838de314628113e5d169795b7e932e4984a5c7d117fc8c50675328");
  });
  for (const { url, opens, accepted } of CASES.urls) {
    it(`url ${url}`, async () => {
      const parsed = new URL(url, "https://example.com");
      expect(parsed.origin === "https://example.com" ? parsed.pathname : null).toBe(opens);
      expect(isSameOriginPath(url)).toBe(accepted);
      expect(await decide("/", {}, { kind: "visit", url })).toEqual(accepted ? { allow: true } : { allow: false, reason: "cowork.denied.origin", status: 422 });
    });
  }
  for (const { glob, route, matches } of CASES.rules) {
    it(`rule ${glob} on ${route}`, async () => {
      const visit: Intent = { kind: "visit", url: route };
      expect((await decide("/", { deny: [{ routes: [glob] }] }, visit)).allow).toBe(!matches);
      expect((await decide("/", { allow: [{ routes: [glob] }] }, visit)).allow).toBe(matches);
      expect((await decide(route, { deny: [{ routes: [glob] }] }, { kind: "scroll", y: 1 })).allow).toBe(!matches);
    });
  }
  for (const { name, route, limits, intent, allowed } of CASES.limits) {
    it(name, async () => {
      expect(await decide(route, limits, intent)).toEqual(allowed ? { allow: true } : { allow: false, reason: "cowork.denied.limit", status: 403 });
    });
  }
  it("channels: every ref has its own name, in the protocol's characters", () => {
    for (const { ref, channel } of CASES.channels) expect(cowork.participantChannel(ref)).toBe(channel);
    expect(new Set(CASES.channels.map((c) => c.channel)).size).toBe(CASES.channels.length);
  });
  for (const { config, resolved, error } of CASES.config) {
    it(`config ${JSON.stringify(config)}`, () => {
      if (error !== undefined) expect(() => resolveConfig(config)).toThrow(new TypeError(error));
      else expect(resolveConfig(config)).toMatchObject(resolved!);
    });
  }
  it("config: what JSON cannot hold is no limit either, and undefined is the default", () => {
    for (const value of [NaN, Infinity, "10", 10n]) {
      expect(() => resolveConfig({ rate: { intentsPerSecond: value as number } })).toThrow("`rate.intentsPerSecond`");
      expect(() => resolveConfig({ maxParticipants: value as number })).toThrow("`maxParticipants`");
    }
    const none = undefined as never;
    const config = resolveConfig({
      subject: none,
      maxParticipants: none,
      rate: { intentsPerSecond: none },
      size: { intentBytes: none },
      limits: { deny: none, allow: [{ kinds: none, routes: ["/a"] }] },
      control: { mode: "ranked", idleMs: none },
    });
    expect(config).toEqual({ ...DEFAULT_CONFIG, control: { mode: "ranked" }, limits: { ...DEFAULT_CONFIG.limits, allow: [{ routes: ["/a"] }] } });
  });
});
