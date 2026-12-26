"use strict";

const fs = require("node:fs");

const BATCH_SIZE = 8;
const weekly = require("./weekly-macos.json");

// A name keeps its slot when unrelated packages are added or removed.
function weekday(name) {
  let value = 0;
  for (const char of name) value = (value * 31 + char.charCodeAt(0)) % 7;
  return value;
}

function partitionMacosPackages(names, scope = "full", day) {
  if (!["daily", "full"].includes(scope)) throw new Error("Unknown macOS scope.");
  if (scope === "daily" && (!Number.isInteger(day) || day < 0 || day > 6))
    throw new Error("Expected a UTC weekday for a daily macOS sweep.");
  if (
    !Array.isArray(names) ||
    names.some(
      (name) =>
        typeof name !== "string" ||
        !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name),
    )
  )
    throw new Error("Package names must be an array of valid names.");
  if (new Set(names).size !== names.length)
    throw new Error("Duplicate package names cannot be partitioned.");
  const selected =
    scope === "daily"
      ? names.filter(
          (name) =>
            (!name.startsWith("language-") && !Object.hasOwn(weekly, name)) || weekday(name) === day,
        )
      : names;
  // Spread adjacent package families across runners and keep batches balanced.
  const count = Math.ceil(selected.length / BATCH_SIZE);
  const batches = Array.from({ length: count }, () => []);
  selected.forEach((name, index) => batches[index % count].push(name));
  return batches;
}

function main() {
  if (process.argv.length !== 4 || process.argv[2] !== "--plan")
    throw new Error("Usage: node partition-macos.js --plan <plan.json>");
  const plan = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
  if (!Array.isArray(plan.packages)) throw new Error("The plan must contain a package array.");
  const scope = process.env.MACOS_SCOPE;
  const day = new Date(process.env.SWEEP_TIMESTAMP).getUTCDay();
  const batches = partitionMacosPackages(
    plan.packages.map((item) => item?.name),
    scope,
    day,
  );
  if (scope === "daily") {
    plan.macosWeekday = day;
    const selected = new Set(batches.flat());
    plan.macosPackages = plan.packages.map(({ name }) => name).filter((name) => selected.has(name));
    fs.writeFileSync(process.argv[3], JSON.stringify(plan, null, 2) + "\n");
  }
  const matrix = batches.map((names, index) => ({
    id: "batch-" + (index + 1),
    names: names.join(" "),
  }));
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "batches=" + JSON.stringify(matrix) + "\n");
  console.log(JSON.stringify({ packages: plan.packages.length, batches }));
}

module.exports = { BATCH_SIZE, partitionMacosPackages };
if (require.main === module)
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
