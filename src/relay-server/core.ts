import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { FrameLedger, type FrameList, type QueuedFrame } from "./frame-ledger";
import { RequestRouting, ownerKey, type RoutingOptions } from "./request-routing";

/**
 * RelayBroker — pure logic for the SSE+POST tunnel described in
 * docs/relay-protocol.md, hostable in any Node-compatible runtime
 * (Node, Bun, Deno-with-Node-compat, Cloudflare Workers via the Web
 * standards subset). No HTTP framework opinions; this class just
 * stores sessions, validates tokens, enqueues frames, and produces
 * SSE event payloads ready to flush.
 *
 *   const broker = new RelayBroker();
 *   const reg     = broker.register("session-id", "token");      // ok / error
 *   broker.inbox("session-id", "token", '{"jsonrpc":"2.0",…}');  // enqueue inbound
 *   const sub = broker.subscribe("session-id", "token", "inbound");
 *   for await (const payload of sub.frames()) yield encodeSse(payload);
 *
 * Session metadata uses an in-memory Map by default. Queues and request routing
 * are process-local even with a custom Store: every request for a session must
 * reach the same broker process. A shared Store alone is not a shared broker.
 */

export type Direction = "inbound" | "outbound";

export type Session = {
  id: string;
  /** SHA-256 hex of the original token. Compared with timing-safe equals. */
  tokenHash: string;
  /** Last touched (ms since epoch). Used for TTL cleanup. */
  lastSeen: number;
};

export type Subscriber = {
  id: string;
  direction: Direction;
  queue: string[];
  resolveNext: ((frame: string | null) => void) | null;
  /** Routing label, not authenticated identity. */
  client?: string;
};

type LiveSubscriber = Omit<Subscriber, "queue"> & { queue: FrameList; ended: boolean };

export type RelayBrokerOptions = RoutingOptions & {
  /** Refuse unlabelled remote sends and subscriptions. Default false. */
  requireClientLabel?: boolean;
  /** UTF-8 frame bytes plus queue overhead per session. Default 1 MiB. */
  maxQueuedBytesPerSession?: number;
  /** The same for all sessions. Default 32 MiB; a full relay refuses new frames. */
  maxQueuedBytes?: number;
  /** Sessions auto-expire after this many ms of inactivity. Default 4h. */
  ttlMs?: number;
  /** Cleanup tick interval in ms. Default 60 000. */
  reapIntervalMs?: number;
  /** Bring-your-own storage layer (redis, etc.). Defaults to in-memory. */
  store?: Store;
};

export interface Store {
  putSession(s: Session): void;
  getSession(id: string): Session | undefined;
  deleteSession(id: string): void;
  /** Used by the reap tick — return ids whose lastSeen < cutoff. */
  expiredSessionIds(cutoff: number): string[];
}

class MemoryStore implements Store {
  private sessions = new Map<string, Session>();
  putSession(s: Session) { this.sessions.set(s.id, s); }
  getSession(id: string) { return this.sessions.get(id); }
  deleteSession(id: string) { this.sessions.delete(id); }
  expiredSessionIds(cutoff: number) {
    const out: string[] = [];
    for (const [id, s] of this.sessions) if (s.lastSeen < cutoff) out.push(id);
    return out;
  }
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;

export class RelayBroker {
  private readonly ttlMs: number;
  private readonly store: Store;
  /** Per-session, per-direction subscriber list. */
  private subs: Map<string, Map<Direction, Map<string, LiveSubscriber>>> = new Map();
  private readonly ledger: FrameLedger;
  private readonly routing: RequestRouting;
  private readonly requireClientLabel: boolean;
  /** Only addressed replies wait for a labelled client's reconnect. Legacy drops stay unchanged. */
  private readonly held = new Map<string, Map<string, FrameList>>();
  private reaper?: ReturnType<typeof setInterval>;

  constructor(opts: RelayBrokerOptions = {}) {
    this.ledger = new FrameLedger(budget(opts.maxQueuedBytesPerSession, 1024 * 1024), budget(opts.maxQueuedBytes, 32 * 1024 * 1024));
    this.routing = new RequestRouting(opts);
    this.requireClientLabel = opts.requireClientLabel ?? false;
    this.ttlMs = opts.ttlMs ?? 4 * 60 * 60 * 1000; // 4h
    this.store = opts.store ?? new MemoryStore();
    const tick = opts.reapIntervalMs ?? 60_000;
    if (tick > 0) {
      this.reaper = setInterval(() => this.reap(), tick);
      // Don't keep the process alive just for the reaper.
      if (typeof (this.reaper as { unref?: () => void }).unref === "function") {
        (this.reaper as { unref: () => void }).unref();
      }
    }
  }

  dispose() {
    if (this.reaper) clearInterval(this.reaper);
    for (const id of [...this.subs.keys()]) this.endSubscribers(id);
    this.subs.clear();
    this.ledger.dropAll();
    this.held.clear();
    this.routing.clear();
  }

  /** Bytes waiting in subscriber queues, including their accounting overhead. */
  get queuedBytes(): number { return this.ledger.bytes; }

  /** Register a session id + token. Idempotent — same id+token re-registers,
   *  different token fails. */
  register(id: string, token: string): { ok: true } | { ok: false; reason: string } {
    if (!SESSION_ID_PATTERN.test(id)) return { ok: false, reason: "invalid_session_id" };
    if (typeof token !== "string" || token.length < 16 || token.length > 128) {
      return { ok: false, reason: "invalid_token" };
    }
    const existing = this.store.getSession(id);
    const hash = sha256Hex(token);
    if (existing) {
      if (!timingSafeEqualHex(existing.tokenHash, hash)) return { ok: false, reason: "session_taken" };
      existing.lastSeen = Date.now();
      this.store.putSession(existing);
      return { ok: true };
    }
    this.store.putSession({ id, tokenHash: hash, lastSeen: Date.now() });
    return { ok: true };
  }

  unregister(id: string, token: string): boolean {
    if (!this.validate(id, token)) return false;
    this.endSubscribers(id);
    this.store.deleteSession(id);
    this.subs.delete(id);
    this.ledger.drop(id);
    this.held.delete(id);
    this.routing.clear(id);
    return true;
  }

  /** Validate an authenticated touch and slide the TTL forward. */
  validate(id: string, token: string): boolean {
    if (!id || !token) return false;
    const s = this.store.getSession(id);
    if (!s) return false;
    if (!timingSafeEqualHex(s.tokenHash, sha256Hex(token))) return false;
    s.lastSeen = Date.now();
    this.store.putSession(s);
    return true;
  }

  /** Push a frame onto the inbound queue (external agent → browser). */
  inbox(id: string, token: string, payload: string, opts: { client?: string } = {}): boolean {
    return this.accept(id, token, "inbound", payload, opts).ok;
  }

  /** Push a frame onto the outbound queue (browser server → external agents). */
  outbox(id: string, token: string, payload: string): boolean {
    return this.accept(id, token, "outbound", payload).ok;
  }

  /** Structured refusal for HTTP adapters; the boolean inbox/outbox API stays available. */
  accept(id: string, token: string, direction: Direction, payload: string, opts: { client?: string } = {}): AcceptResult {
    if (!this.validate(id, token)) return { ok: false, reason: "invalid_token" };
    if (!this.isFrame(payload)) return { ok: false, reason: "invalid_frame" };
    const client = label(opts.client);
    if (direction === "inbound") {
      if (this.requireClientLabel && client === undefined) return { ok: false, reason: "client_label_required" };
      const scoped = this.requireClientLabel || [...(this.subs.get(id)?.get("outbound")?.values() ?? [])].some((sub) => sub.client !== undefined);
      const ownerConnected = client !== undefined && [...(this.subs.get(id)?.get("outbound")?.values() ?? [])].some((sub) => sub.client === client);
      const plan = this.routing.inbound(id, payload, client, scoped, this.requireClientLabel, ownerConnected);
      if (!plan.ok) return plan;
      if (plan.value !== null && !this.fanOut(id, "inbound", plan.value)) { plan.rollback(); return { ok: false, reason: "relay_busy" }; }
      plan.commit(); return { ok: true };
    }
    const clients = new Set([...(this.subs.get(id)?.get("outbound")?.values() ?? [])].map((sub) => ownerKey(sub.client)));
    const plan = this.routing.outbound(id, payload, clients, this.requireClientLabel);
    if (!plan.ok) return plan;
    if (!this.deliverFrames(id, "outbound", plan.value.map((delivery) => this.ledger.frame(delivery.payload, delivery.to)))) { plan.rollback(); return { ok: false, reason: "relay_busy" }; }
    plan.commit(); return { ok: true };
  }

  /**
   * Subscribe to a session's queue for one direction. Returns an iterable
   * the caller (an HTTP handler) pumps as SSE.
   */
  subscribe(id: string, token: string, direction: Direction, opts: { client?: string } = {}): SubscribeResult {
    if (!this.validate(id, token)) return { ok: false, reason: "invalid_token" };
    const client = label(opts.client);
    if (direction === "outbound" && this.requireClientLabel && client === undefined) return { ok: false, reason: "client_label_required" };
    const subscriberId = randomBytes(8).toString("hex");
    const subscriber: LiveSubscriber = { id: subscriberId, direction, queue: this.ledger.list(id), resolveNext: null, ended: false, client };
    this.getDirSubs(id, direction).set(subscriberId, subscriber);
    if (direction === "outbound" && client !== undefined) {
      const lists = this.held.get(id); const key = ownerKey(client); const held = lists?.get(key);
      if (held) {
        for (const frame of held.takeAll()) subscriber.queue.push(frame);
        held.close(); lists!.delete(key); if (lists!.size === 0) this.held.delete(id);
      }
    }

    // Notify the inbound side (= browser) that an outbound subscriber
    // (= external agent) just connected.
    if (direction === "outbound") {
      this.fanOut(
        id,
        "inbound",
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/peer_joined",
          params: { subscriberId, ts: Date.now() },
        }),
      );
    }

    const unsubscribe = () => {
      if (subscriber.ended) return;
      const dir = this.subs.get(id)?.get(direction);
      dir?.delete(subscriberId);
      if (direction === "outbound" && client !== undefined) {
        for (const frame of subscriber.queue.takeAll()) {
          if (frame.to !== ownerKey(client) || frame.copies > 0 || frame.taken > 0) continue;
          const next = this.readersOf(id, direction, frame)[0];
          if (next) this.deliver(next, frame); else this.hold(id, frame);
        }
      }
      this.endSubscriber(subscriber);
      if (direction === "outbound") {
        this.fanOut(
          id,
          "inbound",
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/peer_left",
            params: { subscriberId, ts: Date.now() },
          }),
        );
      }
    };

    /** Async generator the HTTP handler drains. Yields raw frame payloads;
     *  the handler is responsible for SSE framing (`event: mcp\ndata: …`). */
    const frames = async function* (this: LiveSubscriber): AsyncGenerator<string, void, void> {
      while (true) {
        if (this.queue.length > 0) {
          const next = this.queue.take();
          if (next !== undefined) yield next.payload;
          continue;
        }
        if (this.ended) return;
        const next = await new Promise<string | null>((resolve) => {
          this.resolveNext = resolve;
        });
        this.resolveNext = null;
        if (next === null) return;
        yield next;
      }
    }.bind(subscriber);

    return {
      ok: true,
      subscriberId,
      frames: frames(),
      unsubscribe: () => {
        // Wake the generator and let it return cleanly.
        unsubscribe();
      },
    };
  }

  // ────────────────────────────────────────────────────────────── internals

  private getDirSubs(sessionId: string, direction: Direction): Map<string, LiveSubscriber> {
    let bySession = this.subs.get(sessionId);
    if (!bySession) {
      bySession = new Map();
      this.subs.set(sessionId, bySession);
    }
    let byDir = bySession.get(direction);
    if (!byDir) {
      byDir = new Map();
      bySession.set(direction, byDir);
    }
    return byDir;
  }

  private fanOut(sessionId: string, direction: Direction, payload: string): boolean {
    return this.deliverFrames(sessionId, direction, [this.ledger.frame(payload, null)]);
  }

  private readersOf(sessionId: string, direction: Direction, frame: QueuedFrame): LiveSubscriber[] {
    return [...(this.subs.get(sessionId)?.get(direction)?.values() ?? [])].filter((sub) => frame.to === null || ownerKey(sub.client) === frame.to);
  }

  private deliverFrames(sessionId: string, direction: Direction, frames: QueuedFrame[]): boolean {
    let extra = 0; const woken = new Set<LiveSubscriber>();
    for (const frame of frames) {
      const readers = this.readersOf(sessionId, direction, frame);
      const copies = readers.length === 0 && direction === "outbound" && frame.to !== null && frame.to !== ownerKey(undefined) ? 1 : readers.filter((sub) => sub.resolveNext === null || woken.has(sub)).length;
      if (copies > 0) {
        if (!this.ledger.hasRoom(frame, copies, extra)) return false;
        extra += frame.bytes + 256 * copies;
      }
      for (const sub of readers) woken.add(sub);
    }
    for (const frame of frames) {
      const readers = this.readersOf(sessionId, direction, frame);
      for (const sub of readers) this.deliver(sub, frame);
      if (readers.length === 0 && direction === "outbound") this.hold(sessionId, frame);
    }
    this.ledger.trim(sessionId);
    return true;
  }

  private deliver(subscriber: LiveSubscriber, frame: QueuedFrame): void {
    const waiting = subscriber.resolveNext;
    if (waiting) { subscriber.resolveNext = null; frame.taken++; waiting(frame.payload); }
    else subscriber.queue.push(frame);
  }

  private hold(sessionId: string, frame: QueuedFrame): void {
    if (frame.to === null || frame.to === ownerKey(undefined)) return;
    let lists = this.held.get(sessionId); if (!lists) { lists = new Map(); this.held.set(sessionId, lists); }
    const target = frame.to;
    let list = lists.get(target);
    if (!list) {
      const owners = lists;
      list = this.ledger.list(sessionId, (empty) => {
        if (owners.get(target) === empty) owners.delete(target);
        if (owners.size === 0 && this.held.get(sessionId) === owners) this.held.delete(sessionId);
        empty.close();
      });
      lists.set(target, list);
    }
    list.push(frame);
  }

  private endSubscriber(sub: LiveSubscriber): void {
    sub.ended = true; sub.queue.close();
    const waiting = sub.resolveNext; sub.resolveNext = null; waiting?.(null);
  }

  private endSubscribers(sessionId: string): void {
    for (const dir of this.subs.get(sessionId)?.values() ?? []) for (const sub of dir.values()) this.endSubscriber(sub);
  }

  /**
   * Validate that a peer-supplied payload is a well-formed JSON-RPC 2.0 frame
   * (or batch) before it is fanned out. Previously this was a substring match on
   * `"jsonrpc"`, which let any token holder inject spoofed frames — a forged
   * `notifications/peer_joined` / `peer_left` (broker-reserved presence control),
   * a fake `notifications/agent_activity {source:"user"}` ("human took control"),
   * or a forged response with a matching id. We now parse + shape-check, and
   * reject the broker-reserved control methods (the broker emits those itself,
   * never a peer).
   */
  private isFrame(payload: string): boolean {
    if (payload.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return false;
    }
    const frames = Array.isArray(parsed) ? parsed : [parsed];
    return frames.length > 0 && frames.every((f) => this.isValidFrame(f));
  }

  private isValidFrame(f: unknown): boolean {
    if (!f || typeof f !== "object" || Array.isArray(f)) return false;
    const o = f as Record<string, unknown>;
    if (o.jsonrpc !== "2.0") return false;
    const method = typeof o.method === "string" ? o.method : undefined;
    // Broker-reserved control frames may never arrive from a peer.
    if (method === "notifications/peer_joined" || method === "notifications/peer_left") return false;
    if (method !== undefined) return true; // request or notification
    // Response: needs an id and exactly one of result / error.
    const hasResult = "result" in o;
    const hasError = "error" in o;
    return "id" in o && hasResult !== hasError;
  }

  private reap() {
    const cutoff = Date.now() - this.ttlMs;
    for (const id of this.store.expiredSessionIds(cutoff)) {
      this.endSubscribers(id);
      this.subs.delete(id);
      this.store.deleteSession(id);
      this.ledger.drop(id);
      this.held.delete(id);
      this.routing.clear(id);
    }
  }
}

export type AcceptResult = { ok: true } | { ok: false; reason: "invalid_token" | "invalid_frame" | "relay_busy" | "client_label_required" | "pending_request_limit" | "ambiguous_client" };

export type SubscribeResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      subscriberId: string;
      frames: AsyncGenerator<string, void, void>;
      unsubscribe: () => void;
    };

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function label(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value.length <= 64 ? value : `sha256:${sha256Hex(value)}`;
}

function budget(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid relay queue limit");
  return value;
}
