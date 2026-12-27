// @vitest-environment node
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("opens, posts and unregisters from a packed app that installs only agent-integrations", () => {
  const output = execFileSync(process.execPath, ["scripts/test-relay-packed-install.mjs"], {
    cwd: resolve(__dirname, "../../.."), encoding: "utf8", stdio: "pipe", timeout: 120_000,
  });
  expect(JSON.parse(output)).toMatchObject({ onlyDependency: "@particle-academy/agent-integrations", headerCapableRelay: true, received: true, posted: true, unregistered: true });
}, 125_000);
