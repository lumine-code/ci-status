#!/usr/bin/env node

// Run one Electron spec process in its own process group. The editor reports a
// definitive status after the runner has flushed its output; at that point every
// remaining process is an orphaned helper and the whole group can be reaped.

const { spawn, spawnSync } = require("child_process");
const { createInterface } = require("node:readline");

const MISSING_COMPLETION_STATUS = 125;

function parseArguments(argv) {
  let timeout = 900;
  let cwd = process.cwd();
  let requireCompletion = false;
  let index = 0;
  for (; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") {
      index += 1;
      break;
    }
    if (argument === "--require-completion") {
      requireCompletion = true;
      continue;
    }
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${argument} requires a value.`);
      index += 1;
      return value;
    };
    if (argument === "--timeout") timeout = Number(next());
    else if (argument === "--cwd") cwd = next();
    else throw new Error(`Unknown argument: ${argument}`);
  }
  const command = argv[index];
  const args = argv.slice(index + 1);
  if (!Number.isInteger(timeout) || timeout < 1) {
    throw new Error("--timeout must be a positive number of seconds.");
  }
  if (!command) throw new Error("A command is required after --.");
  return { timeout, cwd, requireCompletion, command, args };
}

function killTree(pid) {
  if (!Number.isInteger(pid)) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: process.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let result = null;

  const finish = (status) => {
    if (result !== null) return;
    result = status;
    clearTimeout(timeout);
    killTree(child.pid);
    setTimeout(() => process.exit(status), 5000).unref();
  };

  child.stdout.on("data", (chunk) => process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  const stderr = createInterface({ input: child.stderr, crlfDelay: Infinity });
  stderr.on("line", (line) => {
    const match = /^LUMINE_TEST_EXIT_STATUS=(\d{1,3})$/.exec(line);
    if (match && Number(match[1]) <= 255) finish(Number(match[1]));
  });
  child.on("error", (error) => {
    process.stderr.write(`${error.stack || error}\n`);
    finish(1);
  });
  child.on("close", (code) => {
    if (result === null && code === 0 && options.requireCompletion) {
      process.stderr.write("The editor exited without reporting a completed spec run.\n");
      process.exitCode = MISSING_COMPLETION_STATUS;
    } else {
      process.exitCode = result ?? code ?? 1;
    }
    clearTimeout(timeout);
  });

  const timeout = setTimeout(() => finish(124), options.timeout * 1000);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
  }
}

module.exports = { MISSING_COMPLETION_STATUS };
