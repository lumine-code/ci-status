"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");
const { MISSING_COMPLETION_STATUS } = require("./run-headless-specs");

function launch(code, flags = ["--require-completion"]) {
  const result = spawnSync(
    process.execPath,
    [
      path.join(__dirname, "run-headless-specs.js"),
      "--timeout",
      "5",
      ...flags,
      "--",
      process.execPath,
      "-e",
      code,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("a stock runner must report completion even when the child exits successfully", () => {
  const result = launch(`
    console.log("LUMINE_TEST_EXIT_STATUS=0");
    console.error("test output mentions LUMINE_TEST_EXIT_STATUS=0");
    process.stderr.write("LUMINE_TEST_EXIT_STATUS=0");
    setTimeout(() => process.stderr.write(" is only diagnostic text\\n"), 50);
  `);
  assert.equal(result.status, MISSING_COMPLETION_STATUS);
  assert.match(result.stderr, /exited without reporting a completed spec run/);
});

test("the complete renderer status line works across stderr chunks", () => {
  const result = launch(`
    process.stderr.write("LUMINE_TEST_EXIT_");
    setTimeout(() => process.stderr.write("STATUS=1\\r\\n"), 50);
    setInterval(() => {}, 1000);
  `);
  assert.equal(result.status, 1, result.stderr);
});

test("a successful renderer marker completes the run even while the child remains active", () => {
  const result = launch(`
    process.stderr.write("LUMINE_TEST_EXIT_STATUS=0\\n");
    setInterval(() => {}, 1000);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test("normal child failures and legacy successes retain their exit status", () => {
  assert.equal(launch("process.exitCode = 7").status, 7);
  assert.equal(launch("process.exitCode = 0", []).status, 0);
});
