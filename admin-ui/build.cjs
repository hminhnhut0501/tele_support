const { writeFileSync } = require("node:fs");

const backendUrl = process.env.RENDER_BACKEND_URL || process.env.VITE_RENDER_BACKEND_URL || process.env.NEXT_PUBLIC_RENDER_BACKEND_URL || "";

writeFileSync(
  "config.js",
  `window.__TELE_SUPPORT_CONFIG__ = ${JSON.stringify({ backendUrl })};\n`,
  "utf8"
);
