import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SseRelayTransport } from "../sse-relay";
import { peerPost, peerUnregister, type PeerPostOptions } from "./peer-post";

const peer = vi.hoisted(() => ({ supports: true, hasPost: true, hasUnregister: true, posts: [] as string[], options: undefined as Record<string, unknown> | undefined }));
vi.mock("@particle-academy/fancy-cf-relay", () => ({
  get supportsHeaderTokens() { return peer.supports; },
  createRelayChannel: (options: Record<string, unknown>) => {
    peer.options = options;
    return {
      start: async () => {}, stop: () => {},
      ...(peer.hasUnregister ? { unregister: peerUnregister(options as unknown as PeerPostOptions) } : {}),
      ...(peer.hasPost ? { postFrame: (body: string, signal?: AbortSignal) => {
        peer.posts.push(body); return peerPost(options as unknown as PeerPostOptions)(body, signal);
      } } : {}),
    };
  },
}));
const TOKEN = "made-up-browser-header-token";
beforeEach(() => { peer.supports = true; peer.hasPost = true; peer.hasUnregister = true; peer.posts = []; peer.options = undefined; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("browser relay header contract", () => {
  it("requires the peer's header mode and posts the token only in Authorization", async () => {
    const fetch = vi.fn(async () => new Response("{}"));
    const transport = new SseRelayTransport({ baseUrl: "/relay", sessionId: "header-session", token: TOKEN, fetch });
    transport.start();
    await vi.waitFor(() => expect(peer.options).toBeDefined());
    expect(peer.options!.tokenTransport).toBe("header");
    expect(peer.options!.allowQueryFallback).toBe(false);
    (peer.options!.onOpen as () => void)();
    transport.send({ jsonrpc: "2.0", method: "notifications/example" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/relay/header-session/outbox");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(init.redirect).toBe("manual");
    expect(peer.posts).toEqual([JSON.stringify({ jsonrpc: "2.0", method: "notifications/example" })]);
    transport.close();
  });

  it("passes explicit compatibility to the peer and keeps its authentication explanation", async () => {
    const errors: Error[] = [];
    const transport = new SseRelayTransport({ baseUrl: "/relay", sessionId: "header-session", token: TOKEN,
      allowQueryFallback: true, onReceiveError: (error) => errors.push(error),
    });
    transport.start();
    await vi.waitFor(() => expect(peer.options).toBeDefined());
    expect(peer.options!.allowQueryFallback).toBe(true);
    const error = new Error("relay refused authentication (HTTP 401); allowQueryFallback cannot override a Bearer challenge");
    (peer.options!.onError as (error: Error) => void)(error);
    expect(errors).toEqual([error]);
    transport.close();
  });

  it("refuses a stale peer that advertises headers but lacks the shared posting API", async () => {
    peer.hasPost = false;
    const errors: Error[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    const transport = new SseRelayTransport({ baseUrl: "/relay", sessionId: "header-session", token: TOKEN,
      onReceiveError: (error) => errors.push(error),
    });
    transport.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].message).not.toContain(TOKEN);
    transport.close();
  });

  it("refuses a stale peer that cannot share session teardown authentication", async () => {
    peer.hasUnregister = false;
    const errors: Error[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    const transport = new SseRelayTransport({ baseUrl: "/relay", sessionId: "header-session", token: TOKEN,
      onReceiveError: (error) => errors.push(error),
    });
    transport.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].message).toContain(">=0.5.0");
    expect(errors[0].message).not.toContain(TOKEN);
    transport.close();
  });

  it("names explicit compatibility in a send-side 401 without changing its error metadata", async () => {
    const errors: Array<{ message: string; code: string; status?: number; attempts: number }> = [];
    const transport = new SseRelayTransport({ baseUrl: "/relay", sessionId: "header-session", token: TOKEN,
      fetch: async () => new Response("{}", { status: 401 }), onError: (error) => errors.push(error),
    });
    transport.start();
    await vi.waitFor(() => expect(peer.options).toBeDefined());
    (peer.options!.onOpen as () => void)();
    transport.send({ jsonrpc: "2.0", method: "notifications/example" });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({ code: "rejected", status: 401, attempts: 1 });
    expect(errors[0].message).toContain("allowQueryFallback");
    expect(errors[0].message).not.toContain(TOKEN);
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
