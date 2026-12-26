"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { runBatch } = require("./run-macos-batch");

const packages = ["terminal", "language-python", "another"].map((name) => ({ name }));

test("each planned package runs once even after a failure, crash or spawn error", () => {
  for (const result of [
    { status: 0 },
    { status: 1 },
    { status: null },
    { error: new Error("spawn failed") },
  ]) {
    const seen = [];
    const code = runBatch({ packages }, "terminal language-python another", (name) => {
      seen.push(name);
      return name === "language-python" ? result : { status: 0 };
    });
    assert.deepEqual(
      seen,
      packages.map(({ name }) => name),
    );
    assert.equal(code, result.status === 0 ? 0 : 1);
  }
});

test("daily selection and the full plan must match the requested batch exactly", () => {
  const plan = { packages, macosWeekday: 0, macosPackages: ["terminal", "another"] };
  assert.throws(() => runBatch({ ...plan, macosPackages: ["another"] }, "another", () => {}), /weekday/);
  const seen = [];
  const run = (name) => {
    seen.push(name);
    return { status: 0 };
  };
  for (const names of [
    "",
    "terminal",
    "terminal another another",
    "terminal language-python another",
    "unknown",
  ])
    assert.throws(() => runBatch(plan, names, run), /does not match/);
  assert.deepEqual(seen, []);
  assert.equal(runBatch(plan, "terminal another", run), 0);
  assert.deepEqual(seen, plan.macosPackages);
});
