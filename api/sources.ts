import { z } from "zod";
const label = z
  .string()
  .normalize("NFKC")
  .trim()
  .min(1)
  .max(180)
  .transform((v) => v.replace(/\s+/gu, " "));
const source = z
  .string()
  .trim()
  .max(1500)
  .transform((input, ctx) => {
    try {
      const url = new URL(input);
      const domains = (process.env.PUBLIC_SOURCE_HOSTS ?? "")
        .split(",")
        .map((v) => v.trim().toLowerCase());
      if (
        url.protocol === "https:" &&
        domains.includes(url.hostname) &&
        !url.port &&
        !url.username &&
        !url.password
      ) {
        url.hash = "";
        for (const key of [...url.searchParams.keys()])
          if (/^utm_/i.test(key)) url.searchParams.delete(key);
        url.searchParams.sort();
        return url.href;
      }
    } catch {}
    ctx.addIssue({ code: "custom", message: "Unapproved source" });
    return z.NEVER;
  });
export const listing = z
  .object({ name: label, city: label, address: label, source })
  .strict();
