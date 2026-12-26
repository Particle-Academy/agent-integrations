// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { request } from "node:http";
import { call, register, startRelay, TOKEN, type RunningRelay } from "./http";

let running: RunningRelay | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});
const SESSION = "header-session";
const FRAME = JSON.stringify({ jsonrpc: "2.0", method: "notifications/example" });

async function ready(options = {}) {
  running = await startRelay(options);
  await register(running.base, SESSION);
  return `${running.base}/${SESSION}`;
}

async function duplicate(url: string, values: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { Authorization: values } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

async function streamStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
      resolve(res.statusCode ?? 0);
      res.destroy();
    });
    req.on("error", reject);
    req.end();
  });
}

describe("session Bearer authentication", () => {
  it.each(["inbox", "outbox", "poll", "events", "unregister"])("accepts the header on %s with no token in the address", async (route) => {
    const base = await ready();
    if (route === "events") {
      expect(await streamStatus(`${base}/events`)).toBe(200);
      return;
    }
    const result = await call(`${base}/${route}?wait=0`, {
      method: ["inbox", "outbox", "unregister"].includes(route) ? "POST" : "GET",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: ["inbox", "outbox"].includes(route) ? FRAME : undefined,
    });
    expect(result.status).toBe(200);
  });

  it("marks a wrong header token as Bearer and exposes the challenge through CORS", async () => {
    const base = await ready();
    const result = await call(`${base}/poll?wait=0`, { headers: { authorization: "Bearer wrong-token", origin: "https://example.test" } });
    expect(result.status).toBe(401);
    expect(result.headers["www-authenticate"]).toBe("Bearer");
    expect(String(result.headers["access-control-expose-headers"]).toLowerCase()).toContain("www-authenticate");
    expect(result.headers["access-control-allow-origin"]).toBe("*");
    expect(result.body).not.toContain("wrong-token");
    expect(result.body).not.toContain(base);
  });

  it("allows Authorization in an existing origin's preflight", async () => {
    const base = await ready({ corsAllowOrigin: "https://example.test" });
    const result = await call(`${base}/poll`, { method: "OPTIONS", headers: { origin: "https://example.test", "access-control-request-headers": "authorization" } });
    expect(result.status).toBe(204);
    expect(result.headers["access-control-allow-origin"]).toBe("https://example.test");
    expect(String(result.headers["access-control-allow-headers"]).toLowerCase()).toContain("authorization");
  });

  it.each(["", "Bearer", "Bearer ", "Basic another-token", `Bearer ${TOKEN}, Bearer ${TOKEN}`])("refuses a malformed header even with a valid query token: %j", async (authorization) => {
    const base = await ready();
    const result = await call(`${base}/poll?token=${TOKEN}&wait=0`, { headers: { authorization } });
    expect(result.status).toBe(401);
    expect(result.headers["www-authenticate"]).toBe("Bearer");
  });

  it("refuses repeated Authorization fields even when both are correct", async () => {
    const base = await ready();
    expect(await duplicate(`${base}/poll?token=${TOKEN}&wait=0`, [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`])).toBe(401);
  });

  it.each([[TOKEN, "different-token"], ["different-token", TOKEN]])("refuses conflicting header and query tokens", async (header, query) => {
    const base = await ready();
    const result = await call(`${base}/poll?token=${query}&wait=0`, { headers: { authorization: `Bearer ${header}` } });
    expect(result.status).toBe(401);
  });

  it("accepts identical header and query values while older query clients remain allowed", async () => {
    const base = await ready();
    expect((await call(`${base}/poll?token=${TOKEN}&wait=0`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    expect((await call(`${base}/poll?token=${TOKEN}&wait=0`)).status).toBe(200);
  });

  it("can forbid every query token while accepting header-only clients", async () => {
    const base = await ready({ allowQueryTokens: false });
    expect((await call(`${base}/poll?token=${TOKEN}&wait=0`)).status).toBe(401);
    expect((await call(`${base}/poll?token=${TOKEN}&wait=0`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(401);
    expect((await call(`${base}/poll?wait=0`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
  });
});
