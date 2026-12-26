"use strict";

// Run one package or one local shard of the plan produced by `plan-specs.js`.
//
// Each package is checked out at its planned commit, its dependencies installed, and
// its integration suites run inside the prebuilt editor checkout — the same
// invocation every package's own CI uses, so a failure here means the same
// thing it would there. Every checkout is discarded afterwards, which also keeps
// a local multi-package shard from filling its machine with `node_modules`.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { MISSING_COMPLETION_STATUS } = require("./run-headless-specs");

function parseArguments(argv) {
  const options = {
    plan: "plan.json",
    shard: 0,
    package: null,
    editor: null,
    out: null,
    timeout: 900,
    workspace: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${argument} requires a value.`);
      index += 1;
      return value;
    };
    if (argument === "--plan") options.plan = next();
    else if (argument === "--shard") options.shard = Number(next());
    else if (argument === "--package") options.package = next();
    else if (argument === "--editor") options.editor = next();
    else if (argument === "--out") options.out = next();
    else if (argument === "--timeout") options.timeout = Number(next());
    else if (argument === "--workspace") options.workspace = next();
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!Number.isInteger(options.shard) || options.shard < 0) {
    throw new Error("--shard must be a non-negative integer.");
  }
  if (!Number.isInteger(options.timeout) || options.timeout < 1) {
    throw new Error("--timeout must be a positive number of seconds.");
  }
  if (!options.editor) throw new Error("--editor <path> is required.");
  // Name local shard results after the platform so they survive collection.
  // A CI package job writes one disposable result named after the package.
  const platform = (process.env.RUNNER_OS || process.platform).toLowerCase();
  options.out =
    options.out ||
    (options.package
      ? `results/package-${platform}-${options.package}.json`
      : `results/shard-${platform}-${options.shard}.json`);
  return options;
}

const PLATFORM = process.env.RUNNER_OS || process.platform;

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, {
    cwd,
    env: env || process.env,
    stdio: "inherit",
    shell: false,
  });
  if (result.error) return { code: 1, message: result.error.message };
  if (result.status !== 0) {
    return {
      code: result.status === null ? 1 : result.status,
      message: `${command} failed`,
    };
  }
  return { code: 0 };
}

// Every runner has bash on PATH, but a local Windows run does not: `npm run`
// goes through cmd, which knows nothing of Git's bash. Fall back to where Git
// for Windows installs it, so the same command works from PowerShell, cmd and
// a POSIX shell alike.
let resolvedBash = null;
function bash() {
  if (resolvedBash) return resolvedBash;
  const candidates = ["bash"];
  if (process.platform === "win32") {
    for (const base of [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.ProgramW6432,
    ]) {
      if (base) candidates.push(path.join(base, "Git", "bin", "bash.exe"));
    }
  }
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["-c", "exit 0"]);
    if (!probe.error && probe.status === 0) {
      resolvedBash = candidate;
      return resolvedBash;
    }
  }
  throw new Error(
    "No bash found. The sweep drives npm and the spec timeout through it; " +
      "on Windows, install Git for Windows or run from a shell that has bash on PATH.",
  );
}

// npm is a `.cmd` shim on Windows, which Node refuses to spawn directly, and
// the spec run wants a `timeout` guard in front of it. Both are simplest
// through a shell.
function shell(command, cwd, env) {
  const result = spawnSync(bash(), ["-c", command], {
    cwd,
    env: env || process.env,
    stdio: "inherit",
  });
  if (result.error) return { code: 1, message: result.error.message };
  return { code: result.status === null ? 1 : result.status };
}

function capture(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  return result.status === 0 ? String(result.stdout).trim() : null;
}

function quote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function group(title, body) {
  process.stdout.write(`::group::${title}\n`);
  try {
    return body();
  } finally {
    process.stdout.write("::endgroup::\n");
  }
}

function remove(target) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
}

// A clone and an install are each one network round trip from a shared runner,
// and a single unlucky one — a TLS handshake that fails, a registry that
// rate-limits — reports a package as broken until the next sweep. Try again,
// and annotate the retry: a package that is genuinely unreachable still fails,
// with the message of its last attempt.
function withRetries(label, attempts, body) {
  let result;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    result = body();
    if (result.code === 0) {
      if (attempt > 1) {
        process.stdout.write(`::notice title=${label}::succeeded on attempt ${attempt}\n`);
      }
      return result;
    }
    if (attempt < attempts) {
      process.stdout.write(
        `::warning title=${label}::attempt ${attempt} of ${attempts} failed (${result.message}); retrying\n`,
      );
    }
  }
  return result;
}

function checkout(entry, directory) {
  if (!/^[a-f0-9]{40}$/i.test(entry.sha || "")) {
    return { code: 1, message: "the plan contains no full package commit SHA" };
  }
  remove(directory);
  fs.mkdirSync(directory, { recursive: true });
  const steps = [
    ["init", "--quiet"],
    ["remote", "add", "origin", entry.cloneUrl],
    ["fetch", "--depth", "1", "--quiet", "origin", entry.sha],
    ["checkout", "--quiet", "--detach", "FETCH_HEAD"],
  ];
  for (const args of steps) {
    const result = run("git", args, directory);
    if (result.code !== 0) return result;
  }
  return { code: 0 };
}

// Not `--ignore-scripts`: npm's allow-scripts gate already blocks every
// dependency hook a repository has not approved in its own `allowScripts`, so
// this runs what a package deliberately signed off and nothing else. No planned
// repository has an install hook of its own, so the gate is the whole story.
// Skipping wholesale instead would install a git-hosted fork whose `prepare` is
// what emits its entry point without a `main` -- the same reason the editor's
// own install in the workflow does not skip either.
function install(directory) {
  const lockfile = fs.existsSync(path.join(directory, "package-lock.json"));
  const args = lockfile
    ? "ci --no-audit --no-fund"
    : "install --no-audit --no-fund --no-package-lock";
  const result = shell(`npm ${args}`, directory);
  if (result.code === 0) return result;
  return {
    ...result,
    message: result.message || `npm ${args.split(" ")[0]} failed`,
  };
}

function runPretest(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  if (typeof manifest.scripts?.pretest !== "string" || !manifest.scripts.pretest.trim()) {
    return { code: 0 };
  }
  return shell("npm run pretest", directory);
}

// A `binding.gyp` is what marks a dependency as node-gyp native. Scoped
// packages nest one level deeper, so look through both shapes.
function findNativeModules(directory) {
  const root = path.join(directory, "node_modules");
  if (!fs.existsSync(root)) return [];
  const found = [];
  const consider = (candidate) => {
    if (fs.existsSync(path.join(candidate, "binding.gyp"))) found.push(candidate);
  };
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = path.join(root, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of fs.readdirSync(target, { withFileTypes: true })) {
        if (scoped.isDirectory()) consider(path.join(target, scoped.name));
      }
    } else {
      consider(target);
    }
  }
  return found;
}

// The specs run inside the editor, so a package's own native dependency has to
// match Electron's ABI rather than Node's, and the install above either built it
// against Node or left it unbuilt. `--force` settles both: rebuild with the
// editor's own electron-rebuild, at the editor's Electron version — the same
// step the editor runs over its own tree. Without it a V8-facing addon fails to
// load with a NODE_MODULE_VERSION mismatch.
function rebuildNativeModules(directory, editorDirectory) {
  const native = findNativeModules(directory);
  if (native.length === 0) return { code: 0 };

  const manifest = JSON.parse(fs.readFileSync(path.join(editorDirectory, "package.json"), "utf8"));
  const version = manifest.electronVersion;
  if (!version) return { code: 1, message: "the editor declares no electronVersion" };

  const binary = path.join(editorDirectory, "node_modules", ".bin", "electron-rebuild");
  if (!fs.existsSync(binary)) {
    return {
      code: 1,
      message: "the editor has no electron-rebuild to build against",
    };
  }

  const names = native.map((entry) => path.basename(entry)).join(", ");
  process.stdout.write(`Rebuilding for Electron ${version}: ${names}\n`);
  const result = shell(
    `${quote(binary)} --version ${quote(version)} --module-dir ${quote(directory)} --force`,
    directory,
  );
  if (result.code !== 0) {
    return {
      ...result,
      message: result.message || `electron-rebuild failed for ${names}`,
    };
  }
  return { code: 0 };
}

// Specs may activate packages the editor no longer bundles; the package names
// them in a top-level `specPackages` manifest array, and the editor's own
// provisioning script clones each one into this run's private LUMINE_HOME. The
// names then travel to the test bootstrap through LUMINE_TEST_PACKAGES, which
// is what links them into the scratch config directory a spec run builds.
function normalizeSpecPackages(names, source) {
  if (names == null) return [];
  if (!Array.isArray(names)) throw new Error(`${source} specPackages must be an array.`);
  for (const name of names) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new Error(`Invalid spec package name ${JSON.stringify(name)} in ${source}.`);
    }
  }
  return [...new Set(names)];
}

function plannedSpecPackageShas(entry, shas) {
  const names = normalizeSpecPackages(entry.specPackages, "the plan");
  const hasPins = shas && typeof shas === "object" && !Array.isArray(shas);
  return Object.fromEntries(
    names.map((name) => {
      const sha = hasPins && Object.hasOwn(shas, name) ? shas[name] : null;
      if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) {
        throw new Error(`The plan contains no full lowercase commit SHA for spec package ${name}.`);
      }
      return [name, sha];
    }),
  );
}

function verifySpecPackageNames(directory, expected) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  const actual = normalizeSpecPackages(manifest.specPackages, "the package manifest");
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw new Error(
      `Package manifest specPackages (${actual.join(", ") || "none"}) do not match the plan (${expected.join(", ") || "none"}).`,
    );
  }
}

function installSpecPackages(directory, editorDirectory, home, expected) {
  const script = path.join(editorDirectory, "script", "install-spec-packages.js");
  if (!fs.existsSync(script)) {
    return {
      code: 1,
      message: "the editor has no install-spec-packages.js to provision with",
    };
  }
  // The script does its own clone and install retries, so no withRetries here.
  const args = [script, "--package", directory, "--home", home];
  for (const [name, sha] of Object.entries(expected)) args.push("--sha", `${name}=${sha}`);
  return run(process.execPath, args);
}

function observeSpecPackageShas(home, names) {
  return Object.fromEntries(
    names.map((name) => {
      const directory = path.join(home, "packages", name);
      const sha = fs.existsSync(path.join(directory, ".git"))
        ? capture("git", ["rev-parse", "--verify", "HEAD"], directory)
        : null;
      return [name, sha];
    }),
  );
}

function integrationSuites(directory) {
  const suites = [];
  if (fs.existsSync(path.join(directory, "test/integration"))) suites.push("test/integration");
  const spec = path.join(directory, "spec");
  // A migrated package can still ship fixtures or helper modules under spec.
  if (
    fs.existsSync(spec) &&
    (!suites.length || fs.globSync("**/*-spec.{js,jsx}", { cwd: spec }).length)
  ) {
    suites.push("spec");
  }
  return suites;
}

function runSpecs(directory, suite, editorDirectory, options, environment, testRunner) {
  const specDirectory = path.join(directory, suite);
  const legacy = "runners/jasmine-test-runner";
  const native = "runners/renderer-test-runner";
  const stock = !testRunner || testRunner === legacy || testRunner === native;
  const nodeSuite = suite === "test/integration";
  const runnerPath = path.join(editorDirectory, "spec", nodeSuite ? native + ".js" : legacy + ".js");
  // Older editors can report a passing empty legacy suite for an unknown path.
  if (stock && nodeSuite && !fs.existsSync(runnerPath)) {
    return { code: 1, message: "The selected editor cannot run node:test integrations." };
  }
  // Historical spec runners may predate completion reporting. Custom runners
  // can also report their result solely through the process exit code.
  const requireCompletion =
    stock &&
    (nodeSuite ||
      (fs.existsSync(runnerPath) &&
        fs.readFileSync(runnerPath, "utf8").includes("LUMINE_TEST_EXIT_STATUS=")));
  const prefix = [];
  if (process.platform === "linux") prefix.push("xvfb-run", "--auto-servernum");
  const command = `${prefix.join(" ")} npm start -- --test ${quote(specDirectory)}`.trim();
  const result = run(
    process.execPath,
    [
      path.join(__dirname, "run-headless-specs.js"),
      "--timeout",
      String(options.timeout),
      "--cwd",
      editorDirectory,
      ...(requireCompletion ? ["--require-completion"] : []),
      "--",
      bash(),
      "-c",
      command,
    ],
    __dirname,
    nodeSuite ? environment : { ...environment, LUMINE_JASMINE_REPORTER: "list" },
  );
  const { code } = result;
  if (requireCompletion && code === MISSING_COMPLETION_STATUS) {
    return { code, message: "The editor exited without reporting a completed spec run." };
  }
  if (result.message) return result;
  if (code === 124) {
    return { code, message: `timed out after ${options.timeout}s` };
  }
  return code === 0 ? { code: 0 } : { code, message: `specs failed (exit ${code})` };
}

function runPlan(options, report, save) {
  const planBytes = fs.readFileSync(options.plan);
  report.planSha256 = crypto.createHash("sha256").update(planBytes).digest("hex");
  const plan = JSON.parse(planBytes);
  report.expectedEditorSha = plan.editorSha ?? null;
  const editorDirectory = path.resolve(options.editor);
  const workspace = path.resolve(
    options.workspace || path.join(process.env.RUNNER_TEMP || os.tmpdir(), "lumine-specs"),
  );
  const entries = options.package
    ? plan.packages.filter((entry) => entry.name === options.package)
    : plan.packages.filter((entry) => entry.shard === options.shard);
  if (options.package && entries.length !== 1) {
    throw new Error(`The plan contains no unique package named ${options.package}.`);
  }
  if (new Set(entries.map((entry) => entry.name)).size !== entries.length) {
    throw new Error("The plan contains duplicate package names.");
  }

  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });

  const results = report.results;
  for (const entry of entries) {
    const record = {
      name: entry.name,
      source: entry.source,
      ref: entry.ref,
      refType: entry.refType,
      expectedSha: entry.sha,
      sha: null,
      expectedEditorSha: report.expectedEditorSha,
      editorSha: report.editorSha,
      platform: PLATFORM,
      status: "pending",
      message: null,
    };
    try {
      const expected = plannedSpecPackageShas(entry, plan.specPackageShas);
      if (Object.keys(expected).length > 0) {
        record.expectedSpecPackageShas = expected;
        record.specPackageShas = null;
      }
    } catch (error) {
      record.status = "error";
      record.message = error.message;
      process.stdout.write(`::error title=${entry.name}::${record.message}\n`);
    }
    results.push(record);
  }
  save();
  if (!/^[a-f0-9]{40}$/i.test(report.expectedEditorSha || "")) {
    throw new Error("The plan contains no full editor commit SHA.");
  }
  if (report.editorSha !== report.expectedEditorSha) {
    throw new Error(
      `Editor HEAD ${report.editorSha} does not match planned ${report.expectedEditorSha}.`,
    );
  }
  for (const entry of entries) {
    const record = results.find((result) => result.name === entry.name);
    if (record.status === "error") continue;
    const expectedSpecPackageShas = record.expectedSpecPackageShas ?? {};
    const specPackages = [...new Set(entry.specPackages ?? [])];
    const directory = path.join(workspace, "checkout", entry.name);
    // A private LUMINE_HOME per package: nothing one suite writes to the config
    // directory can reach another package in a local shard.
    const home = path.join(workspace, "home", entry.name);
    let exposedPackagePath = null;
    const startedAt = Date.now();
    record.status = "running";
    save();

    try {
      group(`${entry.name} (${entry.refType} ${entry.ref}, planned ${entry.sha})`, () => {
        remove(home);
        fs.mkdirSync(home, { recursive: true });

        const cloned = withRetries(`${entry.name} checkout`, 3, () => checkout(entry, directory));
        if (cloned.code !== 0) {
          record.status = "error";
          record.message = `checkout failed: ${cloned.message}`;
          return;
        }
        record.sha = capture("git", ["rev-parse", "HEAD"], directory);
        if (record.sha !== entry.sha) {
          record.status = "error";
          record.message = `Package HEAD ${record.sha} does not match planned ${entry.sha}.`;
          return;
        }
        process.stdout.write(`Inputs: package=${record.sha} editor=${report.editorSha}\n`);
        save();

        verifySpecPackageNames(directory, specPackages);
        const suites = integrationSuites(directory);
        if (!suites.length) {
          record.status = "skipped";
          record.message = "no integration suite";
          return;
        }

        const installed = withRetries(`${entry.name} install`, 3, () => install(directory));
        if (installed.code !== 0) {
          record.status = "error";
          record.message = `install failed: ${installed.message}`;
          return;
        }

        const prepared = runPretest(directory);
        if (prepared.code !== 0) {
          record.status = "error";
          record.message = `pretest failed: ${prepared.message}`;
          return;
        }

        const rebuilt = rebuildNativeModules(directory, editorDirectory);
        if (rebuilt.code !== 0) {
          record.status = "error";
          record.message = `native rebuild failed: ${rebuilt.message}`;
          return;
        }

        if (specPackages.length > 0) {
          const provisioned = installSpecPackages(
            directory,
            editorDirectory,
            home,
            expectedSpecPackageShas,
          );
          if (provisioned.code !== 0) {
            record.status = "error";
            record.message = `spec packages failed: ${provisioned.message}`;
            return;
          }
        }

        // The renderer loads the target from its spec path, but the main-process
        // lumine:// asset handler resolves installed package directories. Expose
        // this exact checkout there too, even when no spec neighbors are needed.
        const { name, lumineTestRunner } = JSON.parse(
          fs.readFileSync(path.join(directory, "package.json"), "utf8"),
        );
        const packagePath = path.join(home, "packages", name);
        fs.mkdirSync(path.dirname(packagePath), { recursive: true });
        fs.symlinkSync(directory, packagePath, process.platform === "win32" ? "junction" : "dir");
        exposedPackagePath = packagePath;

        const environment = {
          ...process.env,
          LUMINE_HOME: home,
          LUMINE_RESOURCE_PATH: editorDirectory,
          LUMINE_TEST_PACKAGES: specPackages.join(" "),
        };
        verifySpecPackageNames(directory, specPackages);
        if (specPackages.length > 0) {
          record.specPackageShas = observeSpecPackageShas(home, specPackages);
          save();
          const mismatched = specPackages.find(
            (name) => record.specPackageShas[name] !== expectedSpecPackageShas[name],
          );
          if (mismatched) {
            record.status = "error";
            record.message = `Spec package ${mismatched} HEAD ${record.specPackageShas[mismatched]} does not match planned ${expectedSpecPackageShas[mismatched]}.`;
            return;
          }
        }
        const failures = [];
        for (const suite of suites) {
          const result = runSpecs(
            directory,
            suite,
            editorDirectory,
            options,
            environment,
            lumineTestRunner,
          );
          if (result.code !== 0) failures.push(`${suite}: ${result.message}`);
        }
        record.status = failures.length ? "failed" : "passed";
        if (failures.length) record.message = failures.join("; ");
        record.shaAfter = capture("git", ["rev-parse", "HEAD"], directory);
        record.editorShaAfter = capture("git", ["rev-parse", "HEAD"], editorDirectory);
        if (specPackages.length > 0)
          record.specPackageShasAfter = observeSpecPackageShas(home, specPackages);
        const changedSpecPackage = specPackages.find(
          (name) => record.specPackageShasAfter[name] !== expectedSpecPackageShas[name],
        );
        if (record.shaAfter !== entry.sha || record.editorShaAfter !== report.expectedEditorSha) {
          record.status = "error";
          record.message = "The package or editor HEAD changed during the spec run.";
        } else if (changedSpecPackage) {
          record.status = "error";
          record.message = `Spec package ${changedSpecPackage} HEAD changed during the spec run.`;
        }
      });
    } catch (error) {
      record.status = "error";
      record.message = error.message;
    } finally {
      // Reclaim the disk before another local package: a shard's worth of trees
      // with their dependencies would otherwise fill the machine.
      // Detach our package alias before deleting its target or either parent.
      // Recursive cleanup must never need to traverse this checkout junction.
      try {
        if (exposedPackagePath) {
          try {
            fs.unlinkSync(exposedPackagePath);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        remove(home);
        remove(directory);
      } catch (error) {
        record.status = "error";
        record.message = `${record.message ? record.message + "; " : ""}cleanup failed: ${error.message}`;
      }
      record.durationMs = Date.now() - startedAt;
      save();
    }
    if (record.status === "failed" || record.status === "error") {
      process.stdout.write(`::error title=${entry.name}::${record.message}\n`);
    }
  }

  const failed = results.filter(
    (result) => result.status === "failed" || result.status === "error",
  );
  if (options.package) {
    process.stdout.write(`${PLATFORM} ${options.package}: ${results[0].status}.\n`);
    if (failed.length > 0) process.exitCode = 1;
  } else {
    process.stdout.write(
      `${PLATFORM} shard ${options.shard}: ${results.length} packages, ${failed.length} failing.\n`,
    );
    // A local shard always writes every result and exits zero. The local driver
    // summarizes after all shards, so one broken package cannot hide a later one.
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const output = path.resolve(options.out);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const report = {
    schema: 2,
    package: options.package,
    shard: options.package ? null : options.shard,
    platform: PLATFORM,
    startedAt: new Date().toISOString(),
    status: "running",
    planSha256: null,
    expectedEditorSha: null,
    editorSha: capture("git", ["rev-parse", "HEAD"], path.resolve(options.editor)),
    results: [],
  };
  const save = () => {
    fs.writeFileSync(output + ".tmp", JSON.stringify(report, null, 2) + "\n");
    fs.renameSync(output + ".tmp", output);
  };
  save();
  try {
    runPlan(options, report, save);
    report.status = report.results.some((result) => ["failed", "error"].includes(result.status))
      ? "failed"
      : "passed";
  } catch (error) {
    report.status = "error";
    report.message = error.message;
    for (const record of report.results.filter((result) =>
      ["pending", "running"].includes(result.status),
    )) {
      record.status = "error";
      record.message = error.message;
    }
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  } finally {
    report.completedAt = new Date().toISOString();
    save();
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
}
