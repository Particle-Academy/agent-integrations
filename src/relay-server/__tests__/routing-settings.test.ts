import { describe, expect, it } from "vitest";
import { parseRelayLimits } from "../limits";

describe("relay CLI limits", () => {
  it("defaults the strict switch off and keeps four-hour pending calls", () => {
    expect(parseRelayLimits([], {}).options).toMatchObject({ requireClientLabel: false, maxPendingRequests: 1000, maxTotalPendingRequests: 10000, maxPendingRequestBytes: 1048576, maxTotalPendingRequestBytes: 33554432, pendingRequestTtlMs: 14400000 });
  });

  it("reads every bound from env and lets flags win without consuming old flags", () => {
    const result = parseRelayLimits(["--port", "9000", "--require-client-label", "true", "--max-total-pending-requests", "6000", "--max-queued-bytes", "8192"], { MAX_TOTAL_PENDING_REQUESTS: "8000", MAX_PENDING_REQUEST_BYTES: "2048", MAX_TOTAL_PENDING_REQUEST_BYTES: "16384", MAX_PENDING_REQUESTS: "15", PENDING_REQUEST_TTL_MS: "60000", MAX_QUEUED_BYTES_PER_SESSION: "4096" });
    expect(result.argv).toEqual(["--port", "9000"]);
    expect(result.options).toEqual({ requireClientLabel: true, maxPendingRequests: 15, maxTotalPendingRequests: 6000, maxPendingRequestBytes: 2048, maxTotalPendingRequestBytes: 16384, pendingRequestTtlMs: 60000, maxQueuedBytesPerSession: 4096, maxQueuedBytes: 8192 });
  });

  it.each(["-1", "1.5", "NaN", "Infinity", "9007199254740992"])("refuses an invalid limit %s", (value) => {
    expect(() => parseRelayLimits(["--max-total-pending-requests", value], {})).toThrow(/Invalid/);
    expect(() => parseRelayLimits([], { MAX_TOTAL_PENDING_REQUEST_BYTES: value })).toThrow(/Invalid/);
  });

  it("refuses a missing value and a non-boolean strict switch", () => {
    expect(() => parseRelayLimits(["--max-pending-requests"], {})).toThrow();
    expect(() => parseRelayLimits(["--require-client-label", "maybe"], {})).toThrow();
  });
});
