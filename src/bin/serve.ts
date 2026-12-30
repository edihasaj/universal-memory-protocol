#!/usr/bin/env node
/**
 * Reference UMP server entrypoint.
 *   node --experimental-strip-types src/bin/serve.ts            # MCP over stdio
 *   UMP_HTTP=4000 node --experimental-strip-types src/bin/serve.ts  # + HTTP binding
 *
 * UMP_HTTP accepts a decimal port from 1 to 65535. Unset it for stdio only.
 * An empty value is invalid.
 *
 * Uses an in-memory store + a fresh signing key. A real deployment persists the
 * store and loads the operator key from secure storage.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { UmpServer } from "../server.ts";
import { InMemoryStore } from "../store.ts";
import { generateKeyPair } from "../integrity.ts";
import { createMcpServer } from "../bindings/mcp.ts";
import { createHttpServer } from "../bindings/http.ts";
import { readHttpPort } from "../cli/config.ts";

const httpPort = readHttpPort();
const key = generateKeyPair();
const ump = new UmpServer({
  name: "ump-ref",
  version: "1.0.6",
  conformance: "L2",
  store: new InMemoryStore(),
  key,
});

if (httpPort !== undefined) {
  createHttpServer(ump).listen(httpPort, () => {
    process.stderr.write(`[ump] HTTP binding on :${httpPort} (owner ${key.did})\n`);
  });
}

const mcp = createMcpServer(ump, { owner: key.did });
await mcp.connect(new StdioServerTransport());
process.stderr.write(`[ump] MCP binding on stdio (owner ${key.did})\n`);
