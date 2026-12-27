// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "../../../test-dom";
import { SharedWhiteboard } from "../SharedWhiteboard";
import { peerPost, peerUnregister, type PeerPostOptions } from "../../../sharing/__tests__/peer-post";

/**
 * The board subscribed to its session twice: once to run the agent's calls, once to
 * log them. The relay gives the frames it held to the FIRST subscriber only, and the
 * log's stream opened first, so an early `tools/call` was logged and never run.
 */

vi.mock("@particle-academy/fancy-cf-relay", () => ({
  supportsHeaderTokens: true,
  createRelayChannel: (options: PeerPostOptions & { onOpen(): void; onFrame(raw: string): void; onError(): void }) => {
    let stream: FakeEventSource;
    return {
      postFrame: peerPost(options),
      unregister: peerUnregister(options),
      start: async () => {
        stream = new FakeEventSource(options.baseUrl);
        stream.addEventListener("open", () => options.onOpen());
        stream.addEventListener("mcp", (event) => options.onFrame((event as { data: string }).data));
        stream.addEventListener("error", () => options.onError());
      },
      stop: () => stream?.close(),
    };
  },
}));

class FakeEventSource {
  static all: FakeEventSource[] = [];
  private listeners: Record<string, (ev: unknown) => void> = {};
  constructor(public url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, listener: (ev: unknown) => void) {
    this.listeners[type] = listener;
  }
  fire(type: string, data?: unknown) {
    this.listeners[type]?.({ data: JSON.stringify(data) });
  }
  close() {}
}

const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{"ok":true}', { status: 200 }));

beforeEach(() => {
  FakeEventSource.all = [];
  fetchMock.mockClear();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("subscribes once, and both runs and logs a call that arrives on that stream", async () => {
  const { container } = render(<SharedWhiteboard />);
  await act(async () => container.querySelector<HTMLButtonElement>(".fai-share__start")!.click());
  await vi.waitFor(() => expect(FakeEventSource.all.length).toBeGreaterThan(0));
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  expect(FakeEventSource.all).toHaveLength(1);

  const stream = FakeEventSource.all[0]!;
  await act(async () => {
    stream.fire("open");
    stream.fire("mcp", { jsonrpc: "2.0", id: 41, method: "tools/list" });
    await new Promise((r) => setTimeout(r, 20));
  });

  const replies = fetchMock.mock.calls.filter(([url]) => String(url).includes("/outbox")).map(([, init]) => JSON.parse(String(init?.body)));
  expect(replies.find((r) => r.id === 41)?.result?.tools?.length).toBeGreaterThan(0);
  expect(container.textContent).toContain("tools/list");
});
