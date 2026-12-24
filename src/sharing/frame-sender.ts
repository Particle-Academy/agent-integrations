/**
 * The one place this package POSTs frames to a relay: one frame at a time, in order.
 *
 * A frame is sent again only when the relay says it did NOT accept it: a `503`
 * whose JSON body is `{"error":"relay_busy"}`. Nothing else is ever resent. After a
 * network error, a timeout or any other status the frame may have been accepted,
 * and a tool call that runs twice is worse than one that is lost.
 *
 * `fancy-cf-relay` carries the same file (`src/frame-sender.ts`): it is an OPTIONAL
 * peer of this package, so neither can import it from the other. Change both.
 */

export interface RelaySendRetryOptions {
  /** How many times one frame is sent in total, the first included. `1` never retries. Default 5. */
  attempts?: number;
  /** Wait before the second attempt, in ms; doubles each time. Default 500. */
  baseDelayMs?: number;
  /**
   * The longest wait between two attempts, in ms. A `Retry-After` asking for more
   * than this ends the retries: the frames behind it do not wait that long.
   * Default 10000.
   */
  maxDelayMs?: number;
}

export interface RelaySendLimits {
  /** Resending a frame the relay refused with `503 relay_busy`. */
  sendRetry?: RelaySendRetryOptions;
  /**
   * How long one POST may take, in ms, before the frame is given up and the next one
   * goes out. It is not resent: the relay may have accepted it. `0` waits forever.
   * Default 30000.
   */
  sendTimeoutMs?: number;
  /**
   * Frames that may wait behind the one being sent. A frame sent beyond that is
   * refused and reported. Default 1000.
   */
  maxQueuedFrames?: number;
}

/**
 * Why a frame was given up.
 *
 * - `relay_busy`: every attempt was refused with `503 relay_busy`. Not accepted.
 * - `rejected`: another non-2xx answer; see `status`.
 * - `network` / `timeout`: no answer. The relay may or may not have the frame.
 * - `queue_full`: never sent, `maxQueuedFrames` were already waiting.
 * - `invalid_frame`: never sent, it cannot be written as JSON. `frame` is empty.
 */
export type RelaySendErrorCode = "relay_busy" | "rejected" | "network" | "timeout" | "queue_full" | "invalid_frame";

/** A frame that was not delivered to the relay, or may not have been. */
export class RelaySendError extends Error {
  readonly code: RelaySendErrorCode;
  /** The HTTP status, when the relay answered. */
  readonly status?: number;
  /** How many times the frame was sent. */
  readonly attempts: number;
  /** The frame, as the JSON text that was sent. */
  readonly frame: string;
  /** What `fetch` threw, for `network`. */
  readonly cause?: unknown;

  constructor(code: RelaySendErrorCode, message: string, detail: { frame: string; attempts: number; status?: number; cause?: unknown }) {
    super(message);
    this.name = "RelaySendError";
    this.code = code;
    this.frame = detail.frame;
    this.attempts = detail.attempts;
    this.status = detail.status;
    this.cause = detail.cause;
  }
}

export interface FrameSenderOptions extends RelaySendLimits {
  /** Start the POST of one frame. */
  post: (body: string, signal: AbortSignal | undefined) => Promise<Response>;
  onSent?: () => void;
  onError: (error: RelaySendError) => void;
}

/** A limit from an option: the default when it is absent or not a number, never below `min`. */
const limit = (value: number | undefined, fallback: number, min: number): number =>
  value === undefined || Number.isNaN(value) ? fallback : Math.max(min, value);

/** The longest delay a timer takes. A longer one, `Infinity` included, fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const timerMs = (ms: number): number => Math.min(ms, MAX_TIMER_MS);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, timerMs(ms)));

const TIMED_OUT = Symbol("timed out");
/** The sender was closed before the frame was accepted. Nobody is waiting to hear of it. */
const CLOSED = Symbol("closed");

/** `Retry-After` in ms: seconds or an HTTP date. 0 when absent or unreadable. */
function retryAfterMs(response: Response): number {
  // Cross-origin, a browser hides this header unless the relay exposes it.
  const raw = response.headers?.get("retry-after")?.trim();
  if (!raw) return 0;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isNaN(ms) ? 0 : Math.max(0, ms);
}

async function isRelayBusy(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  try {
    const body = (await response.json()) as { error?: unknown } | null;
    return body?.error === "relay_busy";
  } catch {
    // Some proxy's 503 page. It says nothing about whether the relay has the frame.
    return false;
  }
}

export class FrameSender {
  private readonly queue: string[] = [];
  private sending = false;
  private closed = false;
  private readonly attempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly timeoutMs: number;
  private readonly maxQueued: number;

  constructor(private readonly options: FrameSenderOptions) {
    this.attempts = limit(options.sendRetry?.attempts, 5, 1);
    this.baseDelayMs = limit(options.sendRetry?.baseDelayMs, 500, 0);
    this.maxDelayMs = limit(options.sendRetry?.maxDelayMs, 10_000, 0);
    this.timeoutMs = limit(options.sendTimeoutMs, 30_000, 0);
    this.maxQueued = limit(options.maxQueuedFrames, 1000, 0);
  }

  /** Send a frame after every frame handed over before it. Never throws. */
  send(frame: string): void {
    if (this.closed) return;
    if (this.sending && this.queue.length >= this.maxQueued) {
      this.fail(new RelaySendError("queue_full", `relay send refused: ${this.queue.length} frames are already waiting`, { frame, attempts: 0 }));
      return;
    }
    this.queue.push(frame);
    if (!this.sending) void this.drain();
  }

  /**
   * Send nothing more: not what waits, and no retry. A POST already under way cannot be
   * taken back; if it fails, that is still reported.
   */
  close(): void {
    this.closed = true;
    this.queue.length = 0;
  }

  private async drain(): Promise<void> {
    this.sending = true;
    for (let frame = this.queue.shift(); frame !== undefined; frame = this.queue.shift()) {
      const error = await this.deliver(frame);
      if (error === CLOSED) break;
      if (error) this.fail(error);
      else this.sent();
    }
    this.sending = false;
  }

  /** Send one frame until it is accepted or given up. */
  private async deliver(frame: string): Promise<RelaySendError | typeof CLOSED | null> {
    for (let attempt = 1; ; attempt++) {
      let answer: { ok: boolean; status: number; busy: boolean; retryAfter: number } | typeof TIMED_OUT;
      try {
        answer = await this.attempt(frame);
      } catch (cause) {
        const why = cause instanceof Error ? cause.message : String(cause);
        return new RelaySendError("network", `relay send failed: ${why}`, { frame, attempts: attempt, cause });
      }
      if (answer === TIMED_OUT) {
        return new RelaySendError("timeout", `relay send got no answer within ${this.timeoutMs} ms`, { frame, attempts: attempt });
      }
      if (answer.ok) return null;

      const { status, busy, retryAfter } = answer;
      if (!busy) return new RelaySendError("rejected", `relay send ${status}`, { frame, attempts: attempt, status });

      const backoff = Math.min(this.baseDelayMs * 2 ** (attempt - 1), this.maxDelayMs);
      if (attempt >= this.attempts || retryAfter > this.maxDelayMs) {
        return new RelaySendError("relay_busy", `relay send ${status}: still busy after ${attempt} attempt(s)`, { frame, attempts: attempt, status });
      }
      if (!this.closed) await sleep(Math.max(backoff, retryAfter));
      if (this.closed) return CLOSED;
    }
  }

  private async attempt(frame: string) {
    const controller = this.timeoutMs > 0 ? new AbortController() : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const answered = (async () => {
      const response = await this.options.post(frame, controller?.signal);
      const busy = await isRelayBusy(response);
      return { ok: response.ok, status: response.status, busy, retryAfter: busy ? retryAfterMs(response) : 0 };
    })();
    if (!controller) return answered;

    // Raced rather than left to the signal: an injected fetch may ignore it.
    const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        resolve(TIMED_OUT);
        controller.abort();
      }, timerMs(this.timeoutMs));
    });
    try {
      return await Promise.race([answered, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Host code runs in both hooks. A throw there must not stop the frames behind.
  private fail(error: RelaySendError): void {
    try {
      this.options.onError(error);
    } catch (thrown) {
      console.error("[relay] an onError handler threw", thrown);
    }
  }

  private sent(): void {
    try {
      this.options.onSent?.();
    } catch (thrown) {
      console.error("[relay] a listener threw", thrown);
    }
  }
}
