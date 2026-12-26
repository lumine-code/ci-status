# ci-status

Run every lumine-code package's specs at master against a real editor build.

This repository owns no packages; its result artifacts distinguish package regressions from setup failures.

## Features

- **Discovery from the organization**: sweeps every lumine-code repository whose manifest declares an `engines.lumine` range, so nothing needs editing when a package is added or retired.
- **Every package, not just the catalogued ones**: covers packages the editor bundles as well as packages the install catalog lists, and both at `master`.
- **Three platforms**: full daily coverage on Linux and Windows, daily native checks and a weekly rotation on macOS.
- **Isolated suites**: each package runs in its own Electron process with a private `LUMINE_HOME` and an individual result file.
- **Package results**: Linux and Windows use individual jobs. Each macOS job lists its packages and reports their outcomes in the job summary.
- **Immutable inputs**: discovery fixes each package and editor commit before jobs start; every platform uploads its actual input commits and result, including setup and test failures.

## What it answers

Each package is swept at `master`, so this answers _does the fleet work as it stands today_. That is deliberately a different question from the one the install catalog's own checks answer, which is _does the ref a user would install work_ — the newest stable tag a repository publishes, and `master` only when it has never been tagged.

The branch is a discovery selector: jobs fetch its recorded commit rather than resolving the branch again. `npm run spec -- --editor /path/to/lumine` records the local editor's HEAD in the plan; a manually produced plan needs `--editor-sha <full-sha>`. Result files retain the planned and observed package and editor commits, and a mismatch fails before the suite runs. CI uploads the JSON reports even when setup or specs fail. Linux and Windows use `spec-result-<platform>-<package>`. Each `spec-result-macOS-batch-<number>` artifact holds the individual package reports for that batch.

The fleet plan resolves declared `specPackages` peers from `master` before any platform job starts, including peers outside a filtered sweep. The plan records each package's peer names and their full commit SHAs. Every platform installs those exact revisions, and the runner records them with the package and editor commits. A missing peer ref prevents the affected packages from running while the other packages can still be tested. Retain `plan.json` to replay the same source inputs with `scripts/run-specs.js`.

For a targeted run, save the reviewed `spec-plan` artifact's `plan.json`. To verify current discovery locally, run `npm run plan-specs -- --editor-sha <editor-sha> --only "<packages>" --expect-plan <archived-plan.json> --out <new-plan.json>`. Use `--ref` if the reviewed run selected a different package branch. The check compares the editor commit, the entire selected package set and its source commits, and each package's complete peer commit map. A mismatch or an unresolved package stops planning before the new plan and job inputs are written.

To make the same check in a manual **Package specs** run, generate the input with `node scripts/reviewed-inputs.js <archived-plan.json>`. Supply its JSON output as `expected-inputs`, select exactly the reviewed packages, and set `editor-ref` to the reviewed editor SHA. The optional JSON input is limited to 16 KiB of UTF-8 and is intended for targeted runs. The workflow tests its own discovery against the supplied data before launching platform builds, so a change after the local check still stops the run.

Each grammar and each package in [weekly-macos.json](scripts/weekly-macos.json) runs on macOS on one stable weekday determined by its name. All other packages run daily. The UTC date of the push commit selects the day, so a delayed start or retry keeps the same selection. The plan records both `macosWeekday` (Sunday is 0) and `macosPackages`. Manual stamps carry `[full macOS]` and manual **Package specs** runs always honor the complete requested selection.

The value for each weekly package records its required integration matrix in the package repository. Packages marked `full` still test platform behavior on all three systems on every push and pull request. Packages marked `portable` run on Linux for pushes and pull requests and on all three systems for manual and reusable workflows. Packages marked `linux` use a dedicated Linux integration job. The weekly rotation supplements these checks.

The default runners are `ubuntu-latest`, `macos-latest` and `windows-latest`. The standard macOS arm64 runner supports the graphics contexts required by the 3D packages. `macos-26-intel` remains an explicit manual option for CPU-only diagnostic subsets. Select at most one macOS runner in the `platforms` input so logical macOS checks and result artifacts stay unique.

Each sweep runs at most six Linux package jobs, six Windows package jobs and two macOS batches concurrently. This caps one sweep at fourteen concurrent package jobs and leaves room for other repositories. Linux and Windows still run every selected package in its own job. Separate manual runs have their own limits.

On macOS the planner distributes the selected names round-robin across balanced batches of at most eight packages. Each job downloads and unpacks the editor once, then runs the single-package command separately for each name. A failure leaves the job red and the remaining packages still run. The Electron timeout remains 900 seconds per package. A batch has 180 minutes including setup and reporting. If a hosted runner never starts, the job has no reports and its sibling batches remain independent.

The Linux editor build downloads authenticated APT archives for `xvfb`, `libsecret-1-0`, `fonts-noto-cjk` and their dependencies once, before installing compiler dependencies. It includes the archives and their checksums in the editor artifact. Linux package jobs verify the checksums, check that the archives satisfy their runner's installed package state, and install them offline. A different Ubuntu release or an incompatible package state uses the authenticated sources directly.

Each source gets 90 seconds for authenticated metadata and 180 seconds for downloads. Metadata or download failures on the configured source switch to official Ubuntu archive endpoints with the same signing configuration. Installation has a 180-second budget and is never retried. Commands have a further 10-second kill grace within a 15-minute setup step. Failure on both sources or during installation stops setup and retains an error result.

After installing a package's dependencies, the runner executes its declared nonempty `pretest` script once with `npm run pretest`, before native rebuild and editor specs. A pretest failure records an error and stops that package's spec launch.

The sweep runs `test/integration` in the editor with Node's test runner. Packages using `spec` continue to run their legacy suite. When both layouts contain tests, each runs in a separate Electron process and either failure fails the package. A `spec` directory containing only fixtures or helpers adds no extra session to a migrated package. An older editor without a Node integration runner cannot verify a migrated suite and reports a failure. Standalone unit tests run in each package's own CI.

If setup stops before the runner, an always-run fallback records an error with the expected commits and any commit metadata it can still observe. Unknown observations stay null, test execution remains unattested, and any earlier runner report is preserved.

This sweep tests the current package heads together. The editor's own CI runs each bundled package's suite at the commit the editor pins, so a package whose `master` has moved past its pin goes untested there until someone repins it.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
