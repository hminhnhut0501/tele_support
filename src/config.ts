import { z } from "zod";

const envSchema = z.object({
  BOT_TOKEN: z.string().min(1),
  TELEGRAM_WEBHOOK_SECRET: z.string().min(1),
  MANAGER_GROUP_ID: z.coerce.number().int(),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  PUBLIC_BASE_URL: z.string().url().optional(),
  SETUP_SECRET: z.string().min(1).optional(),
  CRON_SECRET: z.string().min(1).optional(),
  ADMIN_SECRET: z.string().min(12),
  ADMIN_CORS_ORIGIN: z.string().optional(),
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
