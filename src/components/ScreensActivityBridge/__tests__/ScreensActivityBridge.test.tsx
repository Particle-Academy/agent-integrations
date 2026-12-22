// @vitest-environment jsdom
import { act, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emitActivity } from "../../../presence/registry";
import { ScreensActivityBridge } from "../ScreensActivityBridge";

type Meta = { id: string; agentActivity?: unknown };

let root: Root;
let screens: Map<string, Meta>;

/** Like fancy-screens' provider: a new context value on every registry change. */
function App({ fadeMs }: { fadeMs?: number }) {
  const registry = useRef(new Map<string, Meta>([["form", { id: "form" }]]));
  const [version, setVersion] = useState(0);
  const system = useMemo(
    () => ({
      version,
      registry: registry.current,
      updateScreen: (id: string, patch: Partial<Meta>) => {
        registry.current.set(id, { ...registry.current.get(id)!, ...patch });
        setVersion((v) => v + 1);
      },
    }),
    [version],
  );
  screens = registry.current;
  return <ScreensActivityBridge system={system} fadeMs={fadeMs} />;
}

const emit = (action: string) =>
  act(async () => {
    emitActivity({ agentId: "a", agentName: "Agent", action, target: { screenId: "form" }, timestamp: 1 } as Parameters<typeof emitActivity>[0]);
  });
const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<App fadeMs={1000} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("clears a screen's agent activity once it has faded", async () => {
  await emit("typing");
  expect(screens.get("form")?.agentActivity).toMatchObject({ action: "typing" });
  await wait(1100);
  expect(screens.get("form")?.agentActivity).toBeNull();
});

it("restarts the fade when the agent acts again", async () => {
  await emit("typing");
  await wait(700);
  await emit("saving");
  await wait(700);
  expect(screens.get("form")?.agentActivity).toMatchObject({ action: "saving" });
  await wait(400);
  expect(screens.get("form")?.agentActivity).toBeNull();
});
