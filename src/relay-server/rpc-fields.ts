/** Locate fields in already validated JSON without re-encoding unrelated values. */
export type Span = { start: number; end: number };
export type RpcFrame = { raw: string; fields: Map<string, Span> };

function space(raw: string, at: number): number {
  while (/\s/.test(raw[at] ?? "") && at < raw.length) at++;
  return at;
}

function endOf(raw: string, at: number): number {
  let depth = 0; let quoted = false;
  for (let i = at; i < raw.length; i++) {
    const char = raw[i];
    if (quoted) {
      if (char === "\\") i++;
      else if (char === '"') { quoted = false; if (depth === 0) return i + 1; }
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") { if (--depth === 0) return i + 1; if (depth < 0) return i; }
    else if (depth === 0 && (char === "," || /\s/.test(char!))) return i;
  }
  return raw.length;
}

export function fields(raw: string): Map<string, Span> {
  const found = new Map<string, Span>(); let at = space(raw, 0);
  if (raw[at++] !== "{") return found;
  for (;;) {
    at = space(raw, at); if (raw[at] === "}") break;
    const keyEnd = endOf(raw, at); const key = JSON.parse(raw.slice(at, keyEnd)) as string;
    at = space(raw, keyEnd) + 1; at = space(raw, at);
    const end = endOf(raw, at); found.set(key, { start: at, end });
    at = space(raw, end); if (raw[at++] === "}") break;
  }
  return found;
}

export function rpcFrames(payload: string): { batch: boolean; frames: RpcFrame[] } {
  const raw = payload.trim(); if (raw[0] !== "[") return { batch: false, frames: [{ raw, fields: fields(raw) }] };
  const frames: RpcFrame[] = []; let at = 1;
  for (;;) {
    at = space(raw, at); if (raw[at] === "]") break;
    const end = endOf(raw, at); const frame = raw.slice(at, end); frames.push({ raw: frame, fields: fields(frame) });
    at = space(raw, end); if (raw[at++] === "]") break;
  }
  return { batch: true, frames };
}

export function field(frame: RpcFrame, name: string): string | undefined {
  const span = frame.fields.get(name); return span ? frame.raw.slice(span.start, span.end) : undefined;
}

export function nested(frame: RpcFrame, ...path: string[]): Span | undefined {
  let start = 0; let end = frame.raw.length;
  for (const name of path) {
    const span = fields(frame.raw.slice(start, end)).get(name); if (!span) return;
    end = start + span.end; start += span.start;
  }
  return { start, end };
}

export function replace(frame: RpcFrame, edits: { span: Span; value: string }[]): string {
  let raw = frame.raw;
  for (const { span, value } of edits.sort((a, b) => b.span.start - a.span.start)) raw = raw.slice(0, span.start) + value + raw.slice(span.end);
  return raw;
}

/** JSON-RPC ids preserve their type and exact decimal value, even above 2^53. */
export function idKey(raw: string): string {
  if (raw[0] === '"') return `s:${JSON.parse(raw) as string}`;
  if (raw === "null") return "null";
  const number = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!number) throw new Error("invalid_request_id");
  let digits = (number[2]! + (number[3] ?? "")).replace(/^0+/, "");
  if (!digits) return "n:0";
  let exponent = BigInt(number[4] ?? "0") - BigInt((number[3] ?? "").length);
  const tail = /0+$/.exec(digits)?.[0].length ?? 0;
  if (tail) { digits = digits.slice(0, -tail); exponent += BigInt(tail); }
  return `n:${number[1]}${digits}e${exponent}`;
}
