import { Client } from "pg";
import { credentials, hash } from "./security";
import { z } from "zod";
async function provision() {
  const [email, role] = process.argv.slice(2);
  z.enum(["admin", "sales", "viewer"]).parse(role);
  let input = "";
  for await (const part of process.stdin) input += part;
  const data = credentials.parse({
    email,
    password: input.replace(/\r?\n$/, ""),
  });
  const db = new Client({
    connectionString: z.string().min(1).parse(process.env.DATABASE_URL),
  });
  await db.connect();
  try {
    await db.query(
      `WITH added AS (INSERT INTO users(email,password_hash,role) VALUES($1,$2,$3) RETURNING id)
 INSERT INTO audit(actor,action,target) SELECT id,'cli.provision',id::text FROM added`,
      [data.email, await hash(data.password), role],
    );
  } finally {
    await db.end();
  }
}
provision().catch(() => {
  console.error(
    "Provision failed. Check database, unique email, role and password length.",
  );
  process.exitCode = 1;
});
