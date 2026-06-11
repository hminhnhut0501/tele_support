const target = process.env.PUBLIC_BASE_URL;

if (!target) {
  throw new Error("PUBLIC_BASE_URL is required");
}

const res = await fetch(`${target.replace(/\/$/, "")}/health`);
if (!res.ok) {
  throw new Error(`Ping failed with ${res.status}`);
}

console.log("ping ok");

export {};
