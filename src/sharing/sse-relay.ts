import type { JsonRpcMessage } from "../mcp/types";
import type { Transport } from "../mcp/server";
import type { MicroMcpServer } from "../mcp/server";
import type { RelayChannelHandle } from "@particle-academy/fancy-cf-relay";
import { constantTimeEqual } from "./token";
import { FrameSender, RelaySendError, type RelaySendLimits } from "./frame-sender";
import type { AgentActivityEvent } from "../presence/types";
import { emitActivity, onActivity } from "../presence/registry";

/**
 * SseRelayTransport — bridges the in-page MicroMcpServer to a host-app
 * relay broker over Server-Sent Events (inbound) + POST (outbound).
 *
 * Wire model:
 *   - Browser opens fetch SSE or long-poll with `Authorization: Bearer …`.
 *     Each `event: mcp` carries one JSON-RPC frame from a remote client.
 *   - Browser POSTs JSON-RPC frames to `${baseUrl}/${sessionId}/outbox`
 *     when the local server has a response/notification to send.
 *
 * The host provides the relay endpoint (any HTTP server). See the demo
 * `WhiteboardShareController` for the reference implementation.
 *
 * The host authenticates the token. A header-capable fancy-cf-relay dependency
 * is required; a stale copy fails before any request. Legacy query fallback
 * is explicit and shares one decision across receive and send requests.
 */
export type SseRelayOptions = RelaySendLimits & {
  /**
   * Which in-process activity events this relay forwards to ITS agent.
   *
   * The activity bus is global to the page, so with two concurrent sessions —
   * site co-browse and the agent playground — each relay forwarded the other's
   * traffic and every agent saw every other agent's navigations. Returning
   * `false` drops the event for this relay only.
   *
   * Omitted means forward everything, which is the historical behaviour and
   * correct for the common single-session case. A throwing predicate drops that
   * one event and keeps the subscription: a host predicate is host code, and
   * one bad event must not silently end forwarding for the session — that looks
   * exactly like the agent going quiet.
   */
  activityFilter?: (event: AgentActivityEvent) => boolean;
  /**
   * Identity stamped on the relay's own connect/disconnect activity.
   *
   * These were emitted with a literal `agentId: "agent"`, which made two
   * sessions' connect events indistinguishable — and unfilterable, since there
   * was nothing to tell them apart by.
   */
  agent?: { id: string; name?: string; color?: string };
  baseUrl: string;
  sessionId: string;
  token: string;
  /** Explicit old-relay compatibility; default false. Never overrides a Bearer challenge or prior header acceptance. */
  allowQueryFallback?: boolean;
  /** One credential-free warning if legacy compatibility puts the token in request addresses. */
  onWarning?: (message: string) => void;
  /** Best-effort unregister deadline in ms, default 5000; 0 disables it. */
  unregisterTimeoutMs?: number;
  /** Override fetch (testing / non-browser). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** A receive channel or its header-capable peer could not be used. No credentials or addresses are included. */
  onReceiveError?: (error: Error) => void;
  /**
   * A frame was given up: the relay refused it, or never answered. The error names
   * the frame and the reason. The state also turns `error`, and back to `open` with
   * the next frame the relay accepts.
   */
  onError?: (error: RelaySendError) => void;
};

export class SseRelayTransport implements Transport {
  private server?: MicroMcpServer;
  private channel?: RelayChannelHandle;
  private creatingChannel?: Promise<RelayChannelHandle | undefined>;
  private unregistering?: Promise<void>;
  /** `start()` has been called. It is set at once: connecting takes a while. */
  private started = false;
  /** `close()` has been called. Nothing goes in or out any more. */
  private disposed = false;
  private opts: SseRelayOptions;
  private sendQueue: JsonRpcMessage[] = [];
  private connected = false;
  private listeners = new Set<(state: RelayState) => void>();
  private state: RelayState = "idle";
  private expectedToken: string;
  private peers = new Set<string>();
  private peerListeners = new Set<(count: number) => void>();
  private frameListeners = new Set<(message: JsonRpcMessage) => void>();
  private sender: FrameSender;
  /** The state is `error` because of a frame that was given up, not of the receive leg. */
  private sendFailed = false;

  constructor(options: SseRelayOptions) {
    if (/[?#]/.test(options.baseUrl) || !/^[A-Za-z0-9._~+\/-]+=*$/.test(options.token)) {
      throw new Error("relay header transport requires a credential-free base address and a valid Bearer token");
    }
    this.opts = options;
    this.expectedToken = options.token;
    this.sender = new FrameSender({
      post: async (body, signal) => {
        try {
          if (!this.channel) throw new Error("relay channel unavailable");
          return await this.channel.postFrame(body, signal);
        } catch { throw new Error("relay send request failed"); }
      },
      onSent: () => {
        if (this.sendFailed) this.setState("open");
      },
      onError: (error) => this.sendError(error),
      sendRetry: options.sendRetry,
      sendTimeoutMs: options.sendTimeoutMs,
      maxQueuedFrames: options.maxQueuedFrames,
    });
  }

  bindServer(server: MicroMcpServer): void {
    this.server = server;
  }

  /**
   * Open the receive channel. Only the first call does anything, whether or not the
   * channel has opened by the next one: a second channel would run every call twice.
   *
   * That includes a start that FAILED, which leaves the state at `error`. A channel that
   * opened, or is still trying, reconnects by itself; one that could not be created at
   * all will not. To try again, `close()` this transport and make a new one.
   */
  start(): void {
    if (this.started || this.disposed || typeof window === "undefined") return;
    this.started = true;
    this.setState("connecting");
    void this.openReceiveLeg();
  }

  private async openReceiveLeg(): Promise<void> {
    try {
      const channel = await (this.creatingChannel ??= this.createChannel());
      if (!channel || this.disposed) return;
      try { await channel.start(); }
      finally { if (this.disposed) channel.stop(); }
    } catch (cause) {
      this.channel?.stop();
      if (this.disposed) return;
      const error = cause instanceof Error && cause.message.startsWith("relay requires header-capable")
        ? cause : new Error("relay header receive channel could not be opened");
      console.error("[relay] " + error.message);
      this.setState("error");
      this.opts.onReceiveError?.(error);
    }
  }

  /** Create control state without opening receive work, also for late registration cleanup. */
  private async createChannel(cleanup = false): Promise<RelayChannelHandle | undefined> {
    let capable = false;
    try {
      // Prefer @particle-academy/fancy-cf-relay's adaptive channel (auto SSE↔
      // long-poll with Cloudflare detection) so the receive leg survives a
      // Cloudflare HTTP/3 (QUIC) edge that resets long-lived SSE streams.
      // The header capability is checked before calling an older peer, whose
      // receive URL would otherwise carry the token in its query.
      const peer = await import("@particle-academy/fancy-cf-relay");
      if (this.disposed && !cleanup) return;
      if (!("supportsHeaderTokens" in peer) || peer.supportsHeaderTokens !== true) {
        throw new Error("header-capable peer required");
      }
      capable = true;
      const settings = {
        baseUrl: this.opts.baseUrl,
        session: this.opts.sessionId,
        token: this.opts.token,
        tokenTransport: "header" as const,
        allowQueryFallback: this.opts.allowQueryFallback === true,
        onWarning: this.opts.onWarning,
        unregisterTimeoutMs: this.opts.unregisterTimeoutMs,
        transport: "auto" as const,
        receiveDirection: "inbound" as const,
        sendPath: "outbox" as const,
        onFrame: (raw: string) => {
          if (!this.disposed && this.channel === channel) void this.handleInbound(raw);
        },
        onOpen: () => {
          if (!this.disposed && this.channel === channel) this.markOpen();
        },
        onError: (error: unknown) => {
          if (!this.disposed && this.channel === channel) {
            this.setState("error");
            this.opts.onReceiveError?.(error instanceof Error ? error : new Error("relay receive channel failed"));
          }
        },
        fetchImpl: this.opts.fetch,
      };
      const channel: RelayChannelHandle = peer.createRelayChannel(settings);
      if (typeof channel.postFrame !== "function" || typeof channel.unregister !== "function") {
        channel.stop();
        capable = false;
        throw new Error("stale relay control API");
      }
      this.channel = channel;
      if (this.disposed) channel.stop();
      return channel;
    } catch {
      throw new Error(capable ? "relay header receive channel could not be opened" : "relay requires header-capable fancy-cf-relay >=0.5.0; update the stale installed copy");
    }
  }

  /** Explicit best-effort session teardown; reuses receive/send authentication after close(). */
  unregister(headers?: HeadersInit): Promise<void> {
    return this.unregistering ??= (async () => {
      try {
        const channel = this.channel ?? await this.creatingChannel
          ?? await (this.creatingChannel = this.createChannel(true));
        await channel?.unregister(headers);
      } catch { /* A missing relay or peer cannot break app teardown. */ }
    })();
  }

  /** Mark the channel live + flush any queued outbound frames. */
  private markOpen(): void {
    if (this.disposed) return;
    this.connected = true;
    // Before the listeners hear of it: one that sends must not overtake these.
    const queued = this.sendQueue.splice(0);
    for (const msg of queued) this.postOut(msg);
    this.setState("open");
  }

  /** Send a frame, or keep it until the channel opens. Does nothing after `close()`. */
  send(message: JsonRpcMessage): void {
    if (this.disposed) return;
    if (!this.connected) {
      this.sendQueue.push(message);
      return;
    }
    this.postOut(message);
  }

  /**
   * Stop for good: nothing is received, run or sent afterwards. A call that is already
   * running in a tool finishes, but its answer is not sent. Safe to call twice.
   */
  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.connected = false;
    this.sendQueue.length = 0;
    this.sender.close();
    const channel = this.channel;
    channel?.stop();
    // Calls close() back, which has nothing left to do.
    this.server?.detach(this);
    this.peers.clear();
    this.notifyPeers();
    this.setState("closed");
  }

  onStateChange(listener: (state: RelayState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /** How many remote peers (agents) are currently attached to this session. */
  peerCount(): number {
    return this.peers.size;
  }

  /**
   * Subscribe to peer arrivals/departures. Fires immediately with the current
   * count.
   *
   * This is the ONLY honest answer to "is an agent actually here?".
   * `onStateChange` reports the BROWSER's own channel to the relay, which opens
   * the instant sharing starts — so a UI keyed on it announces "Agent is
   * driving" to a human who has not yet handed the link to anybody, and can
   * never tell them when one really arrives.
   */
  onPeersChange(listener: (count: number) => void): () => void {
    this.peerListeners.add(listener);
    listener(this.peers.size);
    return () => this.peerListeners.delete(listener);
  }

  /**
   * Every frame this side receives, as it arrives, for a log or a monitor.
   *
   * Use this rather than a second `/events` stream on the same session. The relay
   * gives the frames it held while nobody listened to the FIRST subscriber only, and
   * a stream that just watches would take them from the server that has to run them.
   */
  onFrame(listener: (message: JsonRpcMessage) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  private notifyPeers(): void {
    for (const l of this.peerListeners) l(this.peers.size);
  }

  /**
   * For relays that wrap each frame with auth metadata: hosts can call this
   * directly when a frame arrives via a non-SSE path. The transport will
   * dispatch it to the bound server. Does nothing after `close()`.
   */
  async deliverFromRemote(payload: JsonRpcMessage | string, token?: string): Promise<void> {
    if (this.disposed) return;
    if (token !== undefined && !constantTimeEqual(token, this.expectedToken)) return;
    if (!this.server) throw new Error("SseRelayTransport has no bound server");
    const message: JsonRpcMessage = typeof payload === "string" ? JSON.parse(payload) : payload;
    await this.server.receive(this, message);
  }

  private postOut(message: JsonRpcMessage): void {
    let frame: string;
    try {
      frame = JSON.stringify(message);
    } catch (cause) {
      this.sendError(new RelaySendError("invalid_frame", "relay send refused: the frame cannot be written as JSON", { frame: "", attempts: 0, cause }));
      return;
    }
    this.sender.send(frame);
  }

  private sendError(error: RelaySendError): void {
    if (error.status === 401) {
      error.message += ": the token may be wrong or expired, or the relay may be too old. Legacy relays need allowQueryFallback: true; it cannot override a Bearer challenge or prior header acceptance";
    }
    // Only from `open`: an `error` the receive leg caused is not ours to clear later.
    if (this.state === "open") {
      this.setState("error");
      this.sendFailed = true;
    }
    this.opts.onError?.(error);
  }

  private async handleInbound(raw: string): Promise<void> {
    if (!this.server || this.disposed) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    for (const listener of this.frameListeners) {
      try {
        listener(message);
      } catch (error) {
        // A log that breaks must not cost the agent its tool call.
        console.error("[relay] an onFrame listener threw", error);
      }
      if (this.disposed) return; // the listener closed us
    }
    if ("method" in message && message.method === "notifications/peer_joined") {
      const subscriberId = String((message.params as { subscriberId?: unknown } | undefined)?.subscriberId ?? "peer");
      this.peers.add(subscriberId);
      this.notifyPeers();
      if (this.disposed) return;
      emitActivity({
        agentId: this.opts.agent?.id ?? "agent",
        agentName: this.opts.agent?.name ?? "Agent",
        agentColor: this.opts.agent?.color ?? "#a855f7",
        action: "agent_connected",
        timestamp: Date.now(),
        target: { kind: "navigation", label: "Agent connected" },
        meta: { subscriberId },
      });
      return;
    }
    if ("method" in message && message.method === "notifications/peer_left") {
      const subscriberId = String((message.params as { subscriberId?: unknown } | undefined)?.subscriberId ?? "peer");
      this.peers.delete(subscriberId);
      this.notifyPeers();
      if (this.peers.size === 0 && !this.disposed) {
        emitActivity({
          agentId: this.opts.agent?.id ?? "agent",
          agentName: this.opts.agent?.name ?? "Agent",
          agentColor: this.opts.agent?.color ?? "#a855f7",
          action: "agent_disconnected",
          timestamp: Date.now(),
          target: { kind: "navigation", label: "Agent disconnected" },
          meta: { subscriberId },
        });
      }
      return;
    }
    await this.server.receive(this, message);
  }

  private setState(state: RelayState): void {
    if (this.state === "closed") return;
    this.state = state;
    this.sendFailed = false;
    for (const l of this.listeners) {
      // A listener changed it again, and everyone has been told the newer state.
      if (this.state !== state) return;
      l(state);
    }
  }
}

export type RelayState = "idle" | "connecting" | "open" | "closed" | "error";

export function attachSseRelay(server: MicroMcpServer, options: SseRelayOptions): SseRelayTransport {
  const transport = new SseRelayTransport(options);
  transport.bindServer(server);
  server.attach(transport);
  transport.start();

  // Forward in-process agent activity events out over the relay so external
  // subscribers can render presence indicators in real time.
  const off = onActivity((event) => {
    if (options.activityFilter) {
      let keep: boolean;
      try {
        keep = options.activityFilter(event);
      } catch {
        // Host code threw. Drop this event, keep the subscription — the
        // alternative is a session that goes permanently silent because one
        // event was shaped unexpectedly.
        return;
      }
      if (!keep) return;
    }
    transport.send({
      jsonrpc: "2.0",
      method: "notifications/agent_activity",
      params: event as any,
    });
  });
  transport.onStateChange((state) => {
    if (state === "closed") off();
  });

  return transport;
}
