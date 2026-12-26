import { textResult, errorResult } from "../mcp/server";
import type { ToolHost } from "../mcp/tool-host";
import type { CallToolResult, JsonObject } from "../mcp/types";
import type { Bridge } from "./types";
import { oneLine } from "./text-safety";
import { wrapToolWithActivity } from "../presence/wrap-tool-with-activity";
import { pushUndoEntry } from "../undo/undo-stack";
import { ensureUndoToolsRegistered } from "../undo/undo-tools";

/**
 * Bridge for `@particle-academy/fancy-audio`: read measured signals, read the
 * capture state, and propose a modulation graph.
 *
 * ## What an agent cannot do here
 *
 * **No tool starts, restarts, resumes or requests a capture, and none turns on
 * sharing.** Listening to a person, and showing an agent what was heard, are
 * that person's decisions. `AUDIO_BRIDGE_TOOLS` is a closed list and the tests
 * hold it against `AUDIO_FORBIDDEN_TOOL_NAME`.
 *
 * ## When values are readable
 *
 * No audio ever passes through here, but level or silence alone can show that
 * somebody is present or speaking. So for a LIVE capture (a microphone, a shared
 * tab, an element playing a live stream) every measured value stays closed until
 * the person turned on sharing for that capture, which fancy-audio reports as
 * `state.sharing === "on"`. That covers signals, summaries, event counts and
 * modulation outputs. Anything this file does not recognise counts as closed.
 *
 * Nothing measured before the answer is given afterwards either: only readable
 * frames are kept, and the history is dropped, and the modulator reset, whenever
 * the source or the answer changes.
 *
 * The adapter is typed structurally, so this package does not depend on
 * fancy-audio. An `AudioInput`, `SIGNALS` and a `Modulator` fit as they are.
 */

/** The part of fancy-audio's `AudioInputState` that is read here. */
export type AudioStateLike = {
  status: string;
  source: { kind: string } | null;
  permission: string;
  capturing: boolean;
  /** "not-live", "off" or "on". Anything else counts as off. */
  sharing: string;
  mode: string | null;
  stopReason: string | null;
  error: { code: string } | null;
};

/** The part of an `AudioInput` that is used here. It has no `start` on purpose. */
export type AudioInputLike = {
  readonly state: AudioStateLike;
  readonly signals: ArrayLike<number>;
  on(type: "state" | "frame" | "onset" | "beat", listener: () => void): () => void;
};

export type AudioGraphResultLike =
  | { ok: true; graph: unknown }
  | { ok: false; errors: { path: string; message: string }[] };

/** The part of a `Modulator` that is used here. */
export type AudioModulatorLike = {
  /** The running graph, as a copy. */
  readonly graph: unknown;
  /** JSON Schema of the graph format. */
  readonly schema?: unknown;
  validate(graph: unknown): AudioGraphResultLike;
  /** Must keep the running graph when it answers `ok: false`. */
  replace(graph: unknown): AudioGraphResultLike;
  snapshot(): Record<string, number>;
  /** Forget envelopes, smoothing and output values. */
  reset(): void;
};

export type AudioBridgeAdapter = {
  /** Stable id for this input. Surfaces in activity logs. */
  id?: string;
  screenId?: string;
  input: AudioInputLike;
  /** Name to index: fancy-audio's `SIGNALS`. */
  signals: Readonly<Record<string, number>>;
  /** The modulator fed from this same `input`. Without it there are no modulation tools. */
  modulator?: AudioModulatorLike;
};

export type PendingAudioGraph = { id: string; graph: unknown; agentId: string };

export type AudioBridgeOptions = {
  adapter: AudioBridgeAdapter;
  agent?: { id: string; name?: string; color?: string };
  /**
   * Stage a proposed graph until a person confirms it with the returned bridge's
   * `confirm(id)`. Default true. No tool can confirm. With `false`, a valid graph
   * is used at once.
   */
  pendingMode?: boolean;
  /** A graph was proposed, confirmed, rejected or replaced by a newer proposal. */
  onPending?: (pending: PendingAudioGraph | null) => void;
  /** Longest summary window, in seconds. 1 to 300, default 30. */
  maxWindowSeconds?: number;
};

export type AudioBridge = Bridge & {
  /** The proposal that waits, if any. */
  pending(): PendingAudioGraph | null;
  /** Use a proposed graph. Wire it to a control only the person can use. False when it is gone or refused. */
  confirm(id: string): boolean;
  reject(id: string): boolean;
};

/** Every tool this bridge may ever register. */
export const AUDIO_BRIDGE_TOOLS = [
  "audio_capture_state",
  "audio_list_signals",
  "audio_read_signals",
  "audio_summarize_signals",
  "audio_get_modulation",
  "audio_replace_modulation",
  "audio_read_outputs",
] as const;

/** What a tool here must never be called, because it must never do it. */
export const AUDIO_FORBIDDEN_TOOL_NAME =
  /(^|_)(re)?(start|begin|open|resume|request|enable|unmute|listen|record|allow|grant|share|sharing|permission|microphone|mic|tab|confirm|approve|accept)(_|$)/i;

export const AUDIO_NOT_SHARED =
  "The person has not shared live audio, so there are no values to read. Only they can turn it on, in the app.";

const DEFAULT_AGENT = { id: "agent", name: "Agent", color: "#a855f7" };
const LIVE_KINDS = new Set(["microphone", "tab"]);
const BUCKET_SECONDS = 0.25;
const DEFAULT_WINDOW_SECONDS = 10;
const MAX_ERRORS_SHOWN = 10;

const round = (v: number) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0);

/** May measured values leave the page now? Closed for anything unknown. */
function readable(state: AudioStateLike): boolean {
  if (state.sharing === "on") return true;
  return state.sharing === "not-live" && !LIVE_KINDS.has(state.source?.kind ?? "");
}

type Bucket = {
  slot: number;
  frames: number;
  onsets: number;
  beats: number;
  min: Float32Array;
  max: Float32Array;
  sum: Float64Array;
};

/** Minimum, maximum and mean per quarter second, for a fixed number of them. */
class History {
  private buckets: Bucket[] = [];
  private current: Bucket | null = null;

  constructor(private readonly capacity: number) {}

  clear(): void {
    this.buckets = [];
    this.current = null;
  }

  frame(signals: ArrayLike<number>, time: number): void {
    const slot = Math.floor(time / BUCKET_SECONDS);
    // A clock that went back belongs to another recording.
    if (this.current && slot < this.current.slot) this.clear();
    if (!this.current || slot !== this.current.slot) {
      const n = signals.length;
      const old = this.buckets.length >= this.capacity ? this.buckets.shift() : undefined;
      const b: Bucket = old ?? { slot, frames: 0, onsets: 0, beats: 0, min: new Float32Array(n), max: new Float32Array(n), sum: new Float64Array(n) };
      b.slot = slot;
      b.frames = b.onsets = b.beats = 0;
      b.min.fill(Infinity);
      b.max.fill(-Infinity);
      b.sum.fill(0);
      this.buckets.push(b);
      this.current = b;
    }
    const b = this.current;
    b.frames++;
    for (let i = 0; i < signals.length; i++) {
      const v = signals[i];
      if (v < b.min[i]) b.min[i] = v;
      if (v > b.max[i]) b.max[i] = v;
      b.sum[i] += v;
    }
  }

  count(what: "onsets" | "beats"): void {
    if (this.current) this.current[what]++;
  }

  window(seconds: number): Bucket[] {
    const last = this.current;
    return last ? this.buckets.filter((b) => b.slot > last.slot - seconds / BUCKET_SECONDS) : [];
  }
}

/**
 * registerAudioBridge: MCP tools over one fancy-audio input and, when given, the
 * modulator it feeds. See the file header for what they refuse and why.
 */
export function registerAudioBridge(host: ToolHost, options: AudioBridgeOptions): AudioBridge {
  const { adapter } = options;
  const { input, modulator } = adapter;
  const agent = { ...DEFAULT_AGENT, ...(options.agent ?? {}) };
  const pendingMode = options.pendingMode ?? true;
  const maxWindow = options.maxWindowSeconds ?? 30;
  if (typeof maxWindow !== "number" || !(maxWindow >= 1 && maxWindow <= 300)) {
    throw new RangeError("registerAudioBridge: maxWindowSeconds must be a number from 1 to 300.");
  }
  const surfaceId = adapter.id ?? "audio";
  const bridgeId = `audio:${surfaceId}`;
  const disposers: Array<() => void> = [];

  // ─── What was measured, only while it was readable ───────────────────────

  const history = new History(Math.ceil(maxWindow / BUCKET_SECONDS) + 1);
  let epoch = "";

  /** Start over when the source or the answer about sharing changed. */
  const sync = () => {
    const { state } = input;
    const next = `${String(state.source?.kind ?? "none")}|${String(state.sharing)}`;
    if (next === epoch && state.status !== "requesting") return;
    epoch = next;
    history.clear();
    // Smoothing and envelopes remember what they heard before.
    if (readable(state)) modulator?.reset();
  };
  sync();

  disposers.push(
    input.on("state", sync),
    input.on("onset", () => {
      if (readable(input.state)) history.count("onsets");
    }),
    input.on("beat", () => {
      if (readable(input.state)) history.count("beats");
    }),
    input.on("frame", () => {
      sync();
      if (readable(input.state)) history.frame(input.signals, input.signals[adapter.signals.time] ?? 0);
    }),
  );

  /** Every tool that gives a measured or derived value goes through here. */
  const ifShared = (give: () => CallToolResult): CallToolResult => {
    sync();
    if (readable(input.state)) return give();
    return textResult(AUDIO_NOT_SHARED, { shared: false, reason: AUDIO_NOT_SHARED });
  };

  // ─── Tools ───────────────────────────────────────────────────────────────

  const reg = (
    name: (typeof AUDIO_BRIDGE_TOOLS)[number],
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    handler: (args: JsonObject) => CallToolResult,
    mutates?: { buildMeta: (result: CallToolResult) => Record<string, unknown> | undefined },
  ) => {
    const wrapped = async (args: JsonObject): Promise<CallToolResult> => {
      try {
        return handler(args ?? {});
      } catch (e) {
        return errorResult(e instanceof Error ? e.message : String(e));
      }
    };
    const final = mutates
      ? wrapToolWithActivity(wrapped as never, {
          toolName: name,
          agent,
          kind: "custom",
          screenId: adapter.screenId,
          resolveTarget: () => ({ kind: "custom", screenId: adapter.screenId, elementId: "modulation", label: surfaceId }),
          buildMeta: mutates.buildMeta,
        })
      : wrapped;
    disposers.push(
      host.registerTool(
        {
          name,
          description,
          inputSchema: { type: "object", properties: properties as Record<string, never>, required, additionalProperties: false },
        },
        final as never,
        { owner: bridgeId },
      ),
    );
  };

  const allNames = Object.keys(adapter.signals);
  const NAMES = {
    type: "array",
    items: { type: "string" },
    maxItems: Math.max(1, allNames.length),
    description: "Signal names from audio_list_signals. Without it: all except the single bands and pitch classes.",
  };

  const pick = (args: JsonObject): string[] => {
    const { names } = args;
    if (names === undefined) return allNames.filter((n) => !/^(band|onset)[.][0-9]|^chroma[.]/.test(n));
    if (!Array.isArray(names) || names.length === 0 || names.length > allNames.length) {
      throw new Error(`names must be a list of 1 to ${allNames.length} signal names.`);
    }
    const unknown = names.find((n) => typeof n !== "string" || !allNames.includes(n));
    if (unknown !== undefined) throw new Error(`There is no signal ${JSON.stringify(oneLine(unknown, 60))}. See audio_list_signals.`);
    return [...new Set(names as string[])];
  };

  const json = (value: Record<string, unknown>) => textResult(JSON.stringify(value), value);

  reg(
    "audio_capture_state",
    "Read whether audio input is on, from what kind of source, whether it captures a person live, and whether they shared its measured values. Gives no measured values. No tool can start audio or turn on sharing: ask the person.",
    {},
    [],
    () => {
      const { status, source, permission, capturing, sharing, mode, stopReason, error } = input.state;
      // Not the label: it can name the person's device or file.
      return json({
        status,
        source: source?.kind ?? null,
        permission,
        capturing,
        sharing,
        valuesReadable: readable(input.state),
        mode,
        stopReason,
        errorCode: error?.code ?? null,
      });
    },
  );

  reg(
    "audio_list_signals",
    "List the names of the signals that audio input measures, such as level.rms, tempo.bpm, band.low, onset.high, band.0. Names only, no values.",
    {},
    [],
    () => json({ signals: allNames, count: allNames.length }),
  );

  reg(
    "audio_read_signals",
    "Read the latest value of some signals. For a live capture this works only after the person shared it.",
    { names: NAMES },
    [],
    (args) => {
      const names = pick(args);
      return ifShared(() =>
        json({
          shared: true,
          status: input.state.status,
          values: Object.fromEntries(names.map((n) => [n, round(input.signals[adapter.signals[n]])])),
        }),
      );
    },
  );

  reg(
    "audio_summarize_signals",
    `Minimum, maximum and mean of some signals over the last seconds (up to ${maxWindow}), and how many onsets and beats there were. For a live capture this works only after the person shared it, and covers only the time since then.`,
    { names: NAMES, seconds: { type: "number", minimum: 1, maximum: maxWindow, description: `Window, default ${Math.min(DEFAULT_WINDOW_SECONDS, maxWindow)}.` } },
    [],
    (args) => {
      const names = pick(args);
      const seconds = args.seconds ?? Math.min(DEFAULT_WINDOW_SECONDS, maxWindow);
      if (typeof seconds !== "number" || !(seconds >= 1 && seconds <= maxWindow)) {
        throw new Error(`seconds must be a number from 1 to ${maxWindow}.`);
      }
      return ifShared(() => {
        const buckets = history.window(seconds);
        const frames = buckets.reduce((n, b) => n + b.frames, 0);
        const total = (what: "onsets" | "beats") => buckets.reduce((n, b) => n + b[what], 0);
        const summary = (n: string) => {
          const i = adapter.signals[n];
          return {
            min: round(Math.min(...buckets.map((b) => b.min[i]))),
            max: round(Math.max(...buckets.map((b) => b.max[i]))),
            mean: round(buckets.reduce((sum, b) => sum + b.sum[i], 0) / frames),
          };
        };
        return json({
          shared: true,
          seconds: frames ? (buckets[buckets.length - 1].slot - buckets[0].slot + 1) * BUCKET_SECONDS : 0,
          frames,
          onsets: total("onsets"),
          beats: total("beats"),
          signals: frames ? Object.fromEntries(names.map((n) => [n, summary(n)])) : {},
        });
      });
    },
  );

  // ─── Modulation ──────────────────────────────────────────────────────────

  let waiting: PendingAudioGraph | null = null;
  let proposals = 0;
  const setWaiting = (next: PendingAudioGraph | null) => {
    waiting = next;
    options.onPending?.(next);
  };

  /** Use a graph, with an undo entry. Gives the refusal, or null. */
  const applyGraph = (graph: unknown): string | null => {
    const before = modulator!.graph;
    const result = modulator!.replace(graph);
    if (!result.ok) return explain(result.errors);
    const after = result.graph;
    const put = (g: unknown) => {
      const r = modulator!.replace(g);
      if (!r.ok) throw new Error(explain(r.errors));
    };
    pushUndoEntry(agent.id, {
      timestamp: Date.now(),
      bridgeId,
      action: "audio_replace_modulation",
      label: "Replaced the modulation graph",
      undo: () => put(before),
      redo: () => put(after),
    });
    return null;
  };

  if (modulator) {
    ensureUndoToolsRegistered(host, { defaultAgentId: agent.id });

    reg(
      "audio_get_modulation",
      "Read the graph that turns signals into named outputs, and with schema: true the JSON Schema to write one. Gives no measured values.",
      { schema: { type: "boolean", description: "Also give the JSON Schema. Default false." } },
      [],
      (args) =>
        json({
          graph: modulator.graph,
          pendingId: waiting?.id ?? null,
          ...(args.schema === true ? { schema: modulator.schema ?? null } : {}),
        }),
    );

    reg(
      "audio_replace_modulation",
      pendingMode
        ? "Propose another modulation graph. It is checked, then waits until the person confirms it in the app; no tool can confirm it. A newer proposal takes the place of one that waits. An invalid graph is refused with the path of each error."
        : "Use another modulation graph at once. An invalid graph is refused with the path of each error, and the running one goes on. Undo with agent_undo.",
      { graph: { type: "object", description: "The whole graph. See audio_get_modulation with schema: true." } },
      ["graph"],
      (args) => {
        const checked = modulator.validate(args.graph);
        if (!checked.ok) return errorResult(`The graph is invalid, and the running one is unchanged. ${explain(checked.errors)}`);
        if (pendingMode) {
          // The checked copy, so nothing can change between the check and the confirmation.
          setWaiting({ id: `graph-${++proposals}`, graph: checked.graph, agentId: agent.id });
          return json({ staged: true, pendingId: waiting!.id, note: "It waits for the person to confirm it in the app." });
        }
        const refused = applyGraph(checked.graph);
        return refused ? errorResult(`The graph was refused. ${refused}`) : json({ staged: false, applied: true });
      },
      { buildMeta: (result) => result.structuredContent as Record<string, unknown> | undefined },
    );

    reg(
      "audio_read_outputs",
      "Read the latest values of the modulation outputs. They follow the audio, so for a live capture this works only after the person shared it.",
      {},
      [],
      () =>
        ifShared(() =>
          json({ shared: true, outputs: Object.fromEntries(Object.entries(modulator.snapshot()).map(([n, v]) => [n, round(v)])) }),
        ),
    );
  }

  return {
    id: bridgeId,
    title: "Audio",
    pending: () => waiting,
    confirm: (id) => {
      if (!waiting || waiting.id !== id) return false;
      const { graph } = waiting;
      setWaiting(null);
      return applyGraph(graph) === null;
    },
    reject: (id) => {
      if (!waiting || waiting.id !== id) return false;
      setWaiting(null);
      return true;
    },
    dispose: () => {
      disposers.forEach((d) => d());
      history.clear();
      waiting = null;
    },
  };
}

function explain(errors: { path: string; message: string }[]): string {
  const shown = errors.slice(0, MAX_ERRORS_SHOWN).map((e) => oneLine(`${e.path}: ${e.message}`, 240));
  const more = errors.length - shown.length;
  return shown.join(" ") + (more > 0 ? ` And ${more} more.` : "");
}
