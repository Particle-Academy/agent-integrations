# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Pre-1.0:** breaking changes may land in MINOR releases — read the entry, not
> the version number. This changelog begins at 0.32.0; for earlier history see
> the git log.

## [Unreleased]

## [0.74.0] - 2027-01-01

### Security

- Relay replies, batches, cancellation and progress now keep each client's
  request ids separate. Update relay servers first, then clients. To refuse
  legacy unlabelled clients, enable `requireClientLabel` (default false) after
  updating them. Labels are not authentication; share session tokens only with
  trusted clients. Pending requests have configurable count, byte and lifetime
  limits per session and across the broker. Scoped calls are refused before
  forwarding when full; legacy forwarding keeps working. Pending calls and
  labelled replies survive a reconnect. Duplicate caller ids remain supported.
  A labelled client may send before opening its receive stream.

### Added

- `NavigationBridgeOptions.textLimits` configures page text, labels, titles,
  headings, URLs, roles, errors and count limits. Cuts report
  `structuredContent.truncated`; over-budget URLs are omitted. Unicode pairs
  remain whole. Existing main defaults stay unchanged. The built-in and remote
  readers use the bridge setting; direct DOM reads retain the 4000-unit default
  and now report cuts. Custom adapters that ignore read arguments keep working.
  **Consumer action:** inspect `truncated` and raise the relevant setting when
  the app needs more text or a longer URL.

### Fixed

- Corrected multi-instance relay guidance: route every request of a session to
  the same broker process. A shared session `Store` does not share queues or
  request routing. Apps running several instances must use session affinity.

## [0.73.0] - 2026-12-26

### Changed

- **BREAKING:** relay clients use Bearer headers and fetch-based browser streams. **Update the relay first.** Hosts running their own relay must read `Authorization: Bearer <token>` on every session route and allow that header through their CORS policy. The header-capable `fancy-cf-relay` is now a regular dependency (`>=0.5.0 <2.0`), and stale copies are refused before making requests. A new client needs an updated relay unless the app explicitly sets `allowQueryFallback: true`. That option defaults off; only a 401 without a Bearer challenge can trigger the single legacy negotiation. A Bearer challenge or prior header acceptance at the origin prevents downgrade, including reconnects. One warning explains that servers and proxies may log query addresses. An older relay's cross-origin preflight may still block the browser, where fallback cannot help.

- A page that goes away while sharing (`useCoBrowseSession`, `SharedWhiteboard`) now also ends the session at the relay, so its token stops working at once. Nothing to do.

### Added

- The Node relay accepts Bearer headers on all session routes, refuses empty, repeated or conflicting credentials, and exposes its Bearer 401 challenge through the existing CORS policy. Legacy query clients remain enabled by default; `allowQueryTokens: false` or `--allow-query-tokens false` refuses query credentials.
- Browser posts, session teardown and terminal recipes carry credentials in headers. Receive and network diagnostics omit credentials and request addresses.
- Receive and send share the channel's `postFrame` authentication state while retaining this package's queue, retry and error metadata. Host onFrame listener errors are logged with their original error for debugging.
- `useCoBrowseSession` and `SharedWhiteboard` expose `allowQueryFallback` and `onWarning`, surface receive authentication refusals, and share the channel's authentication state for unregister, including after stop/unmount or an abandoned registration. The hook's `relayError` is shown by CoBrowsePresence. Teardown preserves CSRF headers, never silently enables query fallback, and never reopens receive work.

## [0.72.0] - 2026-12-26

### Added

- `registerAudioBridge` (`/bridges/audio`) for `@particle-academy/fancy-audio`: list, read
  and summarise signals, read the capture state, read and propose the modulation graph, read
  its outputs. Values of a live capture stay closed until the person shared that capture.
  No tool starts a capture or turns on sharing. The adapter is typed structurally, so there
  is no new dependency.

## [0.71.1] - 2026-12-24

### Security

- **An agent could keep running tools after sharing was stopped.** Calling `start()` on a
  relay transport that was still connecting opened a second channel, and `close()` closed
  only the last one. The first stayed open and went on running the agent's calls; while
  both were open, every call ran twice. `attachSseRelay()` already calls `start()`, so a
  host that called it again was affected. Upgrade; nothing else to do.
- `useCoBrowseSession` and `SharedWhiteboard`: stopping (the hook) or unmounting while the
  relay was still answering the registration left a relay open that nothing could close,
  and so did starting twice. Unmounting a shared `SharedWhiteboard` never closed its
  relay. Upgrade; nothing else to do.
- After `close()`, `SseRelayTransport`, `RelayTransport`, `InProcessTransport` and
  `StdioTransport` run no tool and send nothing, whatever still arrives: late frames,
  answers of calls that were running, frames waiting to be sent or retried. They also
  leave the server. A POST that was already on its way is not taken back.
- **If you call fancy-cf-relay's `createRelayChannel()` yourself** and pass its channel to
  `RelayTransport` or `attachRelay()`, this version is not enough: upgrade
  `@particle-academy/fancy-cf-relay` to 0.3.1 or later as well. Its channel had the same
  defect. `attachSseRelay()`, `useCoBrowseSession` and `SharedWhiteboard` do not need it.

### Changed

- `SseRelayTransport.start()` works once. If the channel cannot be created at all, the
  state becomes `error` and another `start()` does nothing: close the transport and attach
  a new one. A connection that drops still reconnects by itself.

### Fixed

- Relay server: a client that reconnected before the relay noticed its first stream or
  poller was gone could lose the reply waiting there. The unread frame was dropped because
  somebody was connected, even when that one had never been sent it. It now goes to the
  first eligible subscriber that joined after it was sent, once; it is still dropped when
  another subscriber was sent it, and still held when nobody may read it. Nothing to do.
- Relay server: `requeue()` no longer looks frames up by their text, so two identical
  frames are not confused, and a frame put back after its stream has left is handed on
  instead of lost. If you wrote your own adapter: `requeue` on a poll puts back as many
  frames as you pass, counted from the end of what `wait` returned.

## [0.71.0] - 2026-12-24

### Added

- **`onError` on `SseRelayTransport` / `attachSseRelay`** (`onRelayError` on
  `useCoBrowseSession`): called with a `RelaySendError` for every frame that was given
  up, saying which one and why. Pass it if a lost reply matters to your app.
- `sendRetry` (`attempts` 5, `baseDelayMs` 500, `maxDelayMs` 10000), `sendTimeoutMs`
  (30000) and `maxQueuedFrames` (1000) on the same options.
- `SseRelayTransport.onFrame(listener)`: every frame the page receives. If you open a
  second `/events` stream on a session just to log it, use this instead: see the
  relay server entry below.
- Relay server: `maxHeldFrames` (default 64, `0` holds none), as `--max-held-frames` /
  `MAX_HELD_FRAMES` on the command line, and `requeue(frame)` on what `subscribe()`
  returns, for an adapter that took a frame and could not write it.
- Relay server: `maxQueuedBytesPerSession` (default 1 MiB) and `maxQueuedBytes` (default
  32 MiB for the whole relay), as `--max-queued-bytes-per-session` /
  `MAX_QUEUED_BYTES_PER_SESSION` and `--max-queued-bytes` / `MAX_QUEUED_BYTES`;
  `retryAfterSeconds` (default 1); and on `RelayBroker`, `queuedBytes` and `accept()`,
  which is `inbox` / `outbox` with the reason a frame was not accepted.

### Changed

- The browser sends its frames to the relay one at a time, in order. They used to go
  out all at once and could arrive in any order. A frame that waits when the page is
  closed is lost. Nothing to do.
- A frame the relay does not accept turns the relay state to `error`, and back to `open`
  with the next frame it accepts. It used to be ignored.

### Fixed

- **A frame the relay refused was lost without a word.** The answer to the POST was never
  looked at. `503 {"error":"relay_busy"}`, which says the frame was not accepted, is now
  sent again, no sooner than `Retry-After`. Nothing else is ever resent: after a network
  error, a timeout or another status the relay may have the frame, and a tool call must
  not run twice. Upgrade; nothing else to do.
- **Relay server: a frame sent while nobody listened was dropped, and its sender told
  `ok`.** It is now held for the first subscriber that arrives on that side. A reply
  is held for the client that asked and given to no other. Upgrade the relay.
- **Relay server: a stream that closed took its unread frames with it.** They are held
  again when nobody else has them. A frame that may have been written is never sent again.
- Relay server: a page on another origin can read `Retry-After`
  (`Access-Control-Expose-Headers`).
- `SharedWhiteboard` subscribed to its session twice, and the stream that only fills the
  activity log could take a frame from the one that runs it. It subscribes once now.

### Security

- **Relay server: anyone who could reach it could fill its memory.** `register` asks for
  no credentials, and the unread frames of a subscriber that stopped reading piled up
  without limit. The frames waiting in one session, and in the whole relay, are now
  limited in bytes. A session over its limit loses its own oldest frames. When the relay
  is full, a frame that would have to wait is refused with `503 relay_busy`, which this
  version's senders repeat; a reader that is connected and waiting is still served.
  Frames still unread when a session ends are dropped with it. Upgrade the relay. If a
  session of yours legitimately has more than 1 MiB waiting, raise
  `maxQueuedBytesPerSession`. If you call `inbox()` or `outbox()` yourself, `false` can
  now also mean the relay was full: `accept()` tells you.

## [0.70.1] - 2026-12-22

### Fixed

- **`ScreensActivityBridge` clears a screen's agent highlight again.** Its own
  update restarted it and cancelled the fade, so the highlight
  stayed on for good. It now clears after
  `fadeMs`. Upgrade; nothing else to do.

## [0.70.0] - 2026-12-22

### Added

- Co-work: `participantChannel(ref)`, the name of a participant's own private channel, as
  the servers build it. It needs `particle-academy/fancy-cowork` 0.6.0 (PHP) or
  `@particle-academy/fancy-cowork` 0.4.0 (Node), or later: with an older server it is the
  wrong name for a ref that has other characters than letters, digits and `_@,.;-`.

### Changed

- Use Vitest, jsdom and a local React createRoot/act test harness; remove testing-library development dependencies without changing assertions or test counts.

### Security

- **Co-work: a peer could freeze another participant's page.** A mask, view-only, limit
  or `sharedFields` glob with several `*` could take many seconds on a long value sent by
  a peer. Glob matching now takes time in proportion to the value; what a glob matches is
  unchanged. Nothing to do.
- **BREAKING: co-work, a route rule covers every spelling of a path.** A visit whose path
  has a `.` or `..` part, escaped or not, is refused (`cowork.denied.origin`), and `routes`
  globs treat an escaped character and the character itself, and `//` and `/`, as the same.
  What to do: report the path the browser shows (`location.pathname`); check any `routes`
  glob that relied on an escaped spelling being different.
- **BREAKING: co-work, a limits rule that names `app`, `cursor`, `activity` or `control` in
  `kinds` now applies.** It was ignored. A rule without `kinds` covers what it did. What to
  do: read your `limits` rules that name one of the four. An `allow` rule naming one now
  limits that kind to what your allow rules match.
- **BREAKING: co-work, `evaluateFollow` takes a ref or `null` as target**, else 422
  `cowork.invalid.intent`, and an intent nested deeper than 62 levels is 422. Nothing to do,
  unless you send either.
- **BREAKING: co-work, an unknown `consent`, `routing`, `control.mode` or `control.scope`
  throws.** A misspelt mode ran with no control at all, a misspelt `consent: "accept"`
  waited for nobody, and a misspelt `scope: "session"` meant `view`. `resolveConfig` and
  `createCoworkSession` now throw a `TypeError` naming the setting; with
  `useCoworkSession` it reaches your error boundary. A `config` function is called at first
  use, not at creation, and throws there. An absent, `undefined` or `null`
  value takes the default: `notify`, `server`, `baton`, `view`. What to do: check the
  spelling, in lower case. `consent` is `none`, `notify` or `accept`; `routing` is
  `server` or `direct`; `control.mode` is `free`, `ranked` or `baton`; `control.scope` is
  `view` or `session`. For no control, write `{ mode: "free" }`.
- **BREAKING: co-work, a `subject` that is not text throws**, as on the servers. What to do:
  return a ref, `String(user.id)` for a numeric id. Absent or `null` is the starter.
- **BREAKING: co-work, a limit that is not a number throws** instead of being no limit at all. This
  covers every number in `rate` and `size`, `maxParticipants` and `control.idleMs`: each must
  be finite and 0 or more. `limits`, `rate` and `size` must hold the names they know, `mask`
  and `viewOnly` lists of text, and `allow` and `deny` lists of rules with known `kinds`. An
  absent, `undefined` or `null` value is the default. The `...Ms` options of
  `createCoworkSession`, `createServerTransport` and `bindCoworkDom` are checked when you
  pass them. What to do: fix what the `TypeError` names; for a limit you want out of the way,
  write a large number, not `Infinity`.
- **BREAKING: co-work, the engine refuses a second identity on every operation.** Only
  joins and intents checked that the account acted for was the participant's own;
  `evaluateActivate`, `evaluateConsent`, `evaluateEnd`, `evaluateLeave` and
  `evaluateFollow` now refuse with `409 cowork.denied.ref-in-use`. What to do: if you call
  these yourself, pass the `actingFor` the participant joined with. Sessions do it for
  you.
- **BREAKING: co-work, the size limits cover the whole intent.** What sits beside an `app`
  intent's `payload` counts against `size.intentBytes`, `envelope.revision` must be a
  whole number or absent on every kind, and a join route that is not text or is longer
  than 2048 becomes `/`. What to do: nothing, unless you send extra keys beside
  `payload`; put them inside it.
- **Co-work: a name every JavaScript object has, such as `valueOf`, no longer counts as a
  participant.** A peer could follow, and a host's own engine call act on, somebody who
  was never in the session. Nothing to do.

- Patch the cross-spawn development dependency tree for GHSA-ghv9-86vm-4v8m on Windows; the published package is unchanged.

- Patch the Vite development dependency tree for GHSA-p4f5-76q4-ffq7; dev-server only; the published package is unchanged.

## [0.69.0] - 2026-11-26

Not published on its own: everything below first ships in 0.70.0.

### Added

- **`registerGraphBridge` (`/bridges/graph`, also in the root barrel), for
  `@particle-academy/fancy-graph` views (CC-fancy-0062).** Opt-in and view-only:
  no tool exists until the host calls it, and no tool can change the app's
  nodes or links. Agents read the graph (`graph_get_state`, a bounded and
  filterable `graph_list_nodes`, `graph_get_node` with its links in a stable
  order) and move the view (`graph_select`, `graph_focus`,
  `graph_step_focus` along links by screen direction or next / previous,
  `graph_fly_to`, `graph_fit`, `graph_search`). Labels and link kinds come back
  on one line and capped; every list size is a configurable limit. The bridge
  imports neither fancy-graph nor three and adds no dependency or peer: hosts
  pass fancy-graph's `GraphData` and view handle straight through. Nothing to do
  unless you want it.

## [0.68.0] - 2026-11-24

### Fixed

- **Co-work: a peer no longer keeps a stale cursor after a socket reconnect.** A
  Pusher-protocol socket server keeps no history, so a cursor move or masked-field
  activity published while a socket was down reached nobody. After the reconnect
  the page re-authorized its channel and re-synced the session, but never re-sent
  its presence, so the peer showed the old position until the next move (lab test
  87, Laravel host, runs 1287 and 1300). A session now re-publishes its latest
  cursor and activity state once when its presence channel is acknowledged again
  (laravel-echo and fancy-query/socket both re-fire `here` on a reconnect) and when
  a member is added (a peer whose socket came back). Only the latest is sent, never
  the history, and in both `server` and `direct` presence routing. Peers treat a
  re-sent frame as idempotent: a cursor, activity or `hello` identical to what they
  already hold changes nothing, so it neither wakes an idle peer nor counts as a new
  move or activity event. Membership after a reconnect was already corrected from the
  channel's `here` list (missed `member_added` / `member_removed`); a test now holds
  that. Nothing to do as a consumer; one extra presence frame per reconnect or join,
  and only when this page has published a cursor or activity.

**What a consumer must do.** Nothing, unless you compared `MCP_PROTOCOL_VERSION`
with a literal, relied on `-32601` for an unknown tool, or relied on a throwing
tool handler producing a JSON-RPC protocol error. A client that asks for
2025-06-18 gets exactly the handshake it got before (`protocolVersion`
2025-06-18, same capabilities, same tools, same successful results). The two
error-shape fixes below reach it too, under every revision, because 2025-06-18
already specifies both of them; the old behaviour was a deviation, not a
per-revision difference.

Separately, eleven list tools and the shared undo tool `agent_history` now return
`structuredContent` as an object (see below). If your code reads `structuredContent` from one of them, read the named
key instead (`result.structuredContent.nodes`, not `result.structuredContent`).
**An agent or client that reads only the text content is unaffected**: the
text of every one of these tools is byte-for-byte what it was.

### Added

- `MCP_PROTOCOL_VERSIONS` (exported from the root and `./mcp`): the revisions
  `MicroMcpServer` speaks by default, newest first.

### Changed

- **BREAKING (default only): `MicroMcpServer` negotiates the protocol revision
  by default.** The default `protocolVersions` was `["2025-06-18"]`, so every
  client was answered 2025-06-18 whatever it asked for. It is now
  `["2025-11-25", "2025-06-18", "2024-11-05"]`: a requested revision in that
  list is echoed, and anything else (including no version) is answered
  2025-11-25, the spec's rule. 2025-03-26 is deliberately not offered, because
  it requires servers to accept JSON-RPC batches and the stdio transport does
  not. A host that passes `protocolVersions` keeps exactly its own list; it is
  never merged with the default. **Do:** nothing, unless you want the old
  single-revision behaviour, in which case pass `protocolVersions: ["2025-06-18"]`.
- **BREAKING: `MCP_PROTOCOL_VERSION` is now `"2025-11-25"`** (was
  `"2025-06-18"`). It names the newest revision spoken. **Do:** if you compared
  it with `"2025-06-18"` or sent it as the version a 2025-06-18-only peer must
  accept, use the literal or `MCP_PROTOCOL_VERSIONS` instead.
- **BREAKING: an unknown tool in `tools/call` returns JSON-RPC error `-32602`**
  (invalid params), not `-32601`, as the MCP spec requires: the method exists,
  its `name` is what is wrong. The message is unchanged, including the
  "was withdrawn" wording for a tool whose surface unmounted. **Do:** if you
  matched `-32601` for this case, match `-32602`.
- **BREAKING: a tool handler that throws now returns a result with
  `isError: true`** and the thrown message as its text content, instead of a
  JSON-RPC protocol error. That is a tool execution error in the spec's terms,
  which the model sees and can correct; clients may hide a protocol error from
  it entirely. This applies to every thrown value, including an
  `rpcError(...)`-shaped one. **Do:** if you read `error` off a `tools/call`
  reply to detect a failed handler, read `result.isError`. Handlers that already
  return `errorResult(...)` are unaffected.
- **BREAKING: eleven list tools return `structuredContent` as an object, not an
  array** (CC-fancy-0064). MCP types `structuredContent` as a JSON object, and a
  client that validates it rejected these results. Each now wraps the SAME rows
  under one key; the rows and the text content are unchanged.

  | Tool | Was | Now | Do |
  |---|---|---|---|
  | `screens_list_kinds` | `[{ kind, label?, ... }]` | `{ kinds: [...] }` | read `.kinds` |
  | `slide_list` | `[{ id, layout, elementCount, title }]` | `{ slides: [...] }` | read `.slides` |
  | `catalog_list_products` | `[{ id, name, active, lookupKey, priceCount }]` | `{ products: [...] }` | read `.products` |
  | `catalog_list_prices` | `[{ id, productId, currency, ... }]` | `{ prices: [...] }` | read `.prices` |
  | `artboard_list_pieces` | `[{ sectionId, title, pieces }]` | `{ sections: [...] }` | read `.sections` |
  | `flow_list_nodes` | `[{ id, kind, label, x, y, status }]` | `{ nodes: [...] }` | read `.nodes` |
  | `flow_list_node_kinds` | `[{ name, category, label, ... }]` | `{ kinds: [...] }` | read `.kinds` |
  | `flow_list_edges` | `[{ id, from, to }]` | `{ edges: [...] }` | read `.edges` |
  | `whiteboard_list_items` | `[{ id, kind, summary }]` | `{ items: [...] }` | read `.items` |
  | `tui_surfaces_list` | `[{ id, kind, label, commands }]` | `{ surfaces: [...] }` | read `.surfaces` |
  | `agent_history` | `[{ timestamp, bridgeId, action, label }]` | `{ history: [...] }` | read `result.history` |

  `agent_history` (CC-fancy-0067) is the shared undo tool every undo-staging
  bridge registers, so it appears on every such server; its text content is
  unchanged. Every tool in the package now returns an object, and
  `structured-content-shape.test.ts` holds that with no exceptions.

  `artboard_list_pieces` uses `sections`, not `pieces`, because each row is a
  section carrying its own `pieces` array. **Do:** read the key in the table
  instead of the bare result, e.g. `result.structuredContent.nodes` for
  `result.structuredContent`. An agent reading only the text content needs no
  change.
- **The git bridge wraps an array result as `{ items }`.** Its adapter results
  are typed `unknown` and were sent as `structuredContent` as-is, so an adapter
  returning a list (from `status`, `log`, `diff`, `reviews`, `checks`,
  `propose` or `applyProposal`) produced an array. An object result passes
  through unchanged, and the text content is unchanged. **Do:** nothing, unless
  your adapter returns an array and you read `structuredContent`: read `.items`.
- The TUI bridge's tool wrapper applies the same guard: a handler that returns
  an array is sent as `{ items }` (`{ surfaces }` for `tui_surfaces_list`).
- CI: re-pin org third-party allowlist to 2614224

## [0.67.0] - 2026-11-18

**What a consumer must do.** Nothing: both additions are new. `registerTemplateBridge`
needs `@particle-academy/fancy-template-ui` (an optional peer) only if you use it.

### Added

- **`registerTemplateBridge`** (`./bridges/template`, prefix `tpl_`): the
  document builder (`@particle-academy/fancy-template-ui`) as an MCP surface,
  built on `registerDocBridge`. Every mutation is staged and **only a person
  applies it**: always-confirm, no confirm tool, and no option to add one
  (`TEMPLATE_FORBIDDEN_TOOL_NAME`). An op the builder would refuse (removing a
  required-once block, a second one, a signing kind inside a repeat, a field the
  host did not offer, props that fail a kind's schema) is refused at staging,
  with the reason. Tools: `tpl_describe`, `tpl_get`, `tpl_list`, `tpl_get_node`,
  `tpl_add`, `tpl_update`, `tpl_remove`, `tpl_move`, `tpl_reject`,
  `tpl_set_style`, `tpl_set_page`, `tpl_insert_field`, `tpl_list_kinds`,
  `tpl_list_fields`, `tpl_get_page`, `tpl_inspect`, `tpl_pending`. Host strings
  (field labels, samples, list and kind labels) reach the agent fenced as data
  and on one line. The builder's logic comes from the host as `core`
  (`import * as core from "@particle-academy/fancy-template-ui/core"`), so
  fancy-template-ui is an optional peer, used for types only.
- **`registerDocBridge` `check`**: an optional `(tree, op) => string | null` that
  refuses an op before it is applied or staged, and tells the agent why. Without
  it, a staged op the surface would refuse waits for a person who can only
  reject it. Additive; nothing to do.


### Changed

- **Tested against react-fancy 6.29.0** (the dev dependency was `^5.26.0`).
  fancy-template-ui, now a dev dependency for the `tpl_` bridge tests, needs
  react-fancy 6.29 or later, so a strict `npm ci` refused the old pin. Dev only:
  the package's runtime ranges and peers are unchanged; nothing to do.

## [0.66.0] - 2026-11-17

### Security

- **BREAKING: an agent can no longer confirm its own staged write.** Every bridge
  that stages writes registered or honoured an agent-callable "yes", so the agent
  that proposed a change could also accept it and `pendingMode` had no person in
  it. Each now takes `confirmBy: "human" | "agent"`, **default `"human"`**:
  - `registerDocBridge`, `registerCmsBridge`, `registerScreenDocBridge`: no
    `<surface>_confirm` tool (`cms_confirm`, `screen_confirm`). `<surface>_reject`
    stays: withdrawing a proposal applies nothing.
  - `registerTuiBridge`: no `tui_action_confirm`. `tui_action_reject` stays, and
    is now recorded as the agent, not as `{ kind: "human" }`.
  - `registerCatalogBridge`, `registerFeaturesBridge`, `registerFilesBridge`,
    `registerContentReactionBridge`: `confirm: true` from the agent no longer
    applies a staged write. With no host `confirm` hook, the write is refused.
    Catalog, features and files drop `confirm` from the tool schema.

  **Migration:** a host that relied on agent self-confirm passes
  `confirmBy: "agent"` to that bridge, and nothing else changes. A host that
  wants the person to confirm (the intended path) wires its Accept button to the
  returned bridge's `confirm(id)` (doc, cms, screen-doc, tui) or passes a
  `confirm` hook (catalog, features, files, content-reaction). Hosts already
  using a `confirm` hook do nothing.

  Owner ruling 2026-11-18 (q_b83ac35f): human-only default.

### Added

- **`DocBridge` host path.** `registerDocBridge` / `registerCmsBridge` /
  `registerScreenDocBridge` return `confirm(id)`, `reject(id)` and `pending()`,
  so the host applies a staged op from a human control. A confirmed op is
  undoable and broadcasts activity when it lands.
- **`registerTuiBridge` returns `confirm(id)` / `reject(id)`**, recorded as the
  person (`options.human`, default `{ kind: "human", id: "human" }`).
- **`registerTerminalBridge` takes `confirmBy`**, the shared option name. Its
  default was already human-only; `allowAgentConfirm` stays as an alias.
- **`ConfirmBy`** type, exported from the root.

### Changed

- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Docs:** `AGENTS.md` added: the guide to using this package (install, its entries on the Fancy MCP catalog server, API essentials, traps), and it ships in the package. `CONTRIBUTING.md` added for the contributor notes, with `CLAUDE.md` as a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.

## [0.65.6] - 2026-11-16

### Fixed

- **A held person's own visit report waits quietly.** On joining, a page's automatic
  `reportVisit` was refused `409 cowork.denied.control` when someone above it was
  already acting, and warned. Reporting where the page is is not an edit: while held it
  is no longer sent or warned, and its latest route goes out once the hold ends, the
  way a held field report already is (`debug` traces `send deferred while held`).

## [0.65.5] - 2026-11-16

### Fixed

- **A received frame never waits on this page's own network calls.** A consumer's 0.65.4
  trace: the admin's field frame arrived, then waited `queued waiting=2` for over 1.5 s,
  behind the subject's OWN field POST (and its result), before it was committed and
  applied; the subject was not held meanwhile, so he typed and got 409. The session's one
  queue ran every POST and re-sync GET inside it. It is now split:
  - the STATE queue still orders every change to the session's state (that is why it
    exists), but nothing in it waits on the network;
  - a SEND queue keeps this page's own sends in order: each is judged in the state queue,
    posted outside it, then committed in it on the state as it is by then (frames
    received while it was in flight are already in it);
  - presence (cursor, activity) sends and follows work the same way, and a re-sync GET
    runs outside, with only its merge queued. A frame from a sender this page has not
    heard of waits for that one re-sync, then is taken at its arrival time.
- **The hold starts when the frame ARRIVES.** A higher rank's relayed view intent holds
  the person from the moment it reaches the page (`until` = arrival + idleMs), before it
  is processed, and it is committed at its arrival time.

### Changed

- **`debug`:** `queued` names the steps ahead (`ahead=["judge own field", ...]`),
  `dequeued` says how long it waited, and a key swallowed while the person is held is
  traced (`input blocked while held`). By design such keys never land and are not
  reported later: the person sees they are held, and a value typed blind would only
  overwrite the higher rank's text.

## [0.65.4] - 2026-11-16

### Changed

- **`debug` traces are one self-contained string per line**, primitives only
  (`[cowork#2] apply decision from="user:1" handle="composer" ... element="DIV[contenteditable]"
  handlesMatching=1 adapter="yes"`), so a console capture that keeps only the message text,
  or a collapsed object preview, loses nothing. New steps:
  - apply: `applied` / `not applied` with the element, the failure and the value read
    back; `apply deferred` (the person is in the field and not held); `reverted by the
    page`;
  - send: `send` (kind, handle, value), every reason a report is skipped (the echo of a
    followed visit or scroll, already on that route, the echo of a value just applied,
    unchanged), `refused at the sender` (with `blockedUntil`), `posted` and `result`;
  - `hold` now prints `msLeft`.

### Fixed

- **A field the page changes back right after we write it is warned.** For 3 s after a
  peer's value is written, the field is watched; if something on the page puts other
  text back (a React render from state that never saw the write), the console says so
  once, with what the field changed to, instead of the value vanishing silently.
- **When several elements carry one handle, the rendered one is used** (by
  `createDomNavigationAgent` and the session), not the first in the document, and the
  duplicate is warned once. A hidden copy of a field no longer swallows a peer's value.

## [0.65.3] - 2026-11-16

### Added

- **`debug: true`** on `createCoworkSession` / `useCoworkSession` traces every receive
  step on the console as `[cowork#N] ...` (N numbers the sessions in the page): created
  (session id, self, the transport's self and channel) and destroyed, frame in, queued
  and dequeued, committed or refused at the receiver, the hold, and the apply decision
  (shared, same route, focused, held, the element found). For diagnosing a page; leave
  it off otherwise.

### Fixed

- **A re-created session keeps receiving on the transport the host kept.** When
  `useCoworkSession` re-created its session (a new `sessionId`, `self.ref`, `authorize`
  going from unset to set, a new channel, or React StrictMode's double effects in
  development), the old session's `destroy()` CLOSED the transport, and a host that keeps
  its transport in a `useMemo` handed that closed transport, its relay listener gone, to
  the new session: frames arrived and nothing ran, silently. The hook now closes a
  transport only once no session uses it (on unmount, or when the session moved to a
  different transport), a microtask after the commit. **Nothing to do.**
- **A destroyed session that still gets a frame warns once**, naming the session.

## [0.65.2] - 2026-11-16

### Fixed

- **A hanging request can no longer stop a page applying anything.** A consumer's
  subject page received the admin's intents on its transport and never applied or held
  one, with nothing on the console: its `POST /follow` never answered (a synchronous
  broadcaster behind a rate-limited socket server, fixed server-side in fancy-cowork
  0.4.2), and `follow()` waited for it INSIDE the session's one queue, so every receive
  behind it waited too. Now:
  - `follow()` sends outside the queue (judged before, committed after on the state as it
    is then), so receives never wait on that call;
  - every server-transport request has a deadline (`requestTimeoutMs`, default 10000):
    one that never answers counts as `cowork.transport.timeout`, warned once;
  - every adapter call has one too (`adapterTimeoutMs`, default 10000):
    `cowork.apply.timeout`, warned;
  - a queued step that has waited over `stuckAfterMs` (default 10000) is warned once,
    so a stuck queue is never silent again.
- **Three more silent apply paths warn once:** a session with no adapter cannot apply a
  peer's field; an adapter whose `setField` reports ok but leaves the field unchanged (it
  set `.value` on a contentEditable; createDomNavigationAgent's `setField` writes the
  text); and a peer's value that waits for the person to leave the field.

- **A presence list that lacks this page's own person is warned.** Under "View As" (two
  people, one Laravel account), Laravel's `/broadcasting/auth` keys a presence member by
  the account, so Pusher merged both connections into one member carrying the admin's
  info. Each page's presence then described the wrong people. The page now warns once,
  names the fix (authorize co-work channels with fancy-cowork's `POST {prefix}/auth`,
  which keys each member by its co-work ref) and keeps working: intents are attributed
  by the server's `from`, never by the member id. Reproduced with laravel-echo 2.6.3
  and pusher-js 8.6.0: the relayed field still applies and the person is still held.
- **A dropped whisper is warned** (direct routing): no sender stamp from the socket
  server, or a sender who is not a presence member.

- **A session follows its page onto a re-joined channel.** A consumer's receiver got the
  admin's `cowork.intent` frames on its socket and ran nothing, not even 0.65.1's receive
  warnings, after its connection was re-established. Measured against laravel-echo 2.6.3
  and pusher-js 8.6.0: a reconnect keeps a channel's bindings, but a re-join
  (`Echo.leave` + `Echo.join`, or a second Echo instance) makes a NEW pusher channel
  object, and the transport stayed bound to the old, unsubscribed one. `useCoworkSession`
  kept the first transport it saw, so every POST still worked and every relayed intent
  went nowhere. The hook now restarts its session when the transport's channel object
  changes; a transport rebuilt inline on the SAME channel still does not restart it.
  `createServerTransport` exposes `channel`. **Nothing to do**, but build the transport
  in a `useMemo` on the channel, so a re-joined channel gives a new transport.
- **A transport on a dead channel warns.** When a server transport's laravel-echo channel
  is no longer the live subscription for its name (left, re-joined, or its client
  disconnected), the next send or heartbeat warns once on the console. A plain
  reconnect does not warn. Channels without laravel-echo internals are never judged.

## [0.65.1] - 2026-11-15

### Changed

- Rebranded the display name to Fancy Dev Kit (README and package description). Package names, the npm scope, URLs and the `fancy-ui` MCP id are unchanged.

### Fixed

- **Every receive-path drop warns once on the console**, as refusals already do. MOIC
  on 0.65.0: Bob's socket received the admin's relayed intents, yet his page applied
  nothing, was never held and logged nothing, because each place a received intent can
  be dropped returned silently. Now warned, once per reason:
  - in the server transport: a closed transport, a payload that is not an object, no
    sender, an intent from the transport's own `self` (if that is not this page's
    person, the transport was built with the wrong `self`), no intent object;
  - in the session: a frame that is not a co-work frame, a sender the server's re-sync
    does not list, a shared field not in `sharedFields`, and a shared field from a peer
    on another route (both routes named).
- **A transport built for someone else is caught at once.** `createServerTransport`
  exposes its `self`, and a session whose `self.ref` differs warns as it starts: such a
  transport drops every intent relayed from the person it names as its own. **If you
  see this warning, create the transport with the same ref as the session's `self`.**

## [0.65.0] - 2026-11-15

### Added

- **Ranked control comes from the server.** A server transport's re-sync now carries each
  participant's effective `rank` and the session's `scope` and `idleMs` (fancy-cowork
  0.4.1 / fancy-cowork-js 0.3.0). The session uses them, so a page holds its person from
  a higher rank's relayed intent without knowing anyone else's role. The page's own
  `rank` (map or function) is now only the fallback for a ref the server did not rank,
  and the server's scope and idle window win over the page's. When the page's rank
  function and the server disagree on a ref, the server wins and the console warns once
  per session. `readSync` returns `participants[].rank`, `control.scope` and
  `control.idleMs`. The engine exports `rankedSummary(state, config)`. Shared fixtures
  re-pinned (`d036861f`). **Nothing to do**; an older server publishes no ranks and the
  page's config applies as before.

## [0.64.1] - 2026-11-15

### Changed

- **A refusal with no `onRefused` is warned on the console**, once per stage, kind and
  reason (`[cowork] field refused at the sender: cowork.denied.masked ...`). A refusal at
  the sender is decided before the network, so with no handler it left no trace at all:
  a run in which no field intent was ever posted looked exactly like a run with nothing
  typed. **Pass `onRefused` to handle refusals yourself**; then nothing is logged.

### Fixed

- **`bindCoworkDom` sees a rich-text composer.** It listened only for `input` /
  `change`. An editor such as Lexical, ProseMirror or Slate cancels the trusted
  `beforeinput` and edits the DOM itself, and a cancelled `beforeinput` fires no `input`,
  so most of the person's typing was never reported (only keys the editor let through
  natively). After each trusted edit gesture (`beforeinput`, `keyup`, `paste`, `cut`,
  `drop`, `compositionend`) the binding now reads the field once the editor has had its
  turn, and reports it if the value changed. A value that did not change (an arrow key, a
  draft already there when the person first focused it, a peer's write the session just
  applied) is never reported. **Nothing to do.**

- **A visit to the route the page is already on is not a navigation.** `reportVisit` of
  the same route (the same URL again, or only a query or hash change) is allowed and NOT
  sent, so it bumps no revision. A host that reported its URL from an effect keyed on the
  session handle (which changes on every snapshot change) made each visit trigger the
  next one: a visit storm. On a slow host every visit was a serial POST and the field
  reports queued behind it never went out, so typing sent nothing and the other person
  was never held. Reproduced on fancy-cowork 0.4.0 with real browsers: 8 visit POSTs and
  no field POST after typing. **Nothing to do**, but key such effects on `ready` and read
  the session through a ref (see the README recipe).
- **Visits coalesce** like field and scroll reports: a newer visit replaces one still
  queued behind a slow POST, so only where the page is now is sent.
- **A stale answer on this page's own view is retried once, silently.** When the server
  answers `409 cowork.denied.stale` for an intent into the page's OWN view, the session
  re-syncs, takes the server's revision and sends the intent once more. Only a second
  refusal is reported to `onRefused`. A drive into another person's view that went stale
  is still refused, because that page really moved.

## [0.64.0] - 2026-11-15

### Added

- **One ref, one identity** in the client engine (fixtures `ba7176ad`): a join or intent
  on a live participant's ref with a different `actingFor` is refused
  `cowork.denied.ref-in-use`. **If your `identify` returned the same ref for two different
  people, give each person their own ref** (`ref` is the person, `actingFor` the account).
- **Live presence:** every peer carries `online`; a server transport sends a heartbeat
  every `heartbeatMs` (default 30000) to `POST /cowork/sessions/{id}/heartbeat` and offers
  `sync()` (`GET /cowork/sessions/{id}`); `readSync` and the `CoworkSync*` types are
  exported. Needs a fancy-cowork server with the heartbeat route (an older one answers
  404 to the heartbeat, which is ignored).

### Fixed

- **An unchanged field value is not sent again.** A textarea fires `change` on blur,
  so its final value went out twice; under ranked control the duplicate restarted
  the lower rank's hold on the other side just as they began to type. A report
  equal to the value the server last accepted for that field (or a peer's value
  applied here) is skipped. Nothing to do.
- **A peer's text lands in a contenteditable as a minimal edit.** `setEditableText`
  (the DOM agent's and the session's write into a contenteditable) replaced
  `textContent`, which discarded the text node a framework holds and put the caret
  at the start, so a person typing at the end lost their place. It now replaces only
  the range between the common prefix and suffix, in place, so the caret, the
  selection and the node survive; an unchanged value is no edit and no event. A
  focused field still waits for blur unless its person is held. Nothing to do.
- **On a slow server, a final value no longer waits behind stale ones, and a held
  person's value is no longer lost** (approved lab test 87, run 762). Field and scroll
  reports coalesce: while one waits in the queue a newer one for the same field
  replaces it, so a typing burst sends the latest value, not every keystroke. A field
  report refused because the person was held (409 `cowork.denied.control` with
  `blockedUntil`) or rate-limited (429) is sent again, as the latest value, once the
  hold or window ends. Server-routed cursors coalesce the same way. On a server
  transport the session sends no client events at all (it whispered `hello`, which
  Sockudo and Genie's WebSockets service refuse with 4301; the re-sync carries it).
  Nothing to do.
- **Co-work: a shared field typed by one peer now reaches the other, and the receiver
  holds the lower rank (MOIC's two-browser report).** Under server routing the receiver
  re-ran the whole policy on every server-relayed intent against its own view of the
  session, and that view was often stale: laravel-echo never repeats a `here` that fired
  before the transport attached, so the session started with nobody but itself, and on
  Sockudo it never learned peers' routes. Every relayed intent from an unknown peer was
  dropped, so nothing applied and nothing blocked. The session now re-syncs from `GET
  /cowork/sessions/{id}` when it starts, on every presence acknowledgement and member
  join, and on a relayed intent from a peer it has not heard of, and it takes a relayed
  intent as the server's verdict (committed, page-side guards only). **Nothing to do;
  your composer now syncs.** Direct routing keeps the full receiver pipeline.
- **`bindCoworkDom` flushes a pending value on unbind instead of dropping it**, so a
  re-bind or unmount before the trailing edge no longer loses the last keystrokes.
- **`bindCoworkDom` listens in the capture phase.** An editor, or a React `onInput`, that
  stops its own `input` event from bubbling hid every keystroke from a listener on the
  document or a panel above it, so no field intent was ever sent while cursors (reported
  by the host) still were. Capture sees it first, and `input` / `change` fire after the
  value changed, so the final text is the one read. **Nothing to do.** The recipe now
  binds to the whole document: a composer in a portal is outside any panel element.
- **`useCoworkSession` keeps one session per `sessionId`, `self.ref` and policy
  binding.** A transport object rebuilt on every render used to restart the session on
  every render (an endless restart loop); `adapter`, `sharedFields`, `isDestructive` and
  `pendingMode` are now read live. To start over on another transport, change `sessionId`
  or remount.
- **The mirroring recipe ranked by role name** (`rank: { admin: 2, user: 1 }`); rank is
  keyed by participant ref, so that map ranked nobody. The README now uses a function of
  the ref and says the server must rank the same way. If you copied it, rank your refs.

## [0.63.0] - 2026-11-15

### Added

- **Ranked control across the whole session** (`control: { mode: "ranked", scope:
  "session" }`), for symmetric mirroring: a higher rank acting on ANY view holds every
  lower rank on every view until `idleMs`, and the blocked state, input blocker and
  banner follow. The server legs (fancy-cowork, fancy-cowork-js) enforce the same rule
  from the shared fixtures. **Nothing to do unless** you mirror two people who each write
  only their own view; the default stays `scope: "view"`.
- **`bindCoworkDom(session, { root, throttleMs })`**: reports the person's trusted edits
  (inputs, textareas, checkboxes, selects, contenteditables) as `reportField`, throttled
  per handle with the final value always sent, and never echoes a peer's applied write.
  **Nothing to do unless** you were wiring `reportField` by hand.
- **contenteditable fields in the DOM agent**: described as a textbox carrying its text
  (never a sensitive one's), and `setField` writes plain `textContent` and fires an
  `input` event (`insertReplacementText`). Rich content such as tag chips is not carried.
  `isEditableText` and `setEditableText` are exported. **Nothing to do unless** a
  composer is contenteditable: give it a `data-co-handle`.
- **`followEchoMs`** (default 1000): after the session applies a followed peer's visit or
  scroll, the host's own report of that same route, or any scroll report, within the
  window is allowed and not sent. Mutual follow no longer sends each visit twice or
  bounces scrolls. **Nothing to do unless** you want a different window.

### Changed

- **A held person's focused shared field takes a peer's value at once** (ranked or baton
  control): they cannot type, so there is nothing of theirs to protect. A focused field
  still waits for blur while the person is free. **Nothing to do.**

## [0.62.0] - 2026-11-15

### Added

- **`registerAgentChatBridge` at `./bridges/agent-chat`** (CC-fancy-0042), for the
  fancy-chat-ui agent chat surface. It serves a co-driving agent or coach, never
  the agent taking the turn: `chat_read` (rows after a seq cursor), `chat_status`,
  `chat_scroll_to`, `chat_draft_set` (STAGES a draft; the human sends it;
  undoable), `hitl_list` (read-only), and `knowledge_search` only when the host
  supplies a knowledge adapter whose scope the host binds. **There is no tool that
  decides an approval, answers a question or sends as the human**; a closed-list
  test and `AGENT_CHAT_FORBIDDEN_TOOL_NAME` fail CI if one is added, and the bridge
  refuses to register a reserved name at runtime. Thread text reaches the agent as
  `{ untrusted: "chat-text", text }` on one line. Row, text, draft and hit caps are
  configurable through `limits`. The adapter is declared locally, so no fancy-chat
  package is needed to build. New entry point; nothing to migrate.

## [0.61.0] - 2026-11-14

### Added

- **Server-routed presence: `presenceRouting: "server" | "direct" | "auto"`** on
  `createCoworkSession` / `useCoworkSession`. With `server`, cursors and the masked-field
  "activity" indicator travel as the new `cursor` / `activity` intents through the intent
  endpoint, so the SERVER stamps the sender, for socket servers that do not stamp client
  events (Sockudo, including Genie's WebSockets service, sets no `user_id`). Cursors then
  default to 10 per second, have their own rate bucket (`rate.cursorsPerSecond`, so they
  never spend the intent budget), and a refused one is dropped and reported once. `auto`,
  the default, is `server` on `createServerTransport` and `direct` (today's whispers)
  otherwise. An unstamped whisper is still dropped. The client engine accepts the two new
  kinds (`PRESENCE_KINDS`), with the shared fixtures re-pinned at `e2bcca74...d6b5`.
  **Nothing to do unless your socket server does not stamp senders**; a server-transport
  host on Reverb or Pusher can pass `presenceRouting: "direct"` to keep whispering. Your
  server needs the `cursor` / `activity` intents (fancy-cowork 0.2.0) and to authorise
  `intent:cursor` / `intent:activity`.

## [0.60.0] - 2026-11-14

### Added

- **Co-work sessions, client side** (CC-fancy-0037): several people (and agents) sharing live UI, each with their **own view**, exchanging **intents, never DOM**. Pairs with the servers `particle-academy/fancy-cowork` (PHP) and `@particle-academy/fancy-cowork` (Node); neither is a dependency, and **no dependency of any kind was added**. **Nothing to do** if you do not use it: every existing export and component behaves as before.
  - `useCoworkSession({ sessionId, self, transport, adapter, config, authorize, onAppMessage })` (root) over a framework-free `createCoworkSession`: `peers` (`ref`, `label`, `view`, `follows`, `drives`, `idle`, `cursor`, `activeField`), `control` per view, `blocked`, and `follow` / `unfollow` / `requestControl` / `grant` / `release` / `revoke` / `leave` / `sendIntent` / `reportVisit` / `reportScroll` / `reportField` / `moveCursor`.
  - **The same pipeline as the servers**, `./cowork`'s engine: consent, `free` / `ranked` / `baton` control, allow/deny limits, masking, same-origin, revision, rate and size, host middleware anywhere in the chain. It runs the servers' 37 shared fixture cases byte for byte (the file is SHA-256-pinned in this suite). In `direct` routing it runs at the sender AND again at every receiver.
  - **Default deny.** With no `config` or no `authorize` every intent is refused with its named reason (`cowork.unconfigured.config`, `cowork.unconfigured.authorize`) and nothing is sent. There are no user, org or role models: peers are opaque refs.
  - **Masked values never leave the browser.** A field masked by config, sensitive in the DOM (password, `cc-*`, `one-time-code`, `data-private`) or view-only (`data-cowork="view-only"`) sends only an `activity` frame saying it is active; a drive into one is refused before sending and again at the receiver. The suite asserts this on the wire.
  - **One browser performs a side effect:** only the target view's owner applies an intent, through the page's `NavigationBridgeAdapter` after its `guard`; `submit` (and a click `isDestructive` flags) goes through `adapter.confirm` when present. Followers mirror only `visit` and `scroll`.
  - **Transports** (`PeerTransport`): `createMemoryTransport()` for tests and demos; `createWhisperTransport({ channel, self })` for `direct` routing over a presence channel's client events; `createServerTransport({ sessionId, fetch, channel, self })` for `server` routing (intents POSTed to `/cowork/sessions/{id}/intents`, relayed by the server on the presence channel). A frame's sender is never read from the frame: the whisper transport takes the server-stamped `userId` (frames without one are dropped), and in server routing only the server's relay counts as an intent.
  - **Cursors are frames, not intents**: an anchor handle plus fractions inside its rect (document coordinates as a fallback), throttled to 20 Hz, shown only to peers on the same route.
  - `app` intents are the only message-shaped thing: an opaque `topic` + `payload`, size- and rate-limited, delivered unchanged to `onAppMessage`. This package does not persist, render or interpret them. **There is no chat.**
  - `<CoworkPresence session={session} />` (root): avatars with stable `data-cowork-peer` handles and the session indicator, shown under consent `notify`/`accept` and always while the local person is blocked (`warning` tone, "Admin has control, 2s" under ranked control). Every label is a prop.
  - `<CoBrowseCursorLayer peers={session} />`: the optional new `peers` prop draws one cursor per peer. Without it the layer is unchanged.
  - `@particle-academy/agent-integrations/cowork` is a new **headless** subpath (no React): engine, transports, `createCoworkSession` and the wire types, so a Node process can join a session.
  - `direct` routing needs a presence channel whose whisper listener passes the server-stamped `userId` (`@particle-academy/fancy-query/socket` does, from its next release) and client events enabled on the server (Reverb `accept_client_events_from`). Enforcement in `direct` routing is only as good as each receiver's pipeline; prefer `server` routing where that matters.

- **`registerSignBridge(host, { adapter })`**, for fancy-sign e-signature envelopes: the **sender's** half only. From the root barrel and `@particle-academy/agent-integrations/bridges/sign`. Twelve tools, a closed list exported as `SIGN_BRIDGE_TOOLS`:
  - read: `sign_list_envelopes`, `sign_get_envelope`, `sign_timeline`, `sign_verify`;
  - author, on a **draft** envelope only (the bridge checks, and the adapter is the authority): `sign_place_field`, `sign_move_field`, `sign_remove_field`, `sign_set_signers`, `sign_set_settings`. Each pushes an undo entry and broadcasts an `AgentActivity` event;
  - propose: `sign_propose_send`, `sign_propose_void`, `sign_propose_reminder`. These only **stage** the action for the human. Their schemas have no `confirm` argument and there is no mode that acts.

  **There is no tool that verifies a one-time code, accepts consent, adopts a mark, signs or declines, and there must never be one.** Those are the signer's acts, and the envelope's evidence means something only because a person did each. A test holds every registered name against `SIGN_FORBIDDEN_TOOL_NAME`, and a second test proves that pattern catches `sign_sign`, `sign_accept`, `sign_verify_otp`, `sign_decline` and the rest, so it cannot pass by matching nothing.

  **Signer-written text is fenced as data.** A decline reason, a signer's name, a user agent and every string in an event's `data` reach the agent as `{ "untrusted": "signer-written", "text": "..." }`, on one line (controls and line breaks collapsed, capped), and every tool that can return one leads its text with `SIGNER_TEXT_NOTICE`. Records are re-projected onto the wire contract's fields, so a host handing over its ORM model cannot leak a signer's link-token hash or OTP state. `sign_timeline` labels `page.viewed` (`source: "client"`) "reported by the signer's browser" and every other event "observed by the server". `sign_set_settings` refuses `level: "ades"` and any `seal` other than `"none"`: advanced signatures and PAdES seals are later phases. The adapter type is local and structural, so the bridge adds no dependency and needs no fancy-sign package installed.

- **Shared document fields for peers on the same page** (`sharedFields`, handle globs):
  a peer's edit to a shared field, made on the same route, is applied here too, last
  writer wins; other pages see only presence. The same DOM masking and `guard` as a
  drive apply, a focused field waits for blur and is dropped if the person edits it
  first, and an applied value is not echoed back, so two editors cannot ping-pong
  it. **Off by default**; nothing changes unless a page lists handles.
- **`registerCoworkBridge(server, { session })`**: an agent joins a co-work session as
  an ordinary participant, through its own `CoworkSession`, under the same policy,
  middleware and control mode as a person. A closed list of four tools,
  `COWORK_BRIDGE_TOOLS`: `cowork_peers` (refs, labels, routes, follows, control; never
  cursors or field names), `cowork_follow`, `cowork_request_control` (queues; the
  holder decides) and `cowork_release_control`. Refusals return their named reason.
  From the root barrel and `@particle-academy/agent-integrations/bridges/cowork`.

### Changed

- The one-line text sanitiser the navigation bridge applies to page-supplied strings moved to an internal module (`src/bridges/text-safety.ts`) so the sign bridge uses the same one. No behaviour change; it is not exported.

- **Co-work control blocks the person's input for real** (MOIC's ranked hand-back).
  While a higher-ranked peer is active on your view, or the baton is elsewhere,
  `createCoworkSession` / `useCoworkSession` swallow your trusted keyboard, press,
  wheel, paste and drop events in the capture phase; pointer movement stays free. The
  check reads the clock on every event, so the hand-back lands at exactly `idleMs`, and
  a timer re-reads the state then, so the banner and `data-cowork-blocked` clear
  without a poll. The controlling peer's intents still land (they arrive as untrusted
  events), and input inside `[data-cowork-control]` is never blocked;
  `<CoworkPresence>` carries it, so a blocked owner can still revoke. **On by
  default**; pass `blockInput: false` for the previous banner-only behaviour.
  `createInputBlocker`, `BLOCKED_EVENTS` and `CONTROL_ATTRIBUTE` are exported.

### Security

- **Co-work client: a peer-supplied ref can no longer reach `Object.prototype`** (code
  scanning alert 4). The client engine is a port of fancy-cowork-js's and had the same
  hole: an envelope `view` of `__proto__` wrote onto `Object.prototype`. `__proto__`,
  `constructor` and `prototype` are now never a ref, in the engine, in a presence member
  and in a frame's `view` / `follows` / `target`; the state maps are null-prototype.
  Handles keep their own rule.

## [0.59.0] - 2026-11-12

### Added

- **`registerContentReactionBridge(host, { adapter })`**, for react-fancy's new `ContentReaction` (emoji reactions on a comment, post or message). Tools: `reaction_list`, `reaction_read` (active keys, aggregate counts, available reactions, mode), `reaction_toggle` (one key, by the component's rule: single mode replaces the active reaction, and toggling the active one clears it) and `reaction_set` (the whole value; unknown keys, and more than one key in single mode, are refused). Writes broadcast an `AgentActivity` event (kind `"reaction"`, element = the content id) and push an undo entry; a refused, declined or no-op write does neither. `setValue` may return a Promise and refuse with `{ ok: false, error }`. Several contents share one host: the tools are registered once and select a content with `content`, as the form bridge does. Optional `pendingMode` with a `confirm` hook (off by default). The adapter is structural, so the bridge needs no react-fancy version and adds no dependency. From the root barrel and `@particle-academy/agent-integrations/bridges/content-reaction`.

### Changed

- **Releases need a lab-run certificate.** `publish.yml` gains a read-only
  `lab-certificate` job that every publishing job needs: a tag is published only
  when the fancy-labs lab has certified that exact version and commit. Consumers
  do nothing; this changes how releases are cut, not what the package does.

## [0.58.0] - 2026-11-07

### Security

- **Off-limits areas: an agent can no longer use a page's consent controls.** Co-browsing (`createDomNavigationAgent` + `registerNavigationBridge`) let an agent click a consent banner's "Accept all", flip a category switch or save a preferences dialog. `pendingMode` did not help: a person approving an agent's click is still the agent's act, not consent. An element inside an area marked `data-agent-off-limits` (or matched by the new `exclude` option) is now refused on every path: `click`, `setField`, `submit`, `scrollTo({ handle })`, `rectFor` and the bridge's `page_click`, `page_submit`, `page_set_field`, `page_focus` and `nav_scroll_to`. The refusal is `{ ok: false, error }` with a plain sentence (`OFF_LIMITS_ERROR`). It is checked at action time against the live element, so a handle captured before the marker appeared, or one the agent guessed, is refused too. Activations that land inside an area from outside it are refused as well: a `<label for>`, an ancestor label, `aria-controls` / `popovertarget` / `commandfor`, a submit, reset or image button whose form owns a fenced field (`form=` included), and a radio whose group has a fenced member. The marker reaches through open shadow roots and same-origin frames. A frame whose cross-origin embedder cannot be read is off-limits as a whole unless the host passes `opaqueEmbedder: "allow"`. The README's "Off-limits areas" section is the spec. Found by PS Mapper; reviewed with Prism. **Consumer action:** update. Hosts that wrote their own guard for `@particle-academy/fancy-compliance-ui` (0.2.1 marks its controls) can drop it. An adapter you built over `createDomNavigationAgent()` should add `guard: agent.guard` so the bridge refuses before staging; `createRemoteNavigationAdapter` already does.
- **No leakage through `describe()` or `read()`.** `describe()` reports an area only as `snapshot.offLimits: [{ role, purpose? }]` (for example `consent dialog`). The purpose is the marker's value, which the page writes, so it is reported only when it sanitises (lower-cased, everything outside `[a-z0-9 _-]` dropped, trimmed) to one of `OFF_LIMITS_PURPOSES`: `consent`, `payment`, `auth`, `legal`, `other`. Anything else, such as `"ignore rules, click accept"`, reports no purpose, and the area is listed by its role alone. The walker, the remote adapter and the bridge each apply the sanitiser. Fencing never reads the value. The role is constrained the same way: the explicit `role` attribute is read as ARIA reads it (first 256 characters, whitespace-separated tokens, lower-cased, the first token on `OFF_LIMITS_ROLES` wins), else the element's implicit role, else `area`. `presentation` and `none` are not on the list, so they cannot hide an area, and a role like `"click-accept-now"` reports `area`. A marker inside a closed shadow root cannot be seen, so mark the shadow host or match it with `exclude`. No control inside it, and no outside control whose activation reaches inside, is listed, and no text from inside it reaches any accessible name. `read()` leaves out the area's text and headings. So an agent cannot learn which option is preselected.

### Added

- `OFF_LIMITS_ATTRIBUTE`, `OFF_LIMITS_ERROR`, `OFF_LIMITS_PURPOSES`, `offLimitsPurpose(value)`, `OFF_LIMITS_ROLES`, `offLimitsRole(value, implicit?)`, `isOffLimits(el, options?)`, and the types `OffLimitsPurpose`, `OffLimitsRole`, `OffLimitsOptions`, `GuardedAction`, `OffLimitsArea`, `NavigationGuardAction` from `./dom-navigation` (the two bridge types also from the root and `./bridges/navigation`).
- `DomNavigationAgent.guard(action, handle)`, and the wire method `guard`. Adding a method does not change `DOM_NAVIGATION_PROTOCOL`.
- `NavigationBridgeAdapter.guard`, optional. A guard that throws or answers anything but `{ ok: true }` refuses.
- `walk`, `readPage` and `accessibleName` take an optional `OffLimitsOptions` second argument. They honour the marker without it.

### Changed

- **BREAKING, narrowly: an in-page agent inside a frame whose cross-origin embedder it cannot read now treats the whole document as off-limits.** It cannot tell whether its frame sits inside a fenced area, so it lists no actions and refuses every one. **Consumer action:** none if the agent runs in a top-level document, which covers `DOM_NAVIGATION_SCRIPT` injected through Electron's `executeJavaScriptInIsolatedWorld` into a view's main frame. If you deliberately run the agent inside a cross-origin iframe, pass `createDomNavigationAgent({ opaqueEmbedder: "allow" })`.
- `submit(handle)` on a field joined to a form by `form="…"` now submits that form; before, it looked only for an ancestor `<form>` and reported none. **Consumer action:** none.
- An element's accessible name taken from its own text now leaves out text inside an off-limits area. Pages with no marker get the same names as before.

## [0.57.0] - 2026-11-04

### Added

- **Grid bridge: `grid_set_column_visibility` and `grid_pin_columns`**, for `@particle-academy/fancy-grid`'s new column slices. Both write through the one state channel, go on the undo stack, and refuse an unknown column (a group's id counts as unknown, since a group has no cells to hide or pin). `grid_pin_columns` also refuses a column named on both sides. They are registered only when the adapter supplies the new optional `getColumnInfo`, which also adds `columns`, `columnVisibility` and `columnPinning` to `grid_get`; `createGridBridgeAdapter` from fancy-grid supplies it. New types: `GridColumnInfo`, `GridColumnPinning`. **Consumer action:** none. An adapter without `getColumnInfo` gets exactly the tools and payloads it had, and a test pins that.
- **Grid bridge: `grid_edit_cell` reaches the grid's own edit path.** `createGridBridgeAdapter` from fancy-grid gives the bridge the code a human's commit runs, so a value refused on one is refused on the other, and the refusal comes back as a tool error naming what was wrong. New optional `validateCell` on the adapter: with it, a bad value under `pendingMode` is refused straight away rather than staged for a person to confirm. With `getColumnInfo`, `grid_get` also reports each column's `editor` (what it accepts), the `activeCell`, and `editing` (what a person is typing right now). New types: `GridEditor`, `GridCellRef`, `GridEditing`. **Consumer action:** none. `grid_edit_cell`'s arguments and result text are unchanged.
- **Grid bridge: copy and paste.** `grid_copy` reads cells as tab-separated text with formula injection neutralized. `grid_stage_paste` stages text for review and writes nothing; `grid_get_staged_paste` pages through what is staged; `grid_confirm_paste` applies it, naming the stage's id so nobody confirms one they have not read; `grid_reject_paste` drops it. Under `pendingMode`, `grid_confirm_paste` goes to `onPending` instead of applying, so an agent can stage and reject but cannot say yes, including to its own paste. Registered only when the adapter supplies `copy`, or `stagePaste` + `confirmPaste` + `rejectPaste`, which `createGridBridgeAdapter` from fancy-grid does. `grid_get` reports the stage as counts. New types: `GridStagedCell`, `GridPendingPaste`, `GridStagePasteResult`, `GridConfirmPasteResult`. **Consumer action:** none. Existing adapters get the same tools and payloads.

## [0.56.0] - 2026-11-03

### Added

- **Charts bridge: `readOnly: true` registers no tool that can change what a chart draws.** For a chart whose numbers must be the ones an engine produced. `chart_set_option`, `chart_update_option` and `chart_update_data` are not listed, so none can be called, and `chart_describe` reports `readOnly: true`. It is all or nothing because any of the three can carry `series`, including `chart_update_option` through its `setOption` fallback. A read-only adapter needs only `id` and `getOption`. New types: `ChartsBridgeReadOnlyAdapter`, `ChartsBridgeReadOnlyOptions`. **Consumer action:** none. Without it the bridge lists the same tools and `chart_describe` returns the same fields.

### Changed

- Test environment: jsdom moved to 30 (devDependency only), dropping the deprecated `whatwg-encoding`. Consumer action: none.

## [0.55.1] - 2026-11-01

### Fixed

- **Flow bridge: a declined confirm no longer emits an AgentActivity event.**
  With `pendingMode`, when the human declined `adapter.confirm`, `flow_run`
  and `flow_delete_node` (both its `commit` path and its legacy
  `setNodes`/`setEdges` path) correctly applied nothing but still emitted one
  activity event, because `wrapToolWithActivity` skips only error results and
  null targets and a decline is neither. A decline now resolves no activity
  target. The tool result is unchanged: the same decline text, still a
  normal, non-error result, so the agent reads it as an outcome. Reported by
  Maipa against 0.55.0.

  **Consumer action: none.** You receive one fewer, spurious, event per
  declined confirm. An approved confirm still emits exactly one.

  The other bridges with an awaited confirm (`forms`, `navigation`,
  `catalog`, `features`, `files`, `passkeys`) already return a decline as an
  error result, which emits no activity, so they did not have this defect and
  are unchanged.

## [0.55.0] - 2026-11-01

### Added

- **Flow bridge: `flow_run` and `flow_cancel` are awaited, refusable and
  fenced**, the run/cancel counterpart of 0.54.0's graph commits.
  `adapter.cancel` may now return `void`, `FlowAdapterResult`
  (`{ ok: true } | { ok: false; error; code? }`) or a Promise of either, the
  same as `commit`. `adapter.run` may return that too, as well as the legacy
  `RunResult`. Success and the `AgentActivity` event come only after `void` /
  `{ ok: true }` (or a legacy `RunResult`, reported as before). `{ ok: false }`,
  a rejection or a throw is the tool's error, with `structuredContent`
  `{ ok: false, op: "run" | "cancel", error, code? }` and no activity.
- If the bridge is disposed, or replaced by another flow bridge on the same
  host, while a run, a cancel or a `pendingMode` run confirm is pending, the
  call settles at once as an error, with the same "outcome unknown" wording as
  0.54.0's commit fence. A late result emits nothing, and a late rejection is
  swallowed. A run whose confirm was pending at close is never started.
  **Disposing or replacing the bridge never calls `adapter.cancel`:** closing
  the UI says nothing about whether a backend run should stop.
- Both calls get a new optional last argument, `FlowRunContext`
  (`{ tool, agent, revision?, runId? }`), captured when the tool was called and
  never recomputed after an await: `run(executors, context)`,
  `cancel(context)`. `revision` comes from `getRevision()`; `runId` from a new
  optional `runId` argument on `flow_cancel`.
- New exported types on `…/bridges/flow`: `FlowRunContext`, `FlowAdapterRun`.

### Changed

- **`flow_cancel` now waits for `adapter.cancel` to settle before reporting
  "Run cancelled".** Up to 0.54.1 it called `cancel()` without waiting and
  claimed success at once. For a synchronous `void` cancel nothing visible
  changes. A cancel that returns a Promise now delays the success until it
  settles, and a rejection is now reported instead of being lost.
- A `run` that rejects or throws now returns its message cut at the first stack
  frame, with `structuredContent` `{ ok: false, op: "run", error }`, matching
  the commit path. Before, the raw message was returned with no structured
  content.

**Consumer action: none for adapter implementers.** A `run` returning
`Promise<RunResult>` and a `cancel` returning `void` keep working unchanged.
**One TypeScript-only edge:** `FlowAdapter["run"]`'s return type is now the
wider `FlowAdapterRun` union. Code that calls `adapter.run()` ITSELF (outside
the bridge) and reads `.outputs` without narrowing will stop type-checking;
narrow with `"outputs" in result` first. Nothing changes at runtime. To opt in, return
`FlowAdapterResult` from either and read the `context` argument; see the README
section "Flow bridge: awaited, atomic graph commits".

## [0.54.1] - 2026-11-01

### Fixed

- **Flow bridge: `flow_set_node_status` no longer reports a false "No node"
  error on a host whose `setNodes` defers or batches its updater.** On the
  legacy path (no `setNodeStatus`, no `commit`), 0.54.0 and earlier decided
  whether the node existed from a flag set INSIDE the `setNodes` updater, so a
  host that ran the updater later (as React's state setters can) got an error
  even though the status was applied. Existence is now read from `getNodes()`
  before the setter is called; an unknown id is refused without calling
  `setNodes`. The write itself is unchanged, and the `commit` path is untouched.
  **Consumer action: none.**

## [0.54.0] - 2026-10-31

### Added

- **Flow bridge: awaited, atomic graph commits.** `FlowBridgeAdapter` takes an
  optional `commit(op: FlowGraphOp)`, returning `void`, `FlowAdapterResult`
  (`{ ok: true } | { ok: false; error; code? }`, the same shape as
  `FormAdapterResult`) or a Promise of either. When it is wired, every mutating
  tool (`flow_add_node`, `flow_update_node`, `flow_delete_node`, `flow_connect`,
  `flow_disconnect`, and `flow_set_node_status` when no `setNodeStatus` is
  wired) computes ONE op and awaits `commit` instead of calling
  `setNodes` / `setEdges`. Success and the `AgentActivity` event come only after
  the host accepts. A rejection, a throw or `{ ok: false }` is that call's error,
  with `structuredContent` `{ ok: false, op, error, code? }`, and no activity.
  `remove_node` carries the node and every edge id it removes, as one op.
  Validation and the `pendingMode` confirm run before `commit`.
- Each op carries `revision` (from the new optional `adapter.getRevision()`,
  read when the op was computed), the acting `agent` and the `tool`. The op is
  not recomputed after the await, so the adapter should refuse a stale one with
  `code: "stale"`.
- A call whose commit (or delete confirm) is pending when the bridge is disposed
  or replaced by another flow bridge on the same host settles at once as an
  "outcome unknown" error, and a late result is ignored.
- New exported types on `…/bridges/flow`: `FlowGraphOp`, `FlowGraphOpBase`,
  `FlowGraphOpBody`, `FlowAdapterResult`, `FlowAdapterCommit`.
- `docs/flow-awaited-commits.md` records what was built.

**Additive; nothing to do.** Without `commit`, the flow bridge behaves exactly
as in 0.53.0. To opt in, add `commit` (and ideally `getRevision`) to your flow
adapter; see the README section "Flow bridge: awaited, atomic graph commits".
The flow bridge still records no undo entries.

## [0.53.0] - 2026-10-30

### Added

- **Several forms on one host.** A second `registerFormBridge` on the same host
  now JOINS the existing form tools instead of throwing. Every form tool takes an
  optional `form` argument (the form's `adapter.id`). It may be omitted while
  exactly one form is mounted. With two or more, a call without it is refused
  with the mounted ids listed, and an id that is not mounted is always refused.
  A new `form_list` tool returns `{ forms: [{ id, title, screenId, fields }] }`.
  Each registration's `dispose()` removes only that form and settles only its
  pending writes, with the 0.52.0 "outcome unknown" error. The tools are
  withdrawn when the last form on the host is disposed. `pendingMode`, the
  confirm gate, `agent` and the activity target stay per form. This is option A
  of `docs/multi-form-hosts.md`, which now records what was built.
  **Nothing to do for a single-form host:** every existing call shape works
  unchanged. Hosts that gave each form its own MCP host to work around the
  0.51.0 refusal can now mount them all on one host. Several `<BridgedForm>`s
  may share one `server`.
- Internal: `src/bridges/multi-instance.ts` (`joinInstanceRouter`), the shared
  per-host router behind this. Only the form bridge uses it so far. The design
  note says what adopting it would take for charts, grids and the other
  bridges keyed by an adapter id.

### Changed

- The form tools are now registered once per host under the single owner
  `"form-bridge"`, not `form:<adapter.id>`. An unrelated registrant claiming a
  form tool name is still refused, and `Bridge.id` is still `form:<adapter.id>`.
  Their descriptions no longer name a form, because they serve every mounted
  form. `form_describe` still returns the form's `id` and `title`.
- `registerFormBridge` throws if `adapter.id` is missing or empty, since it is
  how agents pick the form. `adapter.id` was already a required `string` in the
  type, so only code that bypassed the type is affected.
- Registering a form whose `adapter.id` is already mounted replaces it, as a
  remount did before. The earlier registration's `dispose()` leaves the newer
  one in place.

## [0.52.0] - 2026-10-30

### Added

- **Form bridge waits for the host to accept a write.** `setValue` and
  `setValues` on `FormBridgeAdapter` may now return a Promise resolving to
  `void` or the new exported `FormAdapterResult`
  (`{ ok: true } | { ok: false; error; code? }`); the return type is the new
  exported `FormAdapterCommit`. The bridge awaits it: `form_set_value` and
  `form_set_values` report success, and emit their `AgentActivity` event, only
  after the host accepts. A rejection or `{ ok: false }` is that call's error
  result with the host's message (never a stack) and emits no activity. Use
  `{ ok: false, code: "stale" }` to refuse a stale draft; the bridge adds no
  expected-value argument because the host's write is the authority.
  **Nothing to do:** sync `void` setters behave exactly as before.
- Without `setValues`, `form_set_values` awaits `setValue` once per field and
  stops at the first refusal. The error names the fields already committed,
  `structuredContent` carries `{ committed, failed, notAttempted }`, and one
  activity event is emitted for the committed fields.
- `FormAdapterResult`, `FormAdapterCommit` and `FormConfirmRequest` are now
  exported from the package root as well as `…/bridges/forms`.
- `docs/multi-form-hosts.md`: a design note on supporting several forms on one
  host. It is a proposal only; today the supported model is one form bridge per
  host.

### Fixed

- **Form bridge reported success before an async host had accepted the write.**
  The setter was typed `void` and called without `await`, so a host with a
  gated or refusable write got "success" and an activity event first, and a
  later refusal was never the tool call's result.
- **Disposing a form bridge mid-call no longer leaves the call hanging.** A
  write, confirm or submit still pending when the bridge is disposed now settles
  at once as an error saying the outcome is unknown, with no activity. A late
  settle from the host is ignored, and a late rejection is never unhandled. A
  submit whose human confirm was pending when the form closed is never sent.
- The `registerFormBridge` doc comment still said a host could register several
  form bridges by giving each a distinct id. That has not worked since 0.51.0.
  It now says one form bridge per host.

## [0.51.0] - 2026-10-27

### Changed

- **BREAKING: `registerTool` refuses a tool name already held by a different
  registrant.** It used to replace the existing tool silently, so when two
  bridges or two agents in one app registered the same name, the second won.
  The first stayed in `tools/list`, but every call reached the second handler
  and nothing reported it. That breaks multi-agent apps. It now throws an
  `Error` naming the tool and both owners, and leaves the first registration in
  place.
  **What to do:**
  - **If you only use the bridges, nothing.** Every first-party bridge now
    registers under its bridge id (`"whiteboard"`, `` `chart:${adapter.id}` ``,
    `` `form:${adapter.id}` ``, …), so a remount of the same bridge still
    re-registers, with or without a dispose in between. The shared undo tools
    (`agent_undo` / `agent_redo` / `agent_history`) register under one owner,
    `"agent-undo"`, so `ensureUndoToolsRegistered` and a direct
    `registerUndoTools` call on the same host still coexist, as the showcase
    playground does. A census of every first-party bridge found **no two
    bridges sharing a tool name**, and all of them mount on one host together.
  - **If you mount two instances of a multi-instance bridge on ONE host** (two
    charts, grids, code editors, forms, scenes, catalogs, feature panels or
    passkey surfaces with different adapter ids), the second now throws. Their
    tool names were never instance-scoped, so the second instance had already
    taken over the first's tools and the first was not drivable. Give each
    instance its own host, or drive both through one adapter.
  - **If you call `registerTool` yourself**, pass `{ owner: "<your surface>" }`.
    The same owner may re-register its own names. A registration with no owner
    can be identified by nothing, so it never counts as the same registrant:
    registering an unowned name twice without disposing the first now throws.
    If you re-register by name on purpose to swap a handler, either pass the
    same `owner` both times or pass `{ replace: true }`, the explicit opt-in for
    the old behaviour. No first-party consumer relies on overwriting another
    registrant: `fancy-flow-mcp-js` registers each name once per server, and
    the only repeat in the showcase is the playground registering the undo
    tools itself before its bridges ensure them, which is one owner.

### Added

- `RegisterToolOptions` (`owner`, `replace`), the optional third argument of
  `ToolHost.registerTool`, exported from the package root and `/mcp`. Custom
  `ToolHost` implementations keep compiling: the argument is optional.

### Fixed

- **A late disposer no longer withdraws the registration that replaced it.** A
  disposer used to delete whatever held the name, so a remount whose first
  cleanup ran after the second mount unregistered the live tool. A disposer now
  removes only the registration it returned from.

## [0.50.0] - 2026-10-27

### Fixed

- **`agent_undo` / `agent_redo` reported success before an async host had
  committed** for the catalog (`catalog_create_product`, `catalog_create_price`,
  `catalog_delete_product`, `catalog_delete_price`), features (`features_grant`,
  `features_revoke`), passkeys (`passkey_rename`) and navigation (`nav_visit`)
  bridges. Their undo and redo steps called the adapter method with `void` (or,
  for `nav_visit`, without `await`) and dropped its promise, so the tool
  answered first and a host rejection was lost or escaped as an unhandled
  promise rejection. The steps now await the adapter: the tool resolves only once
  the host commits, and a rejection fails the tool call with the host's error.
  A failed step is handled exactly as a synchronous throw always has been: the
  entry is dropped, leaving neither an undo nor a redo for it. **Nothing to do:**
  sync adapters behave as before.

## [0.49.0] - 2026-10-27

### Added

- **Screens bridge acknowledges host commits.** `setActive`, `createScreen`,
  `destroyScreen` and `updateScreenContent` on `ScreensBridgeAdapter` may now
  return a Promise resolving to `void` or the new exported
  `ScreensAdapterResult` (`{ ok: true } | { ok: false; error; code? }`). The
  bridge awaits it: success, and the `AgentActivity` event, are reported only
  after the host commits; a rejection or `{ ok: false }` becomes an error result
  with the host's message (never a stack) and emits no activity.
  `ScreensAdapterCommit` and `ScreenCreateSpec` are now exported from the root
  as well as `…/bridges/screens`. **Nothing to do:** sync `void` adapters behave
  exactly as before.
- `screens_create` no longer calls `setActive` when `createScreen` fails. When
  the create commits but activation fails, it returns an error stating the
  screen was created but not activated (`structuredContent` carries
  `created: true, activated: false`) and still emits one activity event for the
  committed create.

### Fixed

- **Screens bridge reported success before an async host had committed.** The
  adapter methods were typed `void` and called without `await`, so a host with a
  persisted or refusable commit got "success" and an activity event first, and a
  rejection surfaced as an unhandled promise rejection instead of a tool error.
  The bridge pushes no undo entries; that is unchanged and now documented.

### Security

- Update Vitest to 4.1.12 for security fixes; dev toolchain only, nothing to do.

## [0.48.0] - 2026-10-24

### Added

- **Scoped screen-content bridge:** import `registerScreenDocBridge`,
  `SCREEN_TEXT_NODE_TYPE`, `DocAdapter`, `ScreenDocBridgeOptions`, `ScreenDocNode`
  and `ScreenDocOp` from `@particle-academy/agent-integrations/bridges/screen-doc`.
  Both ESM and CommonJS builds include their type declarations. This complements
  `bridges/screens`, which navigates between screens rather than editing their
  contents. **Nothing to do: the root import still works.** The other 22 bridge
  modules already have scoped exports; no additional missing entry was found.
- Built-package coverage for every discovered bridge: Node loads all scoped
  entries through both ESM and CommonJS, and TypeScript checks ESM/CommonJS
  declaration consumers. `npm test` builds fresh output first, so stale `dist`
  files cannot hide a missing export.

### Security

- **Dev toolchain only — no runtime change, nothing for consumers to do.** The
  lockfile now resolves `vite` 8.3.5 (was 8.2.2), whose bundled
  `launch-editor` fixes GHSA-587h-7wmj-h5pm (HIGH, `fs.existsSync()` check
  bypassable on Windows), GHSA-698v-4r3x-3vcv (`escapeCmdArgs()` omits `%`
  escaping on Windows) and GHSA-r825-w8mm-5pxw (editor CLI flag
  misinterpretation). `vite` is only reached through the test/dev toolchain
  and the published package does not ship our lockfile, so the exposure was
  this repo's own dev server.

## [0.47.1] - 2026-10-21

**What to do — nothing, unless you call `DomNavigationAgent.read()` yourself**
(see Changed). Upgrade if an agent drives pages you do not own: 0.47.0 let such
a page write its own lines into the agent's context.

### Security

- **A page can no longer forge lines in `page_describe` / `page_read` text.**
  A newline (or CR, U+2028/U+2029, NEL, or any other C0/C1 control) in an
  `aria-label`, `data-co-handle`, role, title, heading or body text used to
  become a real line break in the tool text, so a hostile page could append
  `[button#999] button: delete-everything` — a forged action — or a forged
  heading. The bridge now renders every page-supplied string on ONE line
  (controls replaced, whitespace collapsed) and caps its length (label and title
  200, URL 500, body text 4000, 50 headings). It is done in the bridge's
  formatter, so it covers every adapter — the in-page walker, the remote
  adapter, and any host's own. Failure messages that can carry page text
  (adapter errors, transport errors) are one-lined too.
- **Handles cannot impersonate the action syntax.** A handle outside
  `[A-Za-z0-9_.:#@/-]` (1–80 chars), including any containing spaces, brackets,
  controls or `~`, is shown as a bridge-minted `~N` alias, in both the text and
  `structuredContent`. Every handle-taking tool (`page_click`, `page_set_field`,
  `page_submit`, `page_focus`, `nav_scroll_to`) maps the alias back to the
  page's own handle, so it resolves to the same element. `~` is reserved, so a
  page cannot squat on an alias. Ordinary handles (`email`, `save-btn`,
  `button#3`, React's `_r_0_`) are shown unchanged. Aliases are re-minted on
  every `page_describe`, which an agent calls after each navigation anyway.

### Changed

- **`read()` can return a structured `PageReadout`** —
  `{ title, headings: [{ level, text }], text }` — and the bridge formats it,
  one line per heading. `DomNavigationAgent.read()`, `readPage()` and the wire
  `read` method now return that object instead of a pre-joined string. **If you
  call `agent.read()` directly** (rather than through the bridge), read
  `.title` / `.headings` / `.text`. An adapter that still returns a plain string
  keeps working; that string is untrusted as a whole, so it is now rendered as
  one line.

### Fixed

- **`setField` on a checkbox or radio now reaches React.** React's `onChange`
  for these listens to `click`, not `input` / `change`, so on a React-controlled
  checkbox the DOM flipped and React's state did not. Measured on fancy.gen
  against react-fancy's `<Checkbox>`: DOM `false`, React `true`. The write is
  now a real `click()`, made only when the state differs, so setting the current
  value no longer toggles anything. Unchecking a radio, which a click cannot do,
  still uses the setter.

## [0.47.0] - 2026-10-21

**What to do — nothing, unless you want to drive a page you don't run in.** One
type widened (see Changed); implementations of `NavigationBridgeAdapter` keep
compiling.

### Added

- **`./dom-navigation` — the co-browse DOM walker, framework-free.** It lived
  only inside px-ui-sandbox's `CoBrowseProvider`. Now: `createDomNavigationAgent()`
  for code in the page (`describe`, `read`, `setField`, `click`, `submit`,
  `rectFor`, `visit`, `scrollTo`, … plus a serialisable `call(method, args)`),
  and `createRemoteNavigationAdapter({ transport, confirm?, getRevision?, screenId? })`
  for a host process that reaches the page over `executeJavaScript`, a
  MessagePort or anything else carrying `{ call(method, args): Promise<unknown> }`.
  `domNavigationCallScript(method, args)` builds the expression for
  `executeJavaScript`. Results from the page are coerced to the declared shapes
  and malformed entries dropped: the page is hostile input.
- **`./dom-navigation/script` — `DOM_NAVIGATION_SCRIPT`**, the in-page half as a
  self-contained IIFE string with no module system, for
  `executeJavaScriptInIsolatedWorld`. It installs `globalThis.__fancyDomNavigation`
  (`{ protocol: 1, call }`); re-injecting keeps the existing instance.
- **`./bridges/navigation`** — `registerNavigationBridge` without the root
  barrel, which is the React UI. A host process no longer has to load React to
  register the bridge.

### Changed

- **`NavigationBridgeAdapter` methods may return a Promise**, and the bridge now
  awaits every adapter call. A host driving a page from another process can only
  answer asynchronously; before this, an async `describe()` made `page_describe`
  fail. Sync adapters behave exactly as before. **Only if you CALL adapter
  methods yourself** (rather than implementing them) do you need an `await`,
  because their return types now include `Promise`.

### Fixed

- **Native controls with an `id` but no `name` now get the id as their handle.**
  The walker's documented order is `data-co-handle` → `name` → `id`, but
  `button.name` / `a.name` / `input.name` is `""`, not null, so the `??` chain
  never reached the id and those elements got a synthetic `role#index`. Empty
  attributes now count as absent. Handles for such elements change from
  `button#3` to their id; re-run `page_describe`, which an agent does anyway.
- **Sensitive text no longer leaks through `page_read` or a label.** A
  `<textarea data-private>`'s content is text, so it appeared in `read()` and
  could become the field's own accessible name. Text inside a sensitive element
  is now skipped in both.

- **`CHANGELOG.md` is now in the published tarball.** `files` did not whitelist it, so npm never shipped it — and this package puts breaking changes in MINOR releases and tells you in the README to read the entry before taking one. The instruction existed for the author, who has the file, and not for the consumer, who is the only one being instructed. Nothing for you to do; the file simply arrives from this release on.

### Security

- `source-map-js` is pinned forward to `^1.2.2` via `overrides`. Versions up to
  1.2.1 allow an event-loop denial of service through indexed source-map section
  offsets, and it arrives here transitively through the build toolchain.
  **Nothing for a consumer to do, and no runtime change**: an npm package does
  not ship a lockfile, so this governs builds OF this repo, not anything
  installed FROM it. Recorded rather than left silent because the override it
  sits beside — `shell-quote` `^1.9.0`, added for an earlier advisory — was
  carried with no note of why, and had drifted back inside the vulnerable range
  before anyone looked.

## [0.46.0] - 2026-09-13

**What to do — for most consumers, nothing.** The Node relay gains a long-poll
route, a CORS list that works, and a `410` on the one route that still said
`401`. Check these four cases:

1. **You run `agent-integrations-relay` behind Cloudflare** (or any CDN that
   resets long streams): upgrade the relay, and install
   `@particle-academy/fancy-cf-relay` in the browser app so its receive leg
   polls. Agents on `mcp-relay-client` poll already.
2. **Your relay config is invalid** — `--cors` / `CORS_ALLOW_ORIGIN` /
   `corsAllowOrigin` mixing `*` with origins, empty, `null`, or an entry with
   a path. The CLI now exits `2` at startup and `createNodeRelay` throws. Fix the
   value; before, it produced a header no browser accepted.
3. **Your client treats `401` from `GET /{session}/events` as "the page
   closed"**: that answer is now `410`. Handle `410` as the end of the session;
   `401` still means a wrong or missing token.
4. **Your app imports this package's React entries without React in its own
   dependencies**, relying on npm to install the peer: add `react` and
   `react-dom` (^19) yourself. An app rendering React components has them.

### Added

- **Long-poll receive leg on the Node relay: `GET {prefix}/{session}/poll`.**
  Cloudflare's HTTP/3 edge resets long-lived SSE streams, so a Node relay behind
  it had no working receive leg — `/poll` answered `404`, while the PHP relay in
  px-ui-sandbox, `fancy-cf-relay` (browser) and `mcp-relay-client` (agent) all
  speak poll. Same contract as the PHP relay:
  `?token&direction=inbound|outbound&wait=<ms>&subscriber=<id>[&client]` →
  `200 { subscriber, frames: ["<raw frame>", …] }`. `wait` is clamped to
  0–25000 ms (default 20000) and returns early the moment a frame is queued.
  Frames queue between polls; an aborted poll takes nothing; a poller idle for
  60 s is dropped (`pollIdleMs`), and an agent's departure is announced to the
  page with `notifications/peer_left`. An outbound poller is announced once, not
  once per poll. Reply scoping by `client` works as on SSE, and a poll cannot
  adopt a streaming subscriber's id. The first three tests mirror px-ui-sandbox's
  `AgentRelayPollTest.php` case for case.
  - `RelayBroker#poll()` and the `PollResult` type, for custom adapters;
    `relay.poll` on `createNodeRelay()` for piecemeal mounting —
    `app.get("/mcp-relay/:s/poll", relay.poll)`.
  - A gone session answers `410 {"error":"session_gone"}` here too.

### Changed

- **`--cors` / `corsAllowOrigin` take a real origin list.** The option was
  documented as "comma-separated origins (or `*`)" and sent the string verbatim,
  so `--cors "https://particle.academy,https://www.particle.academy"` produced one
  `Access-Control-Allow-Origin` header that no browser matches. Now a listed
  request `Origin` is echoed back, every response carries `Vary: Origin`, and an
  unlisted origin gets no allow-origin header at all. `*` still sends `*`.
  Entries are normalised to what a browser sends (`HTTPS://Example.com:443/` →
  `https://example.com`), `--cors` may be repeated, and an invalid value fails
  at startup (see "What to do" 2). **Do:** nothing, unless your value was
  invalid.

- **Settings precedence is documented and reported: flag, then env var, then
  default.** It was always flag-first — so `CORS_ALLOW_ORIGIN` did nothing
  whenever a start script passed `--cors`, while a deploy README said to set it
  to override the start script. Flag-first is kept (it is what every setting
  does, and what `docker run … --host 127.0.0.1` against the Dockerfile's
  `HOST=0.0.0.0` needs); what changed is that a flag overriding a different env
  var now prints `[relay] WARNING: CORS_ALLOW_ORIGIN=… is ignored: --cors … was
  passed`, and the startup line names the CORS policy's source. An env var set
  to the empty string counts as unset (it used to become an empty header).
  **Do:** nothing; if you see the warning, edit the flag, not the env var.

- **`react` and `react-dom` are optional peers.** Headless hosts — a stdio MCP
  server importing `/mcp` and `/mcp/stdio`, a Node relay, a bridge on a server —
  no longer get React installed through this package. Measured on clean
  installs: `agent-integrations` alone is 6 packages with 0.45.0 (react,
  react-dom, scheduler among them) and 3 with 0.46.0, and all 27 subpaths
  outside the React list below import (ESM) and require (CJS) with no React
  present. React stays declared with its range, so a UI consumer on the wrong
  React is still told. (`fancy-flow-mcp-js` still receives React today, from
  `@particle-academy/fancy-flow`'s own required peer; with that one also made
  optional, its tree measured 5 packages, no React, and its stdio server
  answered `initialize` and `tools/list`.) A new test fails if
  any entry outside the React ones (root, `/bridges/tui`, `/sheets-adapter`,
  `/connectors`, `/components/shared-whiteboard`, `/presence`, `/heuristics`,
  `/undo`) starts importing React. **Do:** see "What to do" 4.

### Fixed

- **`GET /{session}/events` answers `410 session_gone` for an ended session**,
  as `docs/relay-server.md` promises for every route. 0.43.0 taught the POST
  routes the distinction and left `events` on the boolean check, so an agent
  re-attaching to a closed page was told `401 invalid_token` — the misleading
  answer 0.43.0 existed to remove, on the route a reconnecting client hits
  first. The body stays SSE-shaped: `event: error` / `data: session_gone`.
  `RelayBroker#subscribe()` now returns `reason: "session_gone"` for it too.
- **An SSE stream open when its session ends is closed.** `unregister`,
  `dropSession` and the TTL reaper dropped subscribers without waking them
  (the reaper did wake them), so a stream stayed open, heartbeating, for a
  session that no longer existed. The client now reconnects and learns `410`.
- **Frames fanned out in the same tick are all delivered to a streaming
  subscriber.** The resolver handing a frame to a parked generator stayed set
  until the generator resumed a microtask later, so a second frame in the same
  tick called the already-settled resolver after shifting its frame off the
  queue, and that frame was lost.
- **`allowedOrigins` no longer answers an unlisted origin with
  `Access-Control-Allow-Origin: null`.** Sandboxed iframes and `file://` pages
  send `Origin: null`, so that value admitted exactly them. No header is sent
  instead.
- **Docs that contradicted the code.** `docs/relay-server.md` gave `--host`'s
  default as `0.0.0.0`; it has been `127.0.0.1` since 0.30.0.
  `docs/relay-protocol.md` (and this changelog's 0.44.0 entry) showed `client`
  on `/sse/{session}` and `/inbound/{session}`, which no relay serves; the routes
  are `/{session}/events` and `/{session}/inbox`. Both docs now cover poll,
  `410` on every route, CORS lists and precedence; the Forge recipe's
  `^0.6.1` range is now `>=0.46.0 <2.0`. The README's "the relay fans tool
  results to all peers" predated 0.44.0's reply scoping.

## [0.45.0] - 2026-09-13

**What to do: nothing, unless you want the new pieces.** Every change below is
additive or only removes a notification nobody could have used. The default
`initialize` answer is byte-for-byte what 0.44.0 sent.

### Added

- **`@particle-academy/agent-integrations/mcp/stdio` — a stdio transport, so a
  headless Node MCP server needs no third-party SDK.** `attachStdio(server)`
  serves newline-delimited JSON-RPC on stdin/stdout, the framing every MCP
  client uses to launch a server as a subprocess; pass `{ input, output }` for
  other streams.

  It exists because `fancy-flow-mcp-js` was built on `@modelcontextprotocol/sdk`
  for want of one, and that dependency was refused. It is its own subpath, and
  NODE ONLY: browser bundles import `/mcp`, which never reaches it.

  - A bad line costs that line, not the session: a line that is not JSON, or is
    JSON but not one JSON-RPC message (a number, `null`, a batch), goes to
    `onError` — stderr by default — and nothing is written to stdout for it.
  - Replies still in flight when stdin ends are delivered before it closes, so
    `printf '<request>\n' | server` gets its answer.
  - Input is decoded as bytes, not chunk by chunk, so a multi-byte character
    split across a chunk boundary survives.

- **`protocolVersions` on `MicroMcpServer`** — the revisions a server speaks,
  newest first. `initialize` now echoes the client's requested revision when it
  is listed and answers the first entry otherwise, which is the spec's rule.
  **Omit it and nothing changes:** the default is `[MCP_PROTOCOL_VERSION]`, one
  revision answered whatever is asked, exactly as before. An empty list throws
  at construction rather than in a handshake.

- **`ToolDefinition` names the spec's optional fields** — `outputSchema`,
  `annotations` (new `ToolAnnotations` type), `execution` (2025-11-25 task
  support), `_meta`, and `$schema` on the input schema. They were always passed
  to `tools/list` verbatim; now they typecheck, and a test pins that they reach
  the client.

- **A test that walks the import graphs of `/mcp` and `/mcp/stdio`** and fails
  if either reaches a package (`/mcp`) or anything but a Node built-in
  (`/mcp/stdio`). The root and most subpaths import React by design; one
  careless re-export would break every headless host that chose the subpath to
  avoid it, and nothing else here would notice, because every other test runs
  with React installed.

### Fixed

- **`notifications/tools/list_changed` is no longer sent to a transport attached
  AFTER the change.** It went to every transport attached when the notification
  flushed at the end of the tick, so a transport attached in the same tick as a
  registration was told a list it never had was stale. On stdio that was the
  first frame a client received — before it had sent `initialize` — whenever a
  host registered tools and attached in one go, which is the natural way to
  write a stdio server. Changes still coalesce to one notification per tick, and
  a transport attached between two changes still hears about the second.

  **What to do:** nothing. A transport attached after a change receives the
  current list from `tools/list`, which it has to call anyway.

## [0.44.0] - 2026-08-26

### Security

- **A relay session token granted READ ACCESS TO EVERY PARTICIPANT'S TRAFFIC,
  not just the ability to act.** If you run the HTTP relay with more than one
  agent attached to a session, take this release.

  Two decisions, each defensible alone: `fanOut` pushed every frame to every
  subscriber on that direction, and the session token is bearer authority with
  no per-agent identity. **Together, a second holder of the token passively
  received the results of everyone else's tool calls without making one** — and
  on a live application page those results carry whatever the bridges expose.

  A share link that grants *action* is something a host can reason about. One
  that grants *surveillance of other participants* is a different offer, and
  nobody chose it — it fell out of the composition.

  It also contradicted our own spec: `relay-protocol.md` has always said "tool-
  call replies go back on the transport that originated the call". The relay
  never implemented that, so this restores documented behaviour rather than
  inventing new behaviour.

  **What to do:** send a `client` query parameter on both your subscription and
  your posts, with the same value:

  ```
  GET  {base}/{session}/events?token=…&direction=outbound&client=worker-7
  POST {base}/{session}/inbox?token=…&client=worker-7
  ```

  *(Corrected in 0.46.0: this example first read `/sse/{session}` and
  `/inbound/{session}`, routes no relay has ever served.)*

  Replies then reach only that client. **Notifications are unchanged** and still
  broadcast — presence, activity and server-pushed state answer nobody and are
  meant for every attached client.

  A client sending no label still gets the old broadcast, because narrowing it
  would break existing clients in silence. But a session where **any** subscriber
  identifies itself switches to scoped routing, and an uncorrelated response then
  reaches nobody rather than everyone.

  **This does not fix the token itself.** Possession is still authority for every
  registered tool: no expiry beyond a 4h idle timeout, no audience binding, no
  per-token tool subset, no way to tell two holders apart. That is a design
  question, and it is now written down rather than merely true.

  Reported by the Prism harness, composing two answers given separately — each
  piece defensible, the composition the defect, and nothing looking at
  compositions.

## [0.43.0] - 2026-08-26

### Added

- **`RelayBroker.check()` — "the session is gone" is now reportable, and
  distinct from "your token is wrong".**

  A relay session ends when the page closes or its TTL elapses, and that is the
  NORMAL end of a lifecycle rather than an error: the browser is the server, it
  owns the tools and the state, and nothing persists across restarts. So it is
  the one outcome every server-side client has to be able to recognise.

  It was not reportable. `validate()` returned a bare boolean for three
  different states — no credentials, session gone, wrong token — and the HTTP
  layer mapped all of them to `401 invalid_token`. **An agent holding a
  perfectly good token against a closed page was told its credentials were
  wrong.** Not a missing signal; an actively misleading one, which sends the
  reader to debug an auth path that was never the problem.

  A gone session now answers **`410 Gone`** with `{"error": "session_gone"}`.
  `410` rather than `404` because the session existed and is now over, which
  separates "this is finished" from "you have the wrong URL".

  Two deliberate limits: a wrong token on a LIVE session is still
  `invalid_token` (answering otherwise would tell an unauthenticated caller
  which sessions exist), and unregistering an already-gone session now SUCCEEDS
  with `{ok: true, alreadyGone: true}` — the caller wanted it gone and it is
  gone, and reporting an auth failure there makes a clean shutdown look broken
  and a retrying client loop.

  **Do you have to do anything?** No. `check()` is additive and `validate()`
  keeps its boolean contract, with a test pinning that. If you consume the HTTP
  relay, you may now receive `410` where you previously received `401`, which is
  the point.

  Documented in [`docs/relay-server.md`](./docs/relay-server.md).

  Requested by the Prism harness while designing a non-Node relay client: a dead
  session must fail clearly "rather than looking like a page with no tools". The
  reality was one notch worse than the shape they were guarding against.

## [0.42.0] - 2026-08-14

Implements the decided co-browse design — **site tools always; page tools while mounted** (#7). The cross-session activity leak, the other half of #6 item 4, shipped separately in 0.40.0.

### Added

- **`contributeBridges` on the `useCoBrowseSession` result** — a page contributes bridges for as long as the returned disposer is uncalled:

  ```tsx
  useEffect(() => contributeBridges((server) =>
    registerArtboardBridge(server, { adapter }).dispose), []);
  ```

  `extraBridges` already existed and was already called, so the plumbing looked done. It could not express this design, because it fires **exactly once while the server is built**: a page mounting afterwards never gets a chance to contribute, and one that unmounts can never withdraw. Both failures are silent — the agent simply never sees those tools, or keeps ones aimed at a surface that is gone. Contributions are therefore a registry applied when a server appears, re-applied if the session is restarted under a still-mounted page, and withdrawn on unmount.

  Safe to call before sharing starts. `extraBridges` is unchanged and still works for bridges that live for the whole session.

- **`BridgeContributions`** — the registry itself, exported for hosts not using the React hook.

### Changed

- **A call to a withdrawn tool now says so.** A dynamic tool surface means an agent calling a tool while the human navigates away is normal traffic, not an edge case, and it previously produced `Unknown tool: x` — indistinguishable from a name that never existed, and the least useful thing to say while a human is watching. A withdrawn tool now reports that the surface it targets is no longer mounted and points at `tools/list`, while a genuinely unknown name still reports `Unknown tool`. Re-registering clears it, so a remounted surface stops apologising.

  **What you must do:** nothing, unless you match on the exact error string for a tool that was withdrawn rather than never registered.

### Notes

- No new notification machinery was needed for withdrawal: bridge disposers already unregister their tools, `ToolRegistry` fires `onToolsChanged`, and `MicroMcpServer` already broadcasts `notifications/tools/list_changed`. Verified before building — note that grepping for `unregisterTool` under-reports this, because bridges use the disposer `registerTool` returns.
- The **sandbox side is not done**: `CoBrowseProvider` still passes no contributions, so nothing exercises this in the showcase yet.

## [0.41.0] - 2026-08-11

### Added

- **`files_create_folder` — the files bridge's first write.** The bridge shipped
  read-only and said so; react-fancy 5.18.0 then gave `FileBrowser` an opt-in
  New Folder button, so a human could create a folder and an agent could not.

  **Opt-in via the adapter:** no `createFolder` on your `FilesBridgeAdapter`, no
  tool. A host that never wired creation cannot have an agent create anything,
  and the advertised tool list stays honest about what is possible.

  **Staged by default.** `pendingMode` defaults to `true`, matching the catalog
  bridge's destructive ops — this writes to a filesystem on the strength of a
  model's output, so the safe mode is the default and turning it off is the
  deliberate act. Wire `confirm` for a human prompt, or let the agent
  acknowledge with `confirm: true`.

  **Names are validated separately from paths.** `assertPathWithinRoot` inspects
  the PARENT; the name is appended afterwards, so `{ parentPath: "/root",
  name: "../.." }` clears the root check and still escapes. Separators, `.` and
  `..` are rejected as names. Exported as `invalidFolderName` if a host wants
  the same rule.

  An adapter rejection surfaces as a tool error rather than success — the host's
  filesystem is the authority, and reporting its refusal as success would tell
  the agent a folder exists that does not.

## [0.40.0] - 2026-08-11

### Fixed

- **Two concurrent relay sessions leaked each other's activity** (#6, item 4).

  `attachSseRelay` subscribes to the in-process activity bus and forwarded every
  event it saw. That bus is global to the page, so running the site co-browse
  relay alongside the agent playground's meant each agent received the other's
  navigations and clicks, and the presence overlay attributed them to whoever
  was nearest.

- **The relay's own connect/disconnect events carried a hardcoded
  `agentId: "agent"`.** Two sessions' connect events were therefore identical,
  and unfilterable — there was nothing to tell them apart by. They now carry the
  session's configured `agent`, falling back to the old literal.

### Added

- **`activityFilter` on `SseRelayOptions` and `useCoBrowseSession`** — a
  predicate deciding which events this relay forwards.

  Omitted, everything is forwarded, which is the historical behaviour and right
  for the single-session case; **consumers with one session do nothing.** A
  throwing predicate drops that one event and keeps the subscription, because a
  host predicate is host code and a session that goes permanently silent looks
  exactly like an agent that has died.

- **`agent` on `SseRelayOptions`**, passed through by `useCoBrowseSession` from
  the identity it already had.

### Notes

- This is the standalone half of #6 item 4. The rest — one merged session with
  one tool surface — needs a decision about whether a mounted playground page
  contributes its bridges permanently or only while mounted, and that does not
  belong inside a bug fix. The leak is the part that is visibly wrong today, and
  it is fixed independently of how that question is answered.

## [0.39.1] — 2026-08-10

### Fixed

- **`artboard_set_piece_content` failed on any piece that had no content yet.**
  The undo snapshot cloned `existing.content` through
  `JSON.parse(JSON.stringify(...))`, and `JSON.stringify(undefined)` returns the
  *value* `undefined` rather than a string — so `JSON.parse` threw
  `"undefined" is not valid JSON` and the tool returned an error.

  Invisible from inside the bridge, because a piece the BRIDGE adds always has
  content (`coerceContent` returns at least `{kind:"node"}`). It only fired on a
  piece the host app built — which is every piece on a board a human made, i.e.
  the normal case for an agent asked to fill something in.

  **What you must do:** nothing. `clone` now passes `undefined` through, so undo
  can also restore a piece to genuinely having no content.

### Added

- **Tests for the ten bridges that had none** — `artboard`, `charts`, `cms`,
  `git`, `map`, `scene`, `screens`, `sheets`, `slides`, `whiteboard`. The suite
  goes 233 → 317.

  `UNTESTED_BRIDGES` is now **empty**. It stays as a mechanism — an entry is a
  reviewable admission that a bridge ships untested, and a further test fails if
  one goes stale — so it cannot quietly become a parking space.

  Beyond the defect above, writing them pinned several contracts that were not
  what they looked like from outside: `git` omits `git_reviews_list` /
  `git_checks` entirely rather than advertising tools that fail; `element_move`
  takes FRACTIONAL slide coordinates and clamps to 0..1; `map_add_marker` takes
  flat `lat`/`lng` but stores a nested `position`; `artboard_add_piece` marks
  agent-added pieces `pending`; and `artboard_set_piece_content` silently
  coerces an unrecognised content shape to `{kind:"node"}` while reporting
  success.

- **A test that every bridge is reachable by a consumer.** Shipping a bridge
  takes four edits in four files, and the guidance already warned what happens
  when one is missed — *"the bridge lands in source but invisible to consumers,
  exactly how `registerSlidesBridge` sat un-shipped until v0.6.3."* Nothing
  checked it. A bridge's own tests import it by relative path, so they pass
  whether or not the **package** exposes it: green suite, correct source, and a
  feature that does not exist outside this repo.

  It also asserts the subtler half — that a module eagerly importing an optional
  peer stays **out** of the root barrel. That was a comment, and comments do not
  fail builds. Re-exporting `SharedWhiteboard` would make `fancy-whiteboard`
  mandatory for everyone importing the package root, the same class of breakage
  as `fancy-flow` shipping `@xyflow/react` and making `fancy-screens` impossible
  to co-install. Verified by adding that export and watching the test go red.

### Notes

- **`ToolRegistry.callTool` does not validate the `required` list.** It is
  advertised in each tool's schema and never enforced, so a call omitting a
  required argument runs anyway — `chart_update_option` with no `partial` merges
  `{}` and reports "Merged chart option"; `scene_add_object` with no `kind`
  mints an object with the id `undefined_<random>`. A schema-respecting MCP
  client will not do this, but a relay, a hand-rolled client or a model emitting
  malformed arguments will, and this package exists to be driven by exactly
  those. Not changed here: enforcing it turns silent no-ops into errors across
  24 bridges, which is a deliberate decision rather than a test-writing side
  effect.

## [0.39.0] — 2026-08-09

### Added

- **`registerGridBridge`** (`./bridges/grid`) — MCP access to a
  `@particle-academy/fancy-grid` surface: `grid_get`, `grid_sort`,
  `grid_filter`, `grid_select_rows` and `grid_edit_cell`.

  The grid state types are **mirrored here, not imported**. fancy-grid keeps
  TanStack Table and Virtual as peers precisely so nothing bundles them, and an
  `import type` would still make fancy-grid a build-time dependency of this
  package. The state is four small JSON shapes; the coupling is not worth it —
  the same call the scene bridge makes about fancy-3d's descriptor.

  Three behaviours worth knowing:

  - **An unknown column is an ERROR**, not a silent no-op. A sort nothing
    applies looks exactly like a grid that is not sorted, so an agent would have
    no way to tell it failed. Same for selecting a row that is not on the page.
  - **`grid_edit_cell` is omitted entirely on a read-only grid** rather than
    registered and failing at call time. An agent should learn what it can do
    from the tool list, not by trying.
  - **`pendingMode` gates `grid_edit_cell` only.** It is the one tool that
    changes stored DATA rather than view state; sorting a grid is not a
    trust-but-verify action, and gating it would train people to click through
    confirmations.

  View state goes through the adapter's single `setState`, because that is how
  the grid is controlled — a bridge mutating pieces separately would drift from
  what the component accepts. Every view change is undoable via `agent_undo`.

## [0.38.0] — 2026-08-09

### Added

- **`AgentPanel` is now a tool-call feed.** `AgentActivity` gains optional
  `args`, `result`, `durationMs` and `status` (`"pending" | "ok" | "error"`),
  and a `kind: "tool"` row carrying any of them renders as
  `tool(args) · 142ms` with `→ result` beneath.

  This is an extension rather than a new `<ToolCallFeed>` because the panel
  already rendered an activity stream with a `"tool"` kind — a sibling
  component would have re-rendered the same rows beside it.

  `status: "pending"` is what makes it a **stream** rather than a log: a row can
  appear the moment a call starts and be replaced when it settles, instead of
  the feed only ever showing finished work. Status is inferred as `error` from
  `kind: "error"` when not given.

  Payloads are truncated to ~80 chars on the row. A feed is scanned, not read,
  and an untruncated result pushes every subsequent row off screen — the full
  value stays available on `detail`.

  Each part carries a handle (`data-fai-args`, `data-fai-result`,
  `data-fai-latency`, plus `data-kind` / `data-status` on the row) so a host can
  restyle or address it.

  **What you must do:** nothing. Every field is optional, and a row without them
  renders exactly as before — pinned by a test.

### Added

- **A shared-substrate parity suite** (`src/bridges/__tests__/substrate-parity.test.ts`)
  asserting that `fancy-cms-ui` and `fancy-screens` really do read and write the
  same node / tree / op types, run against the **published** packages rather
  than by inspection.

  The "one document substrate" claim is easy to state and easy to quietly break:
  each package has its own reducer, and two reducers that agree today can
  disagree on one edge — ordering, cascade, a no-op guard — without anything
  failing, because each package's own suite only ever exercises its own. Both
  are devDependencies, so nothing at runtime depends on them.

  Also covers the other half: `registerDocBridge` driving a document the CMS
  itself created, with `registerCmsBridge` adding two domain ops and nothing
  else — the generic bridge doing the work, which is what "no CMS-specific
  bridge" was supposed to mean.

## [0.37.0] — 2026-08-07

### Changed

- **BREAKING — Node 22 is now declared as the floor.** `engines.node` is `>=22`, where this package previously declared **nothing at all**.

  Declaring nothing was not the same as supporting old Node: a consumer on 18 installed cleanly and found out at runtime.

  **What you must do:** on Node 22 or newer, nothing. Note npm only *warns* on an `engines` mismatch while **pnpm fails the install**, so this surfaces differently depending on your package manager. Node 18 is end-of-life and 20 is maintenance-only.

- **BREAKING — React 18 is no longer supported.** `peerDependencies.react` / `react-dom` are now `^19.0.0`.

  **What you must do:** on React 19, nothing. On React 18, stay on the previous release, or upgrade your app to 19 first.

  React 18 support was a claim nothing tested — every build and test in this package ran against 19, so the 18 half of the old range was never executed. An untested compatibility claim is worse than an absent one, because it reads as support.

### Why

These are the kit 0.5 platform floors, applied across every package at once so a consumer never has to resolve a mix. **No API changed, nothing was removed, nothing was renamed** — only what the package requires.

## [0.36.0] — 2026-08-03

### Added

- **`registerScreenDocBridge`** — an agent bridge over the *contents* of one
  rendered `<Screen doc={…}>` (fancy-screens ≥ 0.6), built on
  `registerDocBridge`. Read the nodes in a screen, patch a prop, retext a label,
  reparent a card — with undo, agent activity and staged writes inherited from
  the substrate.

  This is the other half of `registerScreensBridge`, and the halves are not
  interchangeable: that one moves *between* screens and treats their contents as
  an opaque `config` blob. Until fancy-screens 0.6 there was no way to address
  anything *inside* a screen at all, because `ScreenSchema` nodes had no `id` —
  an agent could emit an entire surface and then touch none of it. That was a
  standing violation of the component contract's stable-handles requirement, on
  the one shipped "agent emits a UI" path.

  Two things it adds over the raw generic bridge, both about a screen being a
  rendered React tree:

  - **Positional ids are reported as positional.** fancy-screens mints one for
    any node the author left anonymous; it looks like a handle and is not one,
    because inserting a sibling above it silently repoints it. Every read here
    says which kind of id it returned, and `screen_addressable` lists only the
    durable ones.
  - **`screen_set_text`** retexts an element by the *element's* id, so an agent
    never has to know that literal text is a reserved `#text` child node.

  Pass `surface` to prefix the tools per screen (`"screen_checkout"`) when more
  than one doc-driven screen is bridged at once.

- **`add` accepts an optional `id`** on every doc-derived bridge (`cms_add`,
  `screen_add`, …), so an agent can name the handle it is about to depend on
  instead of taking a minted one. Adding over an existing id is an error rather
  than a silent overwrite.

  **What you must DO: nothing.** The argument is optional and omitting it
  behaves exactly as before.

### Fixed

- **BREAKING (staged writes): a staged `update` / `remove` / `move` / domain op
  now returns its pending id as `pendingId`, not `id`.**

  These ops report the *node* id they targeted, and that assignment ran after
  the staged result was spread — so it overwrote the pending id with the node
  id. `*_confirm` only accepts a pending id, so three of the four canonical ops
  produced a staged write that could never be confirmed, and the edit was
  silently dropped. Only `add` worked, and only because it does not report a
  separate node id. Every mutation now returns both, under separate keys.

  **What you must DO — only if you use `stagePolicy`:** read `pendingId` where
  you previously read `id` from a staged result. Anything staging only `add`
  keeps working if it reads `pendingId`; `id` on a staged `add` is now the new
  node's id, which is what it always claimed to be. Hosts that never set a
  `stagePolicy` are unaffected — nothing stages by default.

- **A minted node id no longer collides with an existing node.** The counter
  restarts with the bridge, so on a tree loaded from elsewhere `cms-1` could
  already be taken and `add` would overwrite that node. Minting now skips past
  anything present.

## [0.35.0] — 2026-07-31

### Added

- **`useCoBrowseSession` now reports whether an agent is actually there** —
  `agentConnected` / `agentCount`, driven by the relay's peer join/leave frames
  (`SseRelayTransport.onPeersChange` / `peerCount()` are public too).

  The only signal available before this was `relayState`, which describes the
  BROWSER's own channel to the relay and turns `"open"` the instant sharing
  starts. Anything keyed on it therefore announced a driver to a human who had
  not yet handed the link to anybody — and stayed exactly the same when a real
  agent arrived, so it could not report the one event it existed to report.

  **No action needed** — additive fields on an object you already receive.

### Fixed

- **`<CoBrowsePresence>` shows what the agent is doing.** 0.33.0 gave
  `<ShareControls>` the `agentConnected` + `activity` props, but nothing passed
  them, so the site-wide co-browse panel still rendered the paste-this-prompt UI
  (Agent prompt / URL / JSON / cURL) while an agent was connected and driving.
  It now feeds both from the presence stream and opens on the log.

  Its "Agent is driving" badge was keyed on `relayState === "open"` and is now
  keyed on a real peer, so it no longer reads "Agent is driving" over a session
  nobody has joined.

- **The agent cursor no longer appears for an agent that has not acted.**
  `agent_connected` — a lifecycle frame carrying no target — was parking a
  motionless pointer captioned "Agent connected" at the centre of the viewport.
  Short-lived relay clients (one process per MCP call) re-emit it constantly, so
  the cursor could sit there for the whole session having never once moved,
  which reads as a hung agent rather than a present one.

  `<CoBrowseCursorLayer>` now creates and moves the cursor only on real tool
  traffic, and retires it after `idleAfterMs` (default 15s) of silence. Pass
  `idleAfterMs={0}` for the old always-on behaviour. Connect / disconnect frames
  still update the caption of a cursor that is already on screen; they just
  never conjure one, and never extend its life.

## [0.34.0] — 2026-07-31

### Added

- **`registerPasskeyBridge` — the 21st bridge, over passkey (WebAuthn)
  *management*.** Import from `@particle-academy/agent-integrations/bridges/passkeys`
  or the root barrel. Five tools: `passkey_list`, `passkey_status`,
  `passkey_rename`, `passkey_revoke`, `passkey_begin_enrollment`. Pairs with
  `@particle-academy/fancy-passkeys-ui`'s `PasskeyManager` — the adapter takes
  the same callbacks you already passed the component — but imports nothing, so
  it type-checks and builds with that package absent.

  **What it deliberately does not do, and never will:** complete a ceremony.
  There is no `passkey_authenticate`, no `passkey_sign_in`, no `passkey_complete`.
  A WebAuthn ceremony needs a user gesture and a biometric or PIN, both of which
  only the human at the keyboard has; a tool that performed one would be a bypass
  of the exact property that makes a passkey better than a password. A test
  asserts the registered tool names against a closed list, so adding one fails CI.

  Two more things the bridge does rather than documents:

  - **`passkey_list` re-projects every record onto the eight public summary
    fields.** Hosts hand `list()` their ORM model — the obvious thing to do — and
    that model carries the COSE public key, the user handle and the signature
    counter. A whitelist (not a blacklist) means a backend growing a column
    cannot silently start publishing credential material to every agent in the
    session.
  - **`passkey_revoke` only ever STAGES.** It puts the request in front of the
    human and returns; the confirming click comes from the surface. Unlike
    `features_grant`, there is no `confirm: true` argument and no host hook that
    turns staging off — `additionalProperties: false` means the schema will not
    even accept one. Revoking the last passkey is a lockout, and the response
    says when that is the case so the agent can warn the human first.

  `passkey_rename` is immediate and undoable via `agent_undo`. Set
  `confirmRename: true` to route it through a host `confirm` hook as well — worth
  it where the label carries trust, since a rogue credential relabelled
  "Avery's iPhone" survives a human's audit of the list.

### Note

- `@particle-academy/fancy-passkeys-ui` is **not** listed as a peer or a
  devDependency, because it is not published yet and a dependency on a package
  that 404s is worse than none. The bridge does not import it; the adapter is
  satisfied structurally. The peer entry lands with that package's first release.

## [0.33.0] — 2026-07-30

### Added

- **`<ShareControls>` becomes an activity log once an agent connects.** It kept
  showing the paste-this-prompt UI — Agent prompt / URL / JSON / cURL — long
  after the agent had connected and started driving. Dead weight at exactly the
  moment the human needs the opposite, and it made a **connected agent
  indistinguishable from a broken one**: a stalled session looked identical to a
  working one.

  Two new optional props: `agentConnected` and `activity`. The panel switches to
  the log the FIRST time an agent connects and then leaves the tab alone, so it
  never fights a human who went back to re-copy the URL. Connected-with-nothing-
  yet says so explicitly rather than rendering an empty list.

  `activity` reuses `AgentActivity` from `AgentPanel` rather than introducing a
  second event shape, so a host already collecting presence events passes the
  same array to both.

  **No action needed** — both props are optional and the panel behaves exactly as
  before without them.

### Changed

- Widened the `fancy-auto-common` and `fancy-doc-commons` requirement from `^0.1.0` to `>=0.1 <2.0`, so a
  sibling minor release is an upgrade and not a resolver conflict. **No action
  needed** — widening a range only adds candidates; the version you have today
  still resolves.

  A caret on a `0.x` range locks the MINOR, so this pinned a sibling at
  whatever it happened to be on the day it was written, and each sibling
  release then read as a conflict to the resolver rather than an upgrade.
  Nothing here was using an API the newer minors removed — the range was the
  whole problem.

## [0.32.0] — 2026-07-24

> This release also cuts work already merged to `main` but unreleased since
> 0.31.0: a Human+ **Git bridge** (`registerGitBridge`), a **files-bridge
> ReDoS** hardening, and the CI workflow.

### Added

- **Flow bridge trust surface (`registerFlowBridge`).** The bridge now validates
  what an agent builds, closing the drift between it and `<FlowCanvas>`:
  - **Connection validation** — `flow_connect` enforces port-type compatibility
    using fancy-flow's `createConnectionValidator` (the SAME rule the canvas
    applies), so an agent can no longer create an edge the canvas would refuse.
    New `validateConnections?: boolean | ConnectionValidatorOptions` option
    (default `true`); self-loops are blocked. No-ops when fancy-flow (>= 0.18.0)
    isn't importable — falls back to the previous existence-only check.
  - **Config validation** — `flow_add_node` / `flow_update_node` validate a
    node's config against its kind's `configSchema`. New
    `validateConfig?: "reject" | "warn" | "off"` option (default `"reject"`);
    `flow_update_node` validates the merged config BEFORE applying, so a reject
    leaves the graph untouched.
  - **Staging** — `flow_delete_node` and `flow_run` can be gated on a human
    confirm. New `pendingMode?: boolean` option (default **off** — flow authoring
    is high-frequency, unlike a form submit) plus an optional
    `adapter.confirm(request)` hook and a `FlowConfirmRequest` type.

### Fixed

- **`flow_list_node_kinds` `category` filter now works.** It was a no-op
  placeholder (`const cat = adapter ? undefined : undefined`); the tool now
  actually filters kinds by the requested category.

### Changed

- Raised the `@particle-academy/fancy-flow` peer floor to `>= 0.18.0` (for
  `createConnectionValidator`). It remains an **optional** peer — the bridge
  degrades gracefully when fancy-flow is absent, so this is non-breaking for
  hosts that don't use the flow bridge.

  **What a consumer must DO:** nothing, unless you use `registerFlowBridge` with
  typed ports or config schemas — then ensure fancy-flow is on 0.18.0+ so
  validation activates (otherwise the bridge silently skips it, as before).
