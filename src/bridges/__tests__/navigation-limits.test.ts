import { describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "../../mcp/tool-host";
import { registerNavigationBridge, type NavigationBridgeAdapter, type NavigationBridgeOptions } from "../navigation";

function setup(textLimits?: NavigationBridgeOptions["textLimits"], extra: Partial<NavigationBridgeAdapter> = {}) {
  const snapshot = { url: "https://example.com/page", title: "Example", actions: [{ handle: "save", role: "button", label: "Save" }] };
  const adapter: NavigationBridgeAdapter = {
    getLocation: () => ({ url: snapshot.url, title: snapshot.title }), describe: () => snapshot,
    read: () => "An ordinary answer", visit: vi.fn(), scrollTo: vi.fn(), scrollBy: vi.fn(), setField: vi.fn(() => ({ ok: true })), click: vi.fn(() => ({ ok: true })), submit: vi.fn(() => ({ ok: true })), ...extra,
  };
  const host = new ToolRegistry(); registerNavigationBridge(host, { adapter, textLimits }); return { host, adapter, snapshot };
}
const body = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text;

describe("navigation text settings", () => {
  it("keeps ordinary output unchanged and does not add a false truncation marker", async () => {
    const { host } = setup(); const result = await host.callTool("page_read", {});
    expect(body(result)).toBe("An ordinary answer"); expect(result.structuredContent).toBeUndefined();
  });

  it("lets the app lower or raise the text budget", async () => {
    const small = setup({ text: 96 }, { read: () => "x".repeat(6000) }); const result = await small.host.callTool("page_read", {});
    expect(body(result)).toHaveLength(96); expect(result.structuredContent).toEqual({ truncated: true });
    const large = setup({ text: 8000 }, { read: () => "x".repeat(6000) }); const full = await large.host.callTool("page_read", {});
    expect(body(full)).toBe("x".repeat(6000)); expect(full.structuredContent).toBeUndefined();
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7])("keeps a %s-unit cut within budget and never splits an emoji", async (text) => {
    const { host } = setup({ text }, { read: () => "A😀B😀C😀D" }); const result = await host.callTool("page_read", {});
    expect(body(result).length).toBeLessThanOrEqual(text); expect(body(result)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(result.structuredContent).toEqual({ truncated: true });
  });

  it("omits an over-budget URL instead of returning a shortened address", async () => {
    const { host, snapshot } = setup({ url: 10 }); const result = await host.callTool("page_describe", {});
    expect(body(result)).not.toContain("URL:"); expect(result.structuredContent).not.toHaveProperty("url"); expect(result.structuredContent).toHaveProperty("truncated", true); expect(snapshot.url).toBe("https://example.com/page");
  });

  it("applies title, role, label and heading budgets and marks one result", async () => {
    const { host } = setup({ title: 6, role: 5, label: 6, heading: 6, headings: 1 }, {
      describe: () => ({ url: "/", title: "Long title", actions: [{ handle: "save", role: "button", label: "Long label" }] }),
      read: () => ({ title: "Long title", text: "Body", headings: [{ level: 1, text: "Long heading" }, { level: 2, text: "Second" }] }),
    });
    const describe = await host.callTool("page_describe", {}); expect(body(describe)).toContain("Title: Lon..."); expect(body(describe)).toContain("[save] bu...: Lon..."); expect(describe.structuredContent).toHaveProperty("truncated", true);
    const read = await host.callTool("page_read", {}); expect(body(read)).toBe("Lon...\nH1: Lon...\n\nBody"); expect(read.structuredContent).toEqual({ truncated: true });
  });

  it("marks truncated error text and keeps it on one line", async () => {
    const { host } = setup({ error: 10 }, { click: () => ({ ok: false, error: "A long error\nsecond line" }) }); const result = await host.callTool("page_click", { handle: "save" });
    expect(result.isError).toBe(true); expect(body(result).length).toBeLessThanOrEqual(10); expect(body(result)).not.toContain("\n"); expect(result.structuredContent).toEqual({ truncated: true });
  });

  it.each(["page_focus", "page_click", "page_submit", "page_set_field"])("marks a clipped handle label in %s", async (tool) => {
    const { host } = setup({ label: 2 }); const result = await host.callTool(tool, { handle: "save", value: "value" });
    expect(result.isError).not.toBe(true); expect(body(result)).toContain(".."); expect(result.structuredContent).toHaveProperty("handle", "save"); expect(result.structuredContent).toHaveProperty("truncated", true);
  });

  it("does not let an empty error budget fall back to unbounded text", async () => {
    const { host } = setup({ error: 0 }, { click: () => ({ ok: false, error: "A long error" }) });
    const result = await host.callTool("page_click", { handle: "save" }); expect(body(result)).toBe(""); expect(result.structuredContent).toEqual({ truncated: true });
  });

  it("keeps a custom adapter that ignores read arguments working", async () => {
    const read = vi.fn(() => "Answer"); const { host } = setup({ text: 9000 }, { read });
    expect(body(await host.callTool("page_read", {}))).toBe("Answer"); expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([-1, NaN, Infinity, 1.5, "12", null])("refuses an invalid text setting %s at registration", (value) => {
    expect(() => setup({ text: value as number })).toThrow(/limit/i);
  });
});
