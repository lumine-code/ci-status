"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const PACKAGE_SHA = "c".repeat(40);
const EDITOR_SHA = "d".repeat(40);

function packageManifest(name, specPackages) {
  return { name, engines: { lumine: "^1.0.0" }, specPackages };
}

function repository(name, sha, specPackages) {
  const manifest = packageManifest(name, specPackages);
  return {
    refs: { master: sha },
    manifests: { master: manifest, [sha.toLowerCase()]: manifest },
  };
}

async function plan(
  t,
  editorSha,
  { repositories = { package: repository("package", PACKAGE_SHA) }, only, ref } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-ci-plan-"));
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, "plan.json"),
    lookups = [],
    calls = [];
  let stderr = "";
  const fake = {
    argv: [
      process.execPath,
      "plan-specs.js",
      "--org",
      "fixture",
      "--out",
      output,
      "--results-out",
      path.join(root, "unresolved.json"),
      "--editor-sha",
      editorSha,
      ...(only ? ["--only", only] : []),
      ...(ref ? ["--ref", ref] : []),
    ],
    env: { GITHUB_OUTPUT: path.join(root, "github-output") },
    stdout: { write() {} },
    stderr: {
      write(s) {
        stderr += s;
      },
    },
  };
  await vm.runInNewContext(fs.readFileSync(path.join(__dirname, "plan-specs.js"), "utf8"), {
    require(name) {
      if (name === "./resolve-ref")
        return {
          async lsRemote(url, ref) {
            calls.push("resolve");
            const prefix = "https://github.com/fixture/";
            assert(url.startsWith(prefix) && url.endsWith(".git"));
            const repositoryName = url.slice(prefix.length, -".git".length);
            lookups.push([repositoryName, ref]);
            return repositories[repositoryName]?.refs[ref] ?? null;
          },
        };
      if (name === "./fetch-with-retries")
        return {
          async fetchWithRetries(url) {
            calls.push(url);
            if (url.startsWith("https://api.github.com/orgs/fixture/"))
              return {
                ok: true,
                async json() {
                  return Object.keys(repositories).map((name) => ({ name }));
                },
              };
            const prefix = "https://raw.githubusercontent.com/fixture/";
            assert(url.startsWith(prefix));
            const [repositoryName, ref, file] = url.slice(prefix.length).split("/");
            assert.equal(file, "package.json");
            const manifest = repositories[repositoryName]?.manifests[ref];
            if (!manifest) return { ok: false, status: 404 };
            return {
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify(manifest);
              },
            };
          },
        };
      return require(name);
    },
    process: fake,
  });
  return {
    calls,
    lookups,
    stderr,
    code: fake.exitCode || 0,
    plan: fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, "utf8")) : null,
    githubOutput: fs.existsSync(fake.env.GITHUB_OUTPUT)
      ? fs.readFileSync(fake.env.GITHUB_OUTPUT, "utf8")
      : "",
  };
}

test("discovery classifies the manifest at the resolved immutable package SHA", async (t) => {
  const r = await plan(t, EDITOR_SHA);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.plan.editorSha, EDITOR_SHA);
  assert.equal(r.plan.packages[0].sha, PACKAGE_SHA);
  assert.equal(r.plan.packages[0].ref, "master");
  assert.deepEqual(r.plan.packages[0].specPackages, []);
  assert.deepEqual(r.plan.specPackageShas, {});
  assert.equal(r.calls[2], "resolve");
  assert.ok(r.calls[3].includes(`/${PACKAGE_SHA}/package.json`));
  const packageInputs = r.githubOutput
    .split(/\r?\n/)
    .find((line) => line.startsWith("package-inputs="));
  assert.deepEqual(JSON.parse(packageInputs.slice("package-inputs=".length)), {
    package: { sha: PACKAGE_SHA, source: "fixture/package" },
  });
});

test("a manifest that is no longer a package at the resolved commit is not swept", async (t) => {
  const candidate = repository("package", PACKAGE_SHA);
  candidate.manifests[PACKAGE_SHA] = {};
  const r = await plan(t, EDITOR_SHA, { repositories: { package: candidate } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.plan.packages, []);
  assert.deepEqual(r.plan.unresolved, []);
});
test("an invalid editor SHA is rejected before any discovery network request", async (t) => {
  const r = await plan(t, "master");
  assert.equal(r.code, 1);
  assert.deepEqual(r.calls, []);
  assert.match(r.stderr, /full commit SHA/);
});

test("reuses a resolved master candidate and pins a shared peer outside --only once", async (t) => {
  const commonSha = "e".repeat(40);
  const outsideSha = "f".repeat(40);
  const first = repository("first", "a".repeat(40), ["outside", "common", "outside"]);
  first.manifests.master = packageManifest("first", ["moving-branch-only"]);
  const r = await plan(t, EDITOR_SHA, {
    repositories: {
      first,
      second: repository("second", "b".repeat(40), ["common", "outside"]),
      common: repository("common", commonSha),
      outside: repository("outside", outsideSha.toUpperCase()),
    },
    only: "first second common",
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.plan.unresolved, []);
  assert.deepEqual(
    r.plan.packages.map(({ name, specPackages }) => [name, specPackages]),
    [
      ["common", []],
      ["first", ["outside", "common"]],
      ["second", ["common", "outside"]],
    ],
  );
  assert.deepEqual(r.plan.specPackageShas, {
    common: commonSha,
    outside: outsideSha,
  });
  assert.deepEqual(r.lookups.filter(([name]) => name === "common" || name === "outside").sort(), [
    ["common", "master"],
    ["outside", "master"],
  ]);
  assert(
    r.calls.includes(
      `https://raw.githubusercontent.com/fixture/outside/${outsideSha}/package.json`,
    ),
  );
  assert(
    !r.calls.includes("https://raw.githubusercontent.com/fixture/outside/master/package.json"),
  );
});

test("uses master peers even when the candidate and a peer are selected on another branch", async (t) => {
  const peerMaster = "e".repeat(40);
  const peerTrial = "f".repeat(40);
  const first = repository("package", PACKAGE_SHA, ["peer"]);
  first.refs.trial = PACKAGE_SHA;
  first.manifests.trial = first.manifests.master;
  const peer = repository("peer", peerMaster);
  peer.refs.trial = peerTrial;
  peer.manifests.trial = peer.manifests.master;
  peer.manifests[peerTrial] = peer.manifests.master;
  const r = await plan(t, EDITOR_SHA, {
    repositories: { package: first, peer },
    ref: "trial",
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.plan.unresolved, []);
  assert.equal(r.plan.packages.find(({ name }) => name === "peer").sha, peerTrial);
  assert.deepEqual(r.plan.specPackageShas, { peer: peerMaster });
  assert.deepEqual(
    r.lookups.filter(([name]) => name === "peer"),
    [
      ["peer", "trial"],
      ["peer", "master"],
    ],
  );
});

test("missing and invalid peers leave only their dependent packages unresolved", async (t) => {
  const sharedSha = "a".repeat(40);
  const invalidSha = "b".repeat(40);
  const invalid = repository("invalid", invalidSha);
  invalid.manifests[invalidSha] = { name: "invalid" };
  const r = await plan(t, EDITOR_SHA, {
    repositories: {
      first: repository("first", "c".repeat(40), ["missing", "unused"]),
      second: repository("second", "d".repeat(40), ["invalid"]),
      third: repository("third", "e".repeat(40), ["shared"]),
      invalid,
      shared: repository("shared", sharedSha),
      unused: repository("unused", "f".repeat(40)),
    },
    only: "first second third",
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    r.plan.packages.map(({ name }) => name),
    ["third"],
  );
  assert.deepEqual(r.plan.specPackageShas, { shared: sharedSha });
  assert.deepEqual(
    r.plan.unresolved.map(({ name }) => name),
    ["first", "second"],
  );
  assert.match(r.plan.unresolved[0].error, /missing: The repository has no `master` branch/);
  assert.match(
    r.plan.unresolved[1].error,
    /invalid: The manifest at .* does not declare invalid and engines.lumine/,
  );
  assert.match(r.githubOutput, /^count=1$/m);
  assert.match(r.githubOutput, /^unresolved=2$/m);
});

test("rejects unsafe spec package names without resolving them", async (t) => {
  const r = await plan(t, EDITOR_SHA, {
    repositories: { package: repository("package", PACKAGE_SHA, ["../other"]) },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.lookups, [["package", "master"]]);
  assert.deepEqual(r.plan.packages, []);
  assert.match(r.plan.unresolved[0].error, /Invalid spec package name/);
});
