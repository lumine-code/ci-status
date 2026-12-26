"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const vm = require("node:vm");

function fixture(
  t,
  {
    hasSpecs = true,
    integration = false,
    legacyTest = false,
    pretest,
    specPackages = [],
    completionReporter,
    testRunner,
  } = {},
) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-ci-inputs-"));
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
  t.after(() => {
    const alias = path.join(
      temporary,
      "workspace",
      "home",
      "fixture-package",
      "packages",
      "fixture-package",
    );
    try {
      assert.ok(fs.lstatSync(alias).isSymbolicLink());
      assert.equal(
        fs.realpathSync(alias),
        fs.realpathSync(path.join(temporary, "workspace", "checkout", "fixture-package")),
      );
      fs.unlinkSync(alias);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  const git = (directory, args) => {
    const result = spawnSync(
      "git",
      ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args],
      {
        cwd: directory,
        encoding: "utf8",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (directory, message) => {
    git(directory, ["add", "."]);
    git(directory, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      message,
    ]);
    return git(directory, ["rev-parse", "HEAD"]);
  };
  const repository = path.join(temporary, "remote");
  const editor = path.join(temporary, "editor");
  for (const directory of [repository, editor]) {
    fs.mkdirSync(directory);
    git(directory, ["init", "--quiet", "--initial-branch=master", "--template="]);
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({
        name: "fixture-package",
        specPackages: directory === repository ? specPackages : [],
        ...(directory === repository && pretest !== undefined ? { scripts: { pretest } } : {}),
        ...(directory === repository && testRunner ? { lumineTestRunner: testRunner } : {}),
      }),
    );
  }
  fs.mkdirSync(path.join(editor, "script"));
  fs.writeFileSync(path.join(editor, "script", "install-spec-packages.js"), "");
  if (completionReporter) {
    const runners = path.join(editor, "spec", "runners");
    fs.mkdirSync(runners, { recursive: true });
    fs.writeFileSync(
      path.join(runners, integration ? "renderer-test-runner.js" : "jasmine-test-runner.js"),
      'process.stderr.write("LUMINE_TEST_EXIT_STATUS=0\\n");',
    );
  }
  if (hasSpecs) fs.mkdirSync(path.join(repository, "spec"));
  if (legacyTest) {
    fs.mkdirSync(path.join(repository, "spec", "nested"));
    fs.writeFileSync(path.join(repository, "spec", "nested", "old-spec.jsx"), "legacy");
  }
  if (integration) {
    fs.mkdirSync(path.join(repository, "test", "integration"), { recursive: true });
    if (hasSpecs) fs.writeFileSync(path.join(repository, "spec", "helper.js"), "helper");
  }
  const relative = integration
    ? "test/integration/example.test.js"
    : hasSpecs
      ? "spec/example.js"
      : "fixture.txt";
  const content = path.join(repository, relative);
  fs.writeFileSync(content, "planned bytes");
  const plannedSha = commit(repository, "Planned package");
  fs.writeFileSync(content, "later branch bytes");
  const laterSha = commit(repository, "Advance master after planning");
  const editorSha = commit(editor, "Editor input");
  const planFile = path.join(temporary, "plan.json");
  const plan = {
    editorSha,
    packages: [
      {
        name: "fixture-package",
        source: "fixture/package",
        cloneUrl: repository,
        ref: "master",
        refType: "branch",
        sha: plannedSha,
        shard: 0,
      },
    ],
  };
  return {
    temporary,
    repository,
    relative,
    editor,
    editorSha,
    plan,
    planFile,
    plannedSha,
    laterSha,
  };
}

function execute(f, options = {}) {
  fs.writeFileSync(
    f.planFile,
    options.invalidJson
      ? "{"
      : JSON.stringify({
          ...f.plan,
          editorSha: options.expectedEditorSha || f.editorSha,
        }),
  );
  const workspace = path.join(f.temporary, "workspace");
  const events = [];
  const peerHeads = new Map();
  let launchPeers;
  let launched = false;
  let stderr = "";
  const fakeProcess = {
    argv: [
      process.execPath,
      "run-specs.js",
      "--plan",
      f.planFile,
      "--editor",
      f.editor,
      "--workspace",
      workspace,
      "--package",
      "fixture-package",
    ],
    env: {
      RUNNER_OS: options.platform || "Windows",
      LUMINE_RESOURCE_PATH: path.join(f.temporary, "ambient-editor"),
      LUMINE_TEST_PACKAGES: "ambient-package",
    },
    platform: process.platform,
    execPath: process.execPath,
    stdout: { write() {} },
    stderr: {
      write(value) {
        stderr += value;
      },
    },
  };
  const fixtureFs = {
    ...fs,
    symlinkSync(...args) {
      if (options.setupThrows) throw new Error("synthetic alias setup failure");
      return fs.symlinkSync(...args);
    },
    unlinkSync(...args) {
      if (options.cleanupThrows) throw new Error("synthetic alias cleanup failure");
      return fs.unlinkSync(...args);
    },
    rmSync(target, flags) {
      assert.ok(
        path.resolve(target).startsWith(f.temporary + path.sep),
        "never remove outside the fresh fixture",
      );
      return fs.rmSync(target, flags);
    },
  };
  const childProcess = {
    spawnSync(command, args, settings = {}) {
      events.push({ command, args, cwd: settings.cwd });
      if (command === "git") {
        assert.ok(path.resolve(settings.cwd).startsWith(f.temporary + path.sep));
        if (args[0] === "clone") throw new Error("Never resolve a moving branch at execution time");
        if (args[0] === "rev-parse" && peerHeads.has(settings.cwd)) {
          const supplied = (launched ? options.peerShasAfter : options.peerShasBefore)?.[
            path.basename(settings.cwd)
          ];
          return { status: 0, stdout: supplied ?? peerHeads.get(settings.cwd) };
        }
        if (
          args[0] === "rev-parse" &&
          launched &&
          options.changedAfterRun === (settings.cwd === f.editor ? "editor" : "package")
        ) {
          return { status: 0, stdout: "f".repeat(40) };
        }
        if (args[0] === "rev-parse" && settings.cwd !== f.editor && options.observedPackageSha) {
          return { status: 0, stdout: options.observedPackageSha };
        }
        return spawnSync(command, args, {
          ...settings,
          stdio: "pipe",
          encoding: "utf8",
        });
      }
      if (args[0] === "-c" && args[1] === "exit 0") return { status: 0 };
      if (args[0] === "-c" && args[1].startsWith("npm install"))
        return { status: options.installFails ? 1 : 0 };
      if (args[0] === "-c" && args[1] === "npm run pretest") {
        if (!options.pretestFails)
          fs.writeFileSync(path.join(settings.cwd, "spec/pretest-ready.json"), "prepared");
        if (options.pretestSpecPackages) {
          const manifestPath = path.join(settings.cwd, "package.json");
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          manifest.specPackages = options.pretestSpecPackages;
          fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        }
        return { status: options.pretestFails ? 1 : 0 };
      }
      if (command === process.execPath && path.basename(args[0]) === "install-spec-packages.js") {
        const [script, packageFlag, checkout, homeFlag, home, ...pins] = args;
        assert.equal(script, path.join(f.editor, "script", "install-spec-packages.js"));
        assert.equal(packageFlag, "--package");
        assert.equal(checkout, path.join(workspace, "checkout", "fixture-package"));
        assert.equal(homeFlag, "--home");
        assert.ok(pins.length > 0);
        for (let index = 0; index < pins.length; index += 2) {
          assert.equal(pins[index], "--sha");
          const [name, sha] = pins[index + 1].split("=");
          const peer = path.join(home, "packages", name);
          fs.mkdirSync(path.join(peer, ".git"), { recursive: true });
          peerHeads.set(peer, sha);
        }
        return { status: 0 };
      }
      if (command === process.execPath && path.basename(args[0]) === "run-headless-specs.js") {
        const checkout = path.join(workspace, "checkout", "fixture-package");
        assert.equal(settings.env.LUMINE_RESOURCE_PATH, f.editor);
        if (options.expectPretest)
          assert.equal(
            fs.readFileSync(path.join(checkout, "spec/pretest-ready.json"), "utf8"),
            "prepared",
          );
        assert.equal(
          fs.readFileSync(path.join(checkout, f.relative), "utf8"),
          "planned bytes",
        );
        launchPeers = settings.env.LUMINE_TEST_PACKAGES;
        launched = true;
        if (options.suiteStatuses) return { status: options.suiteStatuses.shift() };
        return { status: options.specsStatus ?? (options.specsFail ? 1 : 0) };
      }
      throw new Error(`Unexpected process: ${command} ${JSON.stringify(args)}`);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "run-specs.js"), "utf8"), {
    require(name) {
      if (name === "fs") return fixtureFs;
      if (name === "path")
        return {
          ...path,
          resolve: (...args) => path.resolve(f.temporary, ...args),
        };
      return name === "child_process" ? childProcess : require(name);
    },
    __dirname,
    process: fakeProcess,
  });
  const output = path.join(
    f.temporary,
    "results",
    `package-${fakeProcess.env.RUNNER_OS.toLowerCase()}-fixture-package.json`,
  );
  assert.ok(fs.existsSync(output), "the actual default artifact path must exist even on failure");
  return {
    report: JSON.parse(fs.readFileSync(output, "utf8")),
    events,
    launchPeers,
    launched,
    stderr,
    exitCode: fakeProcess.exitCode || 0,
    output,
  };
}

test("Node integrations run with completion checks even when spec only contains helpers", (t) => {
  for (const hasSpecs of [false, true]) {
    const f = fixture(t, { integration: true, completionReporter: true, hasSpecs });
    const r = execute(f);
    const launches = r.events.filter(
      ({ args }) => path.basename(args[0]) === "run-headless-specs.js",
    );
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(launches.length, 1);
    assert.ok(launches[0].args.at(-1).endsWith(path.join("test", "integration") + "'"));
    assert.ok(launches[0].args.includes("--require-completion"));
    assert.equal(r.report.results[0].status, "passed");
  }
});

test("an older editor cannot silently skip a migrated suite", (t) => {
  const r = execute(fixture(t, { integration: true }));
  assert.equal(r.launched, false);
  assert.equal(r.exitCode, 1);
  assert.equal(r.report.results[0].status, "failed");
  assert.match(r.report.results[0].message, /cannot run node:test/);
});

test("mixed suites run separately and either failure fails the package", (t) => {
  for (const statuses of [[125, 0], [0, 1]]) {
    const f = fixture(t, { integration: true, legacyTest: true, completionReporter: true });
    const r = execute(f, { suiteStatuses: [...statuses] });
    const launches = r.events.filter(
      ({ args }) => path.basename(args[0]) === "run-headless-specs.js",
    );
    assert.equal(launches.length, 2);
    assert.ok(launches[0].args.at(-1).endsWith(path.join("test", "integration") + "'"));
    assert.ok(launches[1].args.at(-1).endsWith(path.sep + "spec'"));
    assert.equal(r.exitCode, 1);
    assert.equal(r.report.results[0].status, "failed");
    assert.match(r.report.results[0].message, statuses[0] ? /without reporting/ : /^spec: /);
  }
});

test("the stock runner requires completion and retains an explicit error when it is missing", (t) => {
  const { MISSING_COMPLETION_STATUS } = require("./run-headless-specs");
  const f = fixture(t, { completionReporter: true });
  const r = execute(f, { specsStatus: MISSING_COMPLETION_STATUS });
  const launcher = r.events.find(({ args }) => path.basename(args[0]) === "run-headless-specs.js");
  assert.ok(launcher.args.includes("--require-completion"));
  assert.equal(r.exitCode, 1);
  assert.equal(r.report.status, "failed");
  assert.match(r.report.results[0].message, /without reporting a completed spec run/);
});

for (const [description, options] of [
  ["a historical stock runner", {}],
  ["a package-specific runner", { completionReporter: true, testRunner: "./custom-runner.js" }],
]) {
  test(`${description} can still use the process exit status`, (t) => {
    const r = execute(fixture(t, options));
    const launcher = r.events.find(({ args }) => path.basename(args[0]) === "run-headless-specs.js");
    assert.ok(!launcher.args.includes("--require-completion"));
    assert.equal(r.report.status, "passed");
  });
}

test("a branch advancing after discovery still executes its planned immutable commit", (t) => {
  const f = fixture(t);
  assert.notEqual(f.plannedSha, f.laterSha);
  const r = execute(f);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.launched, true);
  assert.equal(r.report.status, "passed");
  assert.equal(r.report.editorSha, f.editorSha);
  assert.equal(r.report.results[0].sha, f.plannedSha);
  assert.equal(r.report.results[0].shaAfter, f.plannedSha);
  assert.equal(r.report.results[0].expectedSha, f.plannedSha);
  assert.equal(r.report.results[0].expectedSpecPackageShas, undefined);
  assert.equal(r.launchPeers, "");
  assert.equal(
    r.events.find((e) => e.command === "git" && e.args[0] === "fetch").args.at(-1),
    f.plannedSha,
  );
});

test("the fixture installer receives every exact planned peer and records both observed HEADs", (t) => {
  const f = fixture(t, { specPackages: ["peer-z", "peer-a", "peer-z"] });
  const expected = { "peer-a": "a".repeat(40), "peer-z": "b".repeat(40) };
  f.plan.packages[0].specPackages = ["peer-z", "peer-a"];
  f.plan.specPackageShas = { ...expected, unused: "c".repeat(40) };

  const r = execute(f);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.launched, true);
  assert.equal(r.launchPeers, "peer-z peer-a");
  const provision = r.events.find(
    (event) => path.basename(event.args[0]) === "install-spec-packages.js",
  );
  assert.deepEqual(
    [...provision.args.slice(5)],
    ["--sha", `peer-z=${expected["peer-z"]}`, "--sha", `peer-a=${expected["peer-a"]}`],
  );
  const record = r.report.results[0];
  assert.equal(record.status, "passed");
  assert.deepEqual(record.expectedSpecPackageShas, expected);
  assert.deepEqual(record.specPackageShas, expected);
  assert.deepEqual(record.specPackageShasAfter, expected);
});

for (const pin of [undefined, "master", "A".repeat(40)]) {
  test(`an absent or invalid planned peer pin prevents checkout (${JSON.stringify(pin)})`, (t) => {
    const f = fixture(t, { specPackages: ["peer-a"] });
    f.plan.packages[0].specPackages = ["peer-a"];
    f.plan.specPackageShas = { "peer-a": pin };
    const r = execute(f);

    assert.equal(r.exitCode, 1);
    assert.equal(r.launched, false);
    assert.equal(r.report.results[0].status, "error");
    assert.match(
      r.report.results[0].message,
      /no full lowercase commit SHA for spec package peer-a/,
    );
    assert.equal(
      r.events.some((event) => event.args[0] === "fetch"),
      false,
    );
  });
}

test("a legacy plan cannot provision a peer discovered only at execution time", (t) => {
  const f = fixture(t, { specPackages: ["peer-a"] });
  const r = execute(f);

  assert.equal(r.exitCode, 1);
  assert.equal(r.launched, false);
  assert.match(
    r.report.results[0].message,
    /manifest specPackages \(peer-a\) do not match the plan/,
  );
  assert.equal(
    r.events.some((event) => event.args[0] === "-c"),
    false,
  );
});

test("a pretest cannot add an unplanned peer before the Electron launch", (t) => {
  const f = fixture(t, { pretest: "node prepare-fixture.js" });
  const r = execute(f, { pretestSpecPackages: ["peer-a"] });

  assert.equal(r.exitCode, 1);
  assert.equal(r.launched, false);
  assert.match(
    r.report.results[0].message,
    /manifest specPackages \(peer-a\) do not match the plan/,
  );
});

for (const phase of ["Before", "After"]) {
  test(`an unexpected peer HEAD ${phase.toLowerCase()} launch fails the attestation`, (t) => {
    const f = fixture(t, { specPackages: ["peer-a"] });
    f.plan.packages[0].specPackages = ["peer-a"];
    f.plan.specPackageShas = { "peer-a": "a".repeat(40) };
    const observed = { "peer-a": "f".repeat(40) };
    const r = execute(f, { [`peerShas${phase}`]: observed });

    assert.equal(r.exitCode, 1);
    assert.equal(r.launched, phase === "After");
    const record = r.report.results[0];
    assert.equal(record.status, "error");
    assert.deepEqual(record.expectedSpecPackageShas, f.plan.specPackageShas);
    assert.deepEqual(
      phase === "Before" ? record.specPackageShas : record.specPackageShasAfter,
      observed,
    );
    assert.match(record.message, /Spec package peer-a HEAD.*(?:does not match|changed)/);
  });
}

test("a declared pretest prepares fixtures exactly once after install and before the spec launch", (t) => {
  const f = fixture(t, { pretest: "node prepare-fixture.js" });
  const r = execute(f, { expectPretest: true });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.launched, true);
  assert.equal(r.report.results[0].status, "passed");
  const pretests = r.events.filter((e) => e.args[0] === "-c" && e.args[1] === "npm run pretest");
  assert.equal(pretests.length, 1);
  const installed = r.events.findIndex(
    (e) => e.args[0] === "-c" && e.args[1].startsWith("npm install"),
  );
  const prepared = r.events.indexOf(pretests[0]);
  const launched = r.events.findIndex(
    (e) => e.command === process.execPath && path.basename(e.args[0]) === "run-headless-specs.js",
  );
  assert.ok(installed < prepared && prepared < launched);
  assert.equal(r.report.results[0].shaAfter, f.plannedSha);
  assert.equal(r.report.results[0].editorShaAfter, f.editorSha);
});

test("a failed pretest is a durable error and prevents the Electron spec launch", (t) => {
  const f = fixture(t, { pretest: "node prepare-fixture.js" });
  const r = execute(f, { pretestFails: true, expectPretest: true });
  assert.equal(r.exitCode, 1);
  assert.equal(r.launched, false);
  assert.equal(
    r.events.filter((e) => e.args[0] === "-c" && e.args[1] === "npm run pretest").length,
    1,
  );
  const record = r.report.results[0];
  assert.equal(record.status, "error");
  assert.match(record.message, /pretest failed/);
  assert.equal(record.sha, f.plannedSha);
  assert.equal(record.editorSha, f.editorSha);
  assert.equal(record.shaAfter, undefined);
});

for (const pretest of [undefined, "", "   "]) {
  test(`an absent or empty pretest adds no preparation command (${JSON.stringify(pretest)})`, (t) => {
    const f = fixture(t, { pretest });
    const r = execute(f);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.launched, true);
    assert.equal(r.report.results[0].status, "passed");
    assert.equal(
      r.events.some((e) => e.args[0] === "-c" && e.args[1] === "npm run pretest"),
      false,
    );
  });
}

test("the real producer's no-spec skip survives the actual workflow fallback unchanged", (t) => {
  const f = fixture(t, { hasSpecs: false }),
    r = execute(f);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.launched, false);
  assert.equal(r.report.status, "passed");
  assert.equal(r.report.results[0].status, "skipped");
  assert.equal(r.report.results[0].shaAfter, undefined);
  assert.equal(r.report.results[0].editorShaAfter, undefined);
  const raw = fs.readFileSync(r.output, "utf8");
  const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/specs.yml"), "utf8");
  const code = workflow
    .match(/node <<'NODE'\r?\n([\s\S]*?)\r?\n[ \t]+NODE/)[1]
    .split(/\r?\n/)
    .map((line) => line.slice(10))
    .join("\n");
  const localPath = (file) => path.resolve(f.temporary, file);
  const fixtureFs = {
    ...fs,
    ...Object.fromEntries(
      ["readFileSync", "existsSync", "mkdirSync", "writeFileSync"].map((method) => [
        method,
        (file, ...args) => fs[method](localPath(file), ...args),
      ]),
    ),
  };
  const fake = {
    env: {
      RUNNER_OS: "Windows",
      RUNNER_TEMP: f.temporary,
      SPEC_PACKAGE: "fixture-package",
      SPEC_EXPECTED_SHA: f.plannedSha,
      SPEC_EXPECTED_SOURCE: "fixture/package",
      SPEC_EXPECTED_EDITOR_SHA: f.editorSha,
      SPEC_RUNNER_OUTCOME: "success",
    },
    platform: process.platform,
    stderr: { write() {} },
  };
  vm.runInNewContext(code, {
    require(name) {
      if (name === "node:fs") return fixtureFs;
      if (name === "node:path")
        return { ...path, resolve: (...args) => path.resolve(f.temporary, ...args) };
      if (name === "node:child_process")
        return {
          spawnSync() {
            assert.fail("A retained skip needs no new process observation");
          },
        };
      return require(name);
    },
    process: fake,
  });
  assert.equal(fake.exitCode || 0, 0);
  assert.equal(fs.readFileSync(r.output, "utf8"), raw);
  assert.equal(fs.readdirSync(path.dirname(r.output)).length, 1);
});

test("an observed package mismatch prevents dependency installation and specs", (t) => {
  const f = fixture(t),
    r = execute(f, { observedPackageSha: f.laterSha });
  assert.equal(r.exitCode, 1);
  assert.equal(r.launched, false);
  assert.equal(r.report.results[0].status, "error");
  assert.equal(r.report.results[0].sha, f.laterSha);
  assert.match(r.report.results[0].message, /does not match planned/);
  assert.equal(
    r.events.some((e) => e.args[0] === "-c"),
    false,
  );
});

test("a tag selector also executes its resolved SHA rather than the tag name", (t) => {
  const f = fixture(t);
  f.plan.packages[0].ref = "v1";
  f.plan.packages[0].refType = "tag";
  const tag = spawnSync("git", ["tag", "v1", f.laterSha], {
    cwd: f.repository,
    encoding: "utf8",
  });
  assert.equal(tag.status, 0, tag.stderr);
  const r = execute(f);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.report.results[0].sha, f.plannedSha);
});

for (const changedAfterRun of ["package", "editor"]) {
  test(`a ${changedAfterRun} HEAD change during specs cannot be reported as passed`, (t) => {
    const f = fixture(t),
      r = execute(f, { changedAfterRun });
    assert.equal(r.exitCode, 1);
    assert.equal(r.report.results[0].status, "error");
    assert.match(r.report.results[0].message, /HEAD changed/);
  });
}

test("an editor mismatch is a durable error before package checkout", (t) => {
  const f = fixture(t),
    r = execute(f, { expectedEditorSha: "f".repeat(40) });
  assert.equal(r.exitCode, 1);
  assert.equal(r.report.status, "error");
  assert.equal(r.report.editorSha, f.editorSha);
  assert.equal(r.report.results[0].expectedSha, f.plannedSha);
  assert.equal(r.report.results[0].status, "error");
  assert.equal(
    r.events.some((e) => e.args[0] === "init"),
    false,
  );
});

for (const platform of ["Windows", "macOS", "Linux"]) {
  test(`${platform} uploads a durable result with actual commits when specs fail`, (t) => {
    const f = fixture(t),
      r = execute(f, { platform, specsFail: true });
    assert.equal(r.exitCode, 1);
    assert.equal(r.report.status, "failed");
    assert.equal(r.report.results[0].status, "failed");
    assert.equal(r.report.results[0].sha, f.plannedSha);
    assert.equal(r.report.results[0].editorSha, f.editorSha);
    assert.match(path.basename(r.output), /^package-.*\.json$/);
  });
}

for (const [label, options] of [
  ["install", { installFails: true }],
  ["unexpected setup", { setupThrows: true }],
  ["cleanup", { cleanupThrows: true }],
]) {
  test(`${label} errors retain the failed record and its immutable inputs`, (t) => {
    const f = fixture(t),
      r = execute(f, options);
    assert.equal(r.exitCode, 1);
    assert.equal(r.report.results[0].status, "error");
    assert.equal(r.report.results[0].sha, f.plannedSha);
    assert.equal(r.report.results[0].editorSha, f.editorSha);
    assert.equal(r.launched, Boolean(options.cleanupThrows));
  });
}

test("a malformed plan still emits a failed job artifact instead of a stale success", (t) => {
  const f = fixture(t),
    r = execute(f, { invalidJson: true });
  assert.equal(r.exitCode, 1);
  assert.equal(r.report.status, "error");
  assert.equal(r.report.package, "fixture-package");
  assert.equal(r.report.editorSha, f.editorSha);
  assert.deepEqual(r.report.results, []);
});

test("the shared workflow uploads each platform/package result even after a failed step", () => {
  const workflow = fs
    .readFileSync(
      path.join(__dirname, "../.github/workflows/specs.yml"),
      "utf8",
    )
    .replaceAll("\r\n", "\n");
  const firstStart = workflow.indexOf(
    "      - name: Upload the actual package and editor result\n",
  );
  const waitStart = workflow.indexOf(
    "      - name: Wait before retrying the result upload\n",
  );
  const retryStart = workflow.indexOf(
    "      - name: Retry uploading the actual package and editor result\n",
  );
  const finalWaitStart = workflow.indexOf(
    "      - name: Wait before the final result upload\n",
  );
  const finalStart = workflow.indexOf(
    "      - name: Upload the retained result after extended backoff\n",
  );
  const end = workflow.indexOf("\n  specs-macos:", retryStart);
  assert.ok(
    firstStart >= 0 &&
      firstStart < waitStart &&
      waitStart < retryStart &&
      retryStart < finalWaitStart &&
      finalWaitStart < finalStart &&
      finalStart < end,
  );
  const first = workflow.slice(firstStart, waitStart);
  const wait = workflow.slice(waitStart, retryStart);
  const retry = workflow.slice(retryStart, finalWaitStart);
  const finalWait = workflow.slice(finalWaitStart, finalStart);
  const final = workflow.slice(finalStart, end);
  assert.match(first, /^        id: upload_result$/m);
  assert.match(first, /^        if: always\(\)$/m);
  assert.match(first, /^        continue-on-error: true$/m);
  const retryCondition =
    /^        if: always\(\) && steps\.upload_result\.outcome == 'failure'$/m;
  assert.match(wait, retryCondition);
  assert.match(
    wait,
    /^        run: node -e "setTimeout\(\(\) => \{\}, 10000\)"$/m,
  );
  assert.match(retry, retryCondition);
  assert.match(retry, /^        id: retry_upload_result$/m);
  assert.match(retry, /^        continue-on-error: true$/m);
  const finalCondition =
    /^        if: always\(\) && steps\.retry_upload_result\.outcome == 'failure'$/m;
  assert.match(finalWait, finalCondition);
  assert.match(
    finalWait,
    /^        run: node -e "setTimeout\(\(\) => \{\}, 90000\)"$/m,
  );
  assert.match(final, finalCondition);
  assert.doesNotMatch(final, /continue-on-error:/);
  for (const upload of [retry, final]) {
    assert.match(upload, /^          overwrite: true$/m);
  }
  for (const upload of [first, retry, final]) {
    assert.doesNotMatch(upload, /^        run:/m);
    assert.equal(
      (upload.match(/uses: actions\/upload-artifact@v7/g) || []).length,
      1,
    );
    assert.match(
      upload,
      /^          name: spec-result-\$\{\{ runner\.os \}\}-\$\{\{ matrix\.package \|\| matrix\.batch\.id \}\}$/m,
    );
    assert.match(
      upload,
      /^          path: results\/package-\*\.json\n          if-no-files-found: error$/m,
    );
    assert.match(upload, /^          retention-days: 7$/m);
  }
  assert.equal(
    (
      workflow
        .slice(firstStart, end)
        .match(/uses: actions\/upload-artifact@v7/g) || []
    ).length,
    3,
  );
  assert.equal(
    (workflow.match(/run: node scripts\/run-specs\.js /g) || []).length,
    1,
  );
  const receiptStart = workflow.indexOf(
    "      - name: Retain an error receipt when setup or the runner did not finish\n",
  );
  assert.ok(receiptStart >= 0 && receiptStart < firstStart);
  assert.match(
    workflow,
    /--editor-sha "\$\{\{ steps\.editor\.outputs\.sha \}\}"/,
  );
  assert.equal(
    (workflow.match(/steps: \*package-spec-steps/g) || []).length,
    2,
  );
});
