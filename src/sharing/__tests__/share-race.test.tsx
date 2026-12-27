// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "../../test-dom";
import { SharedWhiteboard } from "../../components/SharedWhiteboard/SharedWhiteboard";
import { useCoBrowseSession, type CoBrowseSession } from "../use-co-browse-session";
import { peerPost, peerUnregister, type PeerPostOptions } from "./peer-post";

/**
 * Sharing starts with a request to the relay. Until it is answered there is nothing to
 * close, so a stop, an unmount or a second start in that time left a relay running that
 * nobody held: the page stayed open to the agent after the human had stopped sharing.
 */

vi.mock("@particle-academy/fancy-cf-relay", () => ({
  supportsHeaderTokens: true,
  createRelayChannel: (options: PeerPostOptions) => {
    let stream: FakeEventSource;
    return { start: async () => { stream = new FakeEventSource(); }, stop: () => stream?.close(), postFrame: peerPost(options), unregister: peerUnregister(options) };
  },
}));

let sources: Array<{ live: boolean }> = [];
class FakeEventSource {
  live = true;
  constructor() {
    sources.push(this);
  }
  addEventListener() {}
  close() {
    this.live = false;
  }
}

let registrations: Array<() => void> = [];
let urls: string[] = [];
let requests: Array<{ url: string; init?: RequestInit }> = [];
const settle = (ms = 40) => act(async () => new Promise<void>((r) => setTimeout(r, ms)));
const answerAll = async () => {
  await act(async () => registrations.splice(0).forEach((answer) => answer()));
  await settle();
};
const live = () => sources.filter((s) => s.live).length;
const count = (path: string) => urls.filter((url) => url.includes(path)).length;

beforeEach(() => {
  sources = [];
  registrations = [];
  urls = [];
  requests = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    urls.push(url);
    requests.push({ url, init });
    const answer = new Response('{"ok":true}', { status: 200 });
    if (!url.endsWith("/register")) return Promise.resolve(answer);
    return new Promise<Response>((resolve) => registrations.push(() => resolve(answer)));
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useCoBrowseSession", () => {
  function mount() {
    let current!: CoBrowseSession;
    function Host() {
      current = useCoBrowseSession({ adapter: {} as never });
      return null;
    }
    const view = render(<Host />);
    return { session: () => current, unmount: view.unmount };
  }

  it("opens one relay when startShare() is called twice", async () => {
    const m = mount();
    void m.session().startShare();
    void m.session().startShare();
    await answerAll();
    expect(sources).toHaveLength(1);
    act(() => m.session().stopShare());
    expect(live()).toBe(0);
  });

  it("unregisters an abandoned registration using a header, never the credential in an address", async () => {
    const m = mount();
    void m.session().startShare();
    act(() => m.session().stopShare());
    await answerAll();
    const token = JSON.parse(String(requests.find((request) => request.url.endsWith("/register"))!.init!.body)).token;
    const request = requests.find((request) => request.url.includes("/unregister"))!;
    expect(request.url).not.toContain("token=");
    expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${token}`);
  });

  it("opens none when sharing was stopped before the relay answered, and says so to the relay", async () => {
    const m = mount();
    void m.session().startShare();
    act(() => m.session().stopShare());
    await answerAll();
    expect(live()).toBe(0);
    expect(m.session().session).toBeNull();
    expect(count("/unregister")).toBe(1);
  });

  it("opens none when it was unmounted before the relay answered", async () => {
    const m = mount();
    void m.session().startShare();
    m.unmount();
    await answerAll();
    expect(live()).toBe(0);
  });

  it("can start again right after a stop", async () => {
    const m = mount();
    void m.session().startShare();
    act(() => m.session().stopShare());
    void m.session().startShare();
    await answerAll();
    expect(live()).toBe(1);
    expect(m.session().session).not.toBeNull();
  });

  it("can start again after a registration that failed", async () => {
    const m = mount();
    const first = m.session().startShare();
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    await answerAll();
    await first;
    act(() => m.session().stopShare());
    await expect(m.session().startShare()).rejects.toThrow("500");
    await expect(m.session().startShare()).rejects.toThrow("500");
  });
});

describe("SharedWhiteboard", () => {
  const press = async (container: HTMLElement, selector: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());

  it("opens one relay when Start is pressed twice", async () => {
    const { container } = render(<SharedWhiteboard />);
    await press(container, ".fai-share__start");
    await press(container, ".fai-share__start");
    await answerAll();
    expect(sources).toHaveLength(1);
  });

  it("opens none when it was unmounted before the relay answered", async () => {
    const view = render(<SharedWhiteboard />);
    await press(view.container, ".fai-share__start");
    view.unmount();
    await answerAll();
    expect(live()).toBe(0);
  });

  it("closes its relay when it is unmounted", async () => {
    const view = render(<SharedWhiteboard />);
    await press(view.container, ".fai-share__start");
    await answerAll();
    expect(live()).toBe(1);
    view.unmount();
    expect(live()).toBe(0);
  });

  it("unregisters with a header when sharing stops", async () => {
    const view = render(<SharedWhiteboard />);
    await press(view.container, ".fai-share__start");
    await answerAll();
    await press(view.container, ".fai-share__stop");
    const token = JSON.parse(String(requests.find((request) => request.url.endsWith("/register"))!.init!.body)).token;
    const request = requests.find((request) => request.url.includes("/unregister"))!;
    expect(request.url).not.toContain("token=");
    expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${token}`);
  });
});
