// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { MicroMcpServer, textResult } from "../server";
import { attachInProcess, attachRelay } from "../transports";
import { attachStdio } from "../stdio";

/** After `close()` a transport runs no tool, says nothing, and is off its server. */

function serverWithTool(act: () => unknown = () => {}) {
  const server = new MicroMcpServer({ info: { name: "t", version: "1" } });
  const ran = vi.fn();
  server.registerTool({ name: "act", description: "", inputSchema: { type: "object" } }, async () => {
    ran();
    await act();
    return textResult("done");
  });
  return { server, ran };
}
const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "act" } } as const;
const note = { jsonrpc: "2.0", method: "notifications/x" } as const;

describe("RelayTransport", () => {
  it("runs nothing, sends nothing and closes once", async () => {
    const { server, ran } = serverWithTool();
    const sendToRemote = vi.fn();
    const onClose = vi.fn();
    const transport = attachRelay(server, { sendToRemote, onClose });
    transport.close();
    transport.close();
    await transport.deliverFromRemote(call);
    server.notify(note);
    transport.send(note);
    expect(ran).not.toHaveBeenCalled();
    expect(sendToRemote).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not send the answer of a call that finishes after close()", async () => {
    let finish!: () => void;
    const { server } = serverWithTool(() => new Promise<void>((r) => (finish = r)));
    const sendToRemote = vi.fn();
    const transport = attachRelay(server, { sendToRemote });
    const running = transport.deliverFromRemote(call);
    transport.close();
    finish();
    await running;
    expect(sendToRemote).not.toHaveBeenCalled();
  });

  it("can be bound again on purpose", async () => {
    const { server, ran } = serverWithTool();
    const transport = attachRelay(server, { sendToRemote: vi.fn() });
    transport.close();
    transport.bindServer(server);
    server.attach(transport);
    await transport.deliverFromRemote(call);
    expect(ran).toHaveBeenCalledTimes(1);
  });
});

describe("InProcessTransport", () => {
  it("runs nothing after close(), and is off the server", async () => {
    const { server, ran } = serverWithTool();
    const transport = attachInProcess(server);
    transport.close();
    const send = vi.spyOn(transport, "send");
    await transport.deliver(call);
    server.notify(note);
    expect(ran).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("StdioTransport", () => {
  it("does not serve the rest of a chunk once it is closed", async () => {
    const { server, ran } = serverWithTool(() => transport.close());
    let data!: (chunk: unknown) => void;
    const input = {
      on: (event: string, listener: (chunk: unknown) => void) => void (event === "data" && (data = listener)),
      removeListener: () => {},
    };
    const write = vi.fn();
    const transport = attachStdio(server, { input: input as never, output: { write } });
    data(`${JSON.stringify(call)}\n${JSON.stringify({ ...call, id: 2 })}\n`);
    await new Promise((r) => setTimeout(r, 10));
    expect(ran).toHaveBeenCalledTimes(1);
    const send = vi.spyOn(transport, "send");
    server.notify(note);
    expect(send).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
});
