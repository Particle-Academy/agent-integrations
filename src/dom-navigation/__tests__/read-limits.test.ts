import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "../../mcp/tool-host";
import { registerNavigationBridge } from "../../bridges/navigation";
import { createDomNavigationAgent, readPage } from "../agent";
import { createRemoteNavigationAdapter } from "../remote";

afterEach(() => { document.body.innerHTML = ""; });

describe("built-in read text limits", () => {
  it("marks the existing default cut when used directly", () => {
    document.body.innerHTML = `<main>${"x".repeat(6000)}</main>`;
    const result = readPage(); expect(result.text).toHaveLength(4000); expect(result.truncated).toBe(true);
  });

  it("uses the bridge's one app setting to return the whole page", async () => {
    document.body.innerHTML = `<main>${"x".repeat(6000)}</main>`; const host = new ToolRegistry();
    registerNavigationBridge(host, { adapter: createDomNavigationAgent(), textLimits: { text: 8000 } }); const result = await host.callTool("page_read", {});
    expect(result.content[0]).toHaveProperty("text", `\n\n${"x".repeat(6000)}`); expect(result.structuredContent).toBeUndefined();
  });

  it("reports the default bridge/adapter cut only once", async () => {
    document.body.innerHTML = `<main>${"x".repeat(6000)}</main>`; const host = new ToolRegistry();
    registerNavigationBridge(host, { adapter: createDomNavigationAgent() }); const result = await host.callTool("page_read", {});
    expect(result.structuredContent).toEqual({ truncated: true }); expect((result.content[0] as { text: string }).text).not.toContain("...");
  });

  it("passes the same limit through the remote adapter and injected call path", async () => {
    document.body.innerHTML = `<main>${"x".repeat(6000)}</main>`; const page = createDomNavigationAgent();
    const adapter = createRemoteNavigationAdapter({ transport: { call: async (method, args) => page.call(method, args) } });
    const host = new ToolRegistry(); registerNavigationBridge(host, { adapter, textLimits: { text: 8000 } });
    const result = await host.callTool("page_read", {}); expect((result.content[0] as { text: string }).text).toBe(`\n\n${"x".repeat(6000)}`); expect(result.structuredContent).toBeUndefined();
    expect((await adapter.read?.()) as object).toHaveProperty("truncated", true);
  });
});
