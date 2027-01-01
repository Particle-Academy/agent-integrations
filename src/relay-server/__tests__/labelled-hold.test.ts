// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { RelayBroker } from "../core";

const TOKEN = "example_relay_token_123456789";
const brokers: RelayBroker[] = [];
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
afterEach(() => { for (const broker of brokers.splice(0)) broker.dispose(); });

it("keeps the released no-reader drop for unlabelled traffic", async () => {
  const broker = new RelayBroker({ reapIntervalMs: 0 }); brokers.push(broker); broker.register("example-session", TOKEN);
  broker.outbox("example-session", TOKEN, '{"jsonrpc":"2.0","id":1,"result":"legacy"}');
  expect(broker.queuedBytes).toBe(0);
  const sub = broker.subscribe("example-session", TOKEN, "outbound"); if (!sub.ok) throw new Error(sub.reason);
  const received: string[] = []; void (async () => { for await (const raw of sub.frames) received.push(raw); })();
  await turn(); expect(received).toEqual([]);
});

it("releases empty addressed queues after trimming and on session end", async () => {
  const broker = new RelayBroker({ reapIntervalMs: 0, maxQueuedBytesPerSession: 3000, maxQueuedBytes: 6000 }); brokers.push(broker); broker.register("example-session", TOKEN);
  const page = broker.subscribe("example-session", TOKEN, "inbound"); if (!page.ok) throw new Error(page.reason);
  const calls: { id: unknown }[] = [];
  void (async () => { for await (const raw of page.frames) { const frame = JSON.parse(raw); if (frame.method === "tools/call") calls.push(frame); } })();
  for (let i = 0; i < 50; i++) {
    const client = `client-${i}`; const sub = broker.subscribe("example-session", TOKEN, "outbound", { client }); if (!sub.ok) throw new Error(sub.reason);
    expect(broker.inbox("example-session", TOKEN, '{"jsonrpc":"2.0","id":1,"method":"tools/call"}', { client })).toBe(true);
    await turn(); sub.unsubscribe();
    expect(broker.outbox("example-session", TOKEN, JSON.stringify({ jsonrpc: "2.0", id: calls[i]!.id, result: "x".repeat(1000) }))).toBe(true); await turn();
  }
  expect(broker.queuedBytes).toBeLessThanOrEqual(3000);
  const held = (broker as unknown as { held: Map<string, Map<string, { length: number }>> }).held;
  for (const list of held.get("example-session")!.values()) expect(list.length).toBeGreaterThan(0);
  expect(broker.unregister("example-session", TOKEN)).toBe(true); expect(held.size).toBe(0); expect(broker.queuedBytes).toBe(0);
});
