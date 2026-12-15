import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Sortable, prefixed IDs such as run_01JD8K2... (time-ordered like ULID). */
export function newId(prefix: string): string {
  let t = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = randomBytes(10);
  let r = "";
  for (const b of rand) r += ALPHABET[b % 32];
  return `${prefix}_${time}${r}`;
}
