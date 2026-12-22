import "reflect-metadata";
import { Discovery } from "./discovery";
import { search, categories } from "./providers";
import { NestFactory } from "@nestjs/core";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Req,
  UnauthorizedException,
  ForbiddenException,
  Module,
  Injectable,
  ServiceUnavailableException,
  HttpException,
} from "@nestjs/common";
import { Pool, PoolClient } from "pg";
import { Request } from "express";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { credentials, digest, matches } from "./security";
import { listing } from "./sources";
import { Platform, scheduleReports } from "./platform";
import { Monitoring, recordRequest } from "./monitoring";

const field = z.string().trim().min(1).max(180);
const uuid = z.string().uuid();
function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException("Invalid fields");
  return result.data;
}
@Injectable()
export class Storage {
  db = new Pool({
    connectionString: fieldUrl(process.env.DATABASE_URL),
    max: 8,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
  });
  redis = new Redis(fieldUrl(process.env.REDIS_URL), {
    maxRetriesPerRequest: 1,
    commandTimeout: 3000,
  });
  queue = new Queue("discovery", { connection: this.redis });

  discovery = new Discovery(this.db, this.queue, this.redis);
  async onModuleDestroy() {
    await this.discovery.worker.close();
    this.discovery.connection.disconnect();
    await this.queue.close();
    this.redis.disconnect();
    await this.db.end();
  }
  async authorize(
    req: Request,
    level: "read" | "write" | "admin" = "read",
  ) {
    const token = req.headers.authorization?.match(
      /^Bearer ([a-f0-9]{64})$/,
    )?.[1];
    if (!token) throw new UnauthorizedException();
    const key = digest(token);
    const user = (
      await this.db.query(
        "SELECT id,role FROM sessions JOIN users ON users.id=user_id WHERE digest=$1 AND expires_at>now() AND active",
        [key],
      )
    ).rows[0];
    if (!user) throw new UnauthorizedException();
    if (
      (level === "admin" && user.role !== "admin") ||
      (level === "write" && user.role === "viewer")
    )
      throw new ForbiddenException();
    return { ...user, key };
  }
  async mutate(
    actor: string,
    action: string,
    operation: (c: PoolClient) => Promise<any>,
  ) {
    const c = await this.db.connect();
    try {
      await c.query("BEGIN");
      const record = await operation(c);
      if (!record) throw new BadRequestException("Invalid target or state");
      await c.query("INSERT INTO audit(actor,action,target) VALUES($1,$2,$3)", [
        actor,
        action,
        record.lead_id ? record.id + ":" + record.lead_id : record.id,
      ]);
      await c.query("COMMIT");
      return record;
    } catch (error: any) {
      await c.query("ROLLBACK");
      if (["23503", "23505"].includes(error.code))
        throw new BadRequestException("Invalid or duplicate reference");
      throw error;
    } finally {
      c.release();
    }
  }
}
function fieldUrl(value: unknown) {
  return z.string().url().parse(value);
}

// Each job carries the snapshot it used and whether that is still the active dataset.
const jobColumns = `SELECT j.*,v.snapshot,v.metrics->>'scope' AS dataset_scope,
 (j.dataset_version=(SELECT version FROM geo_district_active WHERE district=j.filters->>'district')) AS current_dataset
 FROM discovery_jobs j LEFT JOIN geo_versions v ON v.hash=j.dataset_version`;

@Controller("api")
class Api {
  constructor(private store: Storage) {}
  @Get("health") async health() {
    try {
      await Promise.all([
        this.store.db.query("SELECT 1 FROM users LIMIT 1"),
        this.store.queue.getWaitingCount(),
      ]);
    } catch {
      throw new ServiceUnavailableException();
    }
    return { ready: true };
  }
  @Post("login") async login(@Body() body: unknown, @Req() req: Request) {
    const { email, password } = parse(credentials, body);
    for (const [key, max] of [
      ["email:" + digest(email), 8],
      ["ip:" + req.ip, 80],
    ] as const) {
      const count = await this.store.redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],900) end; return n",
        1,
        "login:" + key,
      );
      if (Number(count) > max) throw new HttpException("Try again later", 429);
    }
    const user = (
      await this.store.db.query(
        "SELECT * FROM users WHERE email=$1 AND active",
        [email],
      )
    ).rows[0];
    const valid = await matches(
      password,
      user?.password_hash ?? "0".repeat(32) + "." + "0".repeat(128),
    );
    if (!user || !valid) throw new UnauthorizedException();
    const token = randomBytes(32).toString("hex");
    await this.store.mutate(user.id, "login", async (c) => {
      await c.query("DELETE FROM sessions WHERE expires_at<=now()");
      await c.query("UPDATE users SET last_login_at=now() WHERE id=$1", [user.id]);
      await c.query(
        "INSERT INTO sessions VALUES($1,$2,now()+interval '8 hours')",
        [digest(token), user.id],
      );
      return { id: user.id };
    });
    return { token, role: user.role, email: user.email };
  }
  private authorize(req: Request, level: "read" | "write" | "admin" = "read") {
    return this.store.authorize(req, level);
  }
  @Post("logout") async logout(@Req() req: Request) {
    const user = await this.authorize(req);
    return this.store.mutate(user.id, "logout", async (c) => {
      await c.query("DELETE FROM sessions WHERE digest=$1", [user.key]);
      return { id: user.id };
    });
  }
  @Get("discovery/options") async options(@Req() req: Request) {
    await this.authorize(req);
    return this.store.discovery.options();
  }
  @Post("discovery") async discover(
    @Req() req: Request,
    @Body() body: unknown,
  ) {
    const user = await this.authorize(req, "write");
    const filters = parse(search, body);
    const job = await this.store.mutate(user.id, "discovery.create", (c) =>
      this.store.discovery.create(c, user.id, filters),
    );
    await this.store.discovery.enqueue(job.id);
    // Same shape as GET discovery/:id, so the dashboard can label the source at once.
    return (
      await this.store.db.query(jobColumns + " WHERE j.id=$1", [job.id])
    ).rows[0];
  }
  @Get("discovery") async recent(@Req() req: Request) {
    await this.authorize(req);
    return (
      await this.store.db.query(
        jobColumns+" ORDER BY j.created_at DESC LIMIT 25",
      )
    ).rows;
  }
  @Get("discovery/:id") async status(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    await this.authorize(req);
    const row = (
      await this.store.db.query(jobColumns+" WHERE j.id=$1", [
        parse(uuid, id),
      ])
    ).rows[0];
    if (!row) throw new BadRequestException();
    return row;
  }
  @Get("discovery/:id/results") async results(
    @Req() req: Request,
    @Param("id") id: string,
    @Query() query: unknown,
  ) {
    await this.authorize(req);
    const { page, q, category, verification } = parse(
      z
        .object({
          page: z.coerce.number().int().min(1).max(50).default(1),
          q: z.string().trim().max(100).default(""),
          category: z.enum(categories).optional(),
          verification: z.enum(["unverified", "source-confirmed"]).optional(),
        })
        .strict(),
      query,
    );
    return this.store.discovery.results(
      parse(uuid, id),
      page,
      q,
      category,
      verification,
    );
  }
  @Post("discovery/:id/cancel") async cancel(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    const user = await this.authorize(req, "write");
    return this.store.mutate(
      user.id,
      "discovery.cancel",
      async (c) =>
        (
          await c.query(
            "UPDATE discovery_jobs SET state='cancelled',error=NULL WHERE id=$1 AND (actor=$2 OR $3='admin') AND state IN ('queued','running','retrying') RETURNING *",
            [parse(uuid, id), user.id, user.role],
          )
        ).rows[0],
    );
  }
  @Post("discovery/:id/import") async review(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const user = await this.authorize(req, "write");
    const { ids } = parse(
      z.object({ ids: z.array(uuid).min(1).max(50) }).strict(),
      body,
    );
    return this.store.mutate(user.id, "discovery.import", (c) =>
      this.store.discovery.import(c, parse(uuid, id), ids),
    );
  }
  @Get("leads") async leads(@Req() req: Request, @Query("city") city?: string) {
    await this.authorize(req);
    return (
      await this.store.db.query(
        `SELECT l.*,
 COALESCE((SELECT decision FROM consent_events WHERE lead_id=l.id AND channel='email' ORDER BY id DESC LIMIT 1),'unknown') AS email,
 COALESCE((SELECT decision FROM consent_events WHERE lead_id=l.id AND channel='sms' ORDER BY id DESC LIMIT 1),'unknown') AS sms
 FROM leads l WHERE ($1::text IS NULL OR lower(city)=lower($1)) ORDER BY created_at DESC LIMIT 100`,
        [parse(field.optional(), city)],
      )
    ).rows;
  }
  @Get("campaigns") async campaigns(@Req() req: Request) {
    await this.authorize(req);
    return (
      await this.store.db.query(
        "SELECT c.*,ARRAY(SELECT lead_id FROM campaign_leads WHERE campaign_id=c.id) AS members FROM campaigns c ORDER BY created_at DESC LIMIT 100",
      )
    ).rows;
  }
  @Get("audit") async audit(@Req() req: Request) {
    await this.authorize(req, "admin");
    return (
      await this.store.db.query(
        "SELECT * FROM audit ORDER BY id DESC LIMIT 100",
      )
    ).rows;
  }
  @Get("leads/:id/consent") async history(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    await this.authorize(req);
    return (
      await this.store.db.query(
        "SELECT * FROM consent_events WHERE lead_id=$1 ORDER BY id DESC LIMIT 100",
        [parse(uuid, id)],
      )
    ).rows;
  }
  private async write(
    req: Request,
    action: string,
    sql: string,
    values: unknown[],
  ) {
    const user = await this.authorize(req, "write");
    return this.store.mutate(
      user.id,
      action,
      async (c) =>
        (
          await c.query(sql, [
            ...values,
            ...(action === "consent.record" ? [user.id] : []),
          ])
        ).rows[0],
    );
  }
  @Post("leads") add(@Req() req: Request, @Body() body: unknown) {
    const { name, city, address, source } = parse(listing, body);
    return this.write(
      req,
      "lead.create",
      "INSERT INTO leads(name,city,address,source) VALUES($1,$2,$3,$4) RETURNING *",
      [name, city, address, source],
    );
  }
  @Patch("leads/:id") stage(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { stage } = parse(
      z.object({ stage: z.enum(["new", "qualified", "won", "lost"]) }).strict(),
      body,
    );
    return this.write(
      req,
      "lead.stage",
      "UPDATE leads SET stage=$2 WHERE id=$1 RETURNING *",
      [parse(uuid, id), stage],
    );
  }
  @Post("campaigns") create(@Req() req: Request, @Body() body: unknown) {
    const { name, channel } = parse(
      z.object({ name: field, channel: z.enum(["email", "sms"]) }).strict(),
      body,
    );
    return this.write(
      req,
      "campaign.create",
      "INSERT INTO campaigns(name,channel) VALUES($1,$2) RETURNING *",
      [name, channel],
    );
  }
  @Post("campaigns/:id/archive") archive(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return this.write(
      req,
      "campaign.archive",
      "UPDATE campaigns SET status='archived' WHERE id=$1 AND status='draft' RETURNING *",
      [parse(uuid, id)],
    );
  }
  @Post("campaigns/:id/leads") enroll(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { leadId } = parse(z.object({ leadId: uuid }).strict(), body);
    return this.write(
      req,
      "campaign.assign",
      `INSERT INTO campaign_leads SELECT id,$2 FROM campaigns WHERE id=$1 AND status='draft' FOR UPDATE RETURNING campaign_id AS id,lead_id`,
      [parse(uuid, id), leadId],
    );
  }
  @Post("campaigns/:id/remove") remove(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { leadId } = parse(z.object({ leadId: uuid }).strict(), body);
    return this.write(
      req,
      "campaign.remove",
      `DELETE FROM campaign_leads WHERE campaign_id IN (SELECT id FROM campaigns WHERE id=$1 AND status='draft' FOR UPDATE) AND lead_id=$2 RETURNING campaign_id AS id,lead_id`,
      [parse(uuid, id), leadId],
    );
  }
  @Post("leads/:id/consent") consent(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { channel, decision, evidence } = parse(
      z
        .object({
          channel: z.enum(["email", "sms"]),
          decision: z.enum(["granted", "revoked"]),
          evidence: field,
        })
        .strict(),
      body,
    );
    return this.write(
      req,
      "consent.record",
      "INSERT INTO consent_events(lead_id,channel,purpose,decision,evidence,actor) VALUES($1,$2,'sales',$3,$4,$5) RETURNING *",
      [parse(uuid, id), channel, decision, evidence],
    );
  }
}
@Module({ controllers: [Api, Platform, Monitoring], providers: [Storage] })
class App {}
export async function start() {
  const app = await NestFactory.create(App, { bodyParser: true });
  app.enableShutdownHooks();
  const store = app.get(Storage);
  // Baseline headers and a per-client request budget (600 requests / 5 minutes) for the whole API.
  app.use(async (req: Request, res: any, next: () => void) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.path === "/api/health") return next();
    const began = performance.now();
    res.on("finish", () => recordRequest(performance.now() - began, res.statusCode));
    const who = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const key = "rate:" + (who ? digest(who) : "ip:" + req.ip);
    try {
      const n = Number(await store.redis.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],300) end; return n", 1, key));
      if (n > Number(process.env.API_RATE_LIMIT ?? 600)) return res.status(429).json({ statusCode: 429, message: "Too many requests" });
    } catch {
      // Redis unavailable: health reports it; requests continue so reads stay possible.
    }
    next();
  });
  scheduleReports(store);
  await app.listen(
    Number(process.env.API_PORT ?? 3001),
    process.env.API_HOST ?? "127.0.0.1",
  );
  return app;
}
if (require.main === module) void start();
