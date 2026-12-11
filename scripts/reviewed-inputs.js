"use strict";

const fs = require("node:fs");

const MAX_DISPATCH_BYTES = 16 * 1024;
const SHA = /^[a-f0-9]{40}$/;
const SOURCE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/i;
const PEER = /^[a-z0-9][a-z0-9-]*$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSha(value) {
  return typeof value === "string" && SHA.test(value);
}

function validate(inputs) {
  if (!isSha(inputs?.editorSha)) throw new Error("Reviewed inputs require a full editor commit SHA.");
  if (!Array.isArray(inputs.packages) || inputs.packages.length === 0)
    throw new Error("Reviewed inputs require at least one package.");

  const sources = new Set();
  for (const entry of inputs.packages) {
    if (typeof entry?.source !== "string" || !SOURCE.test(entry.source))
      throw new Error("Every reviewed package needs an owner/repository source.");
    if (sources.has(entry.source)) throw new Error(`Duplicate reviewed package: ${entry.source}.`);
    sources.add(entry.source);
    if (!isSha(entry.sha))
      throw new Error(`Reviewed package ${entry.source} needs a full commit SHA.`);
    if (!isObject(entry.specPackageShas))
      throw new Error(`Reviewed package ${entry.source} needs a specPackageShas object.`);
    for (const [peer, sha] of Object.entries(entry.specPackageShas)) {
      if (!PEER.test(peer) || !isSha(sha))
        throw new Error(`Invalid reviewed spec package pin for ${entry.source}: ${JSON.stringify(peer)}.`);
    }
  }
  return inputs;
}

function inputsFromPlan(plan) {
  if (!Array.isArray(plan?.packages) || !Array.isArray(plan.unresolved))
    throw new Error("The spec plan must contain packages and unresolved arrays.");
  if (plan.unresolved.length > 0) throw new Error("The spec plan contains unresolved packages.");
  if (!isObject(plan.specPackageShas)) throw new Error("The spec plan needs a specPackageShas object.");

  return validate({
    editorSha: plan.editorSha,
    packages: plan.packages.map((entry) => {
      const source = `${plan.org}/${entry?.name}`;
      if (
        typeof plan.org !== "string" ||
        typeof entry?.name !== "string" ||
        entry.source !== source ||
        entry.repository !== source ||
        entry.cloneUrl !== `https://github.com/${source}.git`
      ) {
        throw new Error(`Invalid GitHub source for a package in the spec plan: ${source}.`);
      }
      if (!Array.isArray(entry.specPackages))
        throw new Error(`The spec plan is missing the declared spec packages for ${source}.`);
      const specPackageShas = Object.fromEntries(
        entry.specPackages.map((peer) => {
          if (typeof peer !== "string" || !PEER.test(peer) || !Object.hasOwn(plan.specPackageShas, peer))
            throw new Error(`Invalid or missing spec package pin for ${source}: ${JSON.stringify(peer)}.`);
          return [peer, plan.specPackageShas[peer]];
        }),
      );
      return { source, sha: entry.sha, specPackageShas };
    }),
  });
}

function readReviewedPlan(file) {
  return inputsFromPlan(JSON.parse(fs.readFileSync(file, "utf8")));
}

function verifyDispatchSize(text) {
  if (Buffer.byteLength(text) > MAX_DISPATCH_BYTES)
    throw new Error(`Reviewed workflow inputs exceed ${MAX_DISPATCH_BYTES} UTF-8 bytes. Select a smaller package set.`);
}

function parseDispatchInputs(text) {
  verifyDispatchSize(text);
  return validate(JSON.parse(text));
}

function verifyEditorSha(actual, expected) {
  if (actual !== expected)
    throw new Error(`Editor SHA mismatch: expected ${expected}, planned ${actual ?? "none"}.`);
}

function verifyReviewedInputs(plan, expected) {
  const actual = inputsFromPlan(plan);
  verifyEditorSha(actual.editorSha, expected.editorSha);
  const bySource = new Map(actual.packages.map((entry) => [entry.source, entry]));
  for (const entry of expected.packages) {
    const planned = bySource.get(entry.source);
    if (!planned) throw new Error(`Reviewed package is missing from the plan: ${entry.source}.`);
    if (planned.sha !== entry.sha)
      throw new Error(`${entry.source} SHA mismatch: expected ${entry.sha}, planned ${planned.sha}.`);

    const peerNames = new Set([
      ...Object.keys(entry.specPackageShas),
      ...Object.keys(planned.specPackageShas),
    ]);
    for (const peer of peerNames) {
      const reviewedSha = Object.hasOwn(entry.specPackageShas, peer)
        ? entry.specPackageShas[peer]
        : "none";
      const plannedSha = Object.hasOwn(planned.specPackageShas, peer)
        ? planned.specPackageShas[peer]
        : "none";
      if (reviewedSha !== plannedSha)
        throw new Error(
          `${entry.source} spec package ${peer} SHA mismatch: expected ${reviewedSha}, planned ${plannedSha}.`,
        );
    }
    bySource.delete(entry.source);
  }
  if (bySource.size > 0)
    throw new Error(`The plan contains unreviewed packages: ${[...bySource.keys()].join(", ")}.`);
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3)
      throw new Error("Usage: node scripts/reviewed-inputs.js <archived-plan.json>");
    const output = JSON.stringify(readReviewedPlan(process.argv[2]));
    verifyDispatchSize(output);
    process.stdout.write(`${output}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { readReviewedPlan, parseDispatchInputs, verifyEditorSha, verifyReviewedInputs };
