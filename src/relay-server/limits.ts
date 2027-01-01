import type { RelayBrokerOptions } from "./core";

const limits = {
  maxPendingRequests: ["--max-pending-requests", "MAX_PENDING_REQUESTS", 1000],
  maxTotalPendingRequests: ["--max-total-pending-requests", "MAX_TOTAL_PENDING_REQUESTS", 10000],
  maxPendingRequestBytes: ["--max-pending-request-bytes", "MAX_PENDING_REQUEST_BYTES", 1048576],
  maxTotalPendingRequestBytes: ["--max-total-pending-request-bytes", "MAX_TOTAL_PENDING_REQUEST_BYTES", 33554432],
  pendingRequestTtlMs: ["--pending-request-ttl-ms", "PENDING_REQUEST_TTL_MS", 14400000],
  maxQueuedBytesPerSession: ["--max-queued-bytes-per-session", "MAX_QUEUED_BYTES_PER_SESSION", 1048576],
  maxQueuedBytes: ["--max-queued-bytes", "MAX_QUEUED_BYTES", 33554432],
} as const;
type Key = keyof typeof limits;

/** Extract additive limit flags; leave the existing CLI's other settings alone. */
export function parseRelayLimits(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): { argv: string[]; options: RelayBrokerOptions } {
  const flags: Partial<Record<Key | "requireClientLabel", string>> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const key = arg === "--require-client-label" ? "requireClientLabel" : (Object.keys(limits) as Key[]).find((key) => limits[key][0] === arg);
    if (key === undefined) { rest.push(arg); continue; }
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    flags[key] = value;
  }
  const strict = flags.requireClientLabel ?? (env.REQUIRE_CLIENT_LABEL || "false");
  if (strict !== "true" && strict !== "false") throw new Error("Invalid --require-client-label: expected true or false");
  const options: RelayBrokerOptions = { requireClientLabel: strict === "true" };
  for (const key of Object.keys(limits) as Key[]) {
    const [flag, variable, fallback] = limits[key]; const value = Number(flags[key] ?? (env[variable] || fallback));
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${flag}: expected a non-negative safe integer`);
    options[key] = value;
  }
  return { argv: rest, options };
}
