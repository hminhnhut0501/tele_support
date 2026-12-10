import { env } from "./config.js";
import { cleanupInactiveTickets, createApp, DEFAULT_AUTO_CLEANUP_TOPIC_DAYS } from "./app.js";
import { getSettings, recordEvent } from "./repositories.js";

const CLEANUP_TOPIC_INTERVAL_MS = 24 * 60 * 60 * 1000;
let forumCleanupTimer: NodeJS.Timeout | null = null;

function scheduleForumCleanupJob() {
  if (forumCleanupTimer) return;
  forumCleanupTimer = setInterval(async () => {
    try {
      const settings = await getSettings(["AUTO_CLEANUP_TOPIC_DAYS"]);
      const days = Number(settings.get("AUTO_CLEANUP_TOPIC_DAYS")?.value || DEFAULT_AUTO_CLEANUP_TOPIC_DAYS);
      if (!Number.isFinite(days) || days < 1) return;
      await cleanupInactiveTickets(Math.floor(days));
    } catch (error) {
      await recordEvent({
        level: "error",
        eventType: "forum_topic_cleanup_job_failed",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }, CLEANUP_TOPIC_INTERVAL_MS);
  forumCleanupTimer.unref?.();
}

const app = await createApp();
await app.listen({ port: env.PORT, host: "0.0.0.0" });
scheduleForumCleanupJob();
