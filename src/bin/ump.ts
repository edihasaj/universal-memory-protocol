#!/usr/bin/env node
/**
 * ump - the Universal Memory Protocol CLI.
 *
 *   ump memory [--http <port>] [--store json|markdown] [--dir <path>]
 *   ump serve  [--http <port>]
 *   ump import --owner <did> [--project <repo>] [--out <file>] <paths...>
 *   ump audit  [--verify] [--op <op>] [--actor <did>] [--limit <n>] [--dir <path>]
 *   ump conformance <url> [--token <cap>]
 *   ump demo
 *
 * --store overrides UMP_STORE (json or markdown, unset means json).
 * --http overrides UMP_HTTP (decimal port 1-65535, unset means stdio only).
 */

import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  UmpServer,
  InMemoryStore,
  JsonlAuditLog,
  createMcpServer,
  createHttpServer,
  generateKeyPair,
  rehydrate,
  file,
  importMemorySources,
  type AuditLog,
  type AuditOp,
  type ImportSource,
} from "../index.ts";
import { runConformance } from "../conformance.ts";
import { readHttpPort, readStoreKind } from "../cli/config.ts";
import { resolveDir, loadOrCreateKey, openStore } from "../cli/runtime.ts";
import * as ui from "../cli/ui.ts";

const VERSION = readVersion();

const { flags, positionals } = parseArgs(process.argv.slice(2));
const cmd = positionals.shift();

if (flags.version || flags.v) {
  process.stdout.write(`ump ${VERSION}\n`);
  process.exit(0);
}
if (!cmd || cmd === "help" || flags.help || flags.h) {
  if (cmd && cmd !== "help") printCommandHelp(cmd); // exits inside
  printHelp();
  process.exit(cmd ? 0 : flags.help || flags.h ? 0 : 1);
}

switch (cmd) {
  case "memory": await memory(); break;
  case "serve": await serve(); break;
  case "import": await runImport(); break;
  case "audit": await audit(); break;
  case "conformance": await conformance(); break;
  case "demo": await demo(); break;
  default:
    ui.note(ui.err(`unknown command: ${cmd}`));
    printHelp();
    process.exit(1);
}

// ── commands ────────────────────────────────────────────────────────────

async function memory(): Promise<void> {
  if (flags.help || flags.h) return printCommandHelp("memory");
  const kind = readStoreKind(flags.store);
  const port = readHttpPort(flags.http);
  const dir = resolveDir(str(flags.dir));
  const key = loadOrCreateKey(dir);
  const { store, location } = await openStore(kind, dir);
  const auditOn = process.env.UMP_AUDIT !== "off" && !flags["no-audit"];
  const audit = auditOn
    ? await JsonlAuditLog.open(join(dir, "audit.log.jsonl"), { key })
    : undefined;

  const server = new UmpServer({
    name: "ump-memory", version: VERSION, conformance: "L2", store, key, audit,
  });

  if (port !== undefined) createHttpServer(server, { wellKnown: { owner: key.did } }).listen(port, () => {});

  summary("memory", { owner: key.did, data: location, store: kind, port, audit: auditOn });
  await createMcpServer(server, { owner: key.did }).connect(new StdioServerTransport());
}

async function audit(): Promise<void> {
  if (flags.help || flags.h) return printCommandHelp("audit");
  const dir = resolveDir(str(flags.dir));
  const log: AuditLog = await JsonlAuditLog.open(join(dir, "audit.log.jsonl"));

  if (flags.verify) {
    const v = await log.verify();
    ui.note(`\n${ui.brand()}  ${ui.dim("audit verify")}\n`);
    ui.note(
      v.ok
        ? `  ${ui.green(ui.bold(`chain intact - ${v.count} events`))}\n`
        : `  ${ui.red(ui.bold(`BROKEN at seq ${v.brokenAt}: ${v.reason}`))}\n`,
    );
    process.exit(v.ok ? 0 : 1);
  }

  const events = await log.query({
    op: str(flags.op) as AuditOp | undefined,
    actor: str(flags.actor),
    target: str(flags.target),
    limit: flags.limit ? Number(str(flags.limit)) : 20,
  });
  ui.note(`\n${ui.brand()}  ${ui.dim("audit trail")} ${ui.gray(join(dir, "audit.log.jsonl"))}\n`);
  if (events.length === 0) ui.note(`  ${ui.dim("no matching events")}\n`);
  for (const e of events) {
    const who = e.actor?.did ? ui.dim(short(e.actor.did)) : ui.gray("-");
    const what = e.targets?.length ? ui.gray(e.targets.map(short).join(", ")) : "";
    ui.note(`  ${ui.dim(String(e.seq).padStart(4))} ${e.ts}  ${ui.bold(e.op.padEnd(9))} ${who}  ${ui.dim(e.result ?? "")} ${what}`);
  }
  ui.note("");
}

async function serve(): Promise<void> {
  if (flags.help || flags.h) return printCommandHelp("serve");
  const port = readHttpPort(flags.http);
  const key = generateKeyPair();
  const server = new UmpServer({
    name: "ump-serve", version: VERSION, conformance: "L3",
    store: new InMemoryStore(), key,
  });
  if (port !== undefined) createHttpServer(server, { wellKnown: { owner: key.did } }).listen(port, () => {});
  summary("serve (ephemeral)", { owner: key.did, data: "in-memory", store: "memory", port });
  await createMcpServer(server, { owner: key.did }).connect(new StdioServerTransport());
}

async function runImport(): Promise<void> {
  if (flags.help || flags.h || positionals.length === 0) return printCommandHelp("import");
  const owner = str(flags.owner) ?? process.env.UMP_OWNER;
  if (!owner) { ui.note(ui.err("--owner <did-or-owner> is required")); process.exit(2); }
  const project = str(flags.project) ?? process.env.UMP_PROJECT;
  const kind = str(flags.kind) as ImportSource["kind"] | undefined;

  const records = await importMemorySources(
    positionals.map((path) => ({ path, kind, project })),
    { owner, project },
  );
  const json = file.toJson(records as never);
  const out = str(flags.out);
  if (out) {
    await writeFile(out, json, "utf8");
    ui.note(ui.ok(`imported ${ui.bold(String(records.length))} records ${ui.arrow()} ${out}`));
  } else {
    process.stdout.write(json);
  }
}

async function conformance(): Promise<void> {
  const url = positionals[0];
  if (flags.help || flags.h || !url) return printCommandHelp("conformance");
  const report = await runConformance(url, { token: str(flags.token) });
  ui.note(`\n${ui.brand()}  conformance ${ui.dim(url)}\n`);
  for (const c of report.checks) {
    ui.note(`  ${c.ok ? ui.ok("") : ui.err("")}${ui.dim(`[${c.level}]`)} ${c.id}  ${ui.gray(c.detail)}`);
  }
  const good = report.level !== "none";
  ui.note(`\n  ${good ? ui.green(ui.bold(report.badge)) : ui.red(report.badge)}\n`);
  process.exit(good ? 0 : 1);
}

async function demo(): Promise<void> {
  const owner = generateKeyPair();
  ui.note(`\n${ui.brand()}  ${ui.dim("cross-vendor round-trip")}\n`);

  const a = new UmpServer({ name: "claude-code", version: VERSION, store: new InMemoryStore(), key: owner });
  const { id } = await a.remember({
    kind: "procedural",
    body: { text: "Always run `pnpm gate` before handoff in this repo." },
    scope: { owner: owner.did, project: "example/project", agent: "claude-code", visibility: "private" },
    provenance: { actor: owner.did, actor_kind: "user", method: "user_correction" },
  });
  ui.note(ui.ok(`agent A wrote ${ui.dim(id)} (signed, content-addressed)`));

  const exported = file.exportRecords(
    (await a.recall({ query: "handoff", scope: { owner: owner.did } })).results.map((r) => r.record),
  );
  ui.note(ui.ok(`exported to portable UMP JSON (${exported.length} record)`));

  const b = new UmpServer({ name: "codex", version: VERSION, store: new InMemoryStore() });
  for (const rec of file.fromJson(file.toJson(exported))) await b.remember(rec);
  ui.note(ui.ok("agent B imported it (signature verified across vendors)"));

  const hit = await b.recall({ query: "what should I do before I hand off?", scope: { owner: owner.did } });
  ui.note(ui.ok(`agent B recalled it ${ui.arrow()} injection-safe context:\n`));
  ui.note(rehydrate(hit.results).text + "\n");
}

// ── help ────────────────────────────────────────────────────────────────

function printHelp(): void {
  process.stdout.write(
    `\n${ui.brand()}  ${ui.dim("v" + VERSION)}\n\n` +
    `${ui.bold("Usage")}  ump <command> [options]\n\n` +
    `${ui.bold("Commands")}\n` +
    ui.list([
      ["memory", "Persistent MCP memory server (~/.ump) - the install wedge"],
      ["serve", "Ephemeral in-memory reference server"],
      ["import", "Import AGENTS.md / CLAUDE.md / Markdown into UMP records"],
      ["audit", "Inspect or verify the local audit trail (who did what)"],
      ["conformance", "Probe an endpoint and report its conformance level"],
      ["demo", "Run the cross-vendor round-trip"],
    ]) + "\n\n" +
    `${ui.bold("Options")}\n` +
    ui.list([
      ["-h, --help", "Show help (also: ump <command> --help)"],
      ["-v, --version", "Show version"],
    ]) + "\n\n" +
    `${ui.bold("Examples")}\n` +
    `  ${ui.gray("ump memory --http 4000")}\n` +
    `  ${ui.gray("ump memory --store markdown")}\n` +
    `  ${ui.gray("ump import --owner did:key:z... AGENTS.md CLAUDE.md")}\n` +
    `  ${ui.gray("ump conformance http://localhost:4000")}\n\n` +
    `${ui.dim("MCP host config:")} ${ui.gray('{ "command": "npx", "args": ["-y","@universalmemoryprotocol/core","ump-memory"] }')}\n\n`,
  );
}

function printCommandHelp(name: string): void {
  const httpHelp = "  --http overrides UMP_HTTP. Use a decimal port from 1 to 65535.\n" +
    "  Omit --http and unset UMP_HTTP for MCP over stdio only. Empty values are invalid.";
  const help: Record<string, string> = {
    memory: "ump memory [--http <port>] [--store json|markdown] [--dir <path>]\n\n" +
      "Persistent MCP memory server. Stable operator key + records under ~/.ump.\n\n" +
      "  --dir overrides UMP_DIR. The default directory is ~/.ump.\n" +
      "  --store overrides UMP_STORE. Use json or markdown.\n" +
      "  Omit --store and unset UMP_STORE for JSON. Empty values are invalid.\n" + httpHelp,
    serve: "ump serve [--http <port>]\n\nEphemeral in-memory reference server.\n\n" + httpHelp,
    import: "ump import --owner <did> [--project <repo>] [--kind agents|claude|recall|obsidian|generic_markdown] [--out <file>] <paths...>\n\nTranslate existing memory files into portable UMP records.",
    audit: "ump audit [--verify] [--op <op>] [--actor <did>] [--target <id>] [--limit <n>] [--dir <path>]\n\nRead the append-only, hash-chained audit trail under ~/.ump. --verify checks chain + signature integrity.",
    conformance: "ump conformance <url> [--token <cap>]\n\nProbe a UMP HTTP endpoint and report the highest level it proves.",
  };
  process.stdout.write(`\n${ui.brand()}\n\n${help[name] ?? "ump " + name}\n\n`);
  process.exit(0);
}

// ── helpers ───────────────────────────────────────────────────────────────

function summary(
  mode: string,
  o: { owner: string; data: string; store: string; port?: number; audit?: boolean },
): void {
  const bindings = `MCP ${ui.dim("(stdio)")}` + (o.port ? `, HTTP ${ui.dim(":" + o.port)}` : "");
  ui.note(
    `\n${ui.brand()}  ${ui.dim(mode)}\n` +
    ui.row("owner", o.owner) + "\n" +
    ui.row("data", o.data) + "\n" +
    ui.row("store", o.store) + "\n" +
    (o.audit === undefined ? "" : ui.row("audit", o.audit ? "on" : "off") + "\n") +
    ui.row("bindings", bindings) + "\n",
  );
}

/** Abbreviate a DID or urn:ump id for compact CLI display. */
function short(id: string): string {
  if (id.length <= 24) return id;
  return `${id.slice(0, 16)}…${id.slice(-4)}`;
}

function str(v: string | boolean | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function parseArgs(argv: string[]): {
  flags: Record<string, string | boolean>;
  positionals: string[];
} {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--owner=") || a.startsWith("--out=")) {
      const equals = a.indexOf("=");
      flags[a.slice(2, equals)] = a.slice(equals + 1);
    } else if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i++; }
    } else if (a.startsWith("-") && a.length > 1) {
      flags[a.slice(1)] = true;
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function readVersion(): string {
  try {
    return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "1.0.5";
  }
}
