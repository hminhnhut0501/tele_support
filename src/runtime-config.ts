import { env } from "./config.js";
import { getSetting } from "./repositories.js";

export type RuntimeConfig = {
  botToken: string;
  managerGroupId: number;
};

export async function getRuntimeConfig(): Promise<RuntimeConfig> {
  const [storedToken, storedTokens, storedManagerGroupId] = await Promise.all([
    getSetting("BOT_TOKEN"),
    getSetting("BOT_TOKENS"),
    getSetting("MANAGER_GROUP_ID")
  ]);

  const botToken = storedToken || storedTokens.split(/\n+/).map((item: string) => item.trim()).find(Boolean) || env.BOT_TOKEN;
  const managerGroupId = Number(storedManagerGroupId || env.MANAGER_GROUP_ID);

  if (!botToken) throw new Error("BOT_TOKEN is not configured");
  if (!Number.isFinite(managerGroupId)) throw new Error("MANAGER_GROUP_ID is not configured");

  return { botToken, managerGroupId };
}
