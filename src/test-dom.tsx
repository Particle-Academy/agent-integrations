import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach } from "vitest";

export { act };
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots = new Map<HTMLElement, { root: Root; mounted: boolean }>();

export function render(element: ReactNode, options: { container?: HTMLElement } = {}) {
  const container = options.container ?? document.createElement("div");
  if (!options.container) document.body.append(container);
  let record = roots.get(container);
  if (!record) {
    record = { root: createRoot(container), mounted: true };
    roots.set(container, record);
  }
  const mounted = record;
  act(() => mounted.root.render(element));
  return {
    container,
    getByTestId(id: string) {
      return unique(all().filter((element) => element.getAttribute("data-testid") === id), `test id ${id}`);
    },
    rerender(next: ReactNode) { act(() => mounted.root.render(next)); },
    unmount() {
      if (!mounted.mounted) return;
      act(() => mounted.root.unmount());
      mounted.mounted = false;
    },
  };
}
export function cleanup() {
  for (const [container, record] of roots) {
    if (record.mounted) act(() => record.root.unmount());
    if (container.parentNode === document.body) container.remove();
  }
  roots.clear();
}
afterEach(cleanup);

export const fireEvent = {
  click(target: EventTarget, init: MouseEventInit = {}) {
    let accepted = false;
    act(() => { accepted = target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init })); });
    return accepted;
  },
};

type Text = string | RegExp;
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
function matches(value: string, expected: Text) {
  if (expected instanceof RegExp) { expected.lastIndex = 0; return expected.test(normalize(value)); }
  return normalize(value) === normalize(expected);
}
function all() { return [...document.body.querySelectorAll<HTMLElement>("*")]; }
function unique(elements: HTMLElement[], description: string): HTMLElement {
  if (elements.length !== 1) throw new Error(`Expected one ${description}, found ${elements.length}`);
  return elements[0]!;
}
function exposed(element: HTMLElement) {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || node.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}
function nameOf(element: HTMLElement) {
  const by = element.getAttribute("aria-labelledby");
  return by ? by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ")
    : element.getAttribute("aria-label") ?? element.textContent ?? "";
}
function byRole(role: "tab" | "listitem", options: { name?: Text } = {}) {
  return all().filter((element) => {
    const actual = element.getAttribute("role")?.split(/\s+/)[0] ?? (element.tagName === "LI" ? "listitem" : undefined);
    return actual === role && exposed(element) && (options.name === undefined || matches(nameOf(element), options.name));
  });
}
function byText(text: Text) {
  // Keep hidden text visible to these assertions; only role queries exclude it.
  return all().filter((element) => !["SCRIPT", "STYLE"].includes(element.tagName) && matches(
    [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? "").join(""), text,
  ));
}
export const screen = {
  getByRole(role: "tab" | "listitem", options: { name?: Text } = {}) {
    return unique(byRole(role, options), `${role} named ${String(options.name)}`);
  },
  getAllByRole(role: "tab" | "listitem", options: { name?: Text } = {}) {
    const found = byRole(role, options);
    if (!found.length) throw new Error(`No ${role} named ${String(options.name)}`);
    return found;
  },
  queryByRole(role: "tab" | "listitem", options: { name?: Text } = {}) {
    const found = byRole(role, options);
    if (found.length > 1) throw new Error(`Ambiguous ${role} named ${String(options.name)}`);
    return found[0] ?? null;
  },
  getByText(text: Text) { return unique(byText(text), `text ${String(text)}`); },
  queryByText(text: Text) {
    const found = byText(text);
    if (found.length > 1) throw new Error(`Ambiguous text ${String(text)}`);
    return found[0] ?? null;
  },
};
