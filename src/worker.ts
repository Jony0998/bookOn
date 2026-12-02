import dotenv from "dotenv";
import path from "path";

dotenv.config({
  path: path.join(process.cwd(), process.env.NODE_ENV === "production" ? ".env.production" : ".env"),
  override: false,
});

import mongoose from "mongoose";
import { Job, Worker } from "bullmq";
import { JOB, QUEUE, closeQueues, getQueue, queueEnabled, redisConnection } from "./queue";
import { MailJob, deliverMail } from "./libs/utils/mailer";
import recommendationService from "./models/Recommendation.service";
import notifyService from "./models/Notify.service";
import { TgMessage, sendTelegramNow } from "./telegram";

/**
 * Background worker (its own process / container): sends queued emails,
 * rebuilds recommendations every 6 hours, sends back-in-stock alerts and
 * abandoned-cart reminders. Failed jobs are retried by BullMQ with back-off
 * and stay visible on the admin "Tizim" page.
 */
const REBUILD_EVERY_MS = 6 * 3600 * 1000;

const log = (msg: string) => console.info(`[worker] ${msg}`);

const processors: Record<string, (job: Job) => Promise<unknown>> = {
  [JOB.mail]: (job) => deliverMail(job.data as MailJob),
  [JOB.recoRebuild]: () => recommendationService.rebuild(),
  [JOB.stockBack]: (job) => notifyService.stockBackJob(String(job.data.productId)),
  // the cart must have stayed unchanged for (almost) the whole delay
  [JOB.telegram]: (job) => sendTelegramNow(job.data as TgMessage),
  [JOB.cartRemind]: (job) => notifyService.cartRemindJob(String(job.data.memberId), Date.now(), Math.max(0, (job.opts.delay ?? 0) - 60_000)),
};

const run = async (job: Job) => {
  const processor = processors[job.name];
  if (!processor) throw new Error(`unknown job ${job.name}`);
  return processor(job);
};

async function main() {
  if (!queueEnabled()) {
    console.error("[worker] REDIS_URL is not set — nothing to do");
    process.exit(1);
  }
  if (!process.env.MONGO_URL) {
    console.error("[worker] MONGO_URL is not set");
    process.exit(1);
  }
  mongoose.set("strictQuery", true);
  await mongoose.connect(process.env.MONGO_URL);
  log("MongoDB connected");

  const workers = [
    new Worker(QUEUE.mail, run, { connection: redisConnection(), concurrency: 5 }),
    new Worker(QUEUE.maintenance, run, { connection: redisConnection(), concurrency: 1 }),
    new Worker(QUEUE.notify, run, { connection: redisConnection(), concurrency: 2 }),
  ];
  for (const w of workers) {
    w.on("completed", (job) => log(`${job.name} #${job.id} done${job.returnvalue ? ` ${JSON.stringify(job.returnvalue).slice(0, 160)}` : ""}`));
    w.on("failed", (job, err) => console.warn(`[worker] ${job?.name} #${job?.id} failed (attempt ${job?.attemptsMade}/${job?.opts.attempts ?? 1}): ${err?.message}`));
    w.on("error", (err) => console.warn("[worker] error:", err?.message || err));
  }

  // recurring: recommendations every 6 hours (idempotent, survives restarts)
  await getQueue(QUEUE.maintenance).upsertJobScheduler("reco-rebuild", { every: REBUILD_EVERY_MS }, { name: JOB.recoRebuild });
  log(`ready: queues ${Object.values(QUEUE).join(", ")}; recommendations every ${REBUILD_EVERY_MS / 3600000} h`);

  const shutdown = async (signal: string) => {
    log(`${signal}: finishing current jobs…`);
    await Promise.all(workers.map((w) => w.close()));
    await closeQueues();
    await mongoose.disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[worker] failed to start:", err?.message || err);
  process.exit(1);
});
