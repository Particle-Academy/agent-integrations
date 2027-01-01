import { describe, expect, it } from "vitest";
import { parseRelayArgs } from "../args";

describe("pending routing settings", () => {
  it("exposes separate session and broker defaults", () => {
    const result = parseRelayArgs([], {});
    expect(result.ok && result.config).toMatchObject({ maxPendingRequests: 1000, maxTotalPendingRequests: 10000, maxPendingRequestBytes: 1048576, maxTotalPendingRequestBytes: 33554432, pendingRequestTtlMs: 14400000 });
  });

  it("accepts total limits from env and lets explicit flags win", () => {
    const env = { MAX_TOTAL_PENDING_REQUESTS: "8000", MAX_TOTAL_PENDING_REQUEST_BYTES: "16777216" };
    const result = parseRelayArgs(["--max-total-pending-requests", "6000", "--max-total-pending-request-bytes", "8388608"], env);
    expect(result.ok && result.config).toMatchObject({ maxTotalPendingRequests: 6000, maxTotalPendingRequestBytes: 8388608 });
    const fallback = parseRelayArgs([], env);
    expect(fallback.ok && fallback.config).toMatchObject({ maxTotalPendingRequests: 8000, maxTotalPendingRequestBytes: 16777216 });
  });

  it.each(["-1", "1.5", "NaN", "Infinity", "9007199254740992"])("refuses an invalid broker total %s", (value) => {
    expect(parseRelayArgs(["--max-total-pending-requests", value], {}).ok).toBe(false);
    expect(parseRelayArgs([], { MAX_TOTAL_PENDING_REQUEST_BYTES: value }).ok).toBe(false);
  });
});
