"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { partitionMacosPackages } = require("./partition-macos");

// Keep the single-package runner as the sole owner of installation, SHA
// checks, Electron isolation, timeout and cleanup. Each child owns its report.
function runBatch(plan, names, run) {
  const batches = partitionMacosPackages(
    plan.packages.map(({ name }) => name),
    plan.macosPackages ? "daily" : "full",
    plan.macosWeekday,
  );
  if (plan.macosPackages) {
    const selected = new Set(batches.flat());
    if (selected.size !== plan.macosPackages.length || plan.macosPackages.some((name) => !selected.delete(name)))
      throw new Error("The macOS selection does not match the recorded weekday.");
  }
  if (!names || !batches.some((batch) => batch.join(" ") === names))
    throw new Error("The requested macOS batch does not match the editor's plan.");
  let failed = false;
  for (const name of names.split(" ")) {
    const result = run(name);
    if (result.status !== 0 || result.error) failed = true;
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  const plan = JSON.parse(fs.readFileSync("plan.json", "utf8"));
  fs.mkdirSync("results", { recursive: true });
  process.exitCode = runBatch(plan, process.env.SPEC_BATCH, (name) => {
    const result = spawnSync(
      process.execPath,
      [
        path.join(__dirname, "run-specs.js"),
        "--plan",
        "plan.json",
        "--package",
        name,
        "--editor",
        "lumine",
      ],
      { stdio: "inherit" },
    );
    if (result.error) console.error(result.error);
    // Preserve each child outcome independently, including when a later
    // package interrupts the batch before the step can publish outputs.
    fs.writeFileSync(
      path.join("results", name + ".outcome"),
      result.status === 0 && !result.error ? "success" : "failure",
    );
    return result;
  });
}

module.exports = { runBatch };
