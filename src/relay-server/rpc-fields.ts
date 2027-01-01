/** Locate fields in already validated JSON without re-encoding unrelated values. */
export type Span = { start: number; end: number };
export type RpcFrame = { raw: string; fields: Map<string, Span> };

function space(raw: string, at: number): number {
  while (at < raw.length && whitespace(raw[at]!)) at++;
  return at;
}

function whitespace(char: string): boolean { return char === " " || char === "\t" || char === "\r" || char === "\n"; }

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
    else if (depth === 0 && (char === "," || whitespace(char!))) return i;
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

export function rpcFrames(payload: string): { batch: boolean; frames: Iterable<RpcFrame> } {
  const raw = payload.trim();
  const batch = raw[0] === "[";
  function* frames(): Generator<RpcFrame> {
    if (!batch) { yield { raw, fields: fields(raw) }; return; }
    let at = 1;
    for (;;) {
      at = space(raw, at); if (raw[at] === "]") break;
      const end = endOf(raw, at); const frame = raw.slice(at, end); yield { raw: frame, fields: fields(frame) };
      at = space(raw, end); if (raw[at++] === "]") break;
    }
  }
  return { batch, frames: frames() };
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
  const negative = raw[0] === "-"; const start = negative ? 1 : 0;
  if (raw.charCodeAt(start) < 48 || raw.charCodeAt(start) > 57 || start === raw.length) throw new Error("invalid_request_id");
  let exponentAt = raw.indexOf("e", start); if (exponentAt < 0) exponentAt = raw.indexOf("E", start);
  const end = exponentAt < 0 ? raw.length : exponentAt;
  const dot = raw.indexOf(".", start);
  const fraction = dot >= 0 && dot < end ? end - dot - 1 : 0;
  const digits = fraction > 0 ? raw.slice(start, dot) + raw.slice(dot + 1, end) : raw.slice(start, end);
  let first = 0; while (first < digits.length && digits[first] === "0") first++;
  if (first === digits.length) return "n:0";
  let last = digits.length; while (last > first && digits[last - 1] === "0") last--;
  const exponent = addExponent(exponentAt < 0 ? "0" : raw.slice(exponentAt + 1), digits.length - last - fraction);
  return `n:${negative ? "-" : ""}${digits.slice(first, last)}e${exponent}`;
}

/** Decimal exponents may themselves be very long. Work on their digits once. */
function addExponent(raw: string, amount: number): string {
  const negative = raw[0] === "-"; let first = raw[0] === "-" || raw[0] === "+" ? 1 : 0;
  while (first < raw.length && raw[first] === "0") first++;
  const digits = raw.slice(first) || "0";
  if (amount === 0) return digits === "0" ? "0" : `${negative ? "-" : ""}${digits}`;
  if (digits === "0") return String(amount);
  const other = String(Math.abs(amount)); const otherNegative = amount < 0;
  if (negative === otherNegative) return `${negative ? "-" : ""}${addDigits(digits, other)}`;
  const comparison = digits.length === other.length ? (digits === other ? 0 : digits > other ? 1 : -1) : digits.length > other.length ? 1 : -1;
  if (comparison === 0) return "0";
  return comparison > 0 ? `${negative ? "-" : ""}${subtractDigits(digits, other)}` : `${otherNegative ? "-" : ""}${subtractDigits(other, digits)}`;
}

function addDigits(first: string, second: string): string {
  const result: string[] = []; let a = first.length - 1; let b = second.length - 1; let carry = 0;
  while (a >= 0 || b >= 0 || carry) {
    const value = (a >= 0 ? first.charCodeAt(a--) - 48 : 0) + (b >= 0 ? second.charCodeAt(b--) - 48 : 0) + carry;
    result.push(String(value % 10)); carry = value >= 10 ? 1 : 0;
  }
  return result.reverse().join("");
}

function subtractDigits(first: string, second: string): string {
  const result: string[] = []; let b = second.length - 1; let borrow = 0;
  for (let a = first.length - 1; a >= 0; a--) {
    let value = first.charCodeAt(a) - 48 - borrow - (b >= 0 ? second.charCodeAt(b--) - 48 : 0);
    borrow = value < 0 ? 1 : 0; if (borrow) value += 10; result.push(String(value));
  }
  while (result.length > 1 && result[result.length - 1] === "0") result.pop();
  return result.reverse().join("");
}
