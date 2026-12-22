import { isValidRef } from "./engine";
import type { Ref } from "./types";

/**
 * The private channel of one participant, where the server says a session they requested
 * went live (`cowork.activated`). The same name the servers build: letters, digits and
 * `_@,.;-` stand as they are; every other character of the ref is `=` and two hex digits
 * per UTF-8 byte, so `user:1` is `user=3A1`. A server that answers a start or request with
 * `channel` has already said it; use this when you subscribe without that answer.
 *
 * With Laravel Echo: `echo.private(participantChannel(ref).slice("private-".length))`.
 */
export function participantChannel(ref: Ref): string {
  if (!isValidRef(ref) || /\p{Cs}/u.test(ref)) throw new TypeError("Invalid ref.");
  const name = Array.from(new TextEncoder().encode(ref), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9_@,.;-]/.test(char) ? char : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  });
  return `private-cowork.participant.${name.join("")}`;
}
