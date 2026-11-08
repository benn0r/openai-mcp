import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Budget } from "./budget.js";
import { loadConfig } from "./config.js";
import { createApp, errorMessage } from "./http.js";
import { log, setLogLevel } from "./log.js";
import { Library } from "./media.js";
import { OpenAIOAuthProvider } from "./oauth/provider.js";
import { GrantStore } from "./oauth/store.js";
import { OidcClient } from "./oidc.js";
import { OpenAIClient } from "./openai.js";
import { enabledTools } from "./policy.js";
import { MediaService } from "./service.js";
import { Users } from "./users.js";

const PURGE_INTERVAL_MS = 3600_000;

/** The media database, created owner-only like oauth.db. */
function openMediaDb(path: string): DatabaseSync {
  closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 5000;");
  return db;
}

function main(): void {
  setLogLevel(process.env.LOG_LEVEL);
  const config = loadConfig(process.env);
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = new GrantStore(join(config.dataDir, "oauth.db"));
  const users = new Users(store.db);
  const provider = new OpenAIOAuthProvider({ publicUrl: config.publicUrl, store, users });
  const oidc = new OidcClient(config.oidc, config.publicUrl, store);
  const db = openMediaDb(join(config.dataDir, "media.db"));
  const library = new Library({
    db,
    dir: join(config.dataDir, "media"),
    keyPath: join(config.dataDir, "link.key"),
    publicUrl: config.publicUrl,
    retentionDays: config.retentionDays,
    linkTtlSeconds: config.linkTtlSeconds,
  });
  const budget = new Budget(db, { dailyUsd: config.dailyLimitUsd, monthlyUsd: config.monthlyLimitUsd });
  const openai = new OpenAIClient(config.openai);
  const allowed = enabledTools(process.env);
  const purge = () => {
    const removed = library.purge();
    if (removed) log("info", "expired media removed", { count: removed });
  };
  purge();
  const timer = setInterval(purge, PURGE_INTERVAL_MS);
  timer.unref();

  const service = new MediaService({ config, openai, library, budget });
  const app = createApp({ config, provider, users, oidc, service, allowed });
  const server = app.listen(config.port, config.host, () => {
    log("info", "listening", {
      port: config.port,
      publicUrl: config.publicUrl,
      oidcIssuer: config.oidc.issuer,
      tools: [...allowed].sort(),
      imageModel: config.imageModels.default,
      dailyLimitUsd: config.dailyLimitUsd,
      monthlyLimitUsd: config.monthlyLimitUsd,
    });
  });
  const shutdown = (signal: string) => {
    log("info", "shutting down", { signal });
    clearInterval(timer);
    server.close(() => {
      db.close();
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

try {
  main();
} catch (error) {
  log("error", "startup failed", { error: errorMessage(error) });
  process.exit(1);
}
