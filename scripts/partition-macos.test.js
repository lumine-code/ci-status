"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { partitionMacosPackages, BATCH_SIZE } = require("./partition-macos");

for (const count of [0, 1, 3, 8, 9, 98, 245, 401])
  test(`partitions ${count} packages exactly once, across balanced batches`, () => {
    const names = Array.from({ length: count }, (_, index) => `package-${index}`),
      original = names.slice(),
      batches = partitionMacosPackages(names),
      sizes = batches.map((batch) => batch.length);
    assert.equal(batches.length, Math.ceil(count / 8));
    assert(sizes.every((size) => size > 0 && size <= BATCH_SIZE));
    assert.deepEqual(batches.flat().sort(), original.slice().sort());
    assert.equal(new Set(batches.flat()).size, count);
    assert(Math.max(...sizes) - Math.min(...sizes) <= 1);
    assert.deepEqual(names, original);
  });

test("invalid or duplicate plan names fail instead of losing or duplicating coverage", () => {
  for (const value of [
    null,
    {},
    "package",
    [""],
    ["package", "package"],
    ["package", null],
    ["package\nbatches=unsafe"],
    ["../package"],
    ["package with spaces"],
  ])
    assert.throws(() => partitionMacosPackages(value));
});

function execute(t, plan, scope = "full") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-ci-mac-batches-"));
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const input = path.join(directory, "plan.json"),
    output = path.join(directory, "outputs.txt"),
    env = { ...process.env, GITHUB_OUTPUT: output, MACOS_SCOPE: scope, SWEEP_TIMESTAMP: "2026-12-20T23:59:59Z" };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "CI") delete env[key];
  fs.writeFileSync(input, JSON.stringify(plan));
  const actual = spawnSync(
    process.execPath,
    [path.join(__dirname, "partition-macos.js"), "--plan", input],
    { env, encoding: "utf8", windowsHide: true },
  );
  return { actual, output, input };
}

test("daily selection preserves the complete plan and defaults new packages to daily", (t) => {
  const names = ["terminal", "language-python", "bookmarks", "future-package"];
  const plan = { packages: names.map((name) => ({ name })), editorSha: "a".repeat(40) };
  const { actual, input } = execute(t, plan, "daily");
  assert.equal(actual.status, 0, actual.stderr);
  const macosPackages = ["terminal", "future-package"];
  assert.deepEqual(JSON.parse(actual.stdout).batches.flat(), macosPackages);
  assert.deepEqual(JSON.parse(fs.readFileSync(input, "utf8")), { ...plan, macosPackages, macosWeekday: 0 });
  assert.deepEqual(partitionMacosPackages(names, "full").flat(), names);
  assert.throws(() => partitionMacosPackages(names, "typo"));
  assert.throws(() => partitionMacosPackages(["bookmarks", "bookmarks"], "daily", 0));
  for (const day of [undefined, -1, 7, NaN, 1.5])
    assert.throws(() => partitionMacosPackages(names, "daily", day), /weekday/);
});

test("the rotation records the required package CI coverage for each weekly entry", () => {
  const weekly = require("./weekly-macos.json");
  assert.equal(weekly["line-ending"], "full");
  assert.equal(weekly["diff-view"], "portable");
  assert.equal(weekly["ide-sass"], "linux");
  for (const [name, coverage] of Object.entries(weekly)) {
    assert.match(name, /^[a-z][a-z0-9-]*$/);
    assert(!name.startsWith("language-"));
    assert(["linux", "portable", "full"].includes(coverage), name);
  }
});

test("each weekly entry runs exactly once per week regardless of input order", () => {
  const rotated = [...Object.keys(require("./weekly-macos.json")), "language-python", "language-javascript"];
  const seen = [];
  for (let day = 0; day < 7; day++) {
    const names = partitionMacosPackages(["terminal", ...rotated], "daily", day).flat();
    assert(names.includes("terminal"));
    const selected = names.filter((name) => name !== "terminal").sort();
    assert.deepEqual(selected, partitionMacosPackages(rotated.toReversed(), "daily", day).flat().sort());
    seen.push(...selected);
  }
  assert.deepEqual(seen.sort(), rotated.sort());
});

test("the plan CLI emits a single complete matrix with stable job and artifact names", (t) => {
  const names = Array.from({ length: 245 }, (_, index) => "package-" + index);
  const { actual, output } = execute(t, { packages: names.map((name) => ({ name })) });
  assert.equal(actual.status, 0, actual.stderr);
  const line = fs.readFileSync(output, "utf8").trim();
  assert.match(line, /^batches=/);
  const values = JSON.parse(line.slice("batches=".length));
  assert.equal(values.length, 31);
  const batches = values.map(({ id, names }, index) => {
    assert.equal(id, "batch-" + (index + 1));
    return names.split(" ");
  });
  assert.deepEqual(batches.flat().sort(), names.sort());
  assert.deepEqual(JSON.parse(actual.stdout), { packages: 245, batches });
});

test("an invalid actual plan fails before any batch outputs are published", (t) => {
  for (const plan of [
    {},
    { packages: null },
    { packages: [null] },
    { packages: [{ name: "same" }, { name: "same" }] },
  ]) {
    const { actual, output } = execute(t, plan);
    assert.equal(actual.status, 1);
    assert.equal(fs.existsSync(output), false);
  }
});

const workflow = fs
  .readFileSync(path.join(__dirname, "../.github/workflows/specs.yml"), "utf8")
  .replace(/\r\n/g, "\n");
const block = workflow.split("  specs-macos:\n")[1].split(/^  [a-zA-Z0-9-]+:/m)[0];
function enabled(options = {}) {
  const condition = block.match(/^    if: \$\{\{ ([^\n]+) \}\}$/m)[1];
  const expression = condition.replace(/\.([a-z]+(?:-[a-z0-9]+)+)/g, '["$1"]');
  return vm.runInNewContext(expression, {
    needs: {
      plan: {
        outputs: {
          count: options.count ?? "245",
          "macos-platforms": options.macos ?? "[]",
          "macos-batches": options.batches ?? "[{}]",
        },
      },
      "editor-macos": { result: options.editor ?? "success" },
    },
    cancelled: () => options.cancelled ?? false,
  });
}

test("independent runner batches retain shared steps, bounded concurrency and every failure", () => {
  assert(workflow.includes("run: node scripts/partition-macos.js --plan plan.json"));
  assert(workflow.includes("macos-batches: ${{ steps.macos_batches.outputs.batches }}"));
  assert(block.includes("needs: [plan, editor-macos]"));
  assert(block.includes("name: macOS ${{ matrix.batch.id }} (${{ matrix.batch.names }})"));
  assert(block.includes("timeout-minutes: 180"));
  assert(block.includes("fail-fast: false"));
  assert(block.includes("max-parallel: 2"));
  assert(block.includes("batch: ${{ fromJSON(needs.plan.outputs.macos-batches) }}"));
  assert(block.includes("steps: *package-spec-steps"));
  assert(workflow.includes("run: node scripts/run-macos-batch.js"));
  assert(workflow.includes("SPEC_BATCH: ${{ matrix.batch.names }}"));
});

test("empty, cancelled and unbuilt selections stop before matrix expansion", () => {
  for (const macos of ["macos-latest", "macos-26-intel"]) {
    const opts = { macos: JSON.stringify([macos]) };
    assert.equal(enabled(opts), true);
    for (const editor of ["failure", "cancelled", "skipped"])
      assert.equal(enabled({ ...opts, editor }), false);
    for (const empty of ["", "[]"]) {
      assert.equal(enabled({ macos: empty }), false);
      assert.equal(enabled({ ...opts, batches: empty }), false);
    }
    assert.equal(enabled({ ...opts, count: "" }), false);
    assert.equal(enabled({ ...opts, cancelled: true }), false);
  }
});
