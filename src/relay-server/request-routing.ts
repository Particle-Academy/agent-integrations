import { randomBytes } from "node:crypto";
import { field, idKey, nested, replace, rpcFrames, type RpcFrame, type Span } from "./rpc-fields";

export type RoutingOptions = {
  /** Client calls per session. Default 1000; never limits legacy forwarding. */
  maxPendingRequests?: number;
  /** Client calls across the broker. Default 10000. A session gets at most half. */
  maxTotalPendingRequests?: number;
  /** Estimated retained UTF-16 bytes plus accounting per session. Default 1 MiB. */
  maxPendingRequestBytes?: number;
  /** The same across the broker. Default 32 MiB. A session gets at most half. */
  maxTotalPendingRequestBytes?: number;
  /** Pending request lifetime in milliseconds. Default 4 hours. */
  pendingRequestTtlMs?: number;
};
type Kind = "client" | "host";
type Owner = string | null;
type Counter = { count: number; bytes: number };
type Indexes = { wire: Map<string, Records>; progress: Map<string, Records>; owners: Map<Owner, Map<string, Records>> };
type SessionState = { id: string; all: Records; legacy: Records; cancelled: Record<Kind, Records>; clientOrder: Records; hostOrder: Records; client: Counter; host: Counter; clientIndexes: Indexes; hostIndexes: Indexes };
type Pending = {
  state: SessionState; kind: Kind; owner: Owner; original: string; originalKey: string; wire: string; wireKey: string;
  progress?: string; progressKey?: string; wireProgress?: string; wireProgressKey?: string;
  batch: boolean; legacy: boolean; ownerConnectedAtAccept: boolean; expires: number; bytes: number; links: Link[]; cancelled?: Link[]; live: boolean;
};
type Link = { value: Pending; list: Records; previous?: Link; next?: Link };

/** Intrusive indexes make duplicate ids, expiry and eviction constant-time. */
class Records {
  first?: Link;
  last?: Link;
  size = 0;
  readonly owners = new Map<Owner, number>();
  constructor(private readonly open = () => {}, private readonly empty = () => {}) {}
  append(value: Pending): Link {
    const node: Link = { value, list: this, previous: this.last };
    this.insert(node, this.last, undefined); return node;
  }
  private insert(node: Link, previous: Link | undefined, next: Link | undefined): void {
    if (this.size === 0) this.open();
    node.previous = previous; node.next = next;
    if (previous) previous.next = node; else this.first = node;
    if (next) next.previous = node; else this.last = node;
    const owner = node.value.owner;
    this.size++; this.owners.set(owner, (this.owners.get(owner) ?? 0) + 1);
  }
  remove(node: Link): () => void {
    const { previous, next } = node;
    if (previous) previous.next = next; else this.first = next;
    if (next) next.previous = previous; else this.last = previous;
    this.size--;
    const owner = node.value.owner; const count = this.owners.get(owner)! - 1;
    if (count === 0) this.owners.delete(owner); else this.owners.set(owner, count);
    if (this.size === 0) this.empty();
    return () => this.insert(node, previous, next);
  }
}

export type Delivery = { payload: string; to: Owner };
type Failure = { ok: false; reason: "pending_request_limit" | "invalid_frame" | "ambiguous_client" };
type Plan<T> = { ok: true; value: T; commit: () => void; rollback: () => void } | Failure;
type Edit = { span: Span; value: string };
export const ownerKey = (client: string | undefined): string => client === undefined ? "legacy" : `label:${client}`;
// A label owns its calls even before opening a receive connection. Legacy
// fallback is only for a caller that had no own stream when the call arrived
// and still has none now; never hand a disconnected owner's answer to legacy.
function recipient(record: Pending, clients: Set<string>): Owner {
  if (record.kind !== "client" || record.owner === null || record.owner === ownerKey(undefined)) return record.owner;
  return clients.has(record.owner) || record.ownerConnectedAtAccept || !clients.has(ownerKey(undefined))
    ? record.owner : ownerKey(undefined);
}
const setting = (value: number | undefined, fallback: number) => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid pending request limit");
  return value;
};
const counter = (): Counter => ({ count: 0, bytes: 0 });
const indexes = (): Indexes => ({ wire: new Map(), progress: new Map(), owners: new Map() });
// Copy tokens without retaining a slice of a much larger request body. UTF-16
// preserves even a lone surrogate in a caller-supplied string id.
const own = (raw: string) => Buffer.from(raw, "utf16le").toString("utf16le");
const validId = (raw: string | undefined) => raw === undefined || raw === "null" || raw[0] === '"' || raw[0] === "-" || (raw[0]! >= "0" && raw[0]! <= "9");
function invalidIds(frame: RpcFrame, method: string | undefined): boolean {
  if (!validId(field(frame, "id"))) return true;
  const token = method === "notifications/cancelled" ? nested(frame, "params", "requestId")
    : method === "notifications/progress" ? nested(frame, "params", "progressToken")
      : method !== undefined && field(frame, "id") !== undefined ? nested(frame, "params", "_meta", "progressToken") : undefined;
  return token !== undefined && !validId(frame.raw.slice(token.start, token.end));
}

export class RequestRouting {
  private readonly sessions = new Map<string, SessionState>();
  private readonly order = new Records();
  private readonly legacy = new Records();
  private readonly clientOrder = new Records();
  private readonly hostOrder = new Records();
  private readonly cancelled = { client: new Records(), host: new Records() };
  private readonly client = counter();
  private readonly host = counter();
  private readonly maxCount: number;
  private readonly totalCount: number;
  private readonly maxBytes: number;
  private readonly totalBytes: number;
  private readonly ttl: number;
  private lastExpiry = 0;
  private sequence = 0;
  private readonly nonce = randomBytes(16).toString("hex");

  constructor(options: RoutingOptions) {
    this.totalCount = setting(options.maxTotalPendingRequests, 10000);
    this.totalBytes = setting(options.maxTotalPendingRequestBytes, 32 * 1024 * 1024);
    this.maxCount = Math.min(setting(options.maxPendingRequests, 1000), Math.floor(this.totalCount / 2));
    this.maxBytes = Math.min(setting(options.maxPendingRequestBytes, 1024 * 1024), Math.floor(this.totalBytes / 2));
    this.ttl = setting(options.pendingRequestTtlMs, 4 * 60 * 60 * 1000);
  }
  get bytes(): number { return this.client.bytes + this.host.bytes; }
  clear(session?: string): void {
    const records = session === undefined ? this.order : this.sessions.get(session)?.all;
    while (records?.first) this.detach(records.first.value);
  }
  private expire(): void {
    const now = Date.now();
    while (this.order.first && this.order.first.value.expires <= now) this.detach(this.order.first.value);
  }
  private state(id: string): SessionState {
    return this.sessions.get(id) ?? { id, all: new Records(), legacy: new Records(), cancelled: { client: new Records(), host: new Records() }, clientOrder: new Records(), hostOrder: new Records(), client: counter(), host: counter(), clientIndexes: indexes(), hostIndexes: indexes() };
  }
  private bucket(index: Map<string, Records>, key: string): Records {
    let records = index.get(key);
    if (!records) records = new Records(() => index.set(key, records!), () => { if (index.get(key) === records) index.delete(key); });
    return records;
  }
  private owned(index: Indexes, owner: Owner, key: string): Records {
    const entries = index.owners.get(owner) ?? new Map<string, Records>();
    // One record may register both an id and a progress token before either
    // list opens. Both must use the same owner's index.
    index.owners.set(owner, entries);
    let records = entries.get(key);
    if (!records) records = new Records(() => { index.owners.set(owner, entries); entries.set(key, records!); }, () => { if (entries.get(key) === records) entries.delete(key); if (entries.size === 0) index.owners.delete(owner); });
    return records;
  }
  private attach(record: Pending): void {
    const state = record.state; const index = state[record.kind === "client" ? "clientIndexes" : "hostIndexes"];
    const lists = [this.order, state.all, record.kind === "client" ? this.clientOrder : this.hostOrder, record.kind === "client" ? state.clientOrder : state.hostOrder, this.bucket(index.wire, record.wireKey), this.owned(index, record.owner, `id:${record.originalKey}`)];
    if (record.wireProgressKey !== undefined) lists.push(this.bucket(index.progress, record.wireProgressKey), this.owned(index, record.owner, `progress:${record.progressKey}`));
    if (record.kind === "client" && record.legacy) lists.push(this.legacy, state.legacy);
    record.links = lists.map((list) => list.append(record)); record.live = true;
    for (const count of [this[record.kind], state[record.kind]]) { count.count++; count.bytes += record.bytes; }
    this.sessions.set(state.id, state);
  }
  private detach(record: Pending): () => void {
    if (!record.live) return () => {};
    const restores = [...record.links, ...(record.cancelled ?? [])].map((link) => link.list.remove(link)); record.live = false;
    for (const count of [this[record.kind], record.state[record.kind]]) { count.count--; count.bytes -= record.bytes; }
    if (record.state.all.size === 0) this.sessions.delete(record.state.id);
    return () => {
      for (const restore of restores) restore(); record.live = true;
      for (const count of [this[record.kind], record.state[record.kind]]) { count.count++; count.bytes += record.bytes; }
      this.sessions.set(record.state.id, record.state);
    };
  }
  private cancel(record: Pending): () => void {
    if (record.cancelled) return () => {};
    record.cancelled = [this.cancelled[record.kind].append(record), record.state.cancelled[record.kind].append(record)];
    return () => { for (const link of record.cancelled!) link.list.remove(link); record.cancelled = undefined; };
  }
  private transaction() {
    const undo: (() => void)[] = []; const expiry = this.lastExpiry;
    const rollback = () => { for (let i = undo.length - 1; i >= 0; i--) undo[i]!(); undo.length = 0; this.lastExpiry = expiry; };
    return {
      add: (record: Pending) => { this.attach(record); undo.push(() => { this.detach(record); }); },
      remove: (record: Pending) => { undo.push(this.detach(record)); },
      cancel: (record: Pending) => { undo.push(this.cancel(record)); },
      fail: (reason: Failure["reason"]): Failure => { rollback(); return { ok: false, reason }; },
      result: <T>(value: T): Plan<T> => ({ ok: true, value, commit: () => { undo.length = 0; }, rollback }),
    };
  }
  private make(state: SessionState, frame: RpcFrame, owner: Owner, kind: Kind, batch: boolean, rewrite: boolean, legacy: boolean, ownerConnectedAtAccept = false): Pending {
    const original = own(field(frame, "id")!); const originalKey = idKey(original);
    const span = nested(frame, "params", "_meta", "progressToken");
    const progress = span ? own(frame.raw.slice(span.start, span.end)) : undefined;
    const progressKey = progress === undefined ? undefined : idKey(progress);
    let wire: string; let wireKey: string;
    do { wire = rewrite ? JSON.stringify(`relay:${this.nonce}${(this.sequence++).toString(16).padStart(12, "0")}`) : original; wireKey = rewrite ? idKey(wire) : originalKey; } while (rewrite && state.clientIndexes.wire.has(wireKey));
    const wireProgress = progress === undefined ? undefined : rewrite ? JSON.stringify(`progress:${this.nonce}${(this.sequence++).toString(16).padStart(12, "0")}`) : progress;
    const wireProgressKey = wireProgress === undefined ? undefined : rewrite ? idKey(wireProgress) : progressKey;
    this.lastExpiry = Math.max(this.lastExpiry, Date.now() + this.ttl);
    const bytes = 512 + 2 * [original, originalKey, wire, wireKey, progress ?? "", progressKey ?? "", wireProgress ?? "", wireProgressKey ?? "", owner ?? ""].reduce((sum, value) => sum + value.length, 0);
    return { state, kind, owner, original, originalKey, wire, wireKey, progress, progressKey, wireProgress, wireProgressKey, batch, legacy, ownerConnectedAtAccept, expires: this.lastExpiry, bytes, links: [], live: false };
  }
  private admit(record: Pending, transaction: ReturnType<RequestRouting["transaction"]>): boolean {
    if (this.maxCount === 0 || record.bytes > this.maxBytes || record.bytes > this.totalBytes) return false;
    const state = record.state; const global = this[record.kind]; const local = state[record.kind];
    while (local.count >= this.maxCount || local.bytes + record.bytes > this.maxBytes || global.count >= this.totalCount || global.bytes + record.bytes > this.totalBytes) {
      const localFull = local.count >= this.maxCount || local.bytes + record.bytes > this.maxBytes;
      // Cancelled entries keep late replies private until their room is needed.
      // Evict the oldest cancellation first, then best-effort legacy metadata.
      // Never evict an unanswered strict host approval or scoped client call.
      const victim = (localFull ? state.cancelled[record.kind] : this.cancelled[record.kind]).first?.value
        ?? (record.kind === "client" ? (localFull ? state.legacy : this.legacy).first?.value : undefined);
      if (!victim) return false;
      transaction.remove(victim);
    }
    transaction.add(record); return true;
  }
  private wire(state: SessionState | undefined, kind: Kind, key: string, scoped: boolean): Pending | undefined {
    const records = state?.[kind === "client" ? "clientIndexes" : "hostIndexes"].wire.get(key);
    if (scoped && records && records.owners.size > 1) return undefined;
    return records?.first?.value;
  }
  private caller(state: SessionState | undefined, kind: Kind, owner: Owner, key: string, newest = true): Pending | undefined {
    const entries = state?.[kind === "client" ? "clientIndexes" : "hostIndexes"].owners.get(owner)?.get(key);
    return newest ? entries?.last?.value : entries?.first?.value;
  }

  inbound(session: string, payload: string, client: string | undefined, scoped: boolean, strict = false, ownerConnectedAtAccept = false): Plan<string | null> {
    this.expire(); const transaction = this.transaction(); const state = this.state(session); const owner = ownerKey(client);
    const parsed = rpcFrames(payload); const output: string[] = []; let unchanged = true; let count = 0;
    try {
      for (const frame of parsed.frames) {
        count++; const id = field(frame, "id"); const rawMethod = field(frame, "method");
        const value: unknown = rawMethod === undefined ? undefined : JSON.parse(rawMethod); const method = typeof value === "string" ? value : undefined;
        const edits: Edit[] = [];
        if (invalidIds(frame, method)) {
          if (client !== undefined || scoped || strict) return transaction.fail("invalid_frame");
          output.push(frame.raw); continue; // Preserve legacy wire behavior, without correlation.
        }
        if (method !== undefined && id !== undefined) {
          const protectedCall = client !== undefined || scoped;
          const record = this.make(state, frame, owner, "client", parsed.batch, protectedCall, !protectedCall, ownerConnectedAtAccept);
          if (!this.admit(record, transaction) && protectedCall) return transaction.fail("pending_request_limit");
          if (protectedCall) {
            edits.push({ span: frame.fields.get("id")!, value: record.wire });
            const progress = nested(frame, "params", "_meta", "progressToken"); if (progress) edits.push({ span: progress, value: record.wireProgress! });
          }
        } else if (method === "notifications/cancelled") {
          const span = nested(frame, "params", "requestId");
          const key = span ? `id:${idKey(frame.raw.slice(span.start, span.end))}` : "";
          const record = this.caller(state, "client", owner, key) ?? (strict ? this.caller(state, "host", owner, key) : undefined);
          if (!span || !record) { if (scoped) { unchanged = false; continue; } }
          else {
            transaction.cancel(record);
            edits.push({ span, value: record.wire });
          }
        } else if (method === "notifications/progress" && strict) {
          const span = nested(frame, "params", "progressToken"); const key = span ? `progress:${idKey(frame.raw.slice(span.start, span.end))}` : "";
          const record = this.caller(state, "host", owner, key) ?? this.caller(state, "host", null, key);
          if (!record) { unchanged = false; continue; }
        } else if (method === undefined && id !== undefined && strict) {
          const key = `id:${idKey(id)}`; const record = this.caller(state, "host", owner, key, false) ?? this.caller(state, "host", null, key, false);
          if (!record) { unchanged = false; continue; } transaction.remove(record);
        }
        const raw = edits.length ? replace(frame, edits) : frame.raw; output.push(raw); unchanged &&= raw === frame.raw;
      }
    } catch { return transaction.fail("invalid_frame"); }
    return transaction.result(output.length === 0 ? null : unchanged && output.length === count ? payload : parsed.batch ? `[${output.join(",")}]` : output[0]!);
  }

  outbound(session: string, payload: string, clients: Set<string>, strict: boolean): Plan<Delivery[]> {
    this.expire(); const transaction = this.transaction(); const state = this.state(session);
    const scoped = strict || [...clients].some((client) => client !== ownerKey(undefined));
    const parsed = rpcFrames(payload); const grouped = new Map<Owner, { items: string[]; batch: boolean }>();
    let unchanged = true; let count = 0; let emitted = 0; let hasResponse = false;
    const append = (to: Owner, raw: string, batch: boolean) => {
      let group = grouped.get(to); if (!group) { group = { items: [], batch }; grouped.set(to, group); }
      group.items.push(raw); group.batch ||= batch; emitted++;
    };
    try {
      for (const frame of parsed.frames) {
        count++; const id = field(frame, "id"); const rawMethod = field(frame, "method");
        const value: unknown = rawMethod === undefined ? undefined : JSON.parse(rawMethod); const method = typeof value === "string" ? value : undefined;
        const edits: Edit[] = []; let to: Owner = null; let batch = parsed.batch;
        if (invalidIds(frame, method)) {
          if (scoped) return transaction.fail("invalid_frame");
          const response = method === undefined && id !== undefined; hasResponse ||= response;
          append(response ? ownerKey(undefined) : null, frame.raw, batch); continue;
        }
        if (method === undefined && id !== undefined) {
          hasResponse = true; const record = this.wire(state, "client", idKey(id), scoped);
          if (!record) { if (scoped) { unchanged = false; continue; } to = ownerKey(undefined); }
          else {
            to = recipient(record, clients); batch = record.batch;
            edits.push({ span: frame.fields.get("id")!, value: record.original }); transaction.remove(record);
          }
        } else if (method !== undefined && id !== undefined) {
          if (strict && clients.size !== 1) return transaction.fail("ambiguous_client");
          to = strict ? [...clients][0]! : null;
          if (strict) {
            const record = this.make(state, frame, to, "host", parsed.batch, false, false);
            if (!this.admit(record, transaction)) return transaction.fail("pending_request_limit");
          }
        } else if (method === "notifications/progress" || method === "notifications/cancelled") {
          const progress = method === "notifications/progress"; const span = nested(frame, "params", progress ? "progressToken" : "requestId");
          const key = span ? idKey(frame.raw.slice(span.start, span.end)) : "";
          const bucket = progress ? state.clientIndexes.progress.get(key) : state.hostIndexes.wire.get(key) ?? state.clientIndexes.wire.get(key);
          const record = bucket && (!scoped || bucket.owners.size <= 1) ? bucket.last?.value : undefined;
          if (!record) { if (progress ? scoped : strict) { unchanged = false; continue; } }
          else {
            if (!progress) transaction.cancel(record);
            to = recipient(record, clients);
            if (span) edits.push({ span, value: progress ? record.progress! : record.original });
          }
        }
        const raw = edits.length ? replace(frame, edits) : frame.raw; unchanged &&= raw === frame.raw;
        append(to, raw, batch);
      }
    } catch { return transaction.fail("invalid_frame"); }
    let deliveries = [...grouped].map(([to, group]) => ({ to, payload: group.batch || group.items.length > 1 ? `[${group.items.join(",")}]` : group.items[0]! }));
    if (unchanged && emitted === count && !scoped && hasResponse && clients.size > 0) deliveries = [{ to: ownerKey(undefined), payload }];
    else if (unchanged && emitted === count && deliveries.length === 1) deliveries[0]!.payload = payload;
    return transaction.result(deliveries);
  }
}
