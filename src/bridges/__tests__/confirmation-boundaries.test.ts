import { beforeEach, describe, expect, it } from "vitest";
import type { DocTree, StyledNode } from "@particle-academy/fancy-doc-commons";
import { ToolRegistry } from "../../mcp/tool-host";
import { resetAllUndoStacks } from "../../undo/undo-stack";
import { MemoryHumanPlusEventStore } from "../../human-plus/events";
import { registerDocBridge } from "../doc";
import { registerCmsBridge } from "../cms";
import { registerScreenDocBridge } from "../screen-doc";
import { registerTuiBridge } from "../tui";

beforeEach(() => resetAllUndoStacks());
type ConfirmBy = "human" | "agent";

function document(kind: "doc" | "cms" | "screen", confirmBy?: ConfirmBy) {
  let tree: DocTree<StyledNode> = { nodes: {} }; const host = new ToolRegistry();
  const options = { adapter: { get: () => tree, set: (next: DocTree<StyledNode>) => { tree = next; } }, stagePolicy: () => "confirm" as const, confirmBy };
  const bridge = kind === "cms" ? registerCmsBridge(host, options) : kind === "screen" ? registerScreenDocBridge(host, options) : registerDocBridge(host, { ...options, surface: "doc" });
  return { host, bridge, tree: () => tree, prefix: kind };
}

describe.each(["doc", "cms", "screen"] as const)("%s confirmation compatibility", (kind) => {
  it("keeps the existing agent confirm tool on by default", async () => {
    const { host, tree, prefix } = document(kind);
    const result = await host.callTool(`${prefix}_add`, { type: "text" }); const staged = result.structuredContent as { pendingId: string };
    expect(host.listTools().some((tool) => tool.name === `${prefix}_confirm`)).toBe(true);
    expect((await host.callTool(`${prefix}_confirm`, { id: staged.pendingId })).isError).not.toBe(true);
    expect(Object.keys(tree().nodes)).toHaveLength(1);
  });

  it("makes confirmation a host action only when the app opts in", async () => {
    const { host, bridge, tree, prefix } = document(kind, "human");
    const result = await host.callTool(`${prefix}_add`, { type: "text", id: "example" }); const staged = result.structuredContent as { pendingId: string };
    expect(host.listTools().some((tool) => tool.name === `${prefix}_confirm`)).toBe(false);
    await expect(host.callTool(`${prefix}_confirm`, { id: staged.pendingId, source: "user", confirm: true })).rejects.toThrow("Unknown tool");
    expect(Object.keys(tree().nodes)).toEqual([]);
    expect(bridge.pending()).toMatchObject([{ id: staged.pendingId, op: { t: "insert" }, label: expect.any(String) }]);
    expect(bridge.confirm(staged.pendingId)).toBe(true); expect(bridge.confirm(staged.pendingId)).toBe(false);
    expect(Object.keys(tree().nodes)).toEqual(["example"]); expect(bridge.pending()).toEqual([]);
    await host.callTool("agent_undo", {}); expect(Object.keys(tree().nodes)).toEqual([]);
  });

  it("lets the host reject without applying and clears pending state on dispose", async () => {
    const { host, bridge, tree, prefix } = document(kind, "human");
    await host.callTool(`${prefix}_add`, { type: "text" }); const id = bridge.pending()[0]!.id;
    expect(bridge.reject(id)).toBe(true); expect(bridge.reject(id)).toBe(false); expect(bridge.confirm(id)).toBe(false);
    expect(Object.keys(tree().nodes)).toEqual([]);
    await host.callTool(`${prefix}_add`, { type: "text" }); bridge.dispose();
    expect(bridge.pending()).toEqual([]); expect(host.listTools().filter((tool) => tool.name.startsWith(`${prefix}_`))).toEqual([]);
  });

  it("keeps the explicit agent mode working", async () => {
    const { host, tree, prefix } = document(kind, "agent");
    const result = await host.callTool(`${prefix}_add`, { type: "text" }); const staged = result.structuredContent as { pendingId: string };
    await host.callTool(`${prefix}_confirm`, { id: staged.pendingId }); expect(Object.keys(tree().nodes)).toHaveLength(1);
  });
});

function tui(confirmBy?: ConfirmBy) {
  const host = new ToolRegistry(); const calls: Record<string, unknown>[] = []; const store = new MemoryHumanPlusEventStore();
  const surface = { id: "example", kind: "button", read: () => ({}), commands: [{ name: "change", policy: "confirm" as const, invoke: (input: Record<string, unknown> = {}) => { calls.push(input); return "done"; } }] };
  const bridge = registerTuiBridge(host, { registry: { list: () => [surface], get: () => surface }, eventStore: store, appId: "example", confirmBy });
  return { host, bridge, calls, store };
}

describe("TUI confirmation compatibility", () => {
  it("keeps the agent tool working by default and in explicit agent mode", async () => {
    for (const mode of [undefined, "agent"] as const) {
      const { host, bridge, calls } = tui(mode); await host.callTool("tui_action_invoke", { surfaceId: "example", command: "change", input: { value: 1 } });
      expect(host.listTools().some((tool) => tool.name === "tui_action_confirm")).toBe(true);
      await host.callTool("tui_action_confirm", { id: bridge.pending()[0]!.id }); expect(calls).toEqual([{ value: 1 }]);
    }
  });

  it("ignores a tool's claimed human source and exposes the main host confirmation API", async () => {
    const { host, bridge, calls, store } = tui("human");
    await host.callTool("tui_action_invoke", { surfaceId: "example", command: "change", input: { value: 1 } }); const id = bridge.pending()[0]!.id;
    expect(host.listTools().some((tool) => tool.name === "tui_action_confirm")).toBe(false);
    await expect(host.callTool("tui_action_confirm", { id, source: "user" })).rejects.toThrow("Unknown tool"); expect(calls).toEqual([]);
    expect(await bridge.confirm(id)).toEqual({ executed: true, result: "done" }); expect(calls).toEqual([{ value: 1 }]); expect(bridge.pending()).toEqual([]);
    expect((await store.list({ consumerId: "example" })).events.at(-1)).toMatchObject({ type: "action.confirmed", actor: { kind: "human" } });
  });

  it("records a tool withdrawal as the agent and a host rejection as the human", async () => {
    const { host, bridge, calls, store } = tui("human");
    await host.callTool("tui_action_invoke", { surfaceId: "example", command: "change" });
    await host.callTool("tui_action_reject", { id: bridge.pending()[0]!.id, source: "user" });
    expect((await store.list({ consumerId: "example" })).events.at(-1)).toMatchObject({ type: "action.rejected", actor: { kind: "agent" } });
    await host.callTool("tui_action_invoke", { surfaceId: "example", command: "change" });
    expect(await bridge.reject(bridge.pending()[0]!.id)).toEqual({ rejected: true }); expect(calls).toEqual([]);
    expect((await store.list({ consumerId: "example" })).events.at(-1)).toMatchObject({ type: "action.rejected", actor: { kind: "human" } });
  });
});
