# @particle-academy/agent-integrations

[![Fancified](art/fancified.svg)](https://particle.academy)

MCP-driven agent presence in collab sessions. Each open session gets a **micro-MCP server** running in-page; agents (in-browser or external via relay) connect to it and act as participants — adding sticky notes, drawing, moving items, leaving cursor trails.

Also ships the **agent UX surface**: a chat-and-tool-log panel, an on-canvas presence cursor, and a brief activity highlight for items the agent just touched.

> v0.1 — focused on `@particle-academy/fancy-whiteboard` as the first bridged surface. The bridge layer is package-agnostic, so other fancy-* packages can register their own tool sets per session.

<!-- fancy-agents-note:start -->
> **For agents.** This package is listed on the Fancy MCP catalog server at
> `https://ui.particle.academy/mcp` (streamable HTTP, no API key; MCP id `fancy-ui`),
> with install commands and docs, alongside the rest of the kit. How an agent
> installs and uses this package is in [AGENTS.md](https://github.com/Particle-Academy/agent-integrations/blob/main/AGENTS.md).
<!-- fancy-agents-note:end -->

## Install

```bash
npm install @particle-academy/agent-integrations
```

The header-capable `fancy-cf-relay` channel is installed as a regular dependency
(`>=0.5.0 <2.0`); a stale manual copy is still refused. **Update the relay server
first.** A host running its own relay must read `Authorization: Bearer <token>` on
every session route and permit the header in its existing CORS policy.

`SseRelayTransport` defaults to header-only authentication. An app that must reach
an older query-only relay can explicitly set `allowQueryFallback: true`. Only a
401 without a Bearer challenge permits that retry. A Bearer challenge or previous
header acceptance at the origin prevents downgrade, including reconnects. That
memory lasts for the channel module's lifetime. Receive and send share the decision.
One warning explains that the token is now in request addresses, where servers
and proxies may log it; `onWarning(message)` can surface it in the app. Messages
contain no credential or full request address. An older relay's cross-origin CORS
preflight may block the browser before it can see a 401; query fallback cannot
help there. Network errors and redirects do not enable fallback.

`useCoBrowseSession` and `<SharedWhiteboard>` expose the same `allowQueryFallback`
and `onWarning` options; fallback is off unless explicitly enabled. The hook's
`relayError` and `<CoBrowsePresence>` show receive refusal text; the whiteboard
uses its activity error log. Their stop and unmount paths unregister through the
same channel, retaining its authentication decision and CSRF headers without
reopening receive work. Even late registration cleanup needs the explicit option
to use a legacy query-only relay. Low-level hosts can call
`transport.unregister(headers?)` after `transport.close()`; it is best-effort and
idempotent.

```ts
import "@particle-academy/agent-integrations/styles.css";
```

## Which version range to depend on

**Use a caret. `^0.46.0` is correct here, and it is deliberate.**

```jsonc
"@particle-academy/agent-integrations": "^0.46.0"
```

This package is **pre-1.0, and breaking changes land in MINOR releases** — see
the note at the top of [`CHANGELOG.md`](./CHANGELOG.md). A caret on a `0.x` locks
the minor (npm reads `^0.46.0` as `>=0.46.0 <0.47.0`), so it gives you patches and
holds you at a surface you have already integrated against. That is the right
default when the next minor may change something under you.

**Moving up a minor is a deliberate act.** Read that version's `CHANGELOG.md`
entry before you do — breaking entries say what a consumer must actually DO, and
about half of what reads as breaking needs no action at all.

> **A note on the rest of the suite.** Some Fancy packages recommend an open
> `>=X <2.0` range instead. That is not an inconsistency: those packages carry a
> **runtime compatibility check** that fails loudly when a consumer is out of
> step — `fancy-connector-core`'s `CONNECTOR_API_VERSION` is the example — which
> is a stronger guarantee than a caret and makes the caret unnecessary. This
> package has no such check, so the caret is doing real work.
>
> The rule inside the suite differs again: first-party packages depend on each
> other with an open range because they are **released and tested together** at a
> kit version. A consumer is not, which is why the advice here is not the same.

## Tree-shake-safe imports

The root barrel is **core-only** — MCP server, presence, undo, sharing,
plus the bridges and components that don't depend on optional peer
packages (`fancy-sheets`, `fancy-forms`, `fancy-code`, `fancy-charts`,
`fancy-scene`, `fancy-screens`).

Bridges whose peer is optional (`fancy-whiteboard`, `fancy-flow`) and
the `SharedWhiteboard` component are reachable **only via subpath
imports** so a consumer that hasn't installed those peers bundles
cleanly:

```ts
// Core — always safe:
import {
  MicroMcpServer,
  attachInProcess,
  registerSheetsBridge,
  useSheetsAdapter,
  useSheetsActivityHighlights,
} from "@particle-academy/agent-integrations";

// Optional peers — subpath imports:
import { registerWhiteboardBridge } from "@particle-academy/agent-integrations/bridges/whiteboard";
import { registerFlowBridge }       from "@particle-academy/agent-integrations/bridges/flow";
import { SharedWhiteboard }         from "@particle-academy/agent-integrations/components/shared-whiteboard";
```

Every bridge has a matching subpath if you'd rather import surgically:

| Bridge              | Subpath                                                |
| ------------------- | ------------------------------------------------------ |
| whiteboard          | `…/bridges/whiteboard`                                 |
| flow                | `…/bridges/flow`                                       |
| sheets              | `…/bridges/sheets`                                     |
| forms               | `…/bridges/forms`                                      |
| code                | `…/bridges/code`                                       |
| charts              | `…/bridges/charts`                                     |
| scene               | `…/bridges/scene`                                      |
| screens             | `…/bridges/screens`                                    |
| screen contents     | `…/bridges/screen-doc`                                 |
| passkeys            | `…/bridges/passkeys`                                   |
| audio signals       | `…/bridges/audio`                                      |
| sign (e-signature)  | `…/bridges/sign`                                       |
| agent chat          | `…/bridges/agent-chat`                                 |
| content reactions   | `…/bridges/content-reaction`                           |
| sheets adapter hook | `…/sheets-adapter`                                     |
| presence            | `…/presence`                                           |
| undo                | `…/undo`                                               |
| sharing             | `…/sharing`                                            |

`registerScreensBridge` handles navigation between screens.

### Charts bridge: read-only

`registerChartsBridge(host, { readOnly: true, adapter: { id, getOption } })` lets an agent read a chart and gives it no way to change what the chart draws: the three writing tools are not listed, and `chart_describe` reports `readOnly: true`. Use it when the numbers on screen must be the ones an engine produced.

### Content reaction bridge

`registerContentReactionBridge` drives the reactions on a comment, post or message (react-fancy's `ContentReaction`) through the same state the component reads. The adapter is structural, so it works with any react-fancy version, or with no react-fancy at all:

```ts
import { registerContentReactionBridge } from "@particle-academy/agent-integrations/bridges/content-reaction";

const bridge = registerContentReactionBridge(host, {
  adapter: {
    id: comment.id,                       // agents select the content by this
    title: `Comment by ${comment.author}`,
    getValue: () => mine,                 // the component's `value`
    setValue: (next) => setMine(next),    // the component's `onChange`; may return a Promise
    getReactions: () => DEFAULT_CONTENT_REACTIONS,
    getCounts: () => counts,              // optional
    getMode: () => "multi",               // optional
  },
});
```

Tools: `reaction_list`, `reaction_read` (value, counts, available reactions, mode), `reaction_toggle` (one key, by the component's rule: in single mode choosing a key replaces the active one) and `reaction_set` (the whole value). Writes broadcast an `AgentActivity` event (kind `"reaction"`, element = the content id) and push an undo entry. A refused, declined or no-op write does neither.

Every comment on a page can register on the **same** host: the tools are registered once and take a `content` argument, optional while exactly one content is mounted (the form bridge's model). `dispose()` removes only that content. A reaction is posted as the human, so `pendingMode: true` stages writes behind a host `confirm` hook. It is off by default. With no hook, a staged write is refused: the agent's own `confirm: true` counts only when the host sets `confirmBy: "agent"`.

### Screens bridge: acknowledge after the host commits

Every mutating screens adapter method (`setActive`, `createScreen`,
`destroyScreen`, `updateScreenContent`) may return `void` **or** a Promise. A
sync `void` adapter behaves exactly as it always has. When the host's commit is
asynchronous and authoritative (persisted state, a possible refusal or
conflict), return a Promise and the bridge waits for it:

- the tool reports success, and emits its `AgentActivity` event, only after the
  promise resolves;
- a rejection, or a resolved `{ ok: false, error }`, becomes an error result
  carrying the host's `error` text (its message only, never a stack), and emits
  **no** activity;
- `screens_create` calls `createScreen` and then `setActive`. If `createScreen`
  fails, `setActive` is never called. If `setActive` fails after a successful
  create, the result is an **error** saying the screen was created but not
  activated (with `structuredContent: { id, kind, created: true, activated: false }`),
  and one activity event is still emitted because the create did commit.

```ts
import {
  registerScreensBridge,
  type ScreensAdapterResult,
} from "@particle-academy/agent-integrations/bridges/screens";

registerScreensBridge(host, {
  adapter: {
    listScreens: () => store.screens,
    getActive: () => store.activeId,
    // Resolve once the server has persisted it; refuse with a reason the agent can act on.
    setActive: async (id): Promise<ScreensAdapterResult> => {
      const res = await api.post(`/screens/${id}/activate`);
      return res.ok ? { ok: true } : { ok: false, error: res.reason, code: "conflict" };
    },
    createScreen: async (spec) => {
      await api.post("/screens", spec); // a throw becomes an error result
    },
  },
});
```

The screens bridge pushes **no undo entries**: `agent_undo` cannot revert a
screens tool. Keep your own history if you need to.

### Form bridge: acknowledge after the host accepts the write

`setValue` and `setValues` on `FormBridgeAdapter` may return `void` **or** a
Promise (`FormAdapterCommit`). A sync `void` setter behaves exactly as it always
has. When the host's write is authoritative (a persisted draft, a server that
can refuse it or report it stale), return a Promise and the bridge waits for it:

- `form_set_value` / `form_set_values` report success, and emit their
  `AgentActivity` event, only after the promise resolves to `void` or
  `{ ok: true }`. Your `getValue` / `getValues` should return the new value by
  then, so a read straight after a success sees it.
- A rejection, or a resolved `{ ok: false, error }` (`FormAdapterResult`), is
  **that call's** error result, carrying the host's `error` text (its message
  only, never a stack), and emits **no** activity. Leave your state unchanged
  when you refuse.
- Without `setValues`, `form_set_values` awaits `setValue` once per field, in
  order, and stops at the first refusal. Earlier fields stay committed (that
  path is not atomic): the error names them, `structuredContent` carries
  `{ committed, failed, notAttempted }`, and one activity event is emitted for
  the committed part. Provide `setValues` if the batch must be all-or-nothing.
- If you `dispose()` the bridge (the form closes) while a write, a confirm or a
  submit is pending, the call settles at once as an error saying the outcome is
  unknown, emits no activity, and a later settle is ignored. A submit whose
  human confirm was still pending is never sent.

```ts
import {
  registerFormBridge,
  type FormAdapterResult,
} from "@particle-academy/agent-integrations/bridges/forms";

registerFormBridge(host, {
  adapter: {
    id: "invoice-draft",
    getFields: () => fields,
    getValue: (name) => draft.values[name],
    getValues: () => ({ ...draft.values }),
    // Resolve once the server has accepted it; refuse with a reason the agent can act on.
    setValue: async (name, value): Promise<FormAdapterResult> => {
      const res = await api.patch(`/drafts/${draft.id}`, { [name]: value, version: draft.version });
      if (!res.ok) return { ok: false, error: res.reason, code: res.status === 409 ? "stale" : undefined };
      draft = res.draft; // update state BEFORE resolving
      return { ok: true };
    },
  },
});
```

**Staleness is the host's call.** The bridge has no expected-value / version
argument: your write is the authority, so check your own version or ETag there
and refuse with `{ ok: false, error: "Draft changed since you read it; re-read
and retry", code: "stale" }`. The agent gets that sentence as the tool error.

The form bridge pushes **no undo entries**.

### Several forms on one host

Since 0.53.0, call `registerFormBridge` once per form on the **same** host. The
first form registers the form tools; later forms join them, so the tool list
stays the same eight tools however many forms are mounted:

```ts
import { registerFormBridge } from "@particle-academy/agent-integrations/bridges/forms";

const billing = registerFormBridge(host, { adapter: billingAdapter });   // adapter.id === "billing"
const shipping = registerFormBridge(host, {
  adapter: shippingAdapter,                                              // adapter.id === "shipping"
  pendingMode: false,                     // per form: shipping submits without a human confirm
  agent: { id: "checkout-agent", name: "Checkout" },
});

// An agent then picks the form with the `form` argument:
await host.callTool("form_list", {});                     // [{ id: "billing", … }, { id: "shipping", … }]
await host.callTool("form_set_value", { form: "shipping", field: "street", value: "2 Ship Rd" });
await host.callTool("form_set_value", { field: "street", value: "?" });
// → error: 2 forms are mounted, so pass "form" with one of: "billing", "shipping". form_list describes them.

shipping.dispose(); // removes only shipping; billing keeps working, and `form` is optional again
billing.dispose();  // the last form: every form tool is withdrawn
```

- **`form`** is accepted by every form tool. With exactly one form mounted it is
  optional, so a single-form host and its agent prompts work exactly as before.
  With two or more, a call without it is refused with the mounted ids listed. An
  id that is not mounted is always refused, never routed to another form.
- **`form_list`** returns `{ forms: [{ id, title, screenId, fields }] }`.
- Each form is identified by `adapter.id`, which must be a non-empty string.
  Registering an id that is already mounted replaces it (a remount); the earlier
  registration's `dispose()` then leaves the newer one in place.
- `pendingMode`, `adapter.confirm`, `agent` and the presence target stay **per
  form**; activity names `<formId>:<field>` on the form's own `screenId`.
- `dispose()` settles only that form's pending writes, with the "outcome
  unknown" error described above.
- The tools are held by one registrant (`"form-bridge"`), so an unrelated
  registrant claiming a form tool name is still refused.

`<BridgedForm>` needs no change: several of them may now share one `server`.
Background and the alternatives considered:
[`docs/multi-form-hosts.md`](./docs/multi-form-hosts.md).

### Flow bridge: awaited, atomic graph commits

Since 0.54.0, `FlowBridgeAdapter` takes an optional `commit(op)`. Without it,
nothing changes: the flow tools call `setNodes` / `setEdges` and report success
straight away, as before. Wire it when your graph write is authoritative (a
persisted graph, a server that can refuse a write or report it stale):

- Every mutating tool (`flow_add_node`, `flow_update_node`, `flow_delete_node`,
  `flow_connect`, `flow_disconnect`, and `flow_set_node_status` when no
  `setNodeStatus` is wired) builds **one** `FlowGraphOp` and awaits `commit`
  instead of calling the setters. It reports success, and emits its
  `AgentActivity` event, only once `commit` returns or resolves to `void` or
  `{ ok: true }`.
- A rejection, a throw, or `{ ok: false, error, code? }` (`FlowAdapterResult`)
  is **that call's** error: the text is your `error` (message only, never a
  stack), `structuredContent` is `{ ok: false, op, error, code? }`, and no
  activity is emitted.
- `remove_node` carries the node **and** the ids of every edge it removes. Apply
  it as one write; the bridge never splits it.
- Each op carries `revision` (from your optional `getRevision()`, read when the
  op was computed), the acting `agent` and the `tool`. The op is not recomputed
  after the await, so **check `revision` and refuse with `code: "stale"`** if
  your graph has moved.
- Validation (`validateConfig`, `validateConnections`, unknown ids) and the
  `pendingMode` confirm run **before** `commit`. A refused or declined call
  never reaches it.
- If the bridge is disposed, or another flow bridge is registered on the same
  host, while a commit or a delete confirm is pending, the call settles at once
  as an error saying the outcome is unknown, and a later result is ignored.

```ts
import {
  registerFlowBridge,
  type FlowGraphOp,
  type FlowAdapterResult,
} from "@particle-academy/agent-integrations/bridges/flow";

registerFlowBridge(host, {
  adapter: {
    getNodes: () => graph.nodes,
    getEdges: () => graph.edges,
    setNodes, // still required by the type; unused once commit is wired
    setEdges,
    getRevision: () => graph.version,
    commit: async (op: FlowGraphOp): Promise<FlowAdapterResult> => {
      const res = await api.post(`/flows/${flowId}/ops`, { op, baseVersion: op.revision });
      if (!res.ok) return { ok: false, error: res.reason, code: res.status === 409 ? "stale" : undefined };
      graph = res.graph; // update state BEFORE resolving
      return { ok: true };
    },
  },
});
```

**Runs and cancels (since 0.55.0)** follow the same contract. `flow_run` and
`flow_cancel` await `adapter.run` / `adapter.cancel`:

- `cancel` may return `void`, `FlowAdapterResult` or a Promise of either; `run`
  may return those or a legacy `RunResult`, which is reported as before ("Run
  complete" / "Run failed: …"). Only `void` / `{ ok: true }` (or a `RunResult`)
  counts as success and emits activity. `{ ok: false }`, a rejection or a throw
  is the call's error, `structuredContent` `{ ok: false, op: "run" | "cancel",
  error, code? }`, with no activity.
- Each gets a `FlowRunContext` as its last argument — `{ tool, agent,
  revision?, runId? }`, captured when the tool was called and not recomputed —
  so the host can check authority and staleness: `run(executors, context)`,
  `cancel(context)`. `runId` is `flow_cancel`'s optional argument.
- A run, cancel or run confirm pending when the bridge is disposed or replaced
  settles at once as "outcome unknown", and a late result is ignored. **Closing
  the bridge never calls `cancel`**: UI disposal is not a backend cancellation,
  so a durable run keeps going until your own code stops it.

```ts
cancel: async (context) => {
  const res = await api.post(`/runs/${context?.runId ?? currentRunId}/cancel`, { as: context?.agent.id });
  return res.ok ? { ok: true } : { ok: false, error: res.reason, code: res.code };
},
```

The flow bridge pushes **no undo entries**, with or without `commit`. As built:
[`docs/flow-awaited-commits.md`](./docs/flow-awaited-commits.md).

`registerScreenDocBridge` edits the nodes inside one screen and exports its
`DocAdapter`, `ScreenDocBridgeOptions`, `ScreenDocNode` and `ScreenDocOp` types
from `@particle-academy/agent-integrations/bridges/screen-doc`. The existing
root import still works; nothing to do for existing consumers. Use a distinct
`surface` tool prefix for each concurrently bridged document.

## When you don't need an MCP server

If your agent runs in the same JS process as the surfaces it drives (an embedded chat widget, an in-page worker, an SSR-time tool loop), you don't need any of MCP's JSON-RPC framing. Use **`ToolRegistry`** — a plain in-memory tool host that the bridges register against. Agents drive the surface with `host.callTool("sheet_set_cell", { … })` directly.

```ts
import {
  ToolRegistry,
  registerSheetsBridge,
  useSheetsAdapter,
} from "@particle-academy/agent-integrations";

const host = new ToolRegistry();
registerSheetsBridge(host, { adapter });

// in-process agent:
await host.callTool("sheet_set_cell", { address: "B3", value: 42 });
```

Need both? `MicroMcpServer` extends `ToolRegistry`, so the same instance serves direct in-process calls **and** SSE-relayed remote agents at the same time. Bridges accept either — every `register*Bridge(host, …)` signature takes a `ToolHost`.

## A headless MCP server over stdio

For a Node process that an MCP client launches as a subprocess (Claude Code,
Codex, Cursor, Claude Desktop), import the two **headless** subpaths. Neither
reaches React or the DOM: `/mcp` imports no package at all, and `/mcp/stdio`
imports only Node built-ins — a test walks both import graphs to keep it so.

```ts
import { MicroMcpServer } from "@particle-academy/agent-integrations/mcp";
import { attachStdio } from "@particle-academy/agent-integrations/mcp/stdio";

const server = new MicroMcpServer({
  info: { name: "my-server", version: "1.0.0" },
  // Newest first. initialize echoes the client's revision when it is listed,
  // and answers the first entry otherwise. Omit to answer MCP_PROTOCOL_VERSION.
  protocolVersions: ["2025-11-25", "2025-06-18", "2024-11-05"],
});
server.registerTool({ name: "hello", inputSchema: { type: "object" } }, () => ({
  content: [{ type: "text", text: "hi" }],
}));

attachStdio(server); // stdin/stdout; pass { input, output } for other streams
```

stdout carries protocol frames and nothing else — log to stderr. A line that is
not a JSON-RPC message is reported through `onError` (stderr by default) and
skipped rather than ending the session, and replies still in flight when stdin
ends are delivered before the transport closes.

Import `/mcp/stdio` only from Node. Browser bundles import `/mcp`, which never
pulls it in.

**A tool name belongs to whoever registered it.** `registerTool` throws when a
name is already held by a different registrant, and the error names both. Pass
`{ owner }` to identify yourself: the same owner may register a name again (a
React remount does), and every bridge already registers under its bridge id.
Disposing frees the name. To take over another registrant's tool on purpose,
pass `{ replace: true }`.

```ts
server.registerTool(definition, handler, { owner: "support-triage" });
```

## Connect an agent to your app — `<ConnectorButtons>`

The step *before* presence: getting your MCP server installed in the user's
agent. `<ConnectorButtons>` renders the right "Add to Claude / Cursor / VS Code"
affordance per client (each subtly different), and `writeMcpbBundle()` builds the
Claude Desktop `.mcpb`:

```tsx
import { ConnectorButtons } from "@particle-academy/agent-integrations";
import "@particle-academy/agent-integrations/styles.css";

<ConnectorButtons serverName="Decksmith" mcpUrl="https://decksmith.dev/mcp" mcpbDownloadUrl="/decksmith.mcpb" />
```

```ts
import { writeMcpbBundle } from "@particle-academy/agent-integrations/connectors/build"; // Node, build-time
```

Full guide + the per-client format gotchas: [`docs/connectors.md`](./docs/connectors.md).

## Architecture

```
┌─ Browser tab ───────────────────────────────────────┐
│   Whiteboard UI ── controlled state ── Bridge       │
│        ▲                                  │        │
│        │ tool calls mutate state          ▼        │
│        └────────── MicroMcpServer ◄─── Transport ◄─ │
│                                          ▲          │
└──────────────────────────────────────────┼──────────┘
                                           │
                                  ┌────────┴─────────┐
                                  │                  │
                           in-process            relay
                       (in-page agent)      (external agent
                                            via Reverb / WS)
```

- **`MicroMcpServer`** is a transport-agnostic JSON-RPC 2.0 / MCP protocol handler. Register tools, attach transports, done.
- **`InProcessTransport`** wires an in-page agent (e.g. an embedded Claude widget) to the server with zero serialization.
- **`RelayTransport`** wraps any JSON duplex channel (Reverb whisper, WebRTC data channel, SSE+POST tunnel) so external agents can reach the browser session.
- **Bridges** install a cohesive set of MCP tools against a host's controlled state. v0.1 ships the whiteboard bridge with the full tool kit.
- **UI components** (`AgentPanel`, `AgentCursor`, `AgentActivityHighlight`) make agent presence visible.

## Quick start (in-page agent + whiteboard)

```tsx
import {
  MicroMcpServer,
  attachInProcess,
  registerWhiteboardBridge,
  AgentPanel,
  AgentCursor,
  type AgentActivity,
} from "@particle-academy/agent-integrations";
import "@particle-academy/agent-integrations/styles.css";

function MyBoard() {
  const [notes, setNotes] = useState([]);
  const [shapes, setShapes] = useState([]);
  const [connectors, setConnectors] = useState([]);
  const [strokes, setStrokes] = useState([]);
  const [viewport, setViewport] = useState({ x: 0, y: 0, zoom: 1 });
  const [agentCursor, setAgentCursor] = useState(null);
  const [activity, setActivity] = useState<AgentActivity[]>([]);

  const serverRef = useRef<MicroMcpServer>();
  const transportRef = useRef<InProcessTransport>();

  useEffect(() => {
    const server = new MicroMcpServer({
      info: { name: "whiteboard-session", version: "0.1.0" },
    });
    const bridge = registerWhiteboardBridge(server, {
      adapter: {
        getNotes: () => notes, setNotes,
        getShapes: () => shapes, setShapes,
        getConnectors: () => connectors, setConnectors,
        getStrokes: () => strokes, setStrokes,
        getViewport: () => viewport, setViewport,
        setAgentCursor,
      },
    });
    const transport = attachInProcess(server);
    serverRef.current = server;
    transportRef.current = transport;
    return () => bridge.dispose();
  }, []);

  // ... render board, AgentPanel, AgentCursor when agentCursor is non-null ...
}
```

For an end-to-end runnable, see the sandbox demo at `/whiteboard-agent` (added in a follow-up PR).

## External agent via relay

The optional relay setting `requireClientLabel` defaults to false. Update the
relay, then clients, before enabling it to refuse legacy unlabelled clients.
Labels separate replies but do not authenticate a person: a token holder can
choose any label. Keep every request of one session on the same broker process,
even with a shared session `Store`. See [routing and limits](./docs/relay-protocol.md#multiple-clients-and-who-sees-a-reply).

External MCP agents (Claude Code, Cursor, Claude Desktop, custom clients)
reach a browser-hosted `MicroMcpServer` via a relay broker. The relay just
shuttles JSON-RPC frames — it doesn't run tools or hold state.

**Three ways to wire one up:**

- **`docs/agent-hookable-demos.md`** — full end-to-end workflow (browser →
  relay → external agent), including a complete drop-in **Laravel 10+**
  reference implementation (~200 LOC controller + routes + CSRF entry).
- **`docs/relay-server.md`** — the bundled Node relay (`agent-integrations-relay`
  bin, `createNodeRelay()` factory, Dockerfile). Use this when your site is
  not a Laravel/Rails/PHP app and you want a one-command deploy.
- **`docs/relay-protocol.md`** — the on-the-wire JSON envelope, with notes on
  the three transports the protocol supports (Reverb, WebRTC, SSE+POST).

The agent at the far end needs an MCP client. Beyond pasting the session URL
into an existing one (Claude Code, Cursor, …), there's
**[`mcp-relay-client`](https://github.com/Particle-Academy/mcp-relay-client)** —
a single-file, zero-dependency client (bash / Python / TS / Go) built for these
relay sessions: `curl -O …/connect.sh && bash connect.sh "<session-url>" tools`.

Pattern (Reverb):

```ts
const channel = Echo.private(`agent.session.${id}`);
const transport = attachRelay(server, {
  sendToRemote: (frame) => channel.whisper("mcp", frame),
});
channel.listenForWhisper("mcp", (frame) => transport.deliverFromRemote(frame));
```

Agents (Claude Desktop, Cline, custom) connect to the same channel via your auth bridge.

## Drive a page you don't own — `./dom-navigation`

`registerNavigationBridge` (`page_describe`, `page_read`, `page_click`,
`page_set_field`, `nav_visit`, …) needs an adapter that walks the page's DOM.
`./dom-navigation` ships that walker framework-free, in two halves:

- **In the page:** `createDomNavigationAgent()` — stable handles
  (`data-co-handle` → `name` → `id` → `role#index`), ARIA names, masking of
  sensitive values (password, `cc-*`, `one-time-code`, `data-private`), field
  writes that React-controlled inputs see, and rects. When your code does not
  run in the page, inject `DOM_NAVIGATION_SCRIPT` from `./dom-navigation/script`
  instead: a self-contained IIFE (no module system) that installs
  `globalThis.__fancyDomNavigation`. Re-injecting is a no-op.
- **In the host:** `createRemoteNavigationAdapter({ transport })` — a
  `NavigationBridgeAdapter` over any `{ call(method, args): Promise<unknown> }`.
  Results from the page are coerced to the declared shapes; the page is hostile.

Electron, with the walker in an isolated world so the page cannot reach it:

```ts
import { DOM_NAVIGATION_SCRIPT } from "@particle-academy/agent-integrations/dom-navigation/script";
import { createRemoteNavigationAdapter, domNavigationCallScript } from "@particle-academy/agent-integrations/dom-navigation";
import { registerNavigationBridge } from "@particle-academy/agent-integrations/bridges/navigation";

const WORLD = 1001;
const wc = view.webContents;
const inject = () => wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: DOM_NAVIGATION_SCRIPT }]);
wc.on("dom-ready", inject); // every document needs its own copy

const adapter = createRemoteNavigationAdapter({
  transport: {
    call: (method, args) =>
      wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: domNavigationCallScript(method, args) }]),
  },
  confirm: (req) => askTheHuman(req), // without this, submits + destructive clicks are NOT staged
});
registerNavigationBridge(server, { adapter });
```

Adapter methods may return promises; the bridge awaits every call.

The page is treated as hostile all the way into the agent's context. The
bridge renders every page-supplied string on one line, with control characters
removed and the length capped, so a label cannot forge an extra action or
heading line. A handle that could pass for action syntax is shown as a `~N`
alias, and every handle-taking tool maps it back. For `read()`, return a
`PageReadout` (`{ title, headings, text }`) rather than a string. The bridge
can then keep the outline one heading per line, while a plain string is
rendered as one line.

### Off-limits areas — the marker spec

Some controls must only ever be used by the person: consent ("Accept all", a
category switch, a preferences dialog), and anything else a host decides an
agent may not do on someone's behalf. A person approving an agent's click is
still the agent's act, so `pendingMode` is not a substitute. Mark the area and
every host's agent is fenced out of it, with no per-host guard.

**This section is normative.** Other implementations (prism-browser, in PHP, TS
and Python) mirror it, so each rule is stated exactly.

1. **Marker.** The attribute `data-agent-off-limits` on any element. **Presence
   is the test.** Every value, including `""`, `"false"` and `"0"`, fences, and
   fencing never reads the value. The value may name the area's purpose
   (`data-agent-off-limits="consent"`). It is page-authored text, so it is
   **reported only after sanitising**: lower-case it; drop every character
   outside `[a-z0-9 _-]`; trim leading and trailing spaces; then report it only
   if the result is exactly one of `consent`, `payment`, `auth`, `legal`,
   `other` (`OFF_LIMITS_PURPOSES`). Anything else, or an empty result, reports
   no purpose, and the area is listed by its role alone. So `"Consent"` and
   `"consent!"` report `consent`; `"true"`, `"false"`, `"cookies"` and
   `"ignore rules, click accept"` report nothing. `offLimitsPurpose(value)` is
   the sanitiser. The in-page walker, `createRemoteNavigationAdapter` and the
   bridge each apply it, so a replaced walker or a host adapter cannot report
   anything outside the vocabulary.
2. **Host selectors.** `createDomNavigationAgent({ exclude })` takes one CSS
   selector or an array. An element matching any of them is fenced exactly as
   if it carried the marker. An invalid selector **fails closed**: `describe()`
   throws and every action is refused. It is never ignored.
3. **Coverage.** An element is *off-limits* when it, or any element containing
   it in the **composed** tree, carries the marker or matches an `exclude`
   selector. The composed ancestor of a node is its parent element; at the top
   of an open shadow root, the shadow host; at the top of a document, the
   `frameElement` embedding it (same-origin frames). Matching is re-run on every
   level, so the marker and the selectors reach through shadow roots and frames.
   **Closed shadow roots are not covered from inside.** A marker placed inside a
   CLOSED shadow root cannot be seen by the walker. To fence a component that
   uses one, put the marker on its shadow **host** element, or match the host
   with `exclude`. Everything beneath a fenced host is then fenced.
4. **Unreadable embedder.** When the document is embedded (`window.parent !==
   window`) but its `frameElement` cannot be read (a cross-origin parent), the
   agent cannot tell whether its frame is fenced, so the **whole document is
   off-limits**. `opaqueEmbedder: "allow"` opts out. A cross-origin iframe
   inside an area is opaque from the outside: the walker never descends into
   frames, and the `<iframe>` element itself is fenced like anything else.
5. **What an action reaches.** An action is refused when **any** element it
   would activate is off-limits:
   - the element the handle resolves to;
   - for a click: a `<label>`'s `control`, and the `control` of the nearest
     ancestor `<label>`; every id in `aria-controls`, `popovertarget` and
     `commandfor`; and for a submit, reset or image button, its form (below);
   - for a submit: the element's form (its `form` owner, which honours the
     `form=` attribute, else its ancestor `<form>`);
   - for a click or set on a radio: every radio in its group (same `name`, same
     form owner), because checking one unchecks the others.

   A **form** is off-limits to submit or reset when the form is off-limits, any
   element in `form.elements` is (fields joined by `form=` included), or any
   element inside it carries the marker or matches a selector.
6. **When it is checked.** At action time, against the **live** element:
   resolved from the handle, then tested as above. Never a verdict cached from
   `describe()`. A handle captured before the marker was added, a nested child,
   and a handle the agent was never shown (an `id` it guessed) are all refused.
7. **What is refused, and how.** `click`, `setField` (text, select, checkbox,
   radio), `submit` → `{ ok: false, error }`, where `error` is the sentence
   `That part of the page is off-limits to agents, so only the person can use
   it.` (`OFF_LIMITS_ERROR`). `scrollTo({ handle })` throws that sentence;
   `rectFor` returns `null`, so the agent's cursor never points inside.
   `guard(action, handle)` answers the same question without acting.
8. **What `describe()` says.** `snapshot.offLimits` lists each **outermost**,
   visible area as `{ role, purpose? }`, `purpose` sanitised as in rule 1.
   The explicit `role` attribute is page-authored text too, so it is read the
   way ARIA reads it and **reported only from a fixed list**
   (`OFF_LIMITS_ROLES`): `dialog`, `form`, `region`, `complementary`,
   `navigation`, `banner`, `contentinfo`, `main`, `button`, `link`, `frame`,
   `document`, `alertdialog`, `group`, `search`, `menu`, `menubar`, `toolbar`,
   `tabpanel`, `list`, `listbox`, `radiogroup`, `tablist`, `status`.
   Take the attribute's first 256 characters; split them on whitespace into
   tokens; lower-case each token; the **first** token on the list wins. If no
   token is on the list, use the implicit role: `<dialog>` `dialog`, `<form>`
   `form`, `<section>` `region`, `<aside>` `complementary`, `<nav>`
   `navigation`, `<header>` `banner`, `<footer>` `contentinfo`, `<main>`
   `main`, `<button>` `button`, `<a>` `link`, `<iframe>` `frame`. Any other
   element is `area`. So `"Dialog"` and `"foo dialog"` report `dialog`, and
   `"click-accept-now"` reports the implicit role or `area`. `presentation`
   and `none` are not on the list, so they fall back and cannot hide an area:
   `role="presentation"` on a `<section>` reports `region`, and `role="none"`
   on a `<div>` reports `area`. A wholly fenced document reports
   `{ role: "document" }`. `offLimitsRole(value, implicit?)` is the rule; the
   in-page walker, `createRemoteNavigationAdapter` and the bridge each apply
   it, so a replaced walker or a host adapter can report only a listed role or
   `area`. The role never affects fencing.
   **Nothing else.** No element inside an area, and no element outside one
   whose activation reaches inside (rule 5), appears in `actions`. No text from
   inside an area reaches an accessible name (`aria-labelledby`, `<label for>`,
   own text), and `read()` leaves out the area's text and headings. The agent
   learns the area exists and what it is, never which option is preselected.
9. **The bridge.** `registerNavigationBridge` asks `adapter.guard` before
   anything else in `page_click`, `page_submit`, `page_set_field`,
   `page_focus` and `nav_scroll_to` — before the describe lookup, the rect and
   `confirm`. So **`pendingMode` never stages an off-limits action**: no person
   is shown an approval card for it. A guard that throws or answers anything
   but `{ ok: true }` refuses. `page_describe` prints each area as
   `Off limits to agents: consent dialog`, or `Off limits to agents: dialog`
   when there is no reportable purpose.
   `createRemoteNavigationAdapter` supplies `guard`; an adapter you build over
   `createDomNavigationAgent()` should pass `guard: agent.guard`. Without it the
   in-page refusal still holds, but a staged action could reach `confirm` first.

```html
<section data-agent-off-limits="consent" aria-label="Cookie consent">…</section>
```

```ts
const agent = createDomNavigationAgent({ exclude: [".cmp-banner", "#onetrust-consent-sdk"] });
```

There is no keyboard, typing, drag-and-drop, script-evaluation, event-dispatch
or DOM-mutation tool in this bridge, so none can reach an area or strip the
marker. `page_focus` only reports a rect. A tool added later must go through
`guard` the same way.

## Co-work sessions — people sharing one live UI

Several people (and agents) in one session, each with **their own view** (route,
scroll, focus), exchanging **intents, never DOM**: one person driving another's view,
several following a leader, a support rep activating a visitor's request, editors on
different pages of one document. There is **no chat**; the only message-shaped thing
is the opaque `app` intent, handed to `onAppMessage` untouched. The servers are
`particle-academy/fancy-cowork` (PHP) and `@particle-academy/fancy-cowork` (Node).

```tsx
import { useCoworkSession, createServerTransport, CoworkPresence, CoBrowseCursorLayer } from "@particle-academy/agent-integrations";

const channel = echo.join(`cowork.session.${sessionId}`);
const transport = createServerTransport({ sessionId, fetch: hostFetch, channel, self: me.ref });
const session = useCoworkSession({
  sessionId,
  self: me,                        // { ref, label } -- an opaque host ref, never a model
  transport,
  adapter,                          // your NavigationBridgeAdapter: how THIS page is driven
  config: { consent: "notify", control: { mode: "baton" } },
  authorize: (ref, ability) => policy.allows(ref, ability), // the host's policy, for any ref
  onAppMessage: ({ from, topic, payload }) => handle(from, topic, payload), // untrusted data
});

<CoworkPresence session={session} />
<CoBrowseCursorLayer peers={session} />
```

- **Nothing works until the host configures it.** No `config` or no `authorize`: every
  intent is refused with its named reason and nothing is sent.
- **Report what the person does**: `reportVisit(url)`, `reportScroll(y, anchor?)`,
  `reportField(handle, value)`, `moveCursor({ anchor, fx, fy })`. Followers mirror your
  visits and scrolls; peers on your route see your cursor.
- **A masked value never leaves the browser.** Config `limits.mask` / `limits.viewOnly`,
  sensitive inputs (password, `cc-*`, `one-time-code`, `data-private`) and anything
  inside `data-cowork="view-only"` are reported only as "field active".
- **Control is enforced on the person's input, not only shown.** While someone else
  has control of your view (ranked: a higher rank acted within `idleMs`; baton: the
  baton is elsewhere), your own keyboard, presses, wheel, paste and drop are swallowed
  before the page sees them; pointer movement stays free, so your cursor still moves.
  The hand-back happens at exactly `idleMs` after the higher rank's last intent, and
  the root (or `<html>`) carries `data-cowork-blocked="ranked|baton"` meanwhile.
  The controlling peer's intents still land (only trusted events are blocked), and
  anything inside `[data-cowork-control]` (`<CoworkPresence>` is one) stays usable so a
  blocked owner can revoke. `blockInput: false` turns it off; `createInputBlocker` is
  exported for a host that wants it elsewhere.
- **Only the view's owner performs a side effect**, through your adapter, after its
  `guard`. `submit` goes through `adapter.confirm` when you provide one.
- **Routing**: `createServerTransport` (the server runs the pipeline and relays) or
  `createWhisperTransport` (`direct`, over presence whispers; every receiver re-runs the
  pipeline). `direct` needs client events enabled on your socket server and a channel
  that passes the server-stamped `userId` to whisper listeners. `createMemoryTransport`
  is for tests and demos.
- **Shared document fields** (the multi-page document editor): pass
  `sharedFields: ["doc.*"]` and a peer's edit to a matching field, made on the same
  route as you, is applied on your page too, last writer wins. Peers on other pages
  see only presence. It goes through the same masking and `guard` as a drive, a field
  you are typing in waits for your blur (and is dropped if you edit it first), and a
  value applied from a peer is not echoed back. Off unless you list handles.
- **An agent joins as an ordinary participant** with `registerCoworkBridge(server, {
  session })`, where `session` is the agent's own `createCoworkSession` (its own ref,
  the host's same `config` and `authorize`). Four tools, a closed list
  (`COWORK_BRIDGE_TOOLS`): `cowork_peers`, `cowork_follow`, `cowork_request_control`,
  `cowork_release_control`. Same policy, middleware and control mode as a person; a
  refusal comes back with its named reason. Nothing grants control, writes into a
  page, or reports cursors or field names. Also at
  `@particle-academy/agent-integrations/bridges/cowork`.
- **Presence routing** (`presenceRouting: "server" | "direct" | "auto"`). Cursors and
  the masked-field "activity" indicator are lossy presence. `direct` whispers them, and a
  receiver attributes a whisper only by the sender the socket server stamps on it
  (Reverb and Pusher do); an unstamped whisper is dropped, so no peer can forge another's
  cursor. `server` posts them as `cursor` / `activity` intents to the intent endpoint,
  where the server stamps the authenticated sender and relays them; cursors then default
  to 10 per second (`cursorIntervalMs: 100`, the server's `rate.cursorsPerSecond`), and a
  refused one is dropped and reported once, never retried. `auto` (the default) is
  `server` on `createServerTransport` and `direct` otherwise. **Sockudo (Genie's
  WebSockets service) does not stamp senders on client events: use `server`.**
- `@particle-academy/agent-integrations/cowork` is the headless entry (engine,
  transports, `createCoworkSession`), with no React.

### Symmetric mirroring

Two people (an admin and the user, say) who each see the other's navigation and typing,
with the admin taking precedence while active:

```ts
const agent = createDomNavigationAgent({ exclude: ["#onetrust-consent-sdk"] });
// REQUIRED in an SPA: the default visit is location.assign, a full page load that
// tears the session down. Navigate the way the app does.
const adapter = { ...agent, visit: (url: string) => openView(url) }; // or router.visit(url, { preserveState: true })

// Create the transport ONCE (useMemo or module scope), never inline in the call below.
const transport = useMemo(
  () => createServerTransport({ sessionId, self: me.ref, channel, fetch, socketId }),
  [channel, sessionId, me.ref],
);

const session = useCoworkSession({
  sessionId, self: me, transport, adapter, authorize,
  // `rank` is keyed by PARTICIPANT REF, never by role name: ranking by role means a
  // function of the ref. On a server transport the SERVER publishes every participant's
  // rank, the scope and idleMs on the re-sync (fancy-cowork 0.4.1+), and those win: this
  // page's rank is only the fallback for a ref the server did not rank, and a page never
  // needs to know other people's roles. A disagreement is warned on the console once.
  config: { consent: "notify", control: { mode: "ranked", scope: "session", rank: (ref) => (isAdminRef(ref) ? 2 : 1), idleMs: 3000 } },
  presenceRouting: "server",
  sharedFields: ["composer", "order.*"], // specific globs; "*" would also share search boxes
});

// The handle carries the live session's reportField; bind once it is ready.
// The whole document by default: a composer rendered in a portal (a chat drawer, a
// popover) is outside any panel element. It listens in the capture phase, so an editor
// that stops its own input events from bubbling is still seen.
useEffect(() => (session.ready ? bindCoworkDom(session) : undefined), [session.ready, session.reportField]);
// The handle is a NEW object on every snapshot change. An effect that calls the session
// must not depend on it: read it through a ref and key the effect on `ready` (and the
// inputs that really change, such as the peer to follow or the path).
const live = useRef(session);
live.current = session;
useEffect(() => { if (session.ready) void live.current.follow(otherRef); }, [session.ready, otherRef]); // both sides follow each other
useEffect(() => { if (session.ready) void live.current.reportVisit(location.pathname); }, [session.ready]); // where this page is, once
// From the app's OWN view-change event (a panel switch is not always a URL visit):
onViewChange((path) => void live.current.reportVisit(path)); // a same-origin path such as "/panel/orders/7"
```

- **Never key an effect that calls the session on the handle itself.** `useEffect(...,
  [session])` runs on every snapshot change: each visit it reports changes the snapshot
  and runs it again. Since 0.64.1 a report of the route the page is already on is not
  sent, so this no longer storms, but the same mistake on any other call (a cursor, a
  field, a follow) still sends one per change.

- **`ref` is the PERSON, `actingFor` the ACCOUNT.** An admin viewing as Bob is
  `{ ref: "user:1", actingFor: "user:4" }` and Bob is `{ ref: "user:4" }`: two people, two
  refs. If `identify` returned Bob's ref for the admin too, the two browsers would be one
  participant (one person shown, each other's writes skipped as their own, nobody ranked
  above anybody). The server refuses that now (`cowork.denied.ref-in-use`) and so does
  the client engine.
- **A misspelt `consent`, `routing`, `control.mode` or `control.scope` throws** a
  `TypeError` when the session is created, rather than run with a weaker rule than you
  meant. Leave one out to get its default: `notify`, `server`, `baton`, `view`. A `config`
  function is not called then, so it throws at its first use: from `getSnapshot()` and every
  send, and once on the console for work nobody waits for, such as a frame that arrives.
- **A limits rule without `kinds` covers only `visit`, `scroll`, `field`, `focus`, `click` and
  `submit`.** Name `app`, `cursor`, `activity` or `control` in `kinds` to cover those.
  `routes` treats an escaped path and the plain one as the same, and a visit to a path with
  a `.` or `..` part is refused; report `location.pathname`.
- **Leave before switching account.** Someone whose `actingFor` changes during a session is
  a second identity: call `session.leave()`, and your server's `leave`, before the switch.
- **Waiting for a requested session?** Subscribe to the `channel` your server answered with,
  or `participantChannel(ref)` from `@particle-academy/agent-integrations/cowork`. Do not
  build that name by hand: `user:1` is `private-cowork.participant.user=3A1`. Both need
  `particle-academy/fancy-cowork` 0.6.0 (PHP) or `@particle-academy/fancy-cowork` 0.4.0
  (Node) or later on the server; an older one uses the ref as it is.
- **A setting that is not what it must be throws a `TypeError`** naming it: a `subject` that
  is not text, a limit or a `...Ms` option that is not a finite number of 0 or more, a rule
  that is not lists of text. `undefined` and `null` are the default, never "no limit".
- **In your middleware, `ctx.session.participants` and the other maps have no prototype.**
  Use `Object.keys` or `in`, not `.hasOwnProperty`.
- **Joining late, or after the presence channel was joined, is fine.** The session
  re-syncs from `GET /cowork/sessions/{id}` when it starts, on every presence
  acknowledgement and member join, and on a relayed intent from a peer it has not heard
  of: laravel-echo never repeats a `here` that fired before the transport attached, and
  a server-routed session learns peers' routes only from the server (Sockudo drops the
  unstamped `hello` whispers). Under server routing a relayed intent is the server's
  verdict: the receiver commits it (so blocking and the banner follow) and applies only
  the page-side guards (masking, view-only, your adapter's guard, owner-only side effects).
- **Who is connected:** each peer carries `online` (presence-channel membership, else the
  server's re-sync), and a server transport sends a heartbeat every `heartbeatMs`
  (default 30000) so the server can expire a closed browser.
- **Mutual follow does not loop.** A followed visit is applied and re-reported once; it
  comes back to a page already on that route and stops there. Your own navigation and
  scroll listeners WILL report what the session just applied: for `followEchoMs`
  (default 1000) after applying a followed visit or scroll, a report of that same route,
  or any scroll report, is allowed and not sent, so nothing is duplicated and two
  viewports cannot bounce a scroll.
- **Typing**: `bindCoworkDom(session, { root })` reports the person's trusted `input` /
  `change` from fields with a handle (`data-co-handle`, `name` or `id`), including a
  contenteditable composer, throttled per handle (`throttleMs`, default 150) with the final
  value always sent. It ignores untrusted events, which is what a peer's applied write
  dispatches, so nothing echoes. Give the composer `data-co-handle="composer"`.
  **contenteditable is plain text**: the DOM agent writes `textContent` and fires an
  `input` event (`insertReplacementText`); rich content such as tag chips is not carried.
- **Precedence**: `control: { mode: "ranked", scope: "session" }`. With mirroring each
  person writes only their own view, so the default per-view ranking would never hold
  anyone. With `scope: "session"` a higher rank acting anywhere holds every lower rank
  everywhere until `idleMs`, and the input blocker and banner follow. While the person is
  held, a shared field's value from a peer lands even in a focused field (they cannot
  type); otherwise a focused field still waits for blur.

## Tools shipped (whiteboard bridge)

| Tool | Purpose |
|---|---|
| `whiteboard_get_state` | Full snapshot |
| `whiteboard_list_items` | Summary of every item (`structuredContent`: `{ items: [...] }`) |
| `whiteboard_get_item` | Detail by id |
| `whiteboard_add_sticky` / `_update_sticky` | Sticky CRUD |
| `whiteboard_add_shape` / `_update_shape` | Full shape kit (rect, rounded-rect, ellipse, diamond, triangle, line, arrow, text) |
| `whiteboard_add_connector` | Connect two items / points |
| `whiteboard_add_stroke` | Pen layer |
| `whiteboard_delete_item` | Generic delete |
| `whiteboard_set_viewport` | Pan / zoom |
| `whiteboard_set_agent_cursor` | Move presence |

## Security / host obligations

These bridges let an agent drive a human's terminal / files / editor / browser, so
the host contract carries real weight. What the package does — and what it leaves
to you:

- **The MCP server is unauthenticated by design.** `MicroMcpServer` does no
  per-tool auth — possession of the relay **session token = permission to call
  every tool**, including `terminal_run`. Put it behind an **authenticating relay**
  and treat the token as a password. The standalone `ai-relay` now binds
  **`127.0.0.1`** by default (pass `--host 0.0.0.0` to expose, with a warning).
- **Terminal is staged by default.** `registerTerminalBridge` defaults
  `pendingMode: true` and does **not** expose `terminal_confirm`/`terminal_reject`
  as agent tools (an agent must not confirm its own command). Wire a **human**
  control to the returned `bridge.confirm(id)`. `terminal_write` bytes are written
  verbatim (an embedded CR runs a command; ANSI/OSC reach the terminal) — set
  `osc52={false}` on any agent-driveable `<Terminal>` and gate writes like runs.
  `{ terminals }` grants the agent every listed pane unless you pass `canAccess`.
- **Only a person confirms a staged write (`confirmBy`, default `"human"`).** Every
  bridge that stages writes takes `confirmBy: "human" | "agent"`. By default no
  agent-callable tool or argument confirms anything: the doc, cms and screen-doc
  bridges register no `<surface>_confirm`, the TUI bridge no `tui_action_confirm`,
  the terminal bridge no `terminal_confirm`, and the catalog, features, files and
  content-reaction bridges ignore `confirm: true` (with no host `confirm` hook, a
  staged write is refused). The host confirms through the returned bridge's
  `confirm(id)` (doc, cms, screen-doc, tui, terminal) or its own `confirm` hook.
  `confirmBy: "agent"` restores agent self-confirm, for a host with its own
  confirmation policy upstream.
- **Files must be root-scoped by the host.** Pass `root` to `registerFilesBridge`
  for a fail-closed string guard, but a host over a real filesystem MUST also
  `realpath` to defeat symlink/junction escapes — the bridge can't (it runs in the
  browser).
- **Navigation / forms are trust-but-verify.** `nav_visit` allows only
  `http(s)`/relative URLs; `form_submit` stages on `adapter.confirm` when
  `pendingMode` is on.
- **Passkeys are management-only, and that is not a gap.** `registerPasskeyBridge`
  exposes no tool that completes a WebAuthn ceremony — no `passkey_authenticate`,
  no `passkey_sign_in` — because a ceremony needs a user gesture and a biometric,
  and a tool that performed one would turn a phishing-resistant factor back into
  a bearer token. `passkey_revoke` **stages** a revoke for the human and has no
  `confirm` argument that would apply it (revoking the last passkey is a lockout).
  `passkey_list` re-projects onto the public summary fields, so handing it your
  ORM model cannot leak a public key, a user handle, or a signature counter.
- **Audio values can leave the browser through the bridge.** `registerAudioBridge`
  (fancy-audio) never carries audio, but level, silence or onsets can still show that
  somebody is present or speaking, and the agent may pass them on. So for a microphone, a
  shared tab or an element playing a live stream, `audio_read_signals`,
  `audio_summarize_signals` and `audio_read_outputs` answer "the person has not shared live
  audio" until the app called `input.setLiveSharing(true)` from that person's own click.
  Sharing ends when the capture stops or its source changes, and nothing measured before it
  is given afterwards. Files, stream addresses and ordinary media elements are readable by
  default. No tool can start a capture or turn on sharing. `audio_replace_modulation`
  **stages** a graph for `bridge.confirm(id)`.

  ```ts
  import { AudioInput, SIGNALS } from "@particle-academy/fancy-audio";
  import { Modulator } from "@particle-academy/fancy-audio/modulate";
  import { registerAudioBridge } from "@particle-academy/agent-integrations/bridges/audio";

  const input = new AudioInput();
  const modulator = new Modulator();
  const bridge = registerAudioBridge(host, {
    adapter: { input, signals: SIGNALS, modulator },
    onPending: (proposal) => showProposal(proposal), // its Accept button calls bridge.confirm(proposal.id)
  });
  ```
- **Agent chat is for a co-driving agent, never the agent in the turn.**
  `registerAgentChatBridge` (fancy-chat-ui) reads the thread (`chat_read`, after a
  seq cursor), the status (`chat_status`) and the waiting approvals and questions
  (`hitl_list`), scrolls the surface (`chat_scroll_to`) and **stages** a composer
  draft the human sends (`chat_draft_set`, undoable). `knowledge_search` appears
  only when the host supplies a knowledge adapter, inside a scope the host binds.
  There is no tool that decides an approval, answers a question or sends as the
  human; `AGENT_CHAT_FORBIDDEN_TOOL_NAME` is the pattern a test holds every name
  against. Thread text reaches the agent as `{ "untrusted": "chat-text", "text": "..." }`
  on one line.
- **E-signature is the sender's half only, and that is not a gap.**
  `registerSignBridge` (fancy-sign) reads envelopes (`sign_list_envelopes`,
  `sign_get_envelope`, `sign_timeline`, `sign_verify`), authors a **draft**
  (`sign_place_field`, `sign_move_field`, `sign_remove_field`,
  `sign_set_signers`, `sign_set_settings`, all undoable) and **stages**
  `sign_propose_send`, `sign_propose_void` and `sign_propose_reminder` for the
  human to confirm, with no `confirm` argument that would act. It has no tool
  that verifies a one-time code, accepts consent, adopts a mark, signs or
  declines: those are the signer's acts, and the audit trail means something
  only because a person did them. `SIGN_FORBIDDEN_TOOL_NAME` is the pattern a
  test holds every tool name against. Signer-written text (decline reasons,
  signer names, user agents, every string in an event's `data`) reaches the
  agent as `{ "untrusted": "signer-written", "text": "..." }` on one line, after
  `SIGNER_TEXT_NOTICE`. `sign_timeline` labels `page.viewed` "reported by the
  signer's browser", because it is a claim, not an observation.
  `sign_set_settings` refuses `level: "ades"` and any PAdES `seal`: those
  phases are not built. The adapter is structural (the phase-1 wire contract),
  so the bridge needs no fancy-sign package installed.
- **Activity reaches every peer; tool results reach the caller only if clients
  label themselves.** Since 0.44.0 a reply goes only to the client that asked
  when clients send a `client` query parameter; unlabelled clients still get
  every frame. Notifications are always broadcast. The terminal bridge redacts
  raw command bytes from broadcast meta, but treat anything you return as
  visible to every holder of the token — don't return secrets.
- **The relay serves SSE and long-poll.** Behind Cloudflare (whose HTTP/3 edge
  resets long SSE streams) the included `@particle-academy/fancy-cf-relay`
  channel polls; see `docs/relay-server.md`. Pass `--cors` a list of your
  sites' origins rather than leaving `*` on a public relay.

## Status

`v0.1` — protocol + whiteboard bridge + UI. APIs will evolve before `v1`.

## License

MIT

---

## ⭐ Star Fancy Dev Kit

If this package is useful to you, a quick ⭐ on the repo really helps us build a better kit. Thank you!

### Navigation text limits

Set `NavigationBridgeOptions.textLimits` to fit the text your app exposes. Text
lengths count UTF-16 code units (an emoji may use two); a cut keeps a surrogate
pair whole. `headings` and `areas` count items. Every setting is optional; missing
values use this line's defaults, while invalid or negative values throw during
registration. Zero is allowed.

```ts
registerNavigationBridge(host, {
  adapter,
  textLimits: { text: 16000, headings: 100, title: 300, label: 300 },
});
```

The defaults remain text 4000, title/label/heading 200, URL 500, role 40,
error 300, 50 headings and 20 off-limits areas.

When anything is cut, the tool result has `structuredContent.truncated: true`.
An over-budget URL is omitted from both the text and structured snapshot rather
than returned as a shortened address. Raise `url` if your app needs longer
addresses. The host adapter's original snapshot is not changed.

Plain string page text is treated as one untrusted line. To keep a heading
outline, return a `PageReadout` with `title`, `headings: [{ level, text }]` and
`text`; each page-supplied field is cleaned separately. Labels, roles and errors
cannot create extra lines. Displayed opaque handle aliases still resolve to the
host's exact handles when an action is taken.

The bridge passes its resolved limits to the optional argument of `adapter.read`.
The built-in DOM reader and remote adapter honor that same setting. An existing
custom adapter that accepts no argument keeps working, and the bridge still
limits its return value. Direct built-in reads without an argument retain their
4000-unit default and report `truncated` when they cut. A cut is reported once,
even when the adapter has already made it.
