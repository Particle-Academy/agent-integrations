import type { RelayBroker } from "../core";

/** A scripted host echoes the id it actually receives, including broker wire ids. */
export async function forwardedId(broker: RelayBroker, session: string, token: string): Promise<string | number> {
  const page = broker.subscribe(session, token, "inbound");
  if (!page.ok) throw new Error(page.reason);
  try {
    for await (const raw of page.frames) {
      const frame = JSON.parse(raw) as { method?: string; id?: string | number };
      if (typeof frame.method === "string" && frame.id !== undefined) return frame.id;
    }
    throw new Error("The host received no request");
  } finally { page.unsubscribe(); }
}

export async function forwardedReply(broker: RelayBroker, session: string, token: string, response: string): Promise<string> {
  return JSON.stringify({ ...JSON.parse(response) as object, id: await forwardedId(broker, session, token) });
}
