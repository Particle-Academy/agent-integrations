import type { ToolHost } from "../mcp/tool-host";

/**
 * Bridge — registers a cohesive set of MCP tools/resources for a single
 * fancy-* package or app concern. Each bridge owns its lifecycle: install
 * to register handlers on a server, dispose to remove them.
 */
export type Bridge = {
  /** Stable identifier — surfaces in agent activity logs. */
  id: string;
  /** Human-readable label for UI. */
  title?: string;
  /** Disposes the bridge. Must remove every tool it registered. */
  dispose: () => void;
};

export type BridgeFactory<TOptions> = (
  host: ToolHost,
  options: TOptions,
) => Bridge;

/** Who confirms a staged write. Maintenance defaults to agent; choose human to require a host control. */
export type ConfirmBy = "human" | "agent";
