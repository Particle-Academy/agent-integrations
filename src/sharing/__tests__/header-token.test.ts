import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SseRelayTransport } from "../sse-relay";

const peer = vi.hoisted(() => ({ supports: true, options: undefined as Record<string, unknown> | undefined }));
vi.mock("@particle-academy/fancy-cf-relay", () => ({
  get supportsHeaderTokens() { return peer.supports; },
  createRelayChannel: (options: Record<string, unknown>) => {
    peer.options = options;
    return { start: async () => {}, stop: () => {} };
  },
}));
const TOKEN = "made-up-browser-header-token";
beforeEach(() => { peer.supports = true; peer.options = undefined; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("browser relay header contract", () => {
  it("requires the peer's header mode and posts the token only in Authorization", async () => {
    const fetch = vi.fn(async () => new Response("{}"));
    const transport = new SseRelayTransport({ baseUrl: "/relay", sessionId: "header-session", token: TOKEN, fetch });
    transport.start();
    await vi.waitFor(() => expect(peer.options).toBeDefined());
    expect(peer.options!.tokenTransport).toBe("header");
    (peer.options!.onOpen as () => void)();
    transport.send({ jsonrpc: "2.0", method: "notifications/example" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/relay/header-session/outbox");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(init.redirect).toBe("manual");
    transport.close();
  });

  it("refuses an older peer before opening or posting, with a credential-free explanation", async () => {
    peer.supports = false;
    const errors: Error[] = [];
    const EventSource = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("EventSource", EventSource);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const transport = new SseRelayTransport({
      baseUrl: "https://relay.example.test/private-address", sessionId: "header-session", token: TOKEN,
      fetch, onReceiveError: (error) => errors.push(error),
    });
    transport.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].message).toContain("header-capable");
    expect(errors[0].message).not.toContain(TOKEN);
    expect(errors[0].message).not.toContain("https://relay.example.test/private-address");
    expect(peer.options).toBeUndefined();
    expect(EventSource).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    transport.close();
  });
});
