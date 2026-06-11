import { createHash } from "node:crypto";
import { env } from "./config.js";

const allowedTelegramSecretPattern = /^[A-Za-z0-9_-]{1,256}$/;

export function getTelegramWebhookSecret() {
  if (allowedTelegramSecretPattern.test(env.TELEGRAM_WEBHOOK_SECRET)) {
    return env.TELEGRAM_WEBHOOK_SECRET;
  }

  return createHash("sha256").update(env.TELEGRAM_WEBHOOK_SECRET).digest("hex");
}
