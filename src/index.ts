import { env } from "./config.js";
import { cleanupInactiveTickets, createApp, DEFAULT_AUTO_CLEANUP_TOPIC_DAYS } from "./app.js";
import { backupDatabase, closeDb } from "./lib/db.js";
import { getSettings, pruneOldRecords, recordEvent } from "./repositories.js";

const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let maintenanceTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;

async function runMaintenanceJob() {
  try {
    pruneOldRecords({ updatesDays: 7, eventsDays: 30 });
    await backupDatabase("data/backups", 7);

    const settings = await getSettings(["AUTO_CLEANUP_TOPIC_DAYS"]);
    const days = Number(settings.get("AUTO_CLEANUP_TOPIC_DAYS")?.value || DEFAULT_AUTO_CLEANUP_TOPIC_DAYS);
    if (Number.isFinite(days) && days >= 1) {
      await cleanupInactiveTickets(Math.floor(days));
    }
  } catch (error) {
    await recordEvent({
      level: "error",
      eventType: "maintenance_job_failed",
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

function scheduleMaintenanceJob() {
  if (maintenanceTimer) return;
  maintenanceTimer = setInterval(() => {
    void runMaintenanceJob();
  }, MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref?.();

  // Light initial prune shortly after boot
  setTimeout(() => {
    try {
      pruneOldRecords({ updatesDays: 7, eventsDays: 30 });
    } catch {
      // Ignore startup prune errors
    }
  }, 30_000).unref?.();
}

const app = await createApp();

async function shutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  app.log.info({ signal }, "Shutting down gracefully...");
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
  try {
    await app.close();
    closeDb();
    process.exit(0);
  } catch (error) {
    app.log.error(error, "Error during graceful shutdown");
    closeDb();
    process.exit(1);
  }
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ port: env.PORT, host: env.HOST });
scheduleMaintenanceJob();
