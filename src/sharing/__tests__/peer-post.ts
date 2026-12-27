export type PeerPostOptions = {
  baseUrl: string;
  session: string;
  token: string;
  sendPath?: string;
  fetchImpl?: typeof fetch;
};

/** The injected peer's HTTP boundary, leaving the production sender under test. */
export const peerPost = (options: PeerPostOptions) => (body: string, signal?: AbortSignal): Promise<Response> =>
  (options.fetchImpl ?? fetch)(`${options.baseUrl}/${encodeURIComponent(options.session)}/${options.sendPath ?? "outbox"}`, {
    method: "POST", body, signal, redirect: "manual",
    headers: { "content-type": "application/json", authorization: `Bearer ${options.token}` },
  });

/** The injected peer's explicit teardown boundary. Auth negotiation is tested with the real peer separately. */
export const peerUnregister = (options: PeerPostOptions) => async (extra?: HeadersInit): Promise<void> => {
  const headers = new Headers(extra);
  headers.set("authorization", `Bearer ${options.token}`);
  await (options.fetchImpl ?? fetch)(`${options.baseUrl}/${encodeURIComponent(options.session)}/unregister`, {
    method: "POST", redirect: "manual", headers,
  }).catch(() => {});
};
