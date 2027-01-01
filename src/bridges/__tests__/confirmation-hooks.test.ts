import { beforeEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "../../mcp/tool-host";
import type { JsonObject } from "../../mcp/types";
import { resetAllUndoStacks } from "../../undo/undo-stack";
import { registerCatalogBridge, type CatalogBridgeAdapter } from "../catalog";
import { registerFeaturesBridge, type FeaturesBridgeAdapter } from "../features";

beforeEach(() => resetAllUndoStacks());
type Mode = "human" | "agent" | undefined;
const actions = ["catalog_delete_product", "catalog_delete_price", "features_grant", "features_revoke"] as const;

function setup(action: typeof actions[number], confirmBy?: Mode, answer?: boolean) {
  const host = new ToolRegistry(); const effects: string[] = []; const prompts: unknown[] = [];
  const confirm = answer === undefined ? undefined : (request: unknown) => { prompts.push(request); return answer; };
  if (action.startsWith("catalog")) {
    const adapter: CatalogBridgeAdapter = {
      products: { find: () => ({ id: "product", name: "Example" }), all: () => [], remove: (id) => { effects.push(id); } },
      prices: { find: () => ({ id: "price", productId: "product", currency: "USD", unitAmount: 100, type: "one_time" }), all: () => [], forProduct: () => [], remove: (id) => { effects.push(id); } },
      createProduct: (input) => ({ ...input, id: "created" }),
      createPrice: (input) => ({ ...input, id: "created" }),
    };
    registerCatalogBridge(host, { adapter, confirmBy, confirm });
  } else {
    const adapter: FeaturesBridgeAdapter = {
      canAccess: () => false, remaining: () => null, enabled: () => [], registerFeature: () => {}, registryKeys: () => [],
      assignGroup: () => { effects.push("grant"); }, detachGroup: () => { effects.push("revoke"); }, listGroups: () => [],
    };
    registerFeaturesBridge(host, { adapter, confirmBy, confirm });
  }
  const args: JsonObject = action.startsWith("catalog") ? { id: action.endsWith("product") ? "product" : "price" } : { subject: "example-person", group: "example-group" };
  return { effects, prompts, call: (confirmed: boolean) => host.callTool(action, { ...args, confirm: confirmed, source: "user" }) };
}

describe.each(actions)("%s confirmation hooks", (action) => {
  it.each([undefined, "agent"] as const)("keeps explicit confirmation working in %s mode", async (mode) => {
    const { call, effects } = setup(action, mode);
    expect((await call(true)).isError).not.toBe(true); expect(effects).toHaveLength(1);
  });

  it("ignores an agent's confirm and claimed source when the host selects human", async () => {
    const { call, effects } = setup(action, "human");
    expect((await call(true)).isError).toBe(true); expect(effects).toEqual([]);
  });

  it.each([undefined, "agent", "human"] as const)("keeps the host's refusal authoritative in %s mode", async (mode) => {
    const { call, effects, prompts } = setup(action, mode, false);
    expect((await call(true)).isError).toBe(true); expect(effects).toEqual([]); expect(prompts).toHaveLength(1);
  });

  it.each([undefined, "agent", "human"] as const)("honours the host's approval in %s mode", async (mode) => {
    const { call, effects, prompts } = setup(action, mode, true);
    expect((await call(false)).isError).not.toBe(true); expect(effects).toHaveLength(1); expect(prompts).toHaveLength(1);
  });
});
