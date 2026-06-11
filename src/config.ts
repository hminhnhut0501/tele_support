import { z } from "zod";

const envSchema = z.object({
  BOT_TOKEN: z.string().min(1),
  TELEGRAM_WEBHOOK_SECRET: z.string().min(1),
  MANAGER_GROUP_ID: z.coerce.number().int(),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  PUBLIC_BASE_URL: z.string().url(),
  SETUP_SECRET: z.string().min(1).optional(),
  ADMIN_SECRET: z.string().min(12),
  ADMIN_CORS_ORIGIN: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(10000)
});

export const env = envSchema.parse(process.env);
