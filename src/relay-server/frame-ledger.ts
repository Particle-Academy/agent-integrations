/**
 * The frames the broker keeps in memory, and what they add up to.
 *
 * Every frame waiting in the relay is in a {@link FrameList}: one per subscriber, and
 * one per session and direction for the frames nobody is there to read. The ledger
 * counts them all, because anyone who can reach `register` can make the relay keep some.
 */

export type QueuedFrame = {
  readonly payload: string;
  /**
   * The client a REPLY belongs to, when the broker knows it. It travels with the
   * frame because the record of who asked is used up when the reply is routed.
   */
  readonly to: string | null;
  /** Position in the order the broker received them. */
  readonly seq: number;
  /** UTF-8 size of the payload. */
  readonly bytes: number;
  /** How many lists it is in. Copies share the payload, so it is counted once. */
  copies: number;
  /**
   * How many subscribers took it off their queue to write it. Not lowered when one of
   * them leaves: it may have reached that client, so it is not for anyone else.
   */
  taken: number;
};

/** What being in a list costs besides the payload, so that tiny frames are not free. */
export const ENTRY_BYTES = 256;

type SessionFrames = { id: string; bytes: number; lists: Set<FrameList> };

export class FrameList {
  private frames: QueuedFrame[] = [];
  private open = true;

  constructor(
    private readonly ledger: FrameLedger,
    private readonly session: SessionFrames,
    private readonly onEmpty?: (list: FrameList) => void,
  ) {}

  get length(): number {
    return this.frames.length;
  }

  /** The next frame, on its way to a client. */
  take(): QueuedFrame | undefined {
    const frame = this.shift();
    if (frame) frame.taken++;
    return frame;
  }

  get oldest(): QueuedFrame | undefined {
    return this.frames[0];
  }

  push(frame: QueuedFrame): void {
    if (!this.open) return;
    this.frames.push(frame);
    this.count(frame, 1);
  }

  /** Put frames where their age says they belong. */
  insert(frames: QueuedFrame[]): void {
    for (const frame of frames) this.push(frame);
    this.frames.sort((a, b) => a.seq - b.seq);
  }

  shift(): QueuedFrame | undefined {
    const frame = this.frames.shift();
    if (frame) this.count(frame, -1);
    if (frame && this.frames.length === 0) this.onEmpty?.(this);
    return frame;
  }

  takeAll(): QueuedFrame[] {
    const taken = this.frames.splice(0);
    for (const frame of taken) this.count(frame, -1);
    if (taken.length > 0) this.onEmpty?.(this);
    return taken;
  }

  /** Empty it and let go of it. Nothing can be added afterwards. */
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.takeAll();
    this.ledger.forget(this.session, this);
  }

  private count(frame: QueuedFrame, change: 1 | -1): void {
    // The payload is counted while the frame is in at least one list.
    const payload = change === 1 ? frame.copies === 0 : frame.copies === 1;
    frame.copies += change;
    const bytes = change * (ENTRY_BYTES + (payload ? frame.bytes : 0));
    this.session.bytes += bytes;
    this.ledger.bytes += bytes;
  }
}

export class FrameLedger {
  /** Everything waiting, over all sessions. */
  bytes = 0;
  /** The `seq` of the newest frame. */
  seq = 0;
  private readonly sessions = new Map<string, SessionFrames>();

  constructor(
    private readonly maxSessionBytes: number,
    private readonly maxTotalBytes: number,
  ) {}

  frame(payload: string, to: string | null): QueuedFrame {
    return { payload, to, seq: ++this.seq, bytes: Buffer.byteLength(payload, "utf8"), copies: 0, taken: 0 };
  }

  list(sessionId: string, onEmpty?: (list: FrameList) => void): FrameList {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { id: sessionId, bytes: 0, lists: new Set() };
      this.sessions.set(sessionId, session);
    }
    const list = new FrameList(this, session, onEmpty);
    session.lists.add(list);
    return list;
  }

  /**
   * Whether a frame may be kept in `copies` lists.
   *
   * Refused when the relay is full: making room would mean dropping some other
   * session's frames, and then a stranger could delete them. A session that is full
   * makes room out of its own, see {@link trim}.
   */
  hasRoom(frame: QueuedFrame, copies: number, additionalBytes = 0): boolean {
    const cost = frame.bytes + ENTRY_BYTES * copies;
    return cost <= this.maxSessionBytes && this.bytes + cost + additionalBytes <= this.maxTotalBytes;
  }

  /** Drop a session's oldest frames, wherever they wait, until it is within its limit. */
  trim(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    while (session && session.bytes > this.maxSessionBytes) {
      let first: FrameList | undefined;
      for (const list of session.lists) {
        if (list.oldest && (!first?.oldest || list.oldest.seq < first.oldest.seq)) first = list;
      }
      if (!first) return;
      first.shift();
    }
  }

  /** The session is over: let go of everything it had waiting. */
  drop(sessionId: string): void {
    for (const list of [...(this.sessions.get(sessionId)?.lists ?? [])]) list.close();
  }

  dropAll(): void {
    for (const sessionId of [...this.sessions.keys()]) this.drop(sessionId);
  }

  forget(session: SessionFrames, list: FrameList): void {
    session.lists.delete(list);
    if (session.lists.size === 0) this.sessions.delete(session.id);
  }
}
