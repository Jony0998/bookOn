/** Tiny helpers shared by the e2e scripts (no test framework needed) */
const path = require("path");
const { spawn } = require("child_process");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env"), override: false });
const mongoose = require("mongoose");

let failures = 0;
let passes = 0;

// A suite that hangs (lost network, stuck server) must fail, not block CI forever
const SUITE_TIMEOUT_MS = Number(process.env.E2E_SUITE_TIMEOUT_MS) || 5 * 60 * 1000;
setTimeout(() => {
  console.log(`FAIL  ${path.basename(process.argv[1] || "suite")} timed out after ${SUITE_TIMEOUT_MS / 60000} min (network or database stuck?)`);
  process.exit(1);
}, SUITE_TIMEOUT_MS).unref();

const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  -> " + extra : ""}`);
  if (ok) passes++;
  else failures++;
};

const summary = () => {
  console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
  return failures ? 1 : 0;
};

/** Connects and refuses to continue unless the database is a *_test one */
const requireTestDb = async () => {
  await mongoose.connect(process.env.MONGO_URL);
  const db = mongoose.connection.db;
  if (!/_test$/.test(db.databaseName)) {
    await mongoose.disconnect();
    throw new Error(`Refusing to run e2e against "${db.databaseName}" (needs a *_test database)`);
  }
  return db;
};

/** Starts the API with ts-node on a spare port; resolves when it listens */
const startServer = async (root, port = 3013, env = {}) => {
  const child = spawn(process.execPath, [require.resolve("ts-node/dist/bin.js", { paths: [root] }), "src/server.ts"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "development",
      // type errors are caught by `tsc --noEmit` (CI step); here only transpile, so a server starts in seconds
      TS_NODE_TRANSPILE_ONLY: "true",
      // No mail provider: the server logs links instead of emailing test addresses
      SMTP_HOST: "",
      RESEND_API_KEY: "",
      MAIL_DISABLED: "1",
      // The suites log in and sign up many times from one IP; security.e2e tests the limits
      AUTH_RATE_LIMIT: "1000",
      ACCOUNT_RATE_LIMIT: "1000",
      // no job queue unless a suite asks for one (queue.e2e.js)
      REDIS_URL: "",
      // no Telegram bot unless a suite asks for one (telegram.e2e.js, with a fake Bot API)
      TELEGRAM_BOT_TOKEN: "",
      ...env,
    },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 240 && !log.includes("Server running"); i++) await new Promise((r) => setTimeout(r, 500));
  if (!log.includes("Server running")) {
    child.kill();
    throw new Error("server did not start:\n" + log);
  }
  return {
    api: `http://localhost:${port}`,
    log: () => log,
    /** ends the server only (a second server in the same suite) */
    kill: () => child.kill(),
    /** ends the server and this script's database connection */
    stop: async () => {
      child.kill();
      await mongoose.disconnect();
    },
  };
};

/** Starts the background worker (src/worker.ts); resolves when it reports ready */
const startWorker = async (root, env = {}) => {
  const child = spawn(process.execPath, [require.resolve("ts-node/dist/bin.js", { paths: [root] }), "src/worker.ts"], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "development", TS_NODE_TRANSPILE_ONLY: "true", SMTP_HOST: "", RESEND_API_KEY: "", MAIL_DISABLED: "1", ...env },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 240 && !log.includes("[worker] ready"); i++) await new Promise((r) => setTimeout(r, 500));
  if (!log.includes("[worker] ready")) {
    child.kill();
    throw new Error("worker did not start:\n" + log);
  }
  return {
    log: () => log,
    // safe to call twice: an already finished worker resolves at once
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", resolve);
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      }),
  };
};

module.exports = { check, summary, requireTestDb, startServer, startWorker };
