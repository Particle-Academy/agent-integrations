import { oneLineResult } from "./text-safety";

/** Text lengths use UTF-16 code units, with surrogate pairs kept whole. Counts
 * headings and areas are item counts. Missing settings use the line's defaults;
 * other values must be non-negative safe integers. */
export type NavigationTextLimits = {
  url: number;
  title: number;
  role: number;
  label: number;
  heading: number;
  text: number;
  error: number;
  headings: number;
  areas: number;
};

export const NAVIGATION_TEXT_DEFAULTS: Readonly<NavigationTextLimits> = { url: 8192, title: 1024, role: 40, label: 1024, heading: 1024, text: 262144, error: 300, headings: 512, areas: 20 };

export function navigationTextLimits(options?: Partial<NavigationTextLimits>): NavigationTextLimits {
  const result = { ...NAVIGATION_TEXT_DEFAULTS };
  for (const key of Object.keys(result) as (keyof NavigationTextLimits)[]) {
    const value = options?.[key]; if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid navigation text limit: ${key}`);
    result[key] = value;
  }
  return result;
}

export type NavigationReadout = { title: string; text: string; headings: Array<{ level: number; text: string }>; truncated?: boolean };

export function renderReadout(read: string | NavigationReadout, limits: NavigationTextLimits): { value: string; truncated: boolean } {
  if (typeof read === "string") return oneLineResult(read, limits.text);
  const title = oneLineResult(read.title, limits.title); const text = oneLineResult(read.text, limits.text);
  const rawHeadings = Array.isArray(read.headings) ? read.headings : [];
  let truncated = read.truncated === true || title.truncated || text.truncated || rawHeadings.length > limits.headings;
  const headings = rawHeadings.slice(0, limits.headings).map((heading) => {
    const line = oneLineResult(heading?.text, limits.heading); truncated ||= line.truncated;
    return `H${Math.min(6, Math.max(1, Math.trunc(Number(heading?.level)) || 1))}: ${line.value}`;
  });
  return { value: [title.value, ...headings, "", text.value].join("\n"), truncated };
}
