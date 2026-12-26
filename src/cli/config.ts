import { writeSync } from "node:fs";
import type { StoreKind } from "./runtime.ts";

export function readStoreKind(flag?: string | boolean): StoreKind {
  const value = flag ?? process.env.UMP_STORE ?? "json";
  if (value === "json" || value === "markdown") return value;
  const setting = flag === undefined ? "UMP_STORE" : "--store";
  invalidSetting(`${setting} must be json or markdown.`);
}

export function readHttpPort(flag?: string | boolean): number | undefined {
  const value = flag ?? process.env.UMP_HTTP;
  if (value === undefined) return undefined;
  const port = Number(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value) && port >= 1 && port <= 65535) {
    return port;
  }
  const setting = flag === undefined ? "UMP_HTTP" : "--http";
  invalidSetting(`${setting} must be a decimal integer from 1 to 65535.`);
}

function invalidSetting(message: string): never {
  writeSync(process.stderr.fd, `[ump] ${message}\n`);
  process.exit(2);
}
