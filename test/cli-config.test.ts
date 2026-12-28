import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const commandTimeout = 8_000;
const testTimeout = 12_000;
const persistent = [
  { name: "ump-memory", args: ["src/bin/memory.ts"] },
  { name: "ump memory", args: ["src/bin/ump.ts", "memory"] },
];
const ephemeral = [
  { name: "ump-serve", args: ["src/bin/serve.ts"] },
  { name: "ump serve", args: ["src/bin/ump.ts", "serve"] },
];
const launchers = [...persistent, ...ephemeral];
const memory = persistent[1]!;
const serve = ephemeral[1]!;

const invalidStores = ["sqlite", "", " \t"];
const invalidPorts = ["", " \t", "abc", "1.5", "-1", "0", "65536", "0x10", "1e3", "+80", " 4000 "];
const storeMessage = /json or markdown/;
const portMessage = /decimal integer from 1 to 65535/;
const recordText = "Persist this record through the MCP CLI.";

let root: string;
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ump-cli-config-"));
  dir = join(root, "data");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function environment(settings: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, UMP_DIR: dir };
  delete env.UMP_HTTP;
  delete env.UMP_STORE;
  delete env.UMP_AUDIT;
  return { ...env, ...settings };
}

function nodeArgs(args: string[]): string[] {
  return ["--experimental-strip-types", ...args];
}

async function expectRejection(
  args: string[], settings: NodeJS.ProcessEnv, setting: string, message: RegExp,
): Promise<void> {
  const failure: unknown = await exec(process.execPath, nodeArgs(args), {
    env: environment(settings), timeout: commandTimeout, killSignal: "SIGKILL",
  }).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: expect.any(Number), signal: null, killed: false, stdout: "",
    stderr: expect.stringMatching(new RegExp(`${setting}.*${message.source}`)),
  });
  expect(failure).not.toHaveProperty("code", 0);
  expect(failure).not.toMatchObject({ stderr: expect.stringMatching(/binding on|bindings\s+MCP/) });
  expect(existsSync(dir)).toBe(false);
}

type Request = (method: string, params?: object) => Promise<unknown>;

async function withMcp(
  args: string[], settings: NodeJS.ProcessEnv, use: (request: Request) => Promise<void>,
  http = false,
): Promise<void> {
  const child = spawn(process.execPath, nodeArgs(args), {
    env: environment(settings), timeout: commandTimeout, killSignal: "SIGKILL",
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", (error) => { stderr += error.message; });
  child.stdin.on("error", (error) => { stderr += error.message; });

  const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.once("close", (code, signal) => resolve([code, signal]));
  });
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  let nextId = 0;
  function send(message: object): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  const request: Request = async (method, params) => {
    const id = ++nextId;
    send({ id, method, params });
    const line = await messages.next();
    if (line.done) throw new Error(`CLI closed during ${method}: ${stderr}`);
    const response = JSON.parse(line.value);
    expect(response).toMatchObject({ jsonrpc: "2.0", id });
    expect(response).not.toHaveProperty("error");
    return response.result;
  };

  try {
    expect(await request("initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "ump-cli-config-test", version: "1" },
    })).toMatchObject({ protocolVersion: LATEST_PROTOCOL_VERSION, serverInfo: { name: "ump" } });
    send({ method: "notifications/initialized" });
    expect(await request("tools/list")).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: "ump.capabilities" })]),
    });
    await use(request);
    if (!http) {
      child.stdin.end();
      expect(await closed, stderr).toEqual([0, null]);
    }
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

async function remember(request: Request): Promise<void> {
  const result = await request("tools/call", {
    name: "ump.remember",
    arguments: {
      kind: "semantic",
      body: { text: recordText },
      scope: { owner: "did:key:zCliConfigTest", visibility: "private" },
    },
  });
  expect(result).not.toHaveProperty("isError", true);
  expect(result).toMatchObject({
    content: [{ type: "text", text: expect.stringContaining('"result":"created"') }],
  });
}

async function expectStore(kind: string): Promise<void> {
  const jsonPath = join(dir, "memory.ump.json");
  const markdownDir = join(dir, "memory.d");
  if (kind === "markdown") {
    const files = await readdir(markdownDir);
    expect(files).toEqual([expect.stringMatching(/\.ump\.md$/)]);
    expect(await readFile(join(markdownDir, files[0]!), "utf8")).toContain(recordText);
    expect(existsSync(jsonPath)).toBe(false);
  } else {
    expect(await readFile(jsonPath, "utf8")).toContain(recordText);
    expect(existsSync(markdownDir)).toBe(false);
  }
}

async function availablePort(): Promise<number> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    listener.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

async function expectCapabilities(port: number): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/ump/capabilities`, {
    signal: AbortSignal.timeout(2_000),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ bindings: expect.arrayContaining(["http", "mcp"]) });
}

describe("CLI startup configuration", () => {
  it.each(persistent.flatMap(({ name, args }) => invalidStores.map((value) => ({ name, args, value }))))(
    "$name rejects invalid store configuration ($value)", async ({ args, value }) => {
      await expectRejection(args, { UMP_STORE: value }, "UMP_STORE", storeMessage);
    }, testTimeout,
  );

  it.each(launchers.flatMap(({ name, args }) => invalidPorts.map((value) => ({ name, args, value }))))(
    "$name rejects invalid HTTP configuration ($value)", async ({ args, value }) => {
      await expectRejection(args, { UMP_HTTP: value }, "UMP_HTTP", portMessage);
    }, testTimeout,
  );

  it.each(persistent.flatMap(({ name, args }) => [undefined, "json", "markdown"].map((value) => ({ name, args, value }))))(
    "$name selects the requested persistent store ($value)", async ({ args, value }) => {
      await withMcp(args, value === undefined ? {} : { UMP_STORE: value }, remember);
      await expectStore(value ?? "json");
    }, testTimeout,
  );

  it.each(launchers)("$name starts the requested HTTP binding (unset)", async ({ args }) => {
    await withMcp(args, {}, async () => {});
  }, testTimeout);

  it.each(launchers)("$name starts the requested HTTP binding (decimal port)", async ({ args }) => {
    const port = await availablePort();
    await withMcp(args, { UMP_HTTP: String(port) }, () => expectCapabilities(port), true);
  }, testTimeout);

  it("ump memory honors CLI configuration precedence for a valid store flag", async () => {
    await withMcp([...memory.args, "--store", "markdown"], { UMP_STORE: "sqlite" }, remember);
    await expectStore("markdown");
  }, testTimeout);

  it.each([memory, serve])("$name honors CLI configuration precedence for a valid port flag", async ({ args }) => {
    const port = await availablePort();
    await withMcp([...args, "--http", String(port)], { UMP_HTTP: "abc" },
      () => expectCapabilities(port), true);
  }, testTimeout);

  it.each([
    ...[["sqlite"], [""], []].map((values) => ({
      ...memory, flag: "--store", values, env: { UMP_STORE: "json" }, message: storeMessage,
    })),
    ...[memory, serve].flatMap((command) => [["0"], [""], []].map((values) => ({
      ...command, flag: "--http", values, env: { UMP_HTTP: "4000" }, message: portMessage,
    }))),
  ])("$name honors CLI configuration precedence for invalid $flag values ($values)",
    async ({ args, flag, values, env, message }) => {
      await expectRejection([...args, flag, ...values], env, flag, message);
    }, testTimeout,
  );

  it.each(ephemeral)("$name ignores UMP_STORE", async ({ args }) => {
    await withMcp(args, { UMP_STORE: "sqlite" }, async () => {});
    expect(existsSync(dir)).toBe(false);
  }, testTimeout);

  it.each([memory, serve])("$name prints help with invalid environment settings", async ({ args }) => {
    const { stdout, stderr } = await exec(process.execPath, nodeArgs([...args, "--help"]), {
      env: environment({ UMP_HTTP: "", UMP_STORE: "" }), timeout: commandTimeout,
    });
    expect(stdout).toContain("--http overrides UMP_HTTP");
    expect(stderr).toBe("");
    expect(existsSync(dir)).toBe(false);
  }, testTimeout);
});
