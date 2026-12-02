import { JobsOptions, Queue } from "bullmq";
import type { MailJob } from "../libs/utils/mailer";

/**
 * Background jobs on BullMQ + Redis.
 *
 *   mail         every email; retried with exponential back-off
 *   maintenance  recurring work (recommendations rebuild every 6 h)
 *   notify       "back in stock" alerts, abandoned-cart reminders (delayed)
 *
 * The API only adds jobs; src/worker.ts runs them in a separate process.
 * Without REDIS_URL (local runs, tests) nothing is queued: emails go out
 * directly and the API keeps its own timers, as before.
 */
export const QUEUE = { mail: "mail", maintenance: "maintenance", notify: "notify" } as const;
export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

export const JOB = {
  mail: "mail:send",
  recoRebuild: "reco:rebuild",
  stockBack: "stock:back",
  cartRemind: "cart:remind",
  telegram: "tg:send",
} as const;

export const queueEnabled = () => !!process.env.REDIS_URL && process.env.QUEUE_DISABLED !== "1";

/** Workers need maxRetriesPerRequest: null (they block on Redis); fine for producers too */
export const redisConnection = () => ({ url: process.env.REDIS_URL as string, maxRetriesPerRequest: null });

const DEFAULTS: JobsOptions = {
  removeOnComplete: { count: 1000, age: 7 * 24 * 3600 },
  removeOnFail: { count: 5000, age: 30 * 24 * 3600 },
};

const queues = new Map<QueueName, Queue>();
export const getQueue = (name: QueueName): Queue => {
  let queue = queues.get(name);
  if (!queue) {
    queue = new Queue(name, { connection: redisConnection(), defaultJobOptions: DEFAULTS });
    queue.on("error", (err) => console.warn(`[queue] ${name}:`, err?.message || err));
    queues.set(name, queue);
  }
  return queue;
};

export const closeQueues = async () => {
  await Promise.all([...queues.values()].map((q) => q.close().catch(() => undefined)));
  queues.clear();
};

/** Redis must answer within this time, or the caller falls back */
const ADD_TIMEOUT_MS = 3000;
const withTimeout = <T>(p: Promise<T>) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("queue timeout")), ADD_TIMEOUT_MS))]);

/**
 * Queue an email. Returns false when there is no queue or Redis can't take
 * the job — the caller then sends it directly, so no email is lost.
 */
export const enqueueMail = async (job: MailJob): Promise<boolean> => {
  if (!queueEnabled()) return false;
  try {
    await withTimeout(getQueue(QUEUE.mail).add(JOB.mail, job, { attempts: 5, backoff: { type: "exponential", delay: 30_000 } }));
    return true;
  } catch (err: any) {
    console.warn("[queue] mail not queued, sending directly:", err?.message || err);
    return false;
  }
};

/** A Telegram message (see telegram/): retried like emails; false = send directly */
export const enqueueTelegram = async (msg: { chatId: string; text: string; buttons?: unknown }): Promise<boolean> => {
  if (!queueEnabled()) return false;
  try {
    await withTimeout(getQueue(QUEUE.notify).add(JOB.telegram, msg, { attempts: 5, backoff: { type: "exponential", delay: 15_000 } }));
    return true;
  } catch (err: any) {
    console.warn("[queue] telegram not queued, sending directly:", err?.message || err);
    return false;
  }
};

/** A book became available again: tell the readers who asked */
export const enqueueStockBack = async (productId: string) => {
  if (!queueEnabled()) return false;
  try {
    // one job per book per minute is enough, even if stock is edited twice
    const jobId = `stock-${productId}-${Math.floor(Date.now() / 60_000)}`;
    await withTimeout(getQueue(QUEUE.notify).add(JOB.stockBack, { productId }, { jobId, attempts: 3, backoff: { type: "exponential", delay: 60_000 } }));
    return true;
  } catch (err: any) {
    console.warn("[queue] stock alert not queued:", err?.message || err);
    return false;
  }
};

export const cartRemindDelay = () => Number(process.env.CART_REMIND_AFTER_MS) || 24 * 3600 * 1000;

/**
 * The reader's cart changed: (re)start the reminder countdown. One delayed
 * job per reader (fixed jobId), replaced on every change; an empty cart
 * cancels it.
 */
export const scheduleCartReminder = async (memberId: string, hasItems: boolean) => {
  if (!queueEnabled()) return false;
  const jobId = `cart-${memberId}`;
  try {
    const queue = getQueue(QUEUE.notify);
    const existing = await withTimeout(queue.getJob(jobId));
    if (existing) await existing.remove().catch(() => undefined); // gone if it already ran
    if (hasItems) await withTimeout(queue.add(JOB.cartRemind, { memberId }, { jobId, delay: cartRemindDelay(), attempts: 3, backoff: { type: "exponential", delay: 60_000 } }));
    return true;
  } catch (err: any) {
    console.warn("[queue] cart reminder not scheduled:", err?.message || err);
    return false;
  }
};

export interface QueueStats {
  name: QueueName;
  counts: Record<string, number>;
  failed: { id: string; name: string; reason: string; attempts: number; at: number }[];
}

/** For the admin "System" page */
export const queueStats = async (): Promise<QueueStats[] | null> => {
  if (!queueEnabled()) return null;
  return Promise.all(
    Object.values(QUEUE).map(async (name) => {
      const queue = getQueue(name);
      const [counts, failed] = await Promise.all([
        withTimeout(queue.getJobCounts("waiting", "active", "delayed", "completed", "failed")),
        withTimeout(queue.getFailed(0, 9)),
      ]);
      return {
        name,
        counts,
        failed: failed.map((j) => ({ id: String(j.id), name: j.name, reason: String(j.failedReason || "").slice(0, 200), attempts: j.attemptsMade, at: j.finishedOn || j.timestamp })),
      };
    })
  );
};

export const retryFailed = async (name: string, id: string) => {
  if (!queueEnabled() || !(Object.values(QUEUE) as string[]).includes(name)) return false;
  const job = await getQueue(name as QueueName).getJob(id);
  if (!job || !(await job.isFailed())) return false;
  await job.retry();
  return true;
};
