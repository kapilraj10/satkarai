import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { z } from "zod";

export const credentials = z
  .object({
    email: z.string().trim().email().max(254).toLowerCase(),
    password: z.string().min(12).max(128),
  })
  .strict();
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export async function hash(
  password: string,
  salt = randomBytes(16).toString("hex"),
) {
  const key = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 32768, maxmem: 64 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    ),
  );
  return salt + "." + key.toString("hex");
}
export async function matches(password: string, stored: string) {
  const candidate = await hash(password, stored.split(".")[0]);
  return timingSafeEqual(Buffer.from(candidate), Buffer.from(stored));
}
