// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { SharedWhiteboard } from "../../components/SharedWhiteboard/SharedWhiteboard";
import { useCoBrowseSession, type CoBrowseSession } from "../use-co-browse-session";

/**
 * Sharing starts with a request to the relay. Until it is answered there is nothing to
 * close, so a stop, an unmount or a second start in that time left a relay running that
 * nobody held: the page stayed open to the agent after the human had stopped sharing.
 */

vi.mock("@particle-academy/fancy-cf-relay", () => {
  throw new Error("not installed");
});
// The canvas needs react-fancy, a peer that is not installed here, and is not under test.
vi.mock("@particle-academy/fancy-whiteboard", () => {
  const Nothing = () => null;
  return { Board: Nothing, StickyNote: Nothing, Connector: Nothing, Shape: Nothing, CursorLayer: Nothing };
});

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
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", (url: string) => {
    urls.push(url);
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

// It opens two streams per share: the relay, and one that only feeds its activity log.
describe("SharedWhiteboard", () => {
  const press = async (container: HTMLElement, selector: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());

  it("opens one relay when Start is pressed twice", async () => {
    const { container } = render(<SharedWhiteboard />);
    await press(container, ".fai-share__start");
    await press(container, ".fai-share__start");
    await answerAll();
    expect(sources).toHaveLength(2);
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
    expect(live()).toBe(2);
    view.unmount();
    expect(live()).toBe(0);
  });
});
