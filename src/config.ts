import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

// Load local .env automatically (works on Node 18+ as well as Node 20.12+)
try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile();
  } else {
    const raw = readFileSync(path.resolve(process.cwd(), ".env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  }
} catch {
  // Ignore when .env does not exist (e.g., Docker / systemd / Vercel env injection)
}

const envSchema = z.object({
  BOT_TOKEN: z.string().optional().default(""),
  TELEGRAM_WEBHOOK_SECRET: z.string().min(1),
  MANAGER_GROUP_ID: z.preprocess(
    (val) => (val === "" || val === undefined || val === null ? undefined : Number(val)),
    z.number().int().optional()
  ),
  SQLITE_PATH: z.string().min(1).default("data/tele-support.db"),
  PUBLIC_BASE_URL: z.string().url().optional(),
  SETUP_SECRET: z.string().min(1).optional(),
  CRON_SECRET: z.string().min(1).optional(),
  ADMIN_SECRET: z.string().min(12),
  ADMIN_CORS_ORIGIN: z.string().optional(),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(10000)
});

export const env = envSchema.parse(process.env);

export function getPublicBaseUrl(requestOrigin?: string): string {
  if (env.PUBLIC_BASE_URL) return env.PUBLIC_BASE_URL.replace(/\/$/, "");
  if (requestOrigin) return requestOrigin.replace(/\/$/, "");
  const vercelProd = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercelProd) return `https://${vercelProd.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) return `https://${vercelUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
  return `http://localhost:${env.PORT}`;
}
