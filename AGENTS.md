# Using agent-integrations

This is the maintenance line for apps using the 0.4 kit. Keep the app's existing
peer versions; no newer engine API is required. Import optional bridges from
their package subpaths. A bridge exposes only the tools its host registers.

## Staged changes

The maintenance default is `confirmBy: "agent"` for compatibility. For proposals
that require a person, set `confirmBy: "human"` on doc, CMS, screen-doc or TUI
bridges. Wire the returned `pending()`, `confirm(id)` and `reject(id)` to trusted
host controls. An agent withdrawing a proposal remains recorded as the agent.
The TUI host confirmation methods are asynchronous.

Catalog and feature bridges use the same optional setting. With human
confirmation and staging enabled, supply the existing host `confirm` callback;
without one, a write is refused. Passing `confirm: true` from a tool cannot
replace that callback. Host callbacks remain authoritative in either mode.

## Relay

Update the relay before clients. Pass the same optional `client` label on inbox
posts and the outbound SSE subscription. Labels route replies; they are not
authentication. Share tokens only with trusted clients. Duplicate caller ids
work, and pending calls survive a reconnect; do not automatically repeat an
unfinished call, because its effects may already have run.

`requireClientLabel` defaults to false. Enable it only after every client sends
a label. The refusal code is `client_label_required`. Pending metadata and unread
queues have configurable session and broker limits; see
[routing and limits](./docs/relay-protocol.md#multiple-clients-routing-and-limits).
The existing SSE and query-token authentication stay in place.

Every request of a session must reach one broker process. A shared session
`Store` shares metadata only, not queues or request routing. Use session affinity
when running several instances.

## Navigation text

Use `textLimits` on `registerNavigationBridge` for the text and count budgets your
app needs. Lengths use UTF-16 units, with surrogate pairs kept whole. A cut adds
`structuredContent.truncated: true`; an over-budget URL is omitted, so never
derive a navigation address from clipped display text. Keep using the returned
opaque handles. A plain string read becomes one line; return `PageReadout` to
preserve a safe title/heading outline. See the README for defaults and all fields.
