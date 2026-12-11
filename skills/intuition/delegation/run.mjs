#!/usr/bin/env node
/**
 * Launcher for the delegation scripts. Plain Node ≥ 20.6, no dependencies.
 *
 *   node <skill>/delegation/run.mjs <command> [flags]
 *
 * Skill folders may be read-only once installed, so on first use the scripts are copied to
 * $INTUITION_HOME/runtime/delegation-<content hash> (default ~/.intuition) and their pinned
 * dependencies installed there with `npm ci` from the committed lockfile. Later runs reuse it.
 * Developers: INTUITION_DELEGATION_DEV=1 runs the scripts in place (needs `npm ci` in this folder).
 * stdout carries only the command's JSON result; installer output goes to stderr.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const COMMANDS = {
  "detect-host": ["src/bin/detect-host.ts"],
  "ensure-ows": ["src/bin/ensure-ows.ts"],
  "provision-agent": ["src/bin/provision-agent.ts"],
  "sign-eoa": ["src/bin/sign-eoa.ts"],
  "wallet-check": ["src/bin/wallet-check.ts"],
  "setup-code": ["src/bin/setup-code.ts"],
  "import-link": ["src/bin/import-link.ts"],
  "await-link": ["src/bin/await-link.ts"],
  "quest-delegation": ["src/bin/quest-delegation.ts"],
  "quest-voices": ["src/bin/quest-voices.ts"],
  "quest-agenda": ["src/bin/quest-agenda.ts"],
  "quest-relay": ["src/bin/quest-relay.ts"],
  "quest-delegate": ["src/bin/quest-delegate.ts"],
  caps: ["src/bin/caps.ts"],
  "setup-server": ["src/bin/setup-server.ts"],
  status: ["src/bin/status.ts"],
  revoke: ["src/bin/revoke.ts"],
  deposit: ["src/bin/act.ts", "deposit"],
  withdraw: ["src/bin/act.ts", "withdraw"],
  "create-atoms": ["src/bin/act.ts", "create-atoms"],
  "create-triples": ["src/bin/act.ts", "create-triples"],
  fund: ["src/bin/act.ts", "fund"],
  "refill-gas": ["src/bin/act.ts", "refill-gas"],
};

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 20 || (major === 20 && minor < 6)) {
  console.log(JSON.stringify({ status: "error", code: "node_too_old", reason: `Node ≥ 20.6 required, found ${process.versions.node}` }));
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || !COMMANDS[cmd]) {
  console.log(JSON.stringify({ status: "error", code: "bad_command", reason: `usage: run.mjs <${Object.keys(COMMANDS).join("|")}> [flags]` }));
  process.exit(1);
}

const SHIPPED = ["package.json", "package-lock.json", "tsconfig.json", "src", "web"];

function files(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

function runtimeDir() {
  if (process.env.INTUITION_DELEGATION_DEV === "1") {
    if (!existsSync(join(here, "node_modules", "tsx"))) fatal("dev_setup", "INTUITION_DELEGATION_DEV=1 needs `npm ci` in " + here);
    return here;
  }
  const h = createHash("sha256");
  for (const entry of SHIPPED) {
    const p = join(here, entry);
    if (!existsSync(p)) continue;
    for (const f of statSync(p).isDirectory() ? files(p).sort() : [p]) h.update(relative(here, f)).update(readFileSync(f));
  }
  const home = process.env.INTUITION_HOME || join(homedir(), ".intuition");
  const dir = join(home, "runtime", `delegation-${h.digest("hex").slice(0, 16)}`);
  if (existsSync(join(dir, ".ready"))) return dir;

  process.stderr.write(`first run: installing the delegation scripts' pinned dependencies into ${dir} …\n`);
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  for (const entry of SHIPPED) if (existsSync(join(here, entry))) cpSync(join(here, entry), join(tmp, entry), { recursive: true });
  // npm's own stdout goes to our stderr: stdout is reserved for the one JSON result.
  const r = spawnSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], {
    cwd: tmp,
    stdio: ["ignore", 2, 2],
    shell: process.platform === "win32", // npm.cmd needs a shell on Windows (Node ≥ 20.12.2)
  });
  if (r.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    fatal("install_failed", "npm ci failed — check network access to the npm registry");
  }
  writeFileSync(join(tmp, ".ready"), new Date().toISOString());
  // Another first run may have finished meanwhile: keep the one already in place.
  if (existsSync(join(dir, ".ready"))) {
    rmSync(tmp, { recursive: true, force: true });
    return dir;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    if (!existsSync(join(dir, ".ready"))) fatal("install_failed", "could not move the runtime into place — retry");
  }
  return dir;
}

function fatal(code, reason) {
  console.log(JSON.stringify({ status: "error", code, reason }));
  process.exit(1);
}

const dir = runtimeDir();
const tsx = pathToFileURL(createRequire(join(dir, "package.json")).resolve("tsx/esm")).href;
const [script, ...preArgs] = COMMANDS[cmd];
const r = spawnSync(process.execPath, ["--import", tsx, join(dir, script), ...preArgs, ...rest], { stdio: "inherit", env: process.env });
process.exit(r.status ?? 1);
