import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp } from "../src/app.js";

let appPromise: ReturnType<typeof createApp> | null = null;

function getReadyApp() {
  if (!appPromise) {
    appPromise = createApp().then(async (app) => {
      await app.ready();
      return app;
    });
  }
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await getReadyApp();
  app.server.emit("request", req, res);
}
