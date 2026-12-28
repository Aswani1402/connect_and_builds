const fs = require("fs");
const path = require("path");

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  outputFileTracingRoot: path.join(__dirname),
  async headers() {
    return [{ source: "/q/:path*", headers: [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Cache-Control", value: "private, no-store, max-age=0" },
    ] }];
  },
};

function listConcreteV1Routes(dir = path.join(__dirname, "src", "app", "api", "v1"), segments = []) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith("[") && entry.name.endsWith("]")) continue;
      found.push(...listConcreteV1Routes(path.join(dir, entry.name), [...segments, entry.name]));
    } else if (entry.isFile() && entry.name === "route.ts") {
      found.push(segments.join("/"));
    }
  }
  return found;
}

// Endpoints handled by the Next catch-all route that must never be proxied away in local dev.
const NEXT_OWNED_CATCHALL_PATHS = [
  "vendors/me",
  "vendors/me/quotes",
  "notifications/whatsapp/provider-status",
  "notifications/whatsapp/consent",
  "admin/integrations",
];

// LOCAL DEV ONLY: when LOCAL_API_PROXY_TARGET is set (e.g. http://127.0.0.1:8001),
// reverse-proxy non-Next-owned /api/v1/* requests to the isolated local FastAPI backend.
// Production and normal builds are unaffected (no env set).
const localApiTarget = (process.env.LOCAL_API_PROXY_TARGET || "").replace(/\/+$/, "");
if (localApiTarget) {
  const nextOwned = Array.from(new Set([...listConcreteV1Routes(), ...NEXT_OWNED_CATCHALL_PATHS])).sort();
  const excluded = nextOwned.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const source = excluded
    ? `/api/v1/:path((?!(?:${excluded})(?:/|$)).*)`
    : "/api/v1/:path*";
  nextConfig.rewrites = async () => ({
    beforeFiles: [
      { source, destination: `${localApiTarget}/api/v1/:path` },
    ],
  });
}

module.exports = nextConfig;
