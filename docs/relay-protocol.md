# Relay protocol

A relay lets external MCP clients (Claude Desktop, Cline, a custom agent) reach a `MicroMcpServer` running inside a browser session. The relay carries opaque JSON-RPC frames between the two endpoints.

## Wire format

The relay is just a duplex JSON-frame channel. Each frame is a complete MCP / JSON-RPC 2.0 message:

```jsonc
// client → server
{ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }

// server → client
{ "jsonrpc": "2.0", "id": 1, "result": { "tools": [...] } }

// server → client (notification)
{ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }
```

The relay is responsible for **delivery**, not framing or authorization — the underlying transport (websocket, SSE+POST, WebRTC data channel) handles those concerns.

## Recommended transports

### Laravel Reverb (private channel)

A single private channel per session. The browser tab and the agent both connect via the host app's auth bridge. Whispers carry MCP frames.

```ts
// Browser side
import { attachRelay } from "@particle-academy/agent-integrations";

const channel = Echo.private(`agent.session.${sessionId}`);
const transport = attachRelay(server, {
  sendToRemote: (frame) => channel.whisper("mcp", frame),
});
channel.listenForWhisper("mcp", (frame) => transport.deliverFromRemote(frame));
```

The agent side connects to the same Reverb channel via your auth bridge and reads/writes whispers identically.

### WebRTC data channel

For direct peer connections (no server hop), open a data channel and pipe frames through it.

### SSE + POST tunnel (the HTTP relay)

Session authentication accepts `Authorization: Bearer <token>`. The header is
used on inbox, outbox, events, poll and unregister; registration still uses its
JSON body. New clients send headers without query credentials. Browser SSE uses
fetch so it can set Authorization. A 401 carries `WWW-Authenticate: Bearer`,
which the Node relay exposes to allowed origins through CORS.

Older clients may keep sending `?token=` unless the Node relay is configured
with `allowQueryTokens: false` (CLI `--allow-query-tokens false`, environment
`ALLOW_QUERY_TOKENS=false`). A repeated or empty Authorization field is refused;
if both forms are supplied, their values must match. With query credentials
disabled, any token query parameter is refused, even beside a valid header.
New clients do not automatically fall back to query tokens. They cannot
authenticate to a query-only relay; deploy a header-capable relay first.

What the bundled Node relay (`agent-integrations-relay`, see
[relay-server.md](./relay-server.md)) and the PHP relay in px-ui-sandbox both
serve. Every route sits under the relay's base URL, with the session id as the
first path segment:

The route list below shows the legacy query form. Header callers omit the
`token` parameter and keep every other route and parameter unchanged.

```
POST {base}/register                                   { session, token }
POST {base}/{session}/inbox?token=…[&client=…]         agent → page   (a JSON-RPC frame)
POST {base}/{session}/outbox?token=…                   page  → agent  (a JSON-RPC frame)
GET  {base}/{session}/events?token=…&direction=…[&client=…]   receive leg, SSE
GET  {base}/{session}/poll?token=…&direction=…&wait=…&subscriber=…[&client=…]
                                                       receive leg, long-poll
POST {base}/{session}/unregister?token=…
```

`direction` names the queue a subscriber READS: the page reads `inbound` (what
agents sent it) and an agent reads `outbound` (what the page answered).

**Two receive legs, one queue model.** `events` is one long-lived SSE stream of
`event: mcp
data: <frame>

`. `poll` is a series of short requests, each
answering `{ "subscriber": "<id>", "frames": ["<frame>", …] }` as soon as a frame
is queued or the `wait` window (ms, at most 25000) runs out; the client echoes
`subscriber` back on the next poll to keep reading the same queue. Use `poll`
behind a CDN: Cloudflare's HTTP/3 edge resets long-lived SSE streams
(`net::ERR_QUIC_PROTOCOL_ERROR`), and short requests pass.
[`@particle-academy/fancy-cf-relay`](https://github.com/Particle-Academy/fancy-cf-relay)
picks between the two automatically in the browser; `mcp-relay-client` polls.

**A session that has ended answers `410`** (`{"error":"session_gone"}`, or an
`event: error` / `data: session_gone` SSE body on `events`) on every session
route. `401` means a wrong or missing token on a live session. An SSE leg open
when its session ends is closed by the relay.

**A frame sent while nobody listens is held**, for the first subscriber that arrives on
that side and for it only. A relay holds a bounded number and drops the oldest first (the
Node relay: 64 per session and direction, and 1 MiB per session together with what its
subscribers have not read yet). A reply whose asker is known is held for that client.
When a stream closes or a poller is dropped, a frame it never read is dropped if any other
subscriber was sent it, also one that has left since. Otherwise it goes to one subscriber
that may read it, the first to have joined after it was sent, or is held when there is none.
A frame that may have reached a client is never sent again.

**A relay that could not accept a frame answers `503` with `{"error":"relay_busy"}`**, and
`Retry-After` in seconds. That frame is not queued, so sending it again is safe. It is the
only answer that is: after a network error, a timeout or any other status the frame may
have been accepted, and a sender must not repeat it. Keep your order: a later frame waits
behind one being retried. The PHP relay sends this answer when its queues stay locked too
long, the Node relay when it is full. A relay on another origin must also send
`Access-Control-Expose-Headers: Retry-After`, as the Node relay does, or the browser cannot
read the delay and uses its own.

## Multiple clients, and who sees a reply

**A tool reply goes to the client that asked. Notifications go to everyone.**

Identify yourself with a `client` query parameter on BOTH your subscription and
your posts — the same value on each:

```
GET  {base}/{session}/events?token=…&direction=outbound&client=worker-7
POST {base}/{session}/inbox?token=…&client=worker-7
```

A long-poll subscriber labels itself the same way: `GET {base}/{session}/poll?…&client=worker-7`.

Labels separate clients; they do **not** authenticate their identity. Anyone with
this session's token can choose any label. Give tokens only to trusted clients.
Two connections using the same label receive the same replies.

The broker gives labelled calls private wire ids and restores the caller's exact
id in the answer, including its numeric or string type. Responses in a batch are
split by client; a call sent in a batch gets a batch answer. An unknown response
id is dropped. Cancellation and progress use the same routing, so an unrelated
client cannot cancel a call or receive its progress merely by choosing its id.
Ordinary host notifications, such as list changes, still go to everyone.

All-legacy sessions retain their existing wire ids and broadcast. In a mixed
session, a legacy caller's answer goes only to unlabelled subscribers. To require
labels, set `requireClientLabel: true` on the relay or pass
`--require-client-label true` (`REQUIRE_CLIENT_LABEL=true`). It defaults to false:
update clients before enabling it. Unlabelled remote sends and subscriptions are
then refused with HTTP 400 and JSON `error: "client_label_required"` on sends,
SSE subscription and polling, with an instruction to update the client and add a label; the
browser host still needs no label. Without this switch, legacy broadcast remains
available and labels alone are not an access-control boundary.

Pending client calls are bounded per session by `maxPendingRequests` (1000) and
`maxPendingRequestBytes` (1 MiB of retained UTF-16 ids, tokens and accounting).
The broker totals are `maxTotalPendingRequests` (10000) and
`maxTotalPendingRequestBytes` (32 MiB). A session can use at most half either
broker total, even if its own configured bound is higher, reserving capacity for
other sessions. Host requests use a separate pool with the same bounds; they
never consume client-call capacity. Pending calls expire after
`pendingRequestTtlMs` (4 hours). Each setting also has a matching kebab-case CLI
flag and uppercase underscore environment variable, for example
`--max-total-pending-requests` and `MAX_TOTAL_PENDING_REQUESTS`.

Labelled calls, mixed sessions and `requireClientLabel` use protected admission:
a full table refuses the new call before forwarding anything. All-legacy forwarding is never refused
by this table: correlation there is best-effort and evicts its oldest records.
Duplicate request ids are accepted, including after a client restarts; scoped
calls receive distinct wire ids. Cancellation addresses the owner's newest
still-pending call with that id. Labelled calls always receive distinct wire ids
and progress tokens, even before their receive stream opens. If a reply falls
back to a legacy receive stream, its original id and progress token are restored.
The relay never automatically repeats a call.

A matched cancellation keeps its entry for late replies and progress, but marks
it as evictable. When a session or broker pool fills, entries are evicted in the
order they were cancelled, before best-effort legacy metadata. A cancellation
that cannot be forwarded rolls back its mark too. Uncancelled scoped calls and
strict host approvals are never evicted to admit another call. A recorded
cancellation still uses its wire id after the sender's receive stream drops.

Only wholly unlabelled, non-strict sessions pass non-standard ids through without
correlation; a mixed or strict session refuses them rather than accepting a call
whose reply could not be matched.

A labelled client may send before opening its receive stream. On each reply or
progress event, the relay first uses that label's current receive stream. If it
has none but its own receive stream was open when the call was accepted, the
relay holds the event for that label through the disconnect. Otherwise it uses
an unlabelled receive stream when one is present, preserving send-only label
compatibility. With neither stream present, it holds the event for the label.
Another label's receive stream never counts as the caller's own connection.

Disconnecting keeps pending calls until their answer, expiry, eviction or session
end. A completed labelled reply waits for the same label across a reconnect,
subject to the queue limits. Use the same label when reconnecting. Do not repeat
an unfinished call automatically: its effects may already have run.

Our bridges do not start sampling or elicitation requests. A custom host's
requests keep their ids and broadcast with the switch off; with the switch on,
exactly one connected client is required, otherwise the host gets an explicit
refusal. Only that client may answer. There is no target-client protocol field.

Queues and correlation are process-local. Every request for one session must
reach the **same broker process**, including its send and receive legs. A shared
`Store` shares session metadata only; it does not provide multi-process queues or
routing. Use session affinity when running several instances.

## Multiple transports on one server

A single `MicroMcpServer` can have multiple transports attached at once (e.g. an in-page agent **and** an external relay). Each receives all server-pushed notifications; tool-call replies go back on the transport that originated the call.

## Security

- **Per-session scope.** A relay channel maps 1:1 to a collab session. Tools mutate that session's state; an agent connected to session A cannot reach session B unless the host app routes it there.
- **Authorization is the host's job.** The relay carries opaque frames — gate channel access with the same auth your collab session already uses.
- **Tool surface is intentional.** Bridges register only the tools you want exposed. To restrict an agent (e.g. read-only mode), register a subset of the bridge's tools or unregister mutators after install.
