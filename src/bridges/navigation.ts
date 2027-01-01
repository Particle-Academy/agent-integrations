import { textResult, errorResult } from "../mcp/server";
import type { ToolHost } from "../mcp/tool-host";
import type { JsonObject } from "../mcp/types";
import type { Bridge } from "./types";
import { wrapToolWithActivity } from "../presence/wrap-tool-with-activity";
import type { AgentTarget } from "../presence/types";
import { pushUndoEntry } from "../undo/undo-stack";
import { ensureUndoToolsRegistered } from "../undo/undo-tools";
import { oneLine, oneLineResult } from "./text-safety";
import { navigationTextLimits, renderReadout, type NavigationReadout, type NavigationTextLimits } from "./navigation-text";
export type { NavigationTextLimits } from "./navigation-text";
export type PageReadout = NavigationReadout;

/**
 * One interactive element the agent can act on, addressed by a STABLE handle
 * (not a CSS selector) so the agent drives the page the Human+ way — never DOM
 * scraping. The host builds these in `describe()` (data-co-handle → name/id →
 * ARIA role + accessible name).
 */
export type PageAction = {
  /** Stable, opaque handle the agent passes back to act on this element. */
  handle: string;
  /** ARIA-ish role: "link" | "button" | "textbox" | "checkbox" | "select" | … */
  role: string;
  /** Accessible name / label. */
  label: string;
  /** Current value for inputs (omitted/masked for sensitive fields). */
  value?: unknown;
  /** True when activating this is destructive / submits (agent should stage). */
  destructive?: boolean;
};

/** The page as the agent sees it: where it is + what it can do. */
export type PageSnapshot = {
  url: string;
  title: string;
  actions: PageAction[];
  /** Monotonic host revision. Human input advances it and invalidates stale agent intent. */
  revision?: number;
};

/** A write the host may want the human to confirm (trust-but-verify). */
export type NavigationConfirmRequest = {
  action: "submit" | "click";
  handle: string;
  label: string;
};

/**
 * Host-provided adapter. In the sandbox this is backed by Inertia's `router` +
 * a DOM walker (see resources/js/agent/CoBrowseProvider.tsx). Every method
 * works on stable handles, never raw selectors.
 */
export type NavigationBridgeAdapter = {
  /** Optional fancy-screens screen id for presence targeting. */
  screenId?: string;
  /** Current location. */
  getLocation: () => { url: string; title: string };
  /** Current human-control revision. Omit to disable stale-intent protection. */
  getRevision?: () => number;
  /** Snapshot of the page's actionable elements (stable handles + labels). */
  describe: () => PageSnapshot;
  /** Visible text / heading outline for grounding (optional). */
  read?: (limits?: Readonly<NavigationTextLimits>) => string | PageReadout;
  /** Navigate to a URL (host wires to router.visit). */
  visit: (url: string) => void | Promise<void>;
  back?: () => void | Promise<void>;
  forward?: () => void | Promise<void>;
  /** Scroll to coords or to a handle's element. */
  scrollTo: (opts: { x?: number; y?: number; handle?: string }) => void;
  scrollBy: (dy: number) => void;
  /** Set a field's value by handle (host dispatches input/change for React). */
  setField: (handle: string, value: unknown) => { ok: boolean; error?: string };
  /** Activate an element by handle. */
  click: (handle: string) => { ok: boolean; error?: string };
  /** Submit a form by handle. */
  submit: (handle: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /**
   * Viewport rect of a handle's element, for agent-presence rendering (cursor +
   * highlight). Returned in tool `meta.rect` so `<CoBrowseCursorLayer>` can show
   * the agent acting on the page. Optional — omit and there's just no cursor.
   */
  rectFor?: (handle: string) => { x: number; y: number; width: number; height: number } | null;
  /**
   * Trust-but-verify hook. When `pendingMode` is on, `page_submit` and
   * destructive `page_click` route through this; the host shows a prompt and
   * resolves true (proceed) / false (declined).
   */
  confirm?: (req: NavigationConfirmRequest) => Promise<boolean>;
};

export type NavigationBridgeOptions = {
  adapter: NavigationBridgeAdapter;
  /** Identity tagged into activity events (so the human sees who's driving). */
  agent?: { id: string; name?: string; color?: string };
  /** Route submit + destructive clicks through `adapter.confirm`. Default true. */
  pendingMode?: boolean;
  /** Text lengths in UTF-16 units; counts are items. Missing values use this
   * line's defaults. Surrogate pairs stay whole. A cut is reported once as
   * structuredContent.truncated=true; an over-budget URL is omitted. */
  textLimits?: Partial<NavigationTextLimits>;
};

const DEFAULT_AGENT = { id: "agent", name: "Agent", color: "#a855f7" };
const SAFE_HANDLE = /^[A-Za-z0-9_.:#@/-]{1,80}$/;

/**
 * registerNavigationBridge — site-wide co-browsing. Lets a connected agent
 * navigate, scroll, and (with staged confirm) fill + click any page, addressed
 * by stable handles. Pairs with `useCoBrowseSession` (server + relay) and
 * `<CoBrowsePresence>` (the human's view of the agent). The 12th Fancy bridge.
 */
export function registerNavigationBridge(
  host: ToolHost,
  options: NavigationBridgeOptions,
): Bridge {
  const { adapter } = options;
  const CAP = navigationTextLimits(options.textLimits);
  const agent = { ...DEFAULT_AGENT, ...(options.agent ?? {}) };
  const pendingMode = options.pendingMode ?? true;
  const disposers: Array<() => void> = [];
  let groundedRevision: number | null = null;
  let aliases = new Map<string, string>();
  const pageHandle = (shown: string) => aliases.get(shown) ?? shown;
  const failure = (message: unknown, fallback: string) => {
    const line = oneLineResult(message ?? fallback, CAP.error); const shown = line.value ? line : oneLineResult(fallback, CAP.error);
    return { ...errorResult(shown.value), ...(line.truncated || shown.truncated ? { structuredContent: { truncated: true } } : {}) };
  };
  const handleResult = (shown: string, prefix: string, structured: Record<string, unknown>, suffix = "") => {
    const line = oneLineResult(shown, CAP.label);
    return textResult(`${prefix}${line.value}${suffix}`, { ...structured, ...(line.truncated ? { truncated: true } : {}) });
  };

  const staleIntent = () => {
    const current = adapter.getRevision?.();
    if (current === undefined) return null;
    if (groundedRevision === null || groundedRevision !== current) {
      return errorResult(
        `Human took control at page revision ${current}. This agent action was cancelled; call page_describe before acting again.`,
      );
    }
    return null;
  };

  ensureUndoToolsRegistered(host, { defaultAgentId: agent.id });

  const target = (label: string, elementId?: string): AgentTarget => ({
    kind: "navigation",
    screenId: adapter.screenId,
    elementId,
    label,
  });

  const reg = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    handler: (args: JsonObject) => Promise<any> | any,
    activity: false | ((args: JsonObject) => AgentTarget),
  ) => {
    const wrapped = async (args: JsonObject) => {
      try {
        return await handler(args);
      } catch (e) {
        return failure(e instanceof Error ? e.message : String(e), `${name} failed`);
      }
    };
    const final = activity
      ? wrapToolWithActivity(wrapped, {
          toolName: name,
          agent: { id: agent.id, name: agent.name, color: agent.color },
          kind: "navigation",
          screenId: adapter.screenId,
          resolveTarget: ({ args }) => activity(args),
        })
      : wrapped;
    disposers.push(
      host.registerTool(
        {
          name,
          description,
          inputSchema: { type: "object", properties: properties as any, required, additionalProperties: false },
        },
        final as any,
      ),
    );
  };

  // ───────────── Read ─────────────

  reg(
    "page_describe",
    "Describe the current page: its URL, title, and the interactive elements you can act on (each with a stable `handle`, role, and label). Call this first, and again after navigating.",
    {},
    [],
    () => {
      const raw = adapter.describe(); const next = new Map<string, string>();
      const actions = (Array.isArray(raw.actions) ? raw.actions : []).map((action) => {
        const handle = String(action.handle ?? ""); if (SAFE_HANDLE.test(handle)) return action;
        const alias = `~${next.size}`; next.set(alias, handle); return { ...action, handle: alias };
      });
      aliases = next; const snap: PageSnapshot = { ...raw, actions };
      const revision = adapter.getRevision?.();
      if (revision !== undefined) {
        snap.revision = revision;
        groundedRevision = revision;
      }
      const url = oneLineResult(snap.url, CAP.url); const title = oneLineResult(snap.title, CAP.title); let truncated = url.truncated || title.truncated;
      const actionLines = actions.map((action) => {
        const role = oneLineResult(action.role, CAP.role); const label = oneLineResult(action.label, CAP.label); truncated ||= role.truncated || label.truncated;
        return `[${action.handle}] ${role.value}: ${label.value}${action.destructive ? " (destructive)" : ""}`;
      });
      const shown: Omit<PageSnapshot, "url"> & { url?: string; truncated?: boolean } = { ...snap };
      if (url.truncated) delete shown.url; if (truncated) shown.truncated = true;
      const text = [
        ...(!url.truncated ? [`URL: ${url.value}`] : []),
        `Title: ${title.value}`,
        "",
        ...actionLines,
      ].join("\n");
      return textResult(text, shown);
    },
    () => target("Inspect page"),
  );

  reg(
    "page_read",
    "Read the page's visible text / heading outline for grounding.",
    {},
    [],
    () => {
      if (!adapter.read) return textResult("(host did not provide page text)");
      const read = renderReadout(adapter.read(CAP), CAP);
      return textResult(read.value, read.truncated ? { truncated: true } : undefined);
    },
    () => target("Read page"),
  );

  reg(
    "page_focus",
    "Move the agent's visible focus to an interactive element by stable handle without activating it.",
    { handle: { type: "string" } },
    ["handle"],
    (args) => {
      const stale = staleIntent();
      if (stale) return stale;
      const shown = String(args.handle ?? ""); const handle = pageHandle(shown);
      const action = adapter.describe().actions.find((candidate) => candidate.handle === handle);
      if (!action) return failure(`No element for handle "${shown}"`, "No element for that handle");
      return handleResult(shown, "Focused ", {
        handle: shown,
        rect: adapter.rectFor?.(handle) ?? undefined,
      });
    },
    (args) => target(`Focus ${String(args.handle ?? "")}`, String(args.handle ?? "")),
  );

  // ───────────── Navigate / scroll ─────────────

  reg(
    "nav_visit",
    "Navigate to a URL (same-site path or absolute). The human watches the page change.",
    { url: { type: "string", description: "Path like /packages or an absolute URL." } },
    ["url"],
    async (args) => {
      const stale = staleIntent();
      if (stale) return stale;
      const url = String(args.url ?? "");
      if (!url) return errorResult("url is required");
      // Scheme allow-list: permit only same-site/relative paths and http(s)
      // absolutes. A `javascript:` / `data:` / `file:` / `vbscript:` URL handed
      // to a host that wires visit() to window.location would execute as the
      // human — a semi-trusted agent (steerable via page_read prompt injection)
      // must not reach those.
      const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
      if (scheme && scheme !== "http" && scheme !== "https") {
        return errorResult(
          `Refusing to navigate to a '${scheme}:' URL. Only http(s) URLs or same-site paths are allowed.`,
        );
      }
      const from = adapter.getLocation().url;
      await adapter.visit(url);
      pushUndoEntry(agent.id, {
        timestamp: Date.now(),
        bridgeId: "navigation",
        action: "nav_visit",
        label: `Navigate to ${url}`,
        undo: () => {
          adapter.visit(from);
        },
        redo: () => {
          adapter.visit(url);
        },
      });
      return textResult(`Navigated to ${url}`, { url });
    },
    (args) => target(`Navigate → ${String(args.url ?? "")}`),
  );

  reg(
    "nav_back",
    "Go back to the previous page.",
    {},
    [],
    async () => {
      const stale = staleIntent();
      if (stale) return stale;
      if (!adapter.back) return errorResult("Host did not provide back navigation.");
      await adapter.back();
      return textResult("Went back");
    },
    () => target("Back"),
  );

  reg(
    "nav_forward",
    "Go forward to the next page.",
    {},
    [],
    async () => {
      const stale = staleIntent();
      if (stale) return stale;
      if (!adapter.forward) return errorResult("Host did not provide forward navigation.");
      await adapter.forward();
      return textResult("Went forward");
    },
    () => target("Forward"),
  );

  reg(
    "nav_scroll_to",
    "Scroll the page to absolute coordinates, or to a specific element by its handle.",
    {
      handle: { type: "string", description: "Scroll this element into view." },
      x: { type: "number" },
      y: { type: "number" },
    },
    [],
    (args) => {
      const stale = staleIntent();
      if (stale) return stale;
      const shown = typeof args.handle === "string" ? args.handle : undefined; const handle = shown === undefined ? undefined : pageHandle(shown);
      adapter.scrollTo({
        handle,
        x: typeof args.x === "number" ? args.x : undefined,
        y: typeof args.y === "number" ? args.y : undefined,
      });
      return textResult("Scrolled", handle ? { handle: shown, rect: adapter.rectFor?.(handle) ?? undefined } : undefined);
    },
    () => target("Scroll"),
  );

  reg(
    "nav_scroll_by",
    "Scroll the page by a vertical delta in pixels (negative scrolls up).",
    { dy: { type: "number" } },
    ["dy"],
    (args) => {
      const stale = staleIntent();
      if (stale) return stale;
      adapter.scrollBy(Number(args.dy ?? 0));
      return textResult(`Scrolled by ${Number(args.dy ?? 0)}px`);
    },
    () => target("Scroll"),
  );

  // ───────────── Co-drive (fill / click / submit) ─────────────

  reg(
    "page_set_field",
    "Set a form field's value by handle. The host updates the controlled input and the human sees it change.",
    {
      handle: { type: "string" },
      value: { description: "Value to set; type matches the field." },
    },
    ["handle", "value"],
    (args) => {
      const stale = staleIntent();
      if (stale) return stale;
      const shown = String(args.handle ?? ""); const handle = pageHandle(shown);
      const res = adapter.setField(handle, args.value);
      if (!res.ok) return failure(res.error, `Could not set ${oneLine(shown, CAP.label)}`);
      return handleResult(shown, "", { handle: shown, value: args.value, rect: adapter.rectFor?.(handle) ?? undefined }, ` ← ${JSON.stringify(args.value)}`);
    },
    (args) => target(`Set ${String(args.handle ?? "")}`, String(args.handle ?? "")),
  );

  reg(
    "page_click",
    "Activate an element by handle (link, button, checkbox…). Destructive elements are staged for the human to confirm.",
    { handle: { type: "string" } },
    ["handle"],
    async (args) => {
      const stale = staleIntent();
      if (stale) return stale;
      const shown = String(args.handle ?? ""); const handle = pageHandle(shown);
      const action = adapter.describe().actions.find((a) => a.handle === handle);
      const rect = adapter.rectFor?.(handle) ?? undefined; // capture before the click may navigate away
      if (pendingMode && action?.destructive && adapter.confirm) {
        const ok = await adapter.confirm({ action: "click", handle, label: action.label });
        if (!ok) return errorResult("Declined by user");
      }
      const res = adapter.click(handle);
      if (!res.ok) return failure(res.error, `Could not click ${oneLine(shown, CAP.label)}`);
      return handleResult(shown, "Clicked ", { handle: shown, rect });
    },
    (args) => target(`Click ${String(args.handle ?? "")}`, String(args.handle ?? "")),
  );

  reg(
    "page_submit",
    "Submit a form by handle. Always staged for the human to confirm when pendingMode is on.",
    { handle: { type: "string" } },
    ["handle"],
    async (args) => {
      const stale = staleIntent();
      if (stale) return stale;
      const shown = String(args.handle ?? ""); const handle = pageHandle(shown);
      const rect = adapter.rectFor?.(handle) ?? undefined; // capture before the submit navigates
      if (pendingMode && adapter.confirm) {
        const ok = await adapter.confirm({ action: "submit", handle, label: handle });
        if (!ok) return errorResult("Declined by user");
      }
      const res = await adapter.submit(handle);
      if (!res.ok) return failure(res.error, "Submit failed");
      return handleResult(shown, "Submitted ", { handle: shown, rect });
    },
    (args) => target(`Submit ${String(args.handle ?? "")}`, String(args.handle ?? "")),
  );

  return {
    id: "navigation",
    title: "Co-browsing",
    dispose: () => {
      for (const d of disposers) d();
    },
  };
}
