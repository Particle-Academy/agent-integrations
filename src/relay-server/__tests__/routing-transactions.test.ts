import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestRouting } from "../request-routing";
import { idKey } from "../rpc-fields";

const clients = new Set(["label:first", "label:second"]);
const call = (id: number, progress = id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { _meta: { progressToken: progress } } });
function accepted<T>(plan: { ok: true; value: T; commit(): void; rollback(): void } | { ok: false }) {
  if (!plan.ok) throw new Error("unexpected refusal");
  return plan;
}
const request = (routing: RequestRouting, id: number, owner = "first", scoped = true) => {
  const plan = accepted(routing.inbound("session", call(id), owner, scoped)); plan.commit();
  return JSON.parse(plan.value!) as { id: string; params: { _meta: { progressToken: string } } };
};
const response = (id: string) => ({ jsonrpc: "2.0", id, result: "done" });

afterEach(() => vi.useRealTimers());

describe("routing transactions", () => {
  it("rolls back every addition when a later call in the batch exceeds capacity", () => {
    const routing = new RequestRouting({ maxPendingRequests: 2 });
    const original = request(routing, 1); const bytes = routing.bytes;
    expect(routing.inbound("session", `[${call(2)},${call(3)}]`, "first", true)).toEqual({ ok: false, reason: "pending_request_limit" });
    expect(routing.bytes).toBe(bytes);
    const answer = accepted(routing.outbound("session", JSON.stringify(response(original.id)), clients, false));
    expect(answer.value).toEqual([{ to: "label:first", payload: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "done" }) }]);
    answer.commit(); expect(routing.bytes).toBe(0);
    request(routing, 2); request(routing, 3);
  });

  it("restores both owners and their progress indexes when delivery cannot commit", () => {
    const routing = new RequestRouting({}); const first = request(routing, 1); const second = request(routing, 1, "second");
    const bytes = routing.bytes; const raw = JSON.stringify([response(first.id), response(second.id)]);
    const refused = accepted(routing.outbound("session", raw, clients, false)); expect(routing.bytes).toBe(0); refused.rollback();
    expect(routing.bytes).toBe(bytes);
    for (const [owner, item] of [["first", first], ["second", second]] as const) {
      const progress = accepted(routing.outbound("session", JSON.stringify({ method: "notifications/progress", params: { progressToken: item.params._meta.progressToken, progress: 1 } }), clients, false));
      expect(progress.value).toEqual([{ to: `label:${owner}`, payload: JSON.stringify({ method: "notifications/progress", params: { progressToken: 1, progress: 1 } }) }]); progress.commit();
    }
    const retry = accepted(routing.outbound("session", raw, clients, false));
    expect(retry.value.map((delivery) => delivery.to)).toEqual(["label:first", "label:second"]); retry.commit(); expect(routing.bytes).toBe(0);
  });

  it("restores a best-effort legacy entry evicted by an unforwarded scoped call", () => {
    const routing = new RequestRouting({ maxPendingRequests: 1 }); accepted(routing.inbound("session", call(1), undefined, false)).commit(); const bytes = routing.bytes;
    const plan = accepted(routing.inbound("session", call(2), "second", true)); plan.rollback(); expect(routing.bytes).toBe(bytes);
    const reply = accepted(routing.outbound("session", JSON.stringify({ jsonrpc: "2.0", id: 1, result: "kept" }), clients, false));
    expect(reply.value).toEqual([{ to: "legacy", payload: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "kept" }) }]);
    reply.commit(); expect(routing.bytes).toBe(0);
  });

  it("keeps a disconnected human approval pending for almost four hours by default", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const routing = new RequestRouting({}); const first = request(routing, 1);
    vi.advanceTimersByTime(4 * 60 * 60 * 1000 - 1);
    const reply = accepted(routing.outbound("session", JSON.stringify(response(first.id)), new Set(), false));
    expect(reply.value[0]?.to).toBe("label:first"); expect(JSON.parse(reply.value[0]!.payload).id).toBe(1); reply.commit();
    const expired = request(routing, 2); vi.advanceTimersByTime(4 * 60 * 60 * 1000);
    const late = accepted(routing.outbound("session", JSON.stringify(response(expired.id)), clients, false)); expect(late.value).toEqual([]); late.commit();
  });

  it("gives strict host calls their own capacity without consuming client slots", () => {
    const routing = new RequestRouting({ maxPendingRequests: 1 }); const only = new Set(["label:first"]);
    const host = accepted(routing.outbound("session", call(10), only, true)); host.commit();
    const first = request(routing, 1);
    expect(routing.inbound("session", call(2), "first", true)).toEqual({ ok: false, reason: "pending_request_limit" });
    const hostReply = accepted(routing.inbound("session", JSON.stringify({ id: 10, result: "host" }), "first", true, true));
    expect(hostReply.value).toBe(JSON.stringify({ id: 10, result: "host" })); hostReply.commit();
    const clientReply = accepted(routing.outbound("session", JSON.stringify(response(first.id)), only, true)); expect(clientReply.value).toHaveLength(1); clientReply.commit(); expect(routing.bytes).toBe(0);
  });

  it("refuses a new strict host call rather than evicting an unanswered approval", () => {
    const routing = new RequestRouting({ maxPendingRequests: 1 }); const only = new Set(["label:first"]);
    const first = accepted(routing.outbound("session", call(10), only, true)); first.commit(); const bytes = routing.bytes;
    expect(routing.outbound("session", call(11), only, true)).toEqual({ ok: false, reason: "pending_request_limit" });
    expect(routing.bytes).toBe(bytes);
    const reply = accepted(routing.inbound("session", JSON.stringify({ id: 10, result: "approved" }), "first", true, true));
    expect(reply.value).toBe(JSON.stringify({ id: 10, result: "approved" })); reply.commit(); expect(routing.bytes).toBe(0);
  });
});

describe("exact numeric request ids", () => {
  it.each([
    ["0", "-0"], ["0", "0.000e-999999999999999999999"], ["1", "1.000e+000"], ["100", "1e2"], ["0.01", "1e-2"],
    ["-12.3400", "-1234e-2"], ["9007199254740993", "90071992547409930e-1"],
    ["10e999999999999999999999", "1e1000000000000000000000"],
    ["1.0e-999999999999999999999", "1e-999999999999999999999"],
    ["0.1e-999999999999999999999", "1e-1000000000000000000000"],
    ["10e-1000000000000000000000", "1e-999999999999999999999"],
  ])("matches equivalent decimal ids %s and %s", (left, right) => expect(idKey(left)).toBe(idKey(right)));

  it("keeps string, null, zero and distinct large numeric ids separate", () => {
    expect(new Set(['"1"', "1", "null", "0", '""', "9007199254740992", "9007199254740993"].map(idKey)).size).toBe(7);
  });

  it("agrees with an independent integer reference on 600 decimal spellings", () => {
    for (let i = 1; i <= 600; i++) {
      const coefficient = BigInt(i * 7919); const fraction = i % 6; const zeros = i % 5; const exponent = (i % 23) - 11;
      const sign = i % 2 ? "-" : "";
      const digits = coefficient.toString().padStart(fraction + 1, "0");
      const raw = `${sign}${digits.slice(0, digits.length - fraction)}${fraction ? `.${digits.slice(-fraction)}` : ""}${"0".repeat(zeros)}e${exponent}`;
      const number = coefficient * 10n ** BigInt(zeros); let significant = number; let power = exponent - (fraction ? fraction + zeros : 0);
      while (significant % 10n === 0n) { significant /= 10n; power++; }
      expect(idKey(raw)).toBe(`n:${sign}${significant}e${power}`);
    }
  });
});
