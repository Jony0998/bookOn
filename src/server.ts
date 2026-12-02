import dotenv from "dotenv";
import path from "path";

dotenv.config({
  path: path.join(process.cwd(), process.env.NODE_ENV === "production" ? ".env.production" : ".env"),
  override: false, // PM2/shell dan berilgan PORT va boshqalarni .env ustiga yozmasin
});
// Fail fast instead of running with secrets like "undefined"
const REQUIRED_ENV = ["MONGO_URL", "SESSION_SECRET", "SECRET_TOKEN"];
const missingEnv = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missingEnv.length) {
  console.error("Missing required env variables:", missingEnv.join(", "));
  process.exit(1);
}

import fs from "fs";
import server from "./app";
import mongoose from "mongoose";
import { mailConfigured } from "./libs/utils/mailer";
import { BOOK_INDEX, ensureBookIndex } from "./libs/search/books-index";
import { startRecommendationJob } from "./models/Recommendation.service";
import { queueEnabled } from "./queue";
import { startTelegram } from "./telegram";

mongoose.set("strictQuery", true);

// Ensure uploads directories exist (for production deploy)
const uploadsDir = path.join(process.cwd(), "uploads");
["", "members", "products", "articles"].forEach((sub) => {
  const dir = path.join(uploadsDir, sub);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log("Created uploads dir:", dir);
  }
});

mongoose
  // Establish TCP connection to MongoDB
  .connect(process.env.MONGO_URL as string, {})
  .then((data) => {
    console.log("MongoDB connection succeed");
    // Docker sets PORT=3005 in production; local dev defaults to 3003
    const PORT = Number(process.env.PORT) || 3003;

    server.listen(PORT, function () {
      console.info(`Server running at http://localhost:${PORT}/`);
      console.info(`Admin at http://localhost:${PORT}/admin`);
      console.info(`Mail: ${mailConfigured() ? "enabled" : "not configured (emails are not sent)"}\n`);
    });

    // Atlas Search index for the catalog: created/updated from code, in the
    // background. Without Atlas Search the catalog uses the fallback search.
    ensureBookIndex(data.connection.db)
      .then((r) => console.info(`Search index "${BOOK_INDEX}": ${r.action}, ${r.state}${r.detail ? ` (${r.detail})` : ""}`))
      .catch(() => {});

    // "Similar books" / "for you": precomputed every 6 hours — by the worker's
    // job scheduler when the queue is on, otherwise by a timer in this process
    if (!queueEnabled()) startRecommendationJob();
    console.info(`Job queue: ${queueEnabled() ? "Redis (worker runs the jobs)" : "off (emails sent directly)"}`);

    // Telegram bot: webhook in production, polling locally, off without a token
    startTelegram()
      .then((mode) => console.info(`Telegram bot: ${mode}`))
      .catch((err) => console.warn("Telegram bot failed to start:", err?.message || err));
  })
  .catch((err) => {
    // Exit so PM2/Docker restarts us instead of running without a listener
    console.error("ERROR on connection MongoDB", err);
    process.exit(1);
  });
