import { randomBytes } from "node:crypto";
import { field, idKey, nested, replace, rpcFrames, type RpcFrame, type Span } from "./rpc-fields";

export type RoutingOptions = {
  /** Pending requests across this broker. Default 1000; a full table refuses new calls. */
  maxPendingRequests?: number;
  /** Bytes retained for pending ids, labels and progress tokens. Default 1 MiB. */
  maxPendingRequestBytes?: number;
  /** Pending request lifetime in milliseconds. Default 4 hours. */
  pendingRequestTtlMs?: number;
};
type Pending = {
  session: string; owner: string | null; original: string; wire: string; batch: boolean;
  progress?: string; wireProgress?: string; expires: number; bytes: number; host: boolean;
};
export type Delivery = { payload: string; to: string | null };
type Success<T> = { ok: true; value: T; commit: () => void };
type Failure = { ok: false; reason: "pending_request_limit" | "request_id_in_use" | "invalid_frame" | "ambiguous_client" };
type Plan<T> = Success<T> | Failure;
type Edit = { span: Span; value: string };

/** Labels are routing names, not authenticated identities. Legacy has its own namespace. */
export const ownerKey = (client: string | undefined): string => client === undefined ? "legacy" : `label:${client}`;
const positive = (value: number | undefined, fallback: number) => value === undefined ? fallback : Number.isSafeInteger(value) && value >= 0 ? value : (() => { throw new Error("Invalid pending request limit"); })();

/** Kept beside the broker's process-local queues, never in a session metadata Store. */
export class RequestRouting {
  private readonly records = new Set<Pending>();
  private readonly labelled = new Set<string>();
  private readonly byWire = new Map<string, Pending>();
  private readonly byCaller = new Map<string, Pending>();
  private bytes = 0;
  private readonly maxCount: number;
  private readonly maxBytes: number;
  private readonly ttl: number;

  constructor(options: RoutingOptions) {
    this.maxCount = positive(options.maxPendingRequests, 1000);
    this.maxBytes = positive(options.maxPendingRequestBytes, 1024 * 1024);
    this.ttl = positive(options.pendingRequestTtlMs, 4 * 60 * 60 * 1000);
  }

  noteClient(session: string, client: string | undefined): void { if (client !== undefined) this.labelled.add(session); }
  scoped(session: string): boolean { return this.labelled.has(session); }
  clear(session?: string, owner?: string): void {
    for (const record of this.records) if ((session === undefined || record.session === session) && (owner === undefined || record.owner === owner)) this.remove(record);
    if (owner === undefined) { if (session === undefined) this.labelled.clear(); else this.labelled.delete(session); }
  }
  private sweep(): void { for (const record of this.records) if (record.expires <= Date.now()) this.remove(record); }
  private wireKey(record: Pick<Pending, "session" | "host" | "wire">): string { return JSON.stringify([record.session, record.host, idKey(record.wire)]); }
  private callerKey(session: string, owner: string | null, id: string, host = false): string { return JSON.stringify([session, host, owner, idKey(id)]); }
  private add(record: Pending): void { this.records.add(record); this.bytes += record.bytes; this.byWire.set(this.wireKey(record), record); this.byCaller.set(this.callerKey(record.session, record.owner, record.original, record.host), record); }
  private remove(record: Pending): void {
    if (!this.records.delete(record)) return;
    this.bytes -= record.bytes;
    const wire = this.wireKey(record); if (this.byWire.get(wire) === record) this.byWire.delete(wire);
    const caller = this.callerKey(record.session, record.owner, record.original, record.host); if (this.byCaller.get(caller) === record) this.byCaller.delete(caller);
  }
  private lookup(session: string, raw: string, host = false): Pending | undefined { return this.byWire.get(JSON.stringify([session, host, idKey(raw)])); }
  private progress(session: string, raw: string, host: boolean, owner?: string): Pending | undefined {
    const key = idKey(raw);
    return [...this.records].find((record) => record.session === session && record.host === host && (owner === undefined || record.owner === owner || record.owner === null) && record.wireProgress !== undefined && idKey(record.wireProgress) === key);
  }
  private make(session: string, owner: string | null, frame: RpcFrame, batch: boolean, rewrite: boolean, host = false): Pending {
    const original = field(frame, "id")!; idKey(original);
    const progressSpan = nested(frame, "params", "_meta", "progressToken");
    const progress = progressSpan ? frame.raw.slice(progressSpan.start, progressSpan.end) : undefined;
    if (progress !== undefined) idKey(progress);
    const wire = rewrite ? JSON.stringify(`relay:${randomBytes(16).toString("hex")}`) : original;
    const wireProgress = progress === undefined ? undefined : rewrite ? JSON.stringify(`progress:${randomBytes(16).toString("hex")}`) : progress;
    const bytes = Buffer.byteLength(original + wire + (owner ?? "") + (progress ?? "") + (wireProgress ?? ""), "utf8") + 256;
    return { session, owner, original, wire, batch, progress, wireProgress, expires: Date.now() + this.ttl, bytes, host };
  }
  private capacity(added: Pending[], removed: Pending[]): boolean {
    const replacements = new Set(removed);
    return this.records.size - replacements.size + added.length <= this.maxCount && this.bytes - [...replacements].reduce((sum, record) => sum + record.bytes, 0) + added.reduce((sum, record) => sum + record.bytes, 0) <= this.maxBytes;
  }
  private plan<T>(value: T, added: Pending[], removed: Pending[]): Plan<T> {
    if (!this.capacity(added, removed)) return { ok: false, reason: "pending_request_limit" };
    return { ok: true, value, commit: () => { for (const record of removed) this.remove(record); for (const record of added) this.add(record); } };
  }

  inbound(session: string, payload: string, client: string | undefined, rewrite: boolean): Plan<string | null> {
    this.sweep(); this.noteClient(session, client);
    const owner = ownerKey(client); const parsed = rpcFrames(payload); const output: string[] = [];
    const added: Pending[] = []; const removed: Pending[] = [];
    try {
      for (const frame of parsed.frames) {
        const id = field(frame, "id"); const methodRaw = field(frame, "method"); const method = methodRaw === undefined ? undefined : JSON.parse(methodRaw) as string;
        const edits: Edit[] = [];
        if (method !== undefined && id !== undefined) {
          const previous = this.byCaller.get(this.callerKey(session, owner, id));
          if (previous && (rewrite || previous.wire !== previous.original)) return { ok: false, reason: "request_id_in_use" };
          if (added.some((record) => idKey(record.original) === idKey(id))) return { ok: false, reason: "request_id_in_use" };
          if (previous) removed.push(previous);
          const record = this.make(session, owner, frame, parsed.batch, rewrite); added.push(record);
          if (rewrite) {
            edits.push({ span: frame.fields.get("id")!, value: record.wire });
            const progress = nested(frame, "params", "_meta", "progressToken"); if (progress) edits.push({ span: progress, value: record.wireProgress! });
          }
        } else if (method === "notifications/cancelled" && this.scoped(session)) {
          const span = nested(frame, "params", "requestId"); if (!span) continue;
          const original = frame.raw.slice(span.start, span.end);
          const record = this.byCaller.get(this.callerKey(session, owner, original)); if (!record) continue;
          edits.push({ span, value: record.wire });
        } else if (method === "notifications/progress" && this.scoped(session)) {
          const span = nested(frame, "params", "progressToken"); if (!span) continue;
          const record = this.progress(session, frame.raw.slice(span.start, span.end), true, owner); if (!record) continue;
        } else if (method === undefined && id !== undefined && this.scoped(session)) {
          const record = this.lookup(session, id, true); if (!record || (record.owner !== null && record.owner !== owner)) continue;
          if (removed.includes(record)) continue;
          removed.push(record);
        }
        output.push(edits.length ? replace(frame, edits) : frame.raw);
      }
    } catch { return { ok: false, reason: "invalid_frame" }; }
    const unchanged = output.length === parsed.frames.length && output.every((raw, index) => raw === parsed.frames[index]!.raw);
    return this.plan(output.length === 0 ? null : unchanged ? payload : parsed.batch ? `[${output.join(",")}]` : output[0]!, added, removed);
  }

  outbound(session: string, payload: string, clients: Set<string>, strict: boolean): Plan<Delivery[]> {
    this.sweep(); const parsed = rpcFrames(payload); const added: Pending[] = []; const removed: Pending[] = [];
    const grouped = new Map<string | null, { items: string[]; batch: boolean }>();
    const append = (to: string | null, raw: string, batch: boolean) => {
      let group = grouped.get(to); if (!group) { group = { items: [], batch }; grouped.set(to, group); }
      group.items.push(raw); group.batch ||= batch;
    };
    try {
      for (const frame of parsed.frames) {
        const id = field(frame, "id"); const methodRaw = field(frame, "method"); const method = methodRaw === undefined ? undefined : JSON.parse(methodRaw) as string;
        const edits: Edit[] = []; let to: string | null = null; let batch = parsed.batch;
        if (method === undefined && id !== undefined) {
          const record = this.lookup(session, id);
          if (!record) { if (this.scoped(session)) continue; }
          else {
            if (removed.includes(record)) continue;
            if (this.scoped(session)) { to = record.owner; batch = record.batch; edits.push({ span: frame.fields.get("id")!, value: record.original }); }
            removed.push(record);
          }
        } else if (method !== undefined && id !== undefined) {
          if (strict && clients.size !== 1) return { ok: false, reason: "ambiguous_client" };
          to = strict ? [...clients][0]! : null;
          const previous = this.lookup(session, id, true); if (previous) return { ok: false, reason: "request_id_in_use" };
          if (added.some((record) => record.host && idKey(record.original) === idKey(id))) return { ok: false, reason: "request_id_in_use" };
          added.push(this.make(session, to, frame, parsed.batch, false, true));
        } else if ((method === "notifications/progress" || method === "notifications/cancelled") && this.scoped(session)) {
          const span = nested(frame, "params", method === "notifications/progress" ? "progressToken" : "requestId"); if (!span) continue;
          const raw = frame.raw.slice(span.start, span.end);
          const record = method === "notifications/progress" ? this.progress(session, raw, false) : this.lookup(session, raw, true);
          if (!record) continue;
          to = record.owner;
          edits.push({ span, value: method === "notifications/progress" ? record.progress! : record.original });
        }
        append(to, edits.length ? replace(frame, edits) : frame.raw, batch);
      }
    } catch { return { ok: false, reason: "invalid_frame" }; }
    let deliveries = [...grouped].map(([to, group]) => ({ to, payload: group.batch || group.items.length > 1 ? `[${group.items.join(",")}]` : group.items[0]! }));
    // Exact legacy wire bytes, including whitespace, are deliberately unchanged.
    // A response remains for legacy readers even if the first reader arrives
    // later with a label. Do not reclassify a held batch as a notification.
    if (!this.scoped(session)) {
      const response = parsed.frames.some((frame) => field(frame, "method") === undefined && field(frame, "id") !== undefined);
      deliveries = [{ to: response ? ownerKey(undefined) : null, payload }];
    }
    return this.plan(deliveries, added, removed);
  }
}
