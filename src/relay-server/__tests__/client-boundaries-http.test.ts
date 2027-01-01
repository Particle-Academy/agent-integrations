// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { call, openStream, post, register, startRelay, TOKEN, until, type RunningRelay, type Stream } from "./http";

let running: RunningRelay | undefined;
const streams: Stream[] = [];
afterEach(async () => { streams.splice(0).forEach((stream) => stream.close()); await running?.close(); running = undefined; });
async function relay(strict?: boolean) {
  running = await startRelay({ requireClientLabel: strict }); await register(running.base, "example-session"); return running.base;
}
async function stream(base: string, direction: string, client?: string) {
  const result = await openStream(`${base}/example-session/events?token=${TOKEN}&direction=${direction}${client === undefined ? "" : `&client=${encodeURIComponent(client)}`}`);
  streams.push(result); return result;
}
const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };

describe("maintenance relay label HTTP contract", () => {
  it("keeps an untouched client's legacy wire working with the switch off", async () => {
    const base = await relay(); const page = await stream(base, "inbound"); const client = await stream(base, "outbound");
    expect(page.status).toBe(200); expect(client.status).toBe(200);
    expect((await post(`${base}/example-session/inbox?token=${TOKEN}`, request)).status).toBe(200);
    expect(await until(() => page.frames().some((frame) => (frame as { method?: string }).method === "tools/list"))).toBe(true);
    const received = page.frames().find((frame) => (frame as { method?: string }).method === "tools/list") as { id: unknown };
    expect(received).toEqual(request);
    const response = { jsonrpc: "2.0", id: received.id, result: "ok" };
    expect((await post(`${base}/example-session/outbox?token=${TOKEN}`, response)).status).toBe(200);
    expect(await until(() => client.frames().length === 1)).toBe(true); expect(client.frames()).toEqual([response]);
  });

  it("uses the fixed label-required code for a refused send and SSE subscription", async () => {
    const base = await relay(true); const result = await post(`${base}/example-session/inbox?token=${TOKEN}`, request);
    expect(result.status).toBe(400); expect(result.json.error).toBe("client_label_required"); expect(result.json.message).toMatch(/update.*client.*label/i);
    expect(result.body).not.toContain(TOKEN); expect(result.body).not.toContain(base);
    const refused = await stream(base, "outbound"); expect(refused.status).toBe(400); await refused.ended;
    expect(JSON.parse(refused.text()).error).toBe("client_label_required");
    expect(JSON.parse(refused.text()).message).toMatch(/update.*client.*label/i);
    expect((await stream(base, "inbound")).status).toBe(200);
  });

  it("forwards each real labelled request and reply only to its own client", async () => {
    const base = await relay(true); const page = await stream(base, "inbound"); const first = await stream(base, "outbound", "first"); const second = await stream(base, "outbound", "second");
    expect(first.status).toBe(200); expect(second.status).toBe(200);
    for (const client of ["first", "second"]) expect((await post(`${base}/example-session/inbox?token=${TOKEN}&client=${client}`, request)).status).toBe(200);
    const calls = () => page.frames().filter((frame) => (frame as { method?: string }).method === "tools/list") as { id: unknown }[];
    expect(await until(() => calls().length === 2)).toBe(true); expect(calls()[0]!.id).not.toEqual(calls()[1]!.id);
    for (let i = 0; i < 2; i++) expect((await post(`${base}/example-session/outbox?token=${TOKEN}`, { jsonrpc: "2.0", id: calls()[i]!.id, result: i })).status).toBe(200);
    expect(await until(() => first.frames().length === 1 && second.frames().length === 1)).toBe(true);
    expect(first.frames()).toEqual([{ jsonrpc: "2.0", id: 1, result: 0 }]); expect(second.frames()).toEqual([{ jsonrpc: "2.0", id: 1, result: 1 }]);
  });

  it("never forwards a strict unlabelled refusal, so one labelled retry executes once", async () => {
    const base = await relay(true); const page = await stream(base, "inbound");
    expect((await post(`${base}/example-session/inbox?token=${TOKEN}`, request)).json.error).toBe("client_label_required");
    const client = await stream(base, "outbound", "retry"); expect(client.status).toBe(200);
    expect((await post(`${base}/example-session/inbox?token=${TOKEN}&client=retry`, request)).status).toBe(200);
    expect(await until(() => page.frames().filter((frame) => (frame as { method?: string }).method === "tools/list").length === 1)).toBe(true);
    const received = page.frames().filter((frame) => (frame as { method?: string }).method === "tools/list"); expect(received).toHaveLength(1);
  });
});
