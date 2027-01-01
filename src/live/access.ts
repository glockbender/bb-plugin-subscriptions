import type { SessionPlace } from "./session.js";

export const ACCESS_CHANGED = "Claude keeps the access a thread was started with. Start a new thread to change it.";

export function accessOf({ full, forbidden }: SessionPlace) {
  return JSON.stringify({ full, forbidden: [...new Set(forbidden)].sort() });
}
