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

### SSE + POST tunnel

The browser opens a long-lived `EventSource` to a relay service (e.g. a Cloudflare Worker) that also accepts `POST /mcp/{session}` from external agents. The relay forwards each request as an SSE event and accepts responses via a paired POST endpoint.

## Multiple clients

A single `MicroMcpServer` can have multiple transports attached at once (e.g. an in-page agent **and** an external relay). Each receives all server-pushed notifications; tool-call replies go back on the transport that originated the call.

## Security

- **Per-session scope.** A relay channel maps 1:1 to a collab session. Tools mutate that session's state; an agent connected to session A cannot reach session B unless the host app routes it there.
- **Authorization is the host's job.** The relay carries opaque frames — gate channel access with the same auth your collab session already uses.
- **Tool surface is intentional.** Bridges register only the tools you want exposed. To restrict an agent (e.g. read-only mode), register a subset of the bridge's tools or unregister mutators after install.

## Multiple clients, routing and limits

Send the same optional `client` query parameter on inbox posts and the outbound
events subscription. Labelled subscribers enable private wire ids, owner-only
replies, batch splitting, cancellation and progress. Unknown replies are dropped
while scoped. Ordinary notifications continue to broadcast. Two connections with
the same label share replies. Labels are routing, not authentication: every
holder of a session token can choose a label, so share it only with trusted clients.

`requireClientLabel` defaults to false. Enable it only after updating clients;
unlabelled remote posts and outbound subscriptions then return HTTP 400 with
`error: "client_label_required"` and an update instruction. The browser host
requires no label. This maintenance line keeps its SSE transport and query-token
authentication; it does not add polling or change authentication negotiation.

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

The existing no-reader legacy drop behavior is unchanged. Replies and progress
addressed to a label are held for that label; the session and broker queue
byte limits also cover these held replies. `maxQueuedBytesPerSession` defaults
to 1 MiB and drops the session's oldest unread frames beyond it. `maxQueuedBytes`
defaults to 32 MiB across the broker; a frame that has to wait beyond it is refused
with `relay_busy` (HTTP 503 and `Retry-After`). Counted as UTF-8 text once, plus
256 bytes for each queue reference. Both limits have matching CLI flags and env
variables. A refused batch forwards nothing and preserves earlier pending calls.

Custom host requests retain their ids and broadcast with the strict switch off.
With the switch on, exactly one connected client is required and only that client
may answer. Host requests do not occupy client-call slots.

Session metadata in a custom `Store` does not share queues or pending calls.
Every send and receive for a session must reach the same broker process. Use
session affinity when running several instances; a shared store alone is not a
shared broker. Session end clears routing and queued replies.
