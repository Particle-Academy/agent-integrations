import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { FrameLedger, type FrameList, type QueuedFrame } from "./frame-ledger";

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
 * Storage is an in-memory Map by default — fine for a single relay
 * process. To run multiple instances behind a load balancer, swap
 * `MemoryStore` for a Redis-backed equivalent (same Store interface).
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
  /**
   * The caller-supplied client label, when one was given.
   *
   * Used to route a RESPONSE back to whoever asked. Without it the broker
   * cannot tell two holders of one bearer token apart, and every reply goes to
   * every subscriber -- so a second token holder passively receives the results
   * of everyone else's tool calls without making one.
   */
  client?: string;
  /**
   * Present only for a LONG-POLL subscriber, which outlives any one request:
   * it is read by a series of `GET /poll` calls rather than one open stream,
   * so it needs its own liveness record.
   */
  poll?: {
    /** Last time a poll started or finished (ms since epoch). */
    lastSeen: number;
    /** Polls currently parked on this subscriber. Never pruned while > 0. */
    parked: number;
    /** Wake every parked poll — a frame landed, or the session ended. */
    wakers: Set<() => void>;
  };
  /** Set once the subscriber has been ended (unsubscribed, pruned, or its session is gone). */
  ended?: boolean;
};

/** A subscriber as the broker keeps it: {@link Subscriber}, with a queue that is accounted for. */
type LiveSubscriber = Omit<Subscriber, "queue" | "resolveNext"> & {
  queue: FrameList;
  /** Wakes a stream parked on an empty queue. */
  wake: (() => void) | null;
  /** The newest frame there was when it joined. It was never sent that one, nor any before it. */
  joinedAt: number;
};

const DEFAULT_MAX_HELD_FRAMES = 64;

/** Four frames of the largest size the HTTP adapter takes. */
const DEFAULT_MAX_QUEUED_BYTES_PER_SESSION = 1024 * 1024;
const DEFAULT_MAX_QUEUED_BYTES = 32 * 1024 * 1024;

/** A limit from an option: whole, never negative, the default when it is not a number. */
const limit = (value: number | undefined, fallback: number): number =>
  value === undefined || Number.isNaN(value) ? fallback : Math.max(0, Math.floor(value));

export type RelayBrokerOptions = {
  /** Sessions auto-expire after this many ms of inactivity. Default 4h. */
  ttlMs?: number;
  /** Cleanup tick interval in ms. Default 60 000. */
  reapIntervalMs?: number;
  /**
   * A long-poll subscriber that has not polled for this long is dropped (and,
   * for an outbound one, the page is told the peer left). Checked on the reap
   * tick. Default 60 000 — the PHP relay's window, and comfortably longer than
   * the 25 s maximum park, so a healthy poller is never pruned between polls.
   */
  pollIdleMs?: number;
  /**
   * How many frames to hold per session and direction while nobody is there to
   * read them, for the first subscriber that arrives. Beyond it the oldest is
   * dropped. Default 64, the PHP relay's number; `0` holds none.
   */
  maxHeldFrames?: number;
  /**
   * How many bytes of frames may wait in one session, both directions together:
   * held ones and the unread queues of its subscribers. Beyond it the session's
   * oldest frames are dropped. Default 1 MiB. Counted as UTF-8 plus 256 bytes per
   * queue a frame is in; a frame in several queues has its text counted once.
   */
  maxQueuedBytesPerSession?: number;
  /**
   * The same for the whole relay. Default 32 MiB. When it is reached a frame that
   * would have to wait is refused (`relay_busy`), and nobody's frames are dropped to
   * make room. One whose readers are all waiting for it goes through regardless.
   */
  maxQueuedBytes?: number;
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

/** The subscriber ids this broker hands out — and the only shape a poll may echo back. */
const SUBSCRIBER_ID_PATTERN = /^[a-f0-9]{16}$/;

export class RelayBroker {
  private readonly ttlMs: number;
  private readonly pollIdleMs: number;
  private readonly maxHeldFrames: number;
  private readonly store: Store;
  /** Per-session, per-direction subscriber list. */
  private subs: Map<string, Map<Direction, Map<string, LiveSubscriber>>> = new Map();

  /** Per-session, per-direction frames nobody was there to read. Oldest first. */
  private held: Map<string, Map<Direction, FrameList>> = new Map();

  /** Counts every waiting frame, held or queued. */
  private readonly ledger: FrameLedger;

  /** Per-session map of JSON-RPC request id -> the client that asked. */
  private callers: Map<string, Map<string, string>> = new Map();
  private reaper?: ReturnType<typeof setInterval>;

  constructor(opts: RelayBrokerOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 4 * 60 * 60 * 1000; // 4h
    this.pollIdleMs = opts.pollIdleMs ?? 60_000;
    this.maxHeldFrames = limit(opts.maxHeldFrames, DEFAULT_MAX_HELD_FRAMES);
    this.ledger = new FrameLedger(
      limit(opts.maxQueuedBytesPerSession, DEFAULT_MAX_QUEUED_BYTES_PER_SESSION),
      limit(opts.maxQueuedBytes, DEFAULT_MAX_QUEUED_BYTES),
    );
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

  /** Bytes of frames waiting right now, as `maxQueuedBytes` counts them. */
  get queuedBytes(): number {
    return this.ledger.bytes;
  }

  dispose() {
    if (this.reaper) clearInterval(this.reaper);
    for (const id of [...this.subs.keys()]) this.endSubscribers(id);
    this.subs.clear();
    this.held.clear();
    this.ledger.dropAll();
    this.callers.clear();
  }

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
    this.dropSession(id);
    return true;
  }

  /**
   * Validate an authenticated touch, saying WHY when it fails.
   *
   * `session_gone` and `invalid_token` are different facts and a client acts on
   * them differently. A gone session means the page has closed or the TTL has
   * elapsed — the NORMAL end of a relay lifecycle, since the browser is the
   * server and no state persists across restarts. A bad token means the caller
   * is wrong.
   *
   * They were collapsed into one boolean and reported as `invalid_token`, so an
   * agent holding a perfectly good token against a closed page was told its
   * credentials were wrong. Not a missing signal — an actively misleading one,
   * which sends the reader to debug an auth path that was never the problem.
   *
   * Missing credentials stay `invalid_token`: a request that never named a
   * session has not discovered a dead one.
   *
   * The reason is deliberately NOT widened to cover a wrong token on a live
   * session — answering `session_gone` there would tell an unauthenticated
   * caller which sessions exist.
   *
   * Requested by the Prism harness while designing a non-Node relay client.
   */
  check(id: string, token: string): { ok: true } | { ok: false; reason: "invalid_token" | "session_gone" } {
    if (!id || !token) return { ok: false, reason: "invalid_token" };

    const s = this.store.getSession(id);
    if (!s) return { ok: false, reason: "session_gone" };

    if (!timingSafeEqualHex(s.tokenHash, sha256Hex(token))) {
      return { ok: false, reason: "invalid_token" };
    }

    s.lastSeen = Date.now();
    this.store.putSession(s);
    return { ok: true };
  }

  /**
   * Validate an authenticated touch and slide the TTL forward.
   *
   * Kept as-is for existing callers; `check()` is the one that says why.
   */
  validate(id: string, token: string): boolean {
    return this.check(id, token).ok;
  }

  /** Drop a session — the page closed, or a test needs it gone. */
  dropSession(id: string): void {
    this.store.deleteSession(id);
    this.endSubscribers(id);
    this.subs.delete(id);
    this.held.delete(id);
    this.ledger.drop(id);
    this.callers.delete(id);
  }

  /** Push a frame onto the inbound queue (external agent → browser). `false`: not accepted. */
  inbox(id: string, token: string, payload: string, opts: { client?: string } = {}): boolean {
    return this.accept(id, token, "inbound", payload, opts).ok;
  }

  /** Push a frame onto the outbound queue (browser server → external agents). `false`: not accepted. */
  outbox(id: string, token: string, payload: string): boolean {
    return this.accept(id, token, "outbound", payload).ok;
  }

  /**
   * `inbox` or `outbox`, saying WHY a frame was not accepted.
   *
   * `relay_busy` is the one a sender may repeat: the relay had no room for the frame
   * and kept nothing of it. Over HTTP it is a `503` with `Retry-After`.
   */
  accept(id: string, token: string, direction: Direction, payload: string, opts: { client?: string } = {}): AcceptResult {
    const auth = this.check(id, token);
    if (!auth.ok) return auth;
    if (!this.isFrame(payload)) return { ok: false, reason: "invalid_frame" };

    if (direction === "inbound") {
      if (!this.fanOut(id, "inbound", payload)) return { ok: false, reason: "relay_busy" };
      // Remember WHO asked, so the reply can go back to them alone.
      if (opts.client !== undefined) this.rememberCaller(id, payload, short(opts.client));
      return { ok: true };
    }

    // A RESPONSE goes to the caller. A NOTIFICATION goes to everyone.
    //
    // `relay-protocol.md` has always said "tool-call replies go back on the
    // transport that originated the call"; the relay broadcast them instead.
    // Combined with a bearer token that carries no per-agent identity, that
    // meant a second token holder passively received the results of everyone
    // else's calls -- turning a share link from "you may act here" into "you
    // may watch everyone acting here", which nobody chose.
    //
    // Notifications stay broadcast: presence, activity and server-pushed state
    // answer nobody and are meant for every attached client. Narrowing those
    // would break the collaboration this exists to serve.
    const target = this.callerFor(id, payload);

    const accepted = target === null ? this.fanOut(id, "outbound", payload) : this.fanOutTo(id, "outbound", payload, target);
    if (!accepted) return { ok: false, reason: "relay_busy" };

    // CONSUMED, now that the reply is on its way. Correlation is not a standing
    // subscription: leaving it would let a replayed frame with the same id be
    // delivered again, and would make the map a slow leak on a long session. A
    // refused reply keeps it, or sending that reply again would reach nobody.
    if (target) this.callers.get(id)?.delete(this.replyKey(payload));
    return { ok: true };
  }

  /**
   * Subscribe to a session's queue for one direction. Returns an iterable
   * the caller (an HTTP handler) pumps as SSE.
   */
  subscribe(id: string, token: string, direction: Direction, opts: { client?: string } = {}): SubscribeResult {
    // check(), not validate(): a stream re-attaching to an ended session must be
    // told the session is GONE, not that its token is wrong.
    const auth = this.check(id, token);
    if (!auth.ok) return auth;

    const subscriberId = randomBytes(8).toString("hex");
    const subscriber: LiveSubscriber = {
      id: subscriberId,
      direction,
      queue: this.ledger.list(id),
      wake: null,
      joinedAt: this.ledger.seq,
      client: short(opts.client),
    };
    this.addSubscriber(id, subscriber);
    const session = this.subs.get(id);
    if (direction === "outbound") this.announcePeer(id, "notifications/peer_joined", subscriberId);

    /** Async generator the HTTP handler drains. Yields raw frame payloads;
     *  the handler is responsible for SSE framing (`event: mcp
data: …`). */
    let last: QueuedFrame | undefined;
    const frames = async function* (this: LiveSubscriber): AsyncGenerator<string, void, void> {
      while (true) {
        // Off the queue BEFORE it is handed over: from here on it may reach the
        // client, so it must never be delivered again.
        last = this.queue.take();
        if (last !== undefined) {
          yield last.payload;
          continue;
        }
        // Checked before parking, not only on wake: a subscriber ended while
        // the generator was busy yielding has nobody left to wake it.
        if (this.ended) return;
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
    }.bind(subscriber);

    return {
      ok: true,
      subscriberId,
      frames: frames(),
      unsubscribe: () => {
        // Off the list first: the frames nobody read are handed back, and the
        // generator then wakes to an empty queue and returns.
        this.removeSubscriber(id, subscriber);
        this.endSubscriber(subscriber);
      },
      requeue: () => {
        const unwritten = last;
        last = undefined;
        if (unwritten && this.subs.get(id) === session) this.putBack(id, subscriber, [unwritten]);
      },
    };
  }

  /**
   * Attach a LONG-POLL subscriber, or re-attach the one a previous poll created.
   *
   * The CDN-safe receive leg: a series of short requests instead of one open
   * stream, because Cloudflare's HTTP/3 edge resets long-lived SSE. Same
   * contract as the PHP relay in px-ui-sandbox and the one
   * `@particle-academy/fancy-cf-relay` and `mcp-relay-client` speak:
   *
   * - The first poll gets a fresh 16-hex subscriber id; the client echoes it back
   *   as `subscriber` on every later poll and reads the same queue.
   * - An id in that shape that this session does not know (pruned, say) is
   *   adopted as a NEW subscriber under that id, as the PHP relay does, so a
   *   client that went quiet and came back keeps its identity.
   * - An id belonging to a STREAMING subscriber is never adopted: one queue read
   *   by two consumers splits its frames between them.
   *
   * Frames queue on the subscriber between polls, so nothing is lost in the gap
   * between one request ending and the next arriving. A poller that stops is
   * pruned after `pollIdleMs`.
   */
  poll(
    id: string,
    token: string,
    direction: Direction,
    opts: { subscriber?: string; client?: string } = {},
  ): PollResult {
    const auth = this.check(id, token);
    if (!auth.ok) return auth;

    const dir = this.getDirSubs(id, direction);
    const requested = opts.subscriber && SUBSCRIBER_ID_PATTERN.test(opts.subscriber) ? opts.subscriber : undefined;
    const existing = requested ? dir.get(requested) : undefined;

    let subscriber: LiveSubscriber;
    let created: boolean;
    if (existing?.poll) {
      subscriber = existing;
      created = false;
    } else {
      const subscriberId = requested && !existing ? requested : randomBytes(8).toString("hex");
      subscriber = {
        id: subscriberId,
        direction,
        queue: this.ledger.list(id),
        wake: null,
        joinedAt: this.ledger.seq,
        client: short(opts.client),
        poll: { lastSeen: Date.now(), parked: 0, wakers: new Set() },
      };
      this.addSubscriber(id, subscriber);
      created = true;
      if (direction === "outbound") this.announcePeer(id, "notifications/peer_joined", subscriberId);
    }

    const session = this.subs.get(id);
    const state = subscriber.poll!;
    let taken: QueuedFrame[] = [];
    state.lastSeen = Date.now();

    return {
      ok: true,
      subscriberId: subscriber.id,
      created,
      wait: async (ms: number, signal?: AbortSignal): Promise<string[]> => {
        state.parked++;
        state.lastSeen = Date.now();
        try {
          if (subscriber.queue.length === 0 && ms > 0 && !subscriber.ended && !signal?.aborted) {
            await new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", done);
                state.wakers.delete(done);
                resolve();
              };
              const timer = setTimeout(done, ms);
              state.wakers.add(done);
              signal?.addEventListener("abort", done, { once: true });
            });
          }
          // An aborted poll takes NOTHING: its response will never be read, and
          // a frame handed to it would be a frame nobody receives.
          if (signal?.aborted) return [];
          taken = subscriber.queue.takeAll();
          for (const frame of taken) frame.taken++;
          return taken.map((frame) => frame.payload);
        } finally {
          state.parked--;
          state.lastSeen = Date.now();
        }
      },
      requeue: (frames: string[]) => {
        // By number, never by text: two frames may read the same.
        const unwritten = frames.length > 0 ? taken.slice(-frames.length) : [];
        taken = [];
        if (unwritten.length > 0 && this.subs.get(id) === session) this.putBack(id, subscriber, unwritten);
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

  /** Put a new subscriber on the list, with the frames held for it. */
  private addSubscriber(sessionId: string, sub: LiveSubscriber): void {
    this.getDirSubs(sessionId, sub.direction).set(sub.id, sub);

    const held = this.held.get(sessionId)?.get(sub.direction);
    if (!held) return;

    // The rules of a live delivery. A reply whose asker is known waits for that
    // client. One whose asker is not known goes out only while nobody on the
    // session identifies itself; otherwise it belongs to nobody, and is dropped.
    const scoped = this.anyIdentifiedSubscriber(sessionId);
    for (const frame of held.takeAll()) {
      if (frame.to !== null) {
        (frame.to === sub.client ? sub.queue : held).push(frame);
      } else if (!scoped || !this.isReply(frame.payload)) {
        sub.queue.push(frame);
      }
    }
  }

  /** Hold frames for the first subscriber to arrive, dropping the oldest beyond the limit. */
  private hold(sessionId: string, direction: Direction, frames: QueuedFrame[]): void {
    if (this.maxHeldFrames === 0 || frames.length === 0) return;
    let byDir = this.held.get(sessionId);
    if (!byDir) {
      byDir = new Map();
      this.held.set(sessionId, byDir);
    }
    let list = byDir.get(direction);
    if (!list) {
      list = this.ledger.list(sessionId);
      byDir.set(direction, list);
    }
    list.insert(frames);
    while (list.length > this.maxHeldFrames) list.shift();
  }

  /**
   * Record which client asked, keyed by JSON-RPC id.
   *
   * Only for REQUESTS — a frame with both an `id` and a `method`. A
   * notification answers nobody and a response is not a question.
   */
  private rememberCaller(sessionId: string, payload: string, client: string): void {
    const frame = this.parseFrame(payload);
    if (!frame || frame.id === undefined || frame.id === null || typeof frame.method !== "string") {
      return;
    }

    let byId = this.callers.get(sessionId);
    if (!byId) {
      byId = new Map();
      this.callers.set(sessionId, byId);
    }

    // BOUNDED. A session that asks for hours must not grow this without limit,
    // and an unanswered request would otherwise sit here forever. Oldest out
    // first; losing the oldest correlation degrades to "delivered to nobody",
    // which fails closed rather than open.
    if (byId.size >= 1000) {
      const oldest = byId.keys().next();
      if (!oldest.done) byId.delete(oldest.value);
    }

    byId.set(short(String(frame.id)), client);
  }

  /**
   * The client a RESPONSE belongs to, or `null` when the frame is a broadcast.
   *
   * Returns the empty string for a response whose id nobody is recorded as
   * having asked — routed to NOBODY rather than to everyone. Broadcasting an
   * uncorrelated reply "just in case" is precisely the leak being closed.
   */
  private callerFor(sessionId: string, payload: string): string | null {
    // Not a response: no id, or it carries a method (a request/notification).
    if (!this.isReply(payload)) return null;

    const byId = this.callers.get(sessionId);
    const key = this.replyKey(payload);

    // LEGACY MODE is decided by whether any subscriber IDENTIFIED ITSELF, not
    // by whether a correlation happens to have been recorded yet.
    //
    // Keying on the correlation map was wrong in a way a test caught: a
    // labelled client that has subscribed but not yet asked leaves the map
    // empty, and an unsolicited response would then broadcast to everyone --
    // the leak reopening in the window before the first call.
    //
    // If nobody labelled themselves, every client is legacy and broadcast is
    // the only thing that can work; narrowing would break them in silence.
    //
    // With nobody on the outbound side at all, the reply is about to be HELD. If
    // the asker is on record it is held for them: they may be between two streams,
    // and the first to arrive may be somebody else.
    if (!this.anyIdentifiedSubscriber(sessionId)) {
      const nobodyThere = !this.subs.get(sessionId)?.get("outbound")?.size;
      if (!nobodyThere || !byId?.has(key)) return null;
    }

    return byId?.get(key) ?? "";
  }

  private replyKey(payload: string): string {
    return short(String(this.parseFrame(payload)?.id));
  }

  /**
   * Has any subscriber on this session told the broker who it is?
   *
   * The discriminator between a scoped session and a legacy one. Checked across
   * BOTH directions: the page subscribes inbound and rarely labels itself, so
   * asking only about the outbound side would misread a scoped session whose
   * agents have not yet attached.
   */
  private anyIdentifiedSubscriber(sessionId: string): boolean {
    const dirs = this.subs.get(sessionId);
    if (!dirs) return false;

    for (const dir of dirs.values()) {
      for (const sub of dir.values()) {
        if (sub.client !== undefined) return true;
      }
    }

    return false;
  }

  private parseFrame(payload: string): { id?: unknown; method?: unknown } | null {
    try {
      const parsed: unknown = JSON.parse(payload);
      return parsed && typeof parsed === "object" ? (parsed as { id?: unknown; method?: unknown }) : null;
    } catch {
      return null;
    }
  }

  /** A response: it carries an id and names no method. */
  private isReply(payload: string): boolean {
    const frame = this.parseFrame(payload);
    return !!frame && frame.id !== undefined && frame.id !== null && typeof frame.method !== "string";
  }

  /** Deliver to the subscribers of one client only. */
  private fanOutTo(sessionId: string, direction: Direction, payload: string, client: string): boolean {
    // The empty string is a reply nobody is on record as asking for. It has no
    // reader to wait for.
    return client === "" || this.sendOrHold(sessionId, direction, this.ledger.frame(payload, client));
  }

  private fanOut(sessionId: string, direction: Direction, payload: string): boolean {
    return this.sendOrHold(sessionId, direction, this.ledger.frame(payload, null));
  }

  /** The subscribers a frame is for. */
  private readersOf(sessionId: string, direction: Direction, frame: QueuedFrame): LiveSubscriber[] {
    const all = [...(this.subs.get(sessionId)?.get(direction)?.values() ?? [])];
    return frame.to === null ? all : all.filter((sub) => sub.client === frame.to);
  }

  /**
   * Hand a frame to everyone it is for, or hold it for the first of them to arrive.
   *
   * It used to be discarded when nobody was there, after its sender was told
   * `{ok: true}`: an agent that posted `initialize` before the page's receive leg
   * had connected waited for a reply that could never come.
   *
   * `false` when the relay has no room to keep it. Nobody got it then, so the sender
   * may repeat it. When every reader is waiting for a frame it is gone again at once
   * and needs no room: a relay full of other people's frames still serves them.
   */
  private sendOrHold(sessionId: string, direction: Direction, frame: QueuedFrame): boolean {
    const readers = this.readersOf(sessionId, direction, frame);
    if (readers.length === 0 && this.maxHeldFrames === 0) return true;

    const passing = readers.length > 0 && readers.every((sub) => sub.wake !== null || !!sub.poll?.wakers.size);
    if (!passing && !this.ledger.hasRoom(frame, Math.max(1, readers.length))) return false;

    for (const sub of readers) this.deliver(sub, frame);
    if (readers.length === 0) this.hold(sessionId, direction, [frame]);
    if (!passing) this.ledger.trim(sessionId);
    return true;
  }

  /**
   * Hand one frame to one subscriber.
   *
   * The frame stays in the queue until the stream takes it. Waking the stream only
   * says there is something to take: a frame passed along with the wake-up belonged
   * to nobody while the stream was still on its way back.
   */
  private deliver(sub: LiveSubscriber, frame: QueuedFrame) {
    if (sub.ended) return;
    sub.queue.push(frame);
    this.wake(sub);
  }

  /** Rouse a parked stream, or parked polls, to look at the queue again. */
  private wake(sub: LiveSubscriber) {
    const wakeStream = sub.wake;
    sub.wake = null;
    wakeStream?.();

    if (sub.poll) for (const wake of [...sub.poll.wakers]) wake();
  }

  /** Tell the page (the inbound side) that an agent arrived or left. Lost when the relay is full. */
  private announcePeer(sessionId: string, method: "notifications/peer_joined" | "notifications/peer_left", subscriberId: string) {
    this.fanOut(sessionId, "inbound", JSON.stringify({ jsonrpc: "2.0", method, params: { subscriberId, ts: Date.now() } }));
  }

  /** End one subscriber: close its stream, or release its parked polls. Idempotent. */
  private endSubscriber(sub: LiveSubscriber) {
    if (sub.ended) return;
    sub.ended = true;
    this.wake(sub);
  }

  /**
   * End every subscriber of a session whose session is going away.
   *
   * Streams used to be dropped from the map WITHOUT being woken, so an SSE leg
   * stayed open, heartbeating, for a session that no longer existed — and its
   * client could not learn the page had closed. Ended, the stream closes, the
   * client reconnects, and `events` answers 410.
   */
  private endSubscribers(sessionId: string) {
    const dirs = this.subs.get(sessionId);
    if (!dirs) return;
    for (const dir of dirs.values()) for (const sub of dir.values()) this.endSubscriber(sub);
  }

  /**
   * Remove a subscriber from its session, announcing an agent's departure once.
   * The frames it never read are handed on.
   */
  private removeSubscriber(sessionId: string, sub: LiveSubscriber) {
    const dir = this.subs.get(sessionId)?.get(sub.direction);
    // Look it up rather than recreating the maps: a session that has already
    // been dropped must not grow an empty entry back, nor announce to nobody.
    if (!dir || dir.get(sub.id) !== sub) return;
    dir.delete(sub.id);

    this.handOn(sessionId, sub.direction, sub.queue.takeAll());
    sub.queue.close();
    if (sub.direction === "outbound") this.announcePeer(sessionId, "notifications/peer_left", sub.id);
  }

  /**
   * Find another reader for frames that one subscriber was sent and never got.
   *
   * One that any other subscriber was sent as well is dropped: it is in that queue, or
   * was taken from it, and must not arrive twice. Being listed is not being sent it. A
   * client that reconnected before its dead stream was noticed joined too late for the
   * frame, and is the one waiting for it.
   *
   * The rest go to one subscriber each: the first to have joined since, or, if there is
   * none, one whose own copy was dropped to stay within the session's limit. With no
   * reader at all they are held.
   */
  private handOn(sessionId: string, direction: Direction, frames: QueuedFrame[]): void {
    const scoped = this.anyIdentifiedSubscriber(sessionId);
    const held: QueuedFrame[] = [];
    const woken = new Set<LiveSubscriber>();

    for (const frame of frames) {
      if (frame.copies > 0 || frame.taken > 0) continue;
      // As in addSubscriber: a reply whose asker is not known is for nobody while
      // anyone on the session identifies itself.
      const nobodys = scoped && frame.to === null && this.isReply(frame.payload);
      const readers = nobodys ? [] : this.readersOf(sessionId, direction, frame);
      const next = readers.find((sub) => sub.joinedAt >= frame.seq) ?? readers[0];
      if (!next) {
        held.push(frame);
        continue;
      }
      next.queue.insert([frame]);
      woken.add(next);
    }

    this.hold(sessionId, direction, held);
    for (const sub of woken) this.wake(sub);
  }

  /** Take back frames that were on their way to a client and were never written. */
  private putBack(sessionId: string, sub: LiveSubscriber, frames: QueuedFrame[]): void {
    for (const frame of frames) frame.taken--;
    if (sub.ended) {
      this.handOn(sessionId, sub.direction, frames);
    } else {
      sub.queue.insert(frames);
      this.wake(sub);
    }
    this.ledger.trim(sessionId);
  }

  /** Drop long-poll subscribers that stopped polling. Never one with a poll parked. */
  private prunePollers(now: number) {
    for (const [sessionId, dirs] of this.subs) {
      for (const dir of dirs.values()) {
        for (const sub of [...dir.values()]) {
          if (!sub.poll || sub.poll.parked > 0) continue;
          if (now - sub.poll.lastSeen <= this.pollIdleMs) continue;
          this.removeSubscriber(sessionId, sub);
          this.endSubscriber(sub);
        }
      }
    }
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
    const now = Date.now();
    const cutoff = now - this.ttlMs;
    for (const id of this.store.expiredSessionIds(cutoff)) {
      this.dropSession(id);
    }
    this.prunePollers(now);
  }
}

export type AcceptResult =
  | { ok: true }
  | { ok: false; reason: "invalid_token" | "session_gone" | "invalid_frame" | "relay_busy" };

export type PollResult =
  | { ok: false; reason: "invalid_token" | "session_gone" }
  | {
      ok: true;
      /** The id the client must echo back as `subscriber` on its next poll. */
      subscriberId: string;
      /** Whether this poll created the subscriber (and, outbound, announced it). */
      created: boolean;
      /**
       * Park up to `ms` for frames, then take everything queued. Returns at once
       * when frames are already waiting, when `ms` is 0, or when the session
       * ends. An aborted `signal` returns `[]` and takes nothing.
       */
      wait: (ms: number, signal?: AbortSignal) => Promise<string[]>;
      /**
       * Put back what the last `wait` took and nobody wrote: all of it, or the end of
       * it when the first ones were written. Counted, not compared by text.
       */
      requeue: (frames: string[]) => void;
    };

export type SubscribeResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      subscriberId: string;
      frames: AsyncGenerator<string, void, void>;
      /** Leave. Frames never taken from `frames` go to another subscriber, unless one was sent them too. */
      unsubscribe: () => void;
      /** Put back the frame last taken from `frames`, when nothing of it was written. */
      requeue: (frame: string) => void;
    };

/**
 * A request id or client label, as the broker remembers it. Both come from the peer and
 * may be as long as a frame or a URL; a long one is remembered by its hash.
 */
function short(value: string): string;
function short(value: string | undefined): string | undefined;
function short(value: string | undefined): string | undefined {
  return value === undefined || value.length <= 64 ? value : `sha256:${sha256Hex(value)}`;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}
