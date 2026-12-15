"use strict";

const fs = require("node:fs");

const WAVE_COUNT = 4;
const weekly = new Set(require("./weekly-macos.json"));

function partitionMacosPackages(names, scope = "full") {
  if (!["daily", "full"].includes(scope)) throw new Error("Unknown macOS scope.");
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
  const selected = scope === "daily"
    ? names.filter((name) => !name.startsWith("language-") && !weekly.has(name))
    : names;
  const size = Math.floor(selected.length / WAVE_COUNT),
    extra = selected.length % WAVE_COUNT;
  let offset = 0;
  return Array.from({ length: WAVE_COUNT }, (_, index) => {
    const count = size + (index < extra ? 1 : 0),
      wave = selected.slice(offset, offset + count);
    offset += count;
    return wave;
  });
}

function main() {
  if (process.argv.length !== 4 || process.argv[2] !== "--plan")
    throw new Error("Usage: node partition-macos.js --plan <plan.json>");
  const plan = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
  if (!Array.isArray(plan.packages))
    throw new Error("The plan must contain a package array.");
  const scope = process.env.MACOS_SCOPE;
  const waves = partitionMacosPackages(plan.packages.map((item) => item?.name), scope);
  if (scope === "daily") {
    plan.macosPackages = waves.flat();
    fs.writeFileSync(process.argv[3], JSON.stringify(plan, null, 2) + "\n");
  }
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      waves
        .map((wave, index) => `wave${index + 1}=${JSON.stringify(wave)}\n`)
        .join(""),
    );
  console.log(JSON.stringify({ packages: plan.packages.length, waves }));
}

module.exports = { WAVE_COUNT, partitionMacosPackages };
if (require.main === module)
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
