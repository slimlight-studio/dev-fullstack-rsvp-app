import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO_ROOT = process.cwd();
const SCRIPT = path.join(REPO_ROOT, "scripts", "merge-pr.sh");
const HEAD = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
const MERGED = "9999eeee8888dddd7777cccc6666bbbb5555aaaa";

// Minimal vitest-compatible assertions so this test stays in sync with the
// canonical test in other repos without adding a test-framework dependency.
function expect(actual, negated = false) {
  const check = (condition, message) => {
    if (negated) assert.ok(!condition, message);
    else assert.ok(condition, message);
  };
  const fmt = (value) => (typeof value === "string" ? JSON.stringify(value) : String(value));
  return {
    toBe(expected) {
      check(Object.is(actual, expected), `expected ${fmt(actual)} ${negated ? "not " : ""}to be ${fmt(expected)}`);
    },
    toEqual(expected) {
      if (negated) assert.notDeepStrictEqual(actual, expected);
      else assert.deepStrictEqual(actual, expected);
    },
    toContain(expected) {
      check(
        String(actual).includes(String(expected)),
        `expected ${fmt(actual)} ${negated ? "not " : ""}to contain ${fmt(expected)}`,
      );
    },
    toMatch(pattern) {
      check(pattern.test(String(actual)), `expected ${fmt(actual)} ${negated ? "not " : ""}to match ${pattern}`);
    },
    toHaveLength(length) {
      assert.equal(actual.length, length, `expected length ${length}, got ${actual.length}`);
    },
    toBeGreaterThanOrEqual(expected) {
      check(actual >= expected, `expected ${actual} >= ${expected}`);
    },
    get not() {
      return expect(actual, !negated);
    },
  };
}





// A tiny `gh` stub: prints fixture data shaped like `gh ... --jq` output and
// records every invocation so tests can assert exactly what was called.
const GH_STUB = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = process.env.STUB_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "log.txt"), JSON.stringify(args) + "\n");
const cfg = JSON.parse(fs.readFileSync(path.join(dir, "scenario.json"), "utf8"));
const statePath = path.join(dir, "state.json");
let state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { views: 0, runsCalls: 0, statusCalls: 0 };
function save() { fs.writeFileSync(statePath, JSON.stringify(state)); }
function out(s) { process.stdout.write(s); }
if (args[0] === "repo" && args[1] === "view") {
  out((cfg.repo || "slimlight-studio/test-repo") + "\n");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  const jsonIdx = args.indexOf("--json");
  const fields = jsonIdx >= 0 ? args[jsonIdx + 1] : "";
  if (fields.includes("mergeCommit")) {
    if ((cfg.finalState || "MERGED") === "MERGED" && cfg.mergedSha) out(cfg.mergedSha + "\n");
    process.exit(0);
  }
  if (fields === "state") {
    out((cfg.stateAfterMerge || (cfg.mergeRc ? "OPEN" : "MERGED")) + "\n");
    process.exit(0);
  }
  state.views += 1;
  save();
  const first = state.views === 1;
  const st = first ? (cfg.state || "OPEN") : (cfg.stateAfter || cfg.state || "OPEN");
  const base = first ? (cfg.base || "main") : (cfg.baseAfter || cfg.base || "main");
  const head = first ? cfg.head : (cfg.headAfter || cfg.head);
  out([st, base, head].join("\t") + "\n");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "merge") {
  process.exit(cfg.mergeRc || 0);
}
if (args[0] === "api") {
  const endpoint = args.find((a) => a.indexOf("repos/") === 0) || "";
  const jobsMatch = endpoint.match(/actions\/runs\/([0-9]+)\/jobs/);
  if (jobsMatch) {
    if (cfg.jobsApiError) { process.stderr.write("HTTP 500\n"); process.exit(1); }
    const jobs = (cfg.jobsByRun || {})[jobsMatch[1]] || [];
    out(jobs.map((j) => [j.id, j.name, j.status || "completed", j.conclusion == null ? "" : j.conclusion].join("\t")).join("\n") + (jobs.length ? "\n" : ""));
    process.exit(0);
  }
  if (endpoint.indexOf("actions/runs?") >= 0) {
    if (cfg.runsApiError) { process.stderr.write("HTTP 500\n"); process.exit(1); }
    state.runsCalls += 1;
    save();
    const polls = cfg.runsPolls || [[]];
    const runs = polls[Math.min(state.runsCalls - 1, polls.length - 1)];
    out(runs.map((r) => [r.id, r.name || "CI", r.event || "pull_request", r.status || "completed", r.conclusion == null ? "" : r.conclusion, r.headSha || cfg.head, r.attempt || 1].join("\t")).join("\n") + (runs.length ? "\n" : ""));
    process.exit(0);
  }
  if (endpoint.indexOf("/status?") >= 0) {
    if (cfg.statusApiError) { process.stderr.write("HTTP 500\n"); process.exit(1); }
    state.statusCalls += 1;
    save();
    const polls = cfg.statusPolls || [[]];
    const statuses = polls[Math.min(state.statusCalls - 1, polls.length - 1)];
    out(statuses.map((s) => [s.context, s.state].join("\t")).join("\n") + (statuses.length ? "\n" : ""));
    process.exit(0);
  }
  process.stderr.write("unexpected api endpoint: " + endpoint + "\n");
  process.exit(2);
}
process.stderr.write("unexpected gh args: " + JSON.stringify(args) + "\n");
process.exit(2);
`;

const GREEN_RUN = [
  { id: 51224503844, name: "CI", event: "pull_request", status: "completed", conclusion: "success", headSha: HEAD },
];
const GREEN_JOBS = {
  "51224503844": [{ id: 1, name: "ci", status: "completed", conclusion: "success" }],
};

let dir = "";
let binDir = "";
let gitTripwire = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "merge-pr-test-"));
  binDir = path.join(dir, "bin");
  gitTripwire = path.join(dir, "git-called");
  mkdirSync(binDir, { recursive: true });
  const ghPath = path.join(binDir, "gh");
  writeFileSync(ghPath, GH_STUB, "utf8");
  chmodSync(ghPath, 0o755);
  const gitPath = path.join(binDir, "git");
  writeFileSync(
    gitPath,
    `#!/usr/bin/env bash\necho called > "${gitTripwire}"\nexit 99\n`,
    "utf8",
  );
  chmodSync(gitPath, 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});


function runMergePr(scenario = {}, args = ["42"], env = {}) {
  const full = {
    head: HEAD,
    mergedSha: MERGED,
    runsPolls: [GREEN_RUN],
    jobsByRun: GREEN_JOBS,
    statusPolls: [[]],
    ...scenario,
  };
  writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(full), "utf8");
  const res = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      STUB_DIR: dir,
      MERGE_PR_POLL_SECONDS: "0",
      MERGE_PR_TIMEOUT_SECONDS: "5",
      ...env,
    },
  });
  const logPath = path.join(dir, "log.txt");
  const log = existsSync(logPath)
    ? readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    log,
    gitCalled: existsSync(gitTripwire),
  };
}

function mergeCalls(log) {
  return log.filter((c) => c[0] === "pr" && c[1] === "merge");
}

function apiEndpoints(log) {
  return log
    .filter((c) => c[0] === "api")
    .map((c) => c.find((a) => a.startsWith("repos/")) ?? "");
}

describe("scripts/merge-pr.sh guard paths", () => {
  it("prints usage for --help and rejects missing/non-numeric PR numbers", () => {
    const help = runMergePr({}, ["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: scripts/merge-pr.sh <pr-number>");
    expect(help.log).toHaveLength(0);

    expect(runMergePr({}, []).status).toBe(2);
    expect(runMergePr({}, ["abc"]).status).toBe(2);
    expect(runMergePr({}, ["12abc"]).status).toBe(2);
  });

  it("squash-merges with head match when all Actions checks pass", () => {
    const res = runMergePr();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`merge-pr: all 1 check(s) passed for PR #42 (head ${HEAD})`);
    expect(res.stdout).toContain(`merge-pr: merged SHA: ${MERGED}`);
    expect(mergeCalls(res.log)).toEqual([
      ["pr", "merge", "42", "--squash", "--delete-branch", "--match-head-commit", HEAD],
    ]);
    expect(res.gitCalled).toBe(false);

    const flat = res.log.map((c) => c.join(" ")).join("\n");
    expect(flat).not.toContain("pr checks");
    expect(flat).not.toContain("check-runs");
    expect(flat).not.toContain("statusCheckRollup");
    expect(apiEndpoints(res.log).every((e) => /\/actions\/runs|\/commits\/[0-9a-f]+\/status/.test(e))).toBe(true);
    expect(res.stderr).not.toContain("403");
  });

  it("aborts immediately when an Actions run concluded failure", () => {
    const res = runMergePr({
      runsPolls: [[{ id: 7, name: "CI", status: "completed", conclusion: "failure", headSha: HEAD }]],
      jobsByRun: { "7": [{ id: 1, name: "ci", status: "completed", conclusion: "failure" }] },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/not green/i);
    expect(res.stderr).toContain("concluded failure");
    expect(mergeCalls(res.log)).toHaveLength(0);
    expect(res.gitCalled).toBe(false);
  });

  it("aborts when a job inside a successful run failed", () => {
    const res = runMergePr({
      jobsByRun: {
        "51224503844": [{ id: 1, name: "ci", status: "completed", conclusion: "failure" }],
      },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("job 'ci'");
    expect(res.stderr).toContain("concluded failure");
    expect(mergeCalls(res.log)).toHaveLength(0);
  });

  it("aborts when a job was skipped", () => {
    const res = runMergePr({
      jobsByRun: {
        "51224503844": [{ id: 1, name: "ci", status: "completed", conclusion: "skipped" }],
      },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("concluded skipped");
    expect(mergeCalls(res.log)).toHaveLength(0);
  });

  it("aborts when a run completed with no jobs", () => {
    const res = runMergePr({ jobsByRun: { "51224503844": [] } });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("no jobs reported");
    expect(mergeCalls(res.log)).toHaveLength(0);
  });

  it("waits for a pending run and merges once it succeeds", () => {
    const res = runMergePr({
      runsPolls: [
        [{ id: 51224503844, name: "CI", status: "in_progress", conclusion: null, headSha: HEAD }],
        GREEN_RUN,
      ],
    });
    expect(res.status).toBe(0);
    const runCalls = apiEndpoints(res.log).filter((e) => e.includes("/actions/runs?"));
    expect(runCalls.length).toBeGreaterThanOrEqual(2);
    expect(mergeCalls(res.log)).toHaveLength(1);
    expect(res.stdout).toContain(`merged SHA: ${MERGED}`);
  });

  it("waits for a pending commit status and merges once it succeeds", () => {
    const res = runMergePr({
      runsPolls: [[]],
      statusPolls: [
        [{ context: "ci/status", state: "pending" }],
        [{ context: "ci/status", state: "success" }],
      ],
    });
    expect(res.status).toBe(0);
    expect(mergeCalls(res.log)).toHaveLength(1);
  });

  it("accepts commit-status-only success", () => {
    const res = runMergePr({
      runsPolls: [[]],
      statusPolls: [[{ context: "ci/status", state: "success" }]],
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("all 1 check(s) passed");
    expect(mergeCalls(res.log)).toHaveLength(1);
  });

  it("aborts on a failed commit status", () => {
    const res = runMergePr({
      runsPolls: [[]],
      statusPolls: [[{ context: "ci/status", state: "failure" }]],
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("commit status 'ci/status'");
    expect(mergeCalls(res.log)).toHaveLength(0);
  });

  it("times out fail-closed when no checks are reported", () => {
    const res = runMergePr(
      { runsPolls: [[]], statusPolls: [[]] },
      ["42"],
      { MERGE_PR_TIMEOUT_SECONDS: "0" },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/timed out/);
    expect(res.stderr).toContain("no workflow runs or commit statuses reported yet");
    expect(mergeCalls(res.log)).toHaveLength(0);
  });

  it("ignores runs reported for a different head commit", () => {
    const res = runMergePr(
      {
        runsPolls: [[{ id: 9, name: "CI", status: "completed", conclusion: "success", headSha: "deadbeef" }]],
        jobsByRun: { "9": [{ id: 1, name: "ci", status: "completed", conclusion: "success" }] },
      },
      ["42"],
      { MERGE_PR_TIMEOUT_SECONDS: "0" },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/timed out/);
    expect(mergeCalls(res.log)).toHaveLength(0);
  });

  it("aborts when the PR head moved while checks were running", () => {
    const res = runMergePr({ headAfter: "bbbb2222cccc3333dddd4444eeee5555ffff6666" });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("head changed");
    expect(mergeCalls(res.log)).toHaveLength(0);
  });

  it("aborts when the PR is closed or does not target main", () => {
    const closed = runMergePr({ state: "CLOSED" });
    expect(closed.status).toBe(1);
    expect(closed.stderr).toContain("is not open");
    expect(mergeCalls(closed.log)).toHaveLength(0);

    const wrongBase = runMergePr({ base: "develop" });
    expect(wrongBase.status).toBe(1);
    expect(wrongBase.stderr).toContain("targets 'develop'");
    expect(mergeCalls(wrongBase.log)).toHaveLength(0);
  });

  it("fails closed when Actions runs or jobs cannot be read", () => {
    const runsError = runMergePr({ runsApiError: true });
    expect(runsError.status).toBe(1);
    expect(runsError.stderr).toContain("could not evaluate CI checks");
    expect(mergeCalls(runsError.log)).toHaveLength(0);

    const jobsError = runMergePr({ jobsApiError: true });
    expect(jobsError.status).toBe(1);
    expect(jobsError.stderr).toContain("could not evaluate CI checks");
    expect(mergeCalls(jobsError.log)).toHaveLength(0);
  });

  it("aborts when gh pr merge fails and the PR is not merged", () => {
    const res = runMergePr({ mergeRc: 1, stateAfterMerge: "OPEN", finalState: "OPEN" });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("gh pr merge failed");
    expect(res.stdout).not.toContain("merged SHA");
  });

  it("continues with a warning when gh pr merge exits non-zero after merging", () => {
    const res = runMergePr({ mergeRc: 1, stateAfterMerge: "MERGED", finalState: "MERGED" });
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("warning: gh pr merge exited 1 after PR #42 was merged");
    expect(res.stdout).toContain(`merge-pr: merged SHA: ${MERGED}`);
  });

  it("aborts when the PR is merged but the merged SHA cannot be read", () => {
    const res = runMergePr({ mergedSha: undefined, finalState: "MERGED" });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("merged SHA could not be read");
  });
});
