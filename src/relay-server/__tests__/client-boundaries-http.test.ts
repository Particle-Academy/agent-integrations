import { afterEach, describe, expect, it } from "vitest";
import { parseRelayArgs } from "../args";
import { call, openStream, post, register, startRelay, TOKEN, type RunningRelay } from "./http";

let running: RunningRelay | undefined;
afterEach(async () => { await running?.close(); running = undefined; });
async function relay(strict?: boolean) {
  running = await startRelay({ requireClientLabel: strict }); await register(running.base, "example-session"); return running.base;
}
const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };

describe("relay client label HTTP and CLI options", () => {
  it("preserves an unmodified client's send and receive with the switch off", async () => {
    const base = await relay();
    expect((await call(`${base}/example-session/poll?token=${TOKEN}&direction=outbound&wait=0`)).status).toBe(200);
    expect((await post(`${base}/example-session/inbox?token=${TOKEN}`, request)).status).toBe(200);
  });

  it("explains an unlabelled send refusal without echoing the address or token", async () => {
    const base = await relay(true); const result = await post(`${base}/example-session/inbox?token=${TOKEN}`, request);
    expect(result.status).toBe(400); expect(result.json.error).toBe("client_label_required");
    expect(result.json.message).toMatch(/update.*client.*label/i); expect(result.body).not.toContain(TOKEN); expect(result.body).not.toContain(base);
  });

  it("refuses unlabelled polling and streaming but lets the browser host receive", async () => {
    const base = await relay(true);
    const poll = await call(`${base}/example-session/poll?token=${TOKEN}&direction=outbound&wait=0`);
    expect(poll.status).toBe(400); expect(poll.json.error).toBe("client_label_required"); expect(poll.json.message).toMatch(/update.*client.*label/i);
    const stream = await openStream(`${base}/example-session/events?token=${TOKEN}&direction=outbound`);
    try { await stream.ended; expect(stream.status).toBe(400); expect(stream.text()).toMatch(/update.*client.*label/i); expect(JSON.parse(stream.text()).error).toBe("client_label_required"); } finally { stream.close(); }
    expect((await call(`${base}/example-session/poll?token=${TOKEN}&wait=0`)).status).toBe(200);
  });

  it("accepts labelled send and receive with the switch on", async () => {
    const base = await relay(true);
    expect((await call(`${base}/example-session/poll?token=${TOKEN}&direction=outbound&wait=0&client=example-client`)).status).toBe(200);
    expect((await post(`${base}/example-session/inbox?token=${TOKEN}&client=example-client`, request)).status).toBe(200);
  });

  it("defaults the CLI switch off and accepts the switch and pending limits from flags or env", () => {
    const defaults = parseRelayArgs([], {}); expect(defaults.ok && defaults.config.requireClientLabel).toBe(false);
    const flags = parseRelayArgs(["--require-client-label", "true", "--max-pending-requests", "300", "--max-pending-request-bytes", "65536", "--pending-request-ttl-ms", "60000"], {});
    expect(flags.ok && flags.config).toMatchObject({ requireClientLabel: true, maxPendingRequests: 300, maxPendingRequestBytes: 65536, pendingRequestTtlMs: 60000 });
    const env = parseRelayArgs([], { REQUIRE_CLIENT_LABEL: "true" }); expect(env.ok && env.config.requireClientLabel).toBe(true);
    expect(parseRelayArgs(["--require-client-label", "maybe"], {}).ok).toBe(false);
  });
});
