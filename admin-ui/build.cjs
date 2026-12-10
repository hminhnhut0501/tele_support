const { writeFileSync } = require("node:fs");
const path = require("node:path");

const backendUrl =
  process.env.BACKEND_URL ||
  process.env.RENDER_BACKEND_URL ||
  process.env.VITE_RENDER_BACKEND_URL ||
  process.env.NEXT_PUBLIC_RENDER_BACKEND_URL ||
  "";

writeFileSync(
  path.join(__dirname, "config.js"),
  `window.__TELE_SUPPORT_CONFIG__ = ${JSON.stringify({ backendUrl })};\n`,
  "utf8"
);
