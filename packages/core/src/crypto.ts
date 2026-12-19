import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Envelope encryption for customer secrets (spec 12): each secret gets its own data key (DEK); the DEK is
 * wrapped by a key-management service. `LocalKms` wraps with a master key from the environment for local
 * and self-hosted use; a cloud KMS adapter implements the same two calls.
 */
export interface Kms {
  readonly keyId: string;
  wrap(dek: Buffer): Promise<string>;
  unwrap(wrapped: string): Promise<Buffer>;
}

const seal = (key: Buffer, plain: Buffer) => {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
};
const open = (key: Buffer, sealed: string) => {
  const raw = Buffer.from(sealed, "base64");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
};

export class LocalKms implements Kms {
  readonly keyId: string;
  private master: Buffer;
  constructor(masterKey = process.env.SILMAS_MASTER_KEY ?? "") {
    // a key id names a key in a cloud KMS; it is not secret, so it is never used as key material
    if (!masterKey && process.env.KMS_KEY_ID)
      // older deployments kept the key material in KMS_KEY_ID: say exactly how to keep their secrets readable
      throw new Error("KMS_KEY_ID is no longer read as the master key. Set SILMAS_MASTER_KEY to the same value to keep existing secrets readable");
    if (!masterKey) throw new Error("SILMAS_MASTER_KEY is required to store secrets");
    if (masterKey.length < 32) console.warn("SILMAS_MASTER_KEY is shorter than 32 characters; use a long random value");
    this.master = createHash("sha256").update(masterKey).digest();
    this.keyId = `local:${createHash("sha256").update(this.master).digest("hex").slice(0, 12)}`;
  }
  async wrap(dek: Buffer) {
    return seal(this.master, dek);
  }
  async unwrap(wrapped: string) {
    return open(this.master, wrapped);
  }
}

export interface SealedSecret {
  ciphertext: string;
  dekWrapped: string;
  kmsKeyId: string;
}

export async function sealSecret(kms: Kms, plaintext: string): Promise<SealedSecret> {
  const dek = randomBytes(32);
  return { ciphertext: seal(dek, Buffer.from(plaintext, "utf8")), dekWrapped: await kms.wrap(dek), kmsKeyId: kms.keyId };
}

export async function openSecret(kms: Kms, s: Pick<SealedSecret, "ciphertext" | "dekWrapped">): Promise<string> {
  return open(await kms.unwrap(s.dekWrapped), s.ciphertext).toString("utf8");
}

/** HMAC-SHA256 signature in the `sha256=<hex>` form used by GitHub and Silmas webhooks. */
export const hmacSha256 = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

export function verifyHmacSha256(secret: string, body: string, signature: string | null | undefined): boolean {
  if (!signature) return false;
  const want = Buffer.from(hmacSha256(secret, body));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Opaque API tokens: shown once, stored as a SHA-256 hash. */
export const newApiToken = () => `slm_${randomBytes(24).toString("base64url")}`;
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
