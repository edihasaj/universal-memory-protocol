import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import {
  createHttpHandler,
  createMcpServer,
  InMemoryAuditLog,
  InMemoryStore,
  JsonFileStore,
  retentionExpired,
  UmpServer,
  UMP_VERSION,
  validateDraft,
  type ChangeEvent,
  type MemoryDraft,
  type MemoryStore,
} from "../src/index.ts";
import portableSchema from "../src/schema/ump-record.schema.json" with { type: "json" };

const created = "2026-06-01T10:00:00.000Z";
const day = 86_400_000;
const scope = { owner: "did:key:zRetentionOwner", visibility: "private" } as const;
const overflow = `P${"9".repeat(310)}D`;
const malformed = ["P", "PT", "P1DT", "Pbanana", "", null, 0, 5, "P1D\n", "P1.5D"];
const legacy = [
  ["P", "P0D", 0],
  ["PT", "P0D", 0],
  ["P1DT", "P1D", day],
  ["P1YT", "P1Y", 365 * day],
  ["P1Y2M3W4DT", "P1Y2M3W4D", 450 * day],
] as const;
const unreadable = ["Pbanana", "", null, 0, 5, "P1D\n", "P1.5D", "P1DTT", overflow];
const invalidRecord = { code: "invalid_record", message: expect.stringContaining("consent.retention") };

function draft(text = "retention note"): MemoryDraft {
  return { kind: "semantic", body: { text }, scope };
}

function withRetention(record: MemoryDraft, value: unknown): MemoryDraft {
  return { ...record, consent: { retention: value as string } };
}

function testServer(store: MemoryStore = new InMemoryStore(), now = () => new Date(created)) {
  const server = new UmpServer({
    name: "retention-test",
    version: "0",
    store,
    now,
    audit: new InMemoryAuditLog({ now }),
  });
  const listener = vi.fn<(event: ChangeEvent) => void>();
  const unsubscribe = server.subscribe(listener, scope);
  return { server, listener, unsubscribe };
}

async function connectMcp(server: UmpServer) {
  const mcp = createMcpServer(server);
  const client = new Client({ name: "retention-test-client", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.all([client.close(), mcp.close()]) };
}

async function httpRemember(endpoint: string, body: unknown) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.headers.get("content-type")).toBe("application/json");
  return { status: response.status, body: await response.json() };
}

it("rejects malformed retention before writing", async () => {
  const store = new InMemoryStore();
  const { server, listener, unsubscribe } = testServer(store);
  const mcp = await connectMcp(server);
  const httpServer = createServer(createHttpHandler(server));
  try {
    await once(httpServer.listen(0, "127.0.0.1"), "listening");
    const { port } = httpServer.address() as AddressInfo;
    const endpoint = `http://127.0.0.1:${port}/ump/remember`;
    const sdkDraft = draft();
    const httpDraft = draft("HTTP retention note");
    const mcpDraft = draft("MCP retention note");
    const duplicate = draft("seeded duplicate");
    await server.remember(duplicate);
    const recordsBefore = structuredClone(await store.all());
    const auditBefore = await server.audit({ op: "remember" });
    const put = vi.spyOn(store, "put");
    const findDuplicate = vi.spyOn(store, "findDuplicate");
    listener.mockClear();

    for (const [sdkInput, httpInput, mcpInput] of [
      [sdkDraft, httpDraft, mcpDraft] as const,
      [duplicate, duplicate, duplicate] as const,
    ]) {
      for (const retention of [...malformed, ...legacy.map(([value]) => value), overflow]) {
        await expect(server.remember(withRetention(sdkInput, retention))).rejects.toMatchObject(invalidRecord);
        const http = await httpRemember(endpoint, withRetention(httpInput, retention));
        expect(http).toMatchObject({ status: 400, body: { error: invalidRecord } });

        const rejected = withRetention(mcpInput, retention);
        for (const args of [{ ...rejected }, { record: rejected }]) {
          const mcpResult = await mcp.client.callTool({ name: "ump.remember", arguments: args });
          expect(mcpResult).toMatchObject({
            isError: true,
            content: [{ type: "text", text: expect.stringContaining("consent.retention") }],
          });
        }
      }
    }

    expect(put).not.toHaveBeenCalled();
    expect(findDuplicate).not.toHaveBeenCalled();
    expect(await store.all()).toEqual(recordsBefore);
    expect(listener).not.toHaveBeenCalled();
    expect(await server.audit({ op: "remember" })).toEqual(auditBefore);

    const sdkRetry = await server.remember(withRetention(sdkDraft, "P1D"));
    expect(sdkRetry.result).toBe("created");
    const httpRetry = await httpRemember(endpoint, withRetention(httpDraft, "P1D"));
    expect(httpRetry).toMatchObject({ status: 200, body: { result: "created" } });
    const mcpRetry = await mcp.client.callTool({
      name: "ump.remember",
      arguments: { record: withRetention(mcpDraft, "P1D") },
    });
    expect(mcpRetry).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining('"result":"created"') }],
    });
    expect((await store.all()).map((record) => record.consent?.retention)).toEqual([
      undefined, "P1D", "P1D", "P1D",
    ]);
  } finally {
    unsubscribe();
    await Promise.all([
      mcp.close(),
      httpServer.listening && new Promise<void>((resolve, reject) => {
        httpServer.close((error) => error ? reject(error) : resolve());
      }),
    ]);
  }
});

it("honors valid retention and its expiry boundary", async () => {
  const start = Date.parse(created);
  let instant = start;
  const now = () => new Date(instant);
  const { server, listener, unsubscribe } = testServer(new InMemoryStore(), now);
  try {
    const { id } = await server.remember(withRetention(draft(), "P1D"));
    const record = await server.get(id);
    const recall = () => server.recall({
      query: record.body.text, scope, filter: { valid_at: now().toISOString() },
    });

    instant = start + day - 1;
    expect((await recall()).results.map((hit) => hit.record.id)).toEqual([id]);
    expect((await server.get(id)).lifecycle?.status).toBe("active");
    instant += 1;
    expect((await recall()).results).toEqual([]);
    expect((await server.audit({ op: "recall" })).map((event) => event.meta?.count)).toEqual([1, 0]);
    expect(await server.get(id)).toMatchObject({
      id, lifecycle: { status: "tombstoned" }, time: { valid_to: now().toISOString() },
    });
    expect((await recall()).results).toEqual([]);
    expect(listener.mock.calls.map(([event]) => [event.type, event.id])).toEqual([
      ["created", id], ["tombstoned", id],
    ]);

    const durations = [
      ["P1Y", 365 * day], ["P1M", 30 * day], ["P1W", 7 * day],
      ["PT1H", 3_600_000], ["PT1M", 60_000], ["PT1.5S", 1500],
      ["P1Y2M3W4DT5H6M7.5S", 450 * day + 5 * 3_600_000 + 6 * 60_000 + 7500],
      ["P0D", 0], ["PT0S", 0],
    ] as const;
    for (const [retention, duration] of durations) {
      const retained = { ...record, consent: { retention } };
      expect(retentionExpired(retained, new Date(start + duration - 1)), retention).toBe(false);
      expect(retentionExpired(retained, new Date(start + duration)), retention).toBe(true);
    }
    const { id: noRetention } = await server.remember(draft("unbounded memory"));
    instant += 365 * day;
    expect((await server.get(noRetention)).lifecycle?.status).toBe("active");
  } finally {
    unsubscribe();
  }
});

function storedRecord(id: string, retention: unknown) {
  return {
    ...draft("legacy retention note"),
    ump: UMP_VERSION,
    id,
    time: { created, valid_from: created, valid_to: null },
    lifecycle: { status: "active" as const },
    superseded_by: [],
    consent: { retention: retention as string },
  };
}

it("expires legacy retention spellings as earlier releases did", async () => {
  const start = Date.parse(created);
  for (const [retention, , duration] of legacy) {
    const record = storedRecord("urn:ump:legacy", retention);
    expect(retentionExpired(record, new Date(start + duration - 1)), retention).toBe(false);
    expect(retentionExpired(record, new Date(start + duration)), retention).toBe(true);

    const store = new InMemoryStore();
    await store.put(record);
    const { server, unsubscribe } = testServer(store, () => new Date(start + duration));
    try {
      expect((await server.get(record.id)).lifecycle?.status, retention).toBe("tombstoned");
    } finally {
      unsubscribe();
    }
  }
});

it("revises legacy records into the strict retention spelling", async () => {
  for (const [retention, normalized] of legacy) {
    const store = new InMemoryStore();
    await store.put(storedRecord("urn:ump:legacy", retention));
    const { server, unsubscribe } = testServer(store);
    try {
      const { id } = await server.revise({
        id: "urn:ump:legacy", patch: { body: { text: "updated legacy note" } },
      });
      expect((await store.get(id))?.consent?.retention, retention).toBe(normalized);
    } finally {
      unsubscribe();
    }
  }
});

it("opens legacy records without expiring them from malformed retention", async () => {
  const directory = await mkdtemp("/tmp/ump-retention-");
  try {
    const path = join(directory, "legacy.ump.json");
    const active = unreadable.map((retention, index) =>
      storedRecord(`urn:ump:${String.fromCharCode(97 + index)}`, retention));
    const tombstone = {
      ...active[0]!, id: "urn:ump:tombstone", lifecycle: { status: "tombstoned" },
      time: { created, valid_from: created, valid_to: created },
    };
    const fixture = JSON.stringify([...active, tombstone]);
    await writeFile(path, fixture);

    const store = await JsonFileStore.open(path);
    const now = () => new Date("2026-06-04T10:00:00Z");
    const { server, listener, unsubscribe } = testServer(store, now);
    try {
      const { results } = await server.recall({
        query: "legacy retention note", scope,
        limit: active.length + 1, filter: { valid_at: now().toISOString() },
      });
      expect(results.map((hit) => hit.record.id).sort()).toEqual(active.map(({ id }) => id));
      for (const record of active) {
        expect(await server.get(record.id, scope)).toEqual(record);
        await expect(server.revise({
          id: record.id, patch: { body: { text: "updated legacy note" } },
        })).rejects.toMatchObject(invalidRecord);
        expect(await store.get(record.id)).toEqual(record);
      }
      expect(await server.get(tombstone.id, scope)).toEqual(tombstone);
      expect(await store.all()).toHaveLength(active.length + 1);
      expect(listener).not.toHaveBeenCalled();
      expect(await server.audit({ op: "revise" })).toEqual([]);
      expect(await readFile(path, "utf8")).toBe(fixture);
    } finally {
      unsubscribe();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

interface SchemaNode {
  [keyword: string]: unknown;
  required?: string[];
  properties?: Record<string, SchemaNode>;
}

it("publishes matching retention rules for portable records and MCP", async () => {
  const { server, unsubscribe } = testServer();
  const mcp = await connectMcp(server);
  try {
    const { tools } = await mcp.client.listTools();
    const remember = tools.find((tool) => tool.name === "ump.remember");
    expect(remember).toBeDefined();
    const flat = remember!.inputSchema as SchemaNode;
    const wrapped = flat.properties?.record;
    expect(wrapped).toBeDefined();
    const publishedPattern = portableSchema.properties.consent.properties.retention.pattern;
    const schemas: SchemaNode[] = [portableSchema, flat, wrapped!];
    for (const record of schemas) {
      const consent = record.properties?.consent;
      expect(record.required ?? []).not.toContain("consent");
      expect(consent?.required ?? []).not.toContain("retention");
      expect(consent?.properties?.retention).toMatchObject({
        type: "string", pattern: publishedPattern,
      });
    }

    const syntax = new RegExp(publishedPattern);
    for (const retention of malformed) {
      expect(typeof retention === "string" && syntax.test(retention)).toBe(false);
      expect(validateDraft(withRetention(draft(), retention))).toContainEqual(invalidRecord.message);
    }
    for (const retention of ["P1D", "PT1.5S", "P0D", "P1Y2M3W4DT5H6M7S"]) {
      expect(syntax.test(retention)).toBe(true);
      expect(validateDraft(withRetention(draft(), retention))).toEqual([]);
    }
    expect(validateDraft({ ...draft(), consent: {} })).toEqual([]);
    expect(validateDraft(draft())).toEqual([]);
  } finally {
    unsubscribe();
    await mcp.close();
  }
});
