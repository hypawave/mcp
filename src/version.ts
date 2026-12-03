import { createRequire } from "node:module";

// Read from package.json rather than a second hardcoded copy — the two drifted
// once already (npm shipped 0.4.1 while the server still announced 0.4.0). npm
// always ships package.json regardless of the `files` allowlist, and the bundle
// lands in dist/, so ../package.json resolves at runtime. Falls back rather
// than throwing: an unreported version is cosmetic, a crash on startup is not.
export function packageVersion(): string {
  try {
    return createRequire(import.meta.url)("../package.json").version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** Sent as x-hypawave-client so the server can tell client versions apart. */
export const CLIENT_ID = `mcp/${packageVersion()}`;
