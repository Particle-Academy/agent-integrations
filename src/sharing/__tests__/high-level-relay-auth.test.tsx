// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "../../test-dom";
import { SharedWhiteboard } from "../../components/SharedWhiteboard/SharedWhiteboard";
import { CoBrowsePresence } from "../../components/CoBrowsePresence/CoBrowsePresence";
import { useCoBrowseSession, type CoBrowseSession } from "../use-co-browse-session";

// Exercise the installed peer's real auth and teardown implementation. Only
// transport detection is fixed to SSE, so every HTTP request remains observable.
vi.mock("@particle-academy/fancy-cf-relay", async (original) => {
  const peer = await original<typeof import("@particle-academy/fancy-cf-relay")>();
  return { ...peer, createRelayChannel: (options: Parameters<typeof peer.createRelayChannel>[0]) =>
    peer.createRelayChannel({ ...options, transport: "sse" }) };
});

let counter = 0;
let requests: Array<{ path: string; query: boolean; headers: Headers }>;
let refuseHeader: boolean;
let bearer: boolean;
let releaseRegistration: (() => void) | undefined;
let deferRegistration: boolean;
const warning = "Legacy query fallback is enabled";
const refusal = /HTTP 401.*wrong or expired.*allowQueryFallback/;

beforeEach(() => {
  requests = []; refuseHeader = true; bearer = false; deferRegistration = false; releaseRegistration = undefined;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  document.head.innerHTML = '<meta name="csrf-token" content="invented-csrf">';
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.href);
    const headers = new Headers(init?.headers);
    requests.push({ path: url.pathname, query: url.searchParams.has("token"), headers });
    if (url.pathname.endsWith("/register")) {
      if (deferRegistration) await new Promise<void>((resolve) => { releaseRegistration = resolve; });
      return Response.json({ ok: true });
    }
    if (refuseHeader && !url.searchParams.has("token")) return new Response(null, {
      status: 401, headers: bearer ? { "WWW-Authenticate": "Bearer" } : {},
    });
    if (url.pathname.endsWith("/events")) return new Response(new ReadableStream(), {
      headers: { "content-type": "text/event-stream" },
    });
    return Response.json({ ok: true });
  });
});
afterEach(async () => { cleanup(); await act(async () => {}); vi.unstubAllGlobals(); });

function mount(surface: "co-browse" | "whiteboard", allowQueryFallback?: boolean) {
  const base = `https://high-level-${++counter}.example.test/relay`;
  const onWarning = vi.fn();
  let current!: CoBrowseSession;
  const options = { allowQueryFallback, onWarning };
  function Host() {
    current = useCoBrowseSession({ adapter: {} as never, relayBaseUrl: base,
      csrfToken: () => "invented-csrf", ...options });
    return <CoBrowsePresence session={current} />;
  }
  const view = render(surface === "co-browse" ? <Host /> : <SharedWhiteboard shareBaseUrl={base} {...options} />);
  const click = async (selector: string) => act(async () => view.container.querySelector<HTMLButtonElement>(selector)!.click());
  return { ...view, onWarning, current: () => current,
    start: () => click(surface === "co-browse" ? "[data-co-browse-start]" : ".fai-share__start"),
    stop: () => click(surface === "co-browse" ? "[data-co-browse-stop]" : ".fai-share__stop"),
  };
}

for (const surface of ["co-browse", "whiteboard"] as const) describe(surface, () => {
  it.each([undefined, false, true])("old relay requires explicit fallback (%s), including unregister", async (enabled) => {
    const host = mount(surface, enabled);
    await host.start();
    if (enabled) {
      await vi.waitFor(() => expect(host.onWarning).toHaveBeenCalledOnce());
      expect(host.onWarning.mock.calls[0]![0]).toContain(warning);
    } else {
      await vi.waitFor(() => expect(host.container.textContent).toMatch(refusal));
      expect(host.onWarning).not.toHaveBeenCalled();
      expect(requests.every((request) => !request.query)).toBe(true);
    }
    await host.stop();
    await vi.waitFor(() => expect(requests.filter((request) => request.path.endsWith("/unregister"))).toHaveLength(1));
    const unregister = requests.find((request) => request.path.endsWith("/unregister"))!;
    expect(unregister.query).toBe(enabled === true);
    expect(unregister.headers.get("x-csrf-token")).toBe("invented-csrf");
    expect(unregister.headers.has("authorization")).toBe(enabled !== true);
    if (enabled) expect(host.onWarning).toHaveBeenCalledOnce();
  });

  it("surfaces a Bearer refusal and never puts a token in unregister's address", async () => {
    bearer = true;
    const host = mount(surface, true);
    await host.start();
    await vi.waitFor(() => expect(host.container.textContent).toMatch(refusal));
    await host.stop();
    await vi.waitFor(() => expect(requests.some((request) => request.path.endsWith("/unregister"))).toBe(true));
    expect(requests.every((request) => !request.query)).toBe(true);
    expect(host.onWarning).not.toHaveBeenCalled();
  });

  it("unregister reuses prior header acceptance instead of negotiating independently", async () => {
    refuseHeader = false;
    const host = mount(surface, true);
    await host.start();
    await vi.waitFor(() => expect(requests.some((request) => request.path.endsWith("/events"))).toBe(true));
    await act(async () => {});
    refuseHeader = true;
    await host.stop();
    await vi.waitFor(() => expect(requests.some((request) => request.path.endsWith("/unregister"))).toBe(true));
    expect(requests.every((request) => !request.query)).toBe(true);
    expect(host.onWarning).not.toHaveBeenCalled();
  });

  it("unmounting during registration cleans up without opening a receive channel", async () => {
    deferRegistration = true;
    const host = mount(surface, true);
    await host.start();
    host.unmount();
    await act(async () => releaseRegistration!());
    await vi.waitFor(() => expect(requests.some((request) => request.path.endsWith("/unregister") && request.query)).toBe(true));
    expect(requests.some((request) => /\/(events|poll)$/.test(request.path))).toBe(false);
    expect(host.onWarning).toHaveBeenCalledOnce();
  });
});
