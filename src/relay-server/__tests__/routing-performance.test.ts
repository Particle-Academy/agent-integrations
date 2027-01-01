// @vitest-environment node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const worker = fileURLToPath(new URL("./routing-performance-worker.mjs", import.meta.url));
function measure(mode: string, size: number, pattern: string) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=256", worker, resolve("dist/relay-server.js"), mode, String(size), pattern], { timeout: 5000, encoding: "utf8", maxBuffer: 1024 * 1024 });
  expect(result.error, `${mode}/${pattern}/${size}: ${result.error?.message ?? result.stderr}`).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { operationMs: number; requestMs: number; count: number };
}

describe.each(["requests", "responses", "cancel", "progress"])("bounded routing work: %s", (mode) => {
  it("H: processes a 20,000-item batch with linear growth", () => {
    const small = measure(mode, 10000, "batch"); const large = measure(mode, 20000, "batch");
    expect(large.count).toBe(20000); expect(large.operationMs).toBeLessThan(2000);
    expect(large.operationMs).toBeLessThan(Math.max(200, small.operationMs * 3.5));
  }, 15000);

  it.each(["coefficient", "exponent"])("I: processes one MiB of numeric id text (%s) with linear growth", (pattern) => {
    const small = measure(mode, 512 * 1024, pattern); const large = measure(mode, 1024 * 1024, pattern);
    expect(large.count).toBe(1); expect(large.requestMs).toBeLessThan(2000); expect(large.operationMs).toBeLessThan(2000);
    expect(large.requestMs).toBeLessThan(Math.max(200, small.requestMs * 3.5));
    expect(large.operationMs).toBeLessThan(Math.max(200, small.operationMs * 3.5));
  }, 15000);
});
