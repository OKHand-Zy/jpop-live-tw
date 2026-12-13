import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectEvents } from "../dist/events.mjs";

const cutoff = Date.parse("2026-12-16T00:00:00+08:00");
const event = (id, extra = {}) => ({
  id, artist: "Test", title: id, organizer: null, venue: null, platform: "ibon",
  url: "https://ticket.ibon.com.tw/ActivityInfo/Details/1",
  startsAt: null, endsAt: null, salesStartAt: null, salesEndAt: null, ...extra,
});
const current = [event("unknown"), event("future", { startsOn: "2027-01-01" })];
const ending = [
  event("explicit", { endsAt: "2026-11-16T00:00:00+08:00" }),
  event("start", { startsAt: "2026-11-15T18:00:00+08:00" }),
  event("date", { startsOn: "2026-11-15" }),
];
const read = path => JSON.parse(readFileSync(path));
const write = (path, data) => writeFileSync(path, JSON.stringify(data));

// Imported only into the isolated CLI process. Run a real second writer at the
// filesystem boundary, without timers or test-only branches in the application.
function intercept(mode) {
  const { execFileSync, spawnSync } = process.getBuiltinModule("node:child_process");
  const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
  const fs = process.getBuiltinModule("node:fs");
  const { renameSync, linkSync, rmSync, writeFileSync } = fs;
  let oldFile;
  function externalEdit(label) {
    execFileSync(process.execPath, ["-e", `
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync("external.json"));
      data.events[0].title = process.argv[1];
      fs.writeFileSync("dist/events.json", JSON.stringify(data));
    `, label]);
  }
  fs.renameSync = (from, to) => {
    if (mode === "manifest-commit" && to.endsWith("/recovery-manifest.sha256")) {
      throw new Error("simulated digest commit failure");
    }
    if (!from.endsWith("/dist/events.json")) return renameSync(from, to);
    if (mode === "contender") {
      const clock = "data:text/javascript," + encodeURIComponent("Date.now = () => " + Date.now());
      const result = spawnSync(process.execPath, ["--import", clock, "scripts/archive-events.mjs", "--apply", process.argv[3]], {
        encoding: "utf8",
      });
      const owner = JSON.parse(fs.readFileSync("Logs/events.lock/owner.json"));
      fs.writeFileSync("contender.json", JSON.stringify({
        status: result.status, stderr: result.stderr, lockIntact: owner.pid === process.pid,
      }));
    }
    if (mode === "open" || mode === "after-check") oldFile = fs.openSync(from, "a");
    if (mode === "before" || mode === "both") externalEdit("before");
    renameSync(from, to);
    if (mode === "interrupt") process.exit(77);
    if (mode === "after" || mode === "both") externalEdit("after");
  };
  fs.writeFileSync = (path, ...args) => {
    if (mode === "manifest-stage" && path.endsWith("/events.lock/manifest.sha256")) {
      throw new Error("simulated digest staging failure");
    }
    return writeFileSync(path, ...args);
  };
  fs.rmSync = (path, options) => {
    if (mode === "after-check" && path.endsWith("/previous.json")) {
      fs.writeSync(oldFile, " ");
      fs.closeSync(oldFile);
    }
    return rmSync(path, options);
  };
  fs.linkSync = (from, to) => {
    if (mode === "unsupported" || (mode === "io" && from.endsWith("/staged.json") && to.endsWith("/dist/events.json"))) {
      throw new Error("simulated link failure");
    }
    linkSync(from, to);
    if (mode === "open" && to.endsWith("/dist/events.json")) {
      fs.writeSync(oldFile, " ");
      fs.closeSync(oldFile);
    }
    if (mode === "late" && to.endsWith("/dist/events.json")) externalEdit("late");
  };
  syncBuiltinESMExports();
}

function project(t, events = current, now = cutoff + 1) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jpop-archive-test-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  });
  const path = name => join(dir, name);
  for (const folder of ["scripts", "dist"]) mkdirSync(path(folder));
  for (const name of ["scripts/archive-events.mjs", "scripts/validate-events.mjs", "dist/events.mjs"]) {
    copyFileSync(new URL("../" + name, import.meta.url), path(name));
  }
  const source = path("dist/events.json");
  const lock = path("Logs/events.lock");
  const original = Buffer.from(JSON.stringify({ updatedAt: "2026-12-13T13:00:00+08:00", events }) + "\r\n");
  writeFileSync(source, original);
  writeFileSync(path("external.json"), original);

  function cli(args = [], mode = "") {
    const preload = `Date.now = () => ${now};` + (mode ? `(${intercept})(${JSON.stringify(mode)});` : "");
    const result = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(preload), "scripts/archive-events.mjs", ...args,
    ], { cwd: dir, encoding: "utf8", timeout: 15000 });
    if (result.error) throw result.error;
    return result;
  }
  function success(args, mode) {
    const { status, stdout, stderr } = cli(args, mode);
    assert.equal(status, 0, stderr);
    assert.equal(existsSync(lock), false);
    return JSON.parse(stdout);
  }
  function prepare(expected = original) {
    const run = success();
    assert.equal(run.nowMs, now);
    assert.equal(run.archivePath, path("Logs/archives/" + run.runId + ".json"));
    assert.equal(run.candidatePath, path("Logs/candidates/" + run.runId + ".json"));
    assert.deepEqual(readFileSync(source), expected);
    assert.deepEqual(readFileSync(run.archivePath), expected);
    assert.equal(run.sha256, createHash("sha256").update(expected).digest("hex"));
    return run;
  }
  function change(run, title = "scheduled") {
    const candidate = read(run.candidatePath);
    candidate.updatedAt = run.updatedAt;
    candidate.events[0].title = title;
    write(run.candidatePath, candidate);
  }
  function apply(run, mode) {
    return success(["--apply", run.runId], mode);
  }
  function reject(id, reason, mode) {
    const result = cli(["--apply", id], mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(result.stdout, "");
  }
  return { path, source, lock, original, prepare, change, apply, reject, cli };
}

test("two runs in the same millisecond have independent archives and candidates", t => {
  const p = project(t);
  const a = p.prepare();
  const b = p.prepare();
  assert.equal(a.nowMs, b.nowMs);
  assert.notEqual(a.runId, b.runId);
  assert.equal(readdirSync(p.path("Logs/archives")).length, 2);
  assert.equal(readdirSync(p.path("Logs/candidates")).length, 2);
  p.change(a, "first");
  p.change(b, "second");
  p.reject(String(a.nowMs), /runId/);
  p.reject("../" + a.runId, /runId/);
  assert.equal(p.apply(b).applied, true);
  assert.equal(read(p.source).events[0].title, "second");
  p.reject(a.runId, /不符/);
  assert.equal(read(p.source).events[0].title, "second");
  for (const run of [a, b]) assert.deepEqual(readFileSync(run.archivePath), p.original);
});

test("another --apply is rejected while the lock owner commits", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  assert.equal(p.apply(run, "contender").applied, true);
  const result = read(p.path("contender.json"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /寫入鎖/);
  assert.equal(result.lockIntact, true);
  assert.equal(read(p.source).events[0].title, "scheduled");
});

for (const [mode, reason, point] of [
  ["before", /不符/, "between the final check and rename"],
  ["after", /EEXIST/, "between rename and exclusive install"],
  ["late", /不符/, "immediately after install"],
]) {
  test("keeps an external edit " + point, t => {
    const p = project(t);
    const run = p.prepare();
    p.change(run);
    p.reject(run.runId, reason, mode);
    const expected = JSON.parse(p.original);
    expected.events[0].title = mode;
    assert.equal(readFileSync(p.source, "utf8"), JSON.stringify(expected));
    assert.deepEqual(readFileSync(run.archivePath), p.original);
    assert.equal(existsSync(p.lock), false);
  });
}

test("two different concurrent edits are both retained for review", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  p.reject(run.runId, /無法安全復原/, "both");
  assert.equal(read(p.source).events[0].title, "after");
  assert.equal(read(join(p.lock, "previous.json")).events[0].title, "before");
  p.reject(run.runId, /寫入鎖/);
  assert.equal(read(join(p.lock, "owner.json")).runId, run.runId);
});

test("a late edit through an open file descriptor is kept for recovery", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  p.reject(run.runId, /previous.json/, "open");
  assert.equal(readFileSync(join(p.lock, "previous.json"), "utf8"), p.original.toString() + " ");
  assert.deepEqual(readFileSync(run.archivePath), p.original);
  p.reject(run.runId, /寫入鎖/);
});

test("a write after the last previous.json check survives lock cleanup and stops publication", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  p.reject(run.runId, /recovery/, "after-check");
  const recovery = p.path("Logs/recovery/" + run.runId + ".json");
  assert.equal(readFileSync(recovery, "utf8"), p.original.toString() + " ");
  assert.deepEqual(readFileSync(run.archivePath), p.original);
  assert.deepEqual(readFileSync(p.source), readFileSync(run.candidatePath));
  assert.equal(p.cli(["--check-recovery"]).status, 1);
});

test("a different process can write to the displaced file even after --apply exits", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  const fd = openSync(p.source, "r+");
  try {
    const result = p.apply(run);
    assert.equal(result.applied, true);
    assert.ok(fstatSync(fd).nlink > 0, "old file has lost its last name");
    assert.equal(result.recoveryPath, p.path("Logs/recovery/" + run.runId + ".json"));
    assert.equal(statSync(result.recoveryPath).ino, fstatSync(fd).ino);
    assert.notEqual(statSync(run.archivePath).ino, fstatSync(fd).ino);
    assert.equal(p.cli(["--check-recovery", run.runId]).status, 0);
    const edit = Buffer.from(p.original.toString().replace('"title":"unknown"', '"title":"outside"'));
    writeSync(fd, edit, 0, edit.length, 0);
    assert.deepEqual(readFileSync(result.recoveryPath), edit);
    assert.deepEqual(readFileSync(run.archivePath), p.original);
    assert.deepEqual(readFileSync(p.source), readFileSync(run.candidatePath));
    const check = p.cli(["--check-recovery"]);
    assert.equal(check.status, 1);
    assert.match(check.stderr, new RegExp(run.runId));
    const next = p.prepare(readFileSync(run.candidatePath));
    p.change(next, "next");
    p.reject(next.runId, /recovery/);
    assert.deepEqual(readFileSync(result.recoveryPath), edit);
  } finally {
    closeSync(fd);
  }
});

test("a check for the newest run also catches edits to older recovery files", t => {
  const p = project(t);
  const first = p.prepare();
  p.change(first, "first");
  const old = p.apply(first);
  const second = p.prepare(readFileSync(first.candidatePath));
  p.change(second, "second");
  const latest = p.apply(second);
  const check = () => p.cli(["--check-recovery", second.runId]);
  assert.deepEqual(JSON.parse(check().stdout), { checked: 2, verified: true });
  writeFileSync(old.recoveryPath, "delayed write");
  const conflict = check();
  assert.equal(conflict.status, 1);
  assert.ok(conflict.stderr.includes(first.runId));
  assert.deepEqual(readFileSync(latest.recoveryPath), readFileSync(first.candidatePath));
  assert.deepEqual(readFileSync(p.source), readFileSync(second.candidatePath));
});

test("moving an earlier recovery file blocks global and newest checks and the next apply", t => {
  const p = project(t);
  const first = p.prepare();
  p.change(first, "first");
  const old = p.apply(first);
  const second = p.prepare(readFileSync(p.source));
  p.change(second, "second");
  const latest = p.apply(second);
  const live = readFileSync(p.source);
  const next = p.prepare(live);
  p.change(next, "third");
  const moved = p.path("moved.json");
  renameSync(old.recoveryPath, moved);
  for (const args of [[], [second.runId], [first.runId]]) {
    const check = p.cli(["--check-recovery", ...args]);
    assert.equal(check.status, 1, check.stdout);
    assert.ok(check.stderr.includes(first.runId), check.stderr);
  }
  p.reject(next.runId, new RegExp(first.runId));
  assert.deepEqual(readFileSync(p.source), live);
  assert.deepEqual(readFileSync(moved), p.original);
  assert.deepEqual(readFileSync(first.archivePath), p.original);
  assert.deepEqual(readFileSync(latest.recoveryPath), readFileSync(second.archivePath));
  assert.equal(existsSync(p.lock), false);
  renameSync(moved, old.recoveryPath);
  assert.deepEqual(JSON.parse(p.cli(["--check-recovery"]).stdout), { checked: 2, verified: true });
  assert.equal(p.apply(next).applied, true);
});

test("only an applied change enters the manifest, not a preview, failure or no-op", t => {
  const p = project(t);
  const manifest = p.path("Logs/recovery-manifest.json");
  const abandoned = p.prepare();
  p.change(abandoned);
  const failed = p.prepare();
  p.change(failed);
  p.reject(failed.runId, /simulated link failure/, "io");
  assert.equal(p.apply(p.prepare()).applied, false);
  assert.equal(existsSync(manifest), false);
  assert.deepEqual(JSON.parse(p.cli(["--check-recovery"]).stdout), { checked: 0, verified: true });
  const good = p.prepare();
  p.change(good);
  const result = p.apply(good);
  const history = readFileSync(manifest);
  assert.deepEqual(JSON.parse(history).entries, [{
    runId: good.runId, sha256: good.sha256, inode: statSync(result.recoveryPath, { bigint: true }).ino.toString(),
  }]);
  assert.equal(p.apply(p.prepare(readFileSync(p.source))).applied, false);
  assert.deepEqual(readFileSync(manifest), history);
  assert.deepEqual(JSON.parse(p.cli(["--check-recovery"]).stdout), { checked: 1, verified: true });
});

test("losing the entire recovery directory and backup cannot reset the history", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  p.apply(run);
  renameSync(p.path("Logs/recovery"), p.path("moved-directory"));
  rmSync(run.archivePath);
  const check = p.cli(["--check-recovery"]);
  assert.equal(check.status, 1);
  assert.ok(check.stderr.includes(run.runId));
});

test("an identical copy cannot replace the retained file or hide two matching edits", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  const { recoveryPath } = p.apply(run);
  const moved = p.path("original.json");
  renameSync(recoveryPath, moved);
  copyFileSync(moved, recoveryPath);
  assert.equal(p.cli(["--check-recovery"]).status, 1);
  renameSync(moved, recoveryPath);
  for (const file of [recoveryPath, run.archivePath]) writeFileSync(file, "same unexpected content");
  const check = p.cli(["--check-recovery", run.runId]);
  assert.equal(check.status, 1);
  assert.ok(check.stderr.includes(run.runId));
});

test("missing, corrupted or uninitialized history cannot silently accept retained files", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  p.apply(run);
  const manifest = p.path("Logs/recovery-manifest.json");
  const digest = p.path("Logs/recovery-manifest.sha256");
  const saved = readFileSync(manifest);
  const live = readFileSync(p.source);
  const next = p.prepare(live);
  p.change(next, "next");
  for (const damage of [
    () => write(manifest, { version: 1, entries: [] }),
    () => rmSync(manifest),
    () => { writeFileSync(manifest, saved); rmSync(digest); },
    () => rmSync(manifest),
  ]) {
    damage();
    assert.equal(p.cli(["--check-recovery"]).status, 1);
    assert.equal(p.cli(["--check-recovery", run.runId]).status, 1);
    p.reject(next.runId, /清冊/);
    assert.deepEqual(readFileSync(p.source), live);
    assert.equal(existsSync(p.lock), false);
  }
});

test("manifest staging failure leaves the source and previous history intact", t => {
  const p = project(t);
  const first = p.prepare();
  p.change(first);
  p.apply(first);
  const live = readFileSync(p.source);
  const history = readFileSync(p.path("Logs/recovery-manifest.json"));
  const next = p.prepare(live);
  p.change(next, "next");
  p.reject(next.runId, /simulated digest staging failure/, "manifest-stage");
  assert.deepEqual(readFileSync(p.source), live);
  assert.deepEqual(readFileSync(p.path("Logs/recovery-manifest.json")), history);
  assert.equal(existsSync(p.lock), false);
  assert.equal(p.cli(["--check-recovery", first.runId]).status, 0);
});

test("an interrupted manifest commit keeps the lock, pending digest and both data versions", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  p.reject(run.runId, /simulated digest commit failure/, "manifest-commit");
  assert.ok(existsSync(join(p.lock, "manifest.sha256")));
  assert.deepEqual(readFileSync(run.archivePath), p.original);
  assert.deepEqual(readFileSync(p.path("Logs/recovery/" + run.runId + ".json")), p.original);
  assert.deepEqual(readFileSync(p.source), readFileSync(run.candidatePath));
  p.reject(run.runId, /寫入鎖/);
  assert.match(p.cli(["--check-recovery"]).stderr, /寫入鎖/);
});

test("missing recovery and archive files prevent verification of the applied run", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  const result = p.apply(run);
  const check = () => p.cli(["--check-recovery", run.runId]);
  rmSync(run.archivePath);
  assert.equal(check().status, 1);
  rmSync(result.recoveryPath);
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /缺少本輪復原檔/);
});

test("an interrupted write leaves a recoverable original and blocks another run", t => {
  const p = project(t);
  const run = p.prepare();
  p.change(run);
  assert.equal(p.cli(["--apply", run.runId], "interrupt").status, 77);
  p.reject(run.runId, /寫入鎖/);
  assert.match(p.cli().stderr, /寫入鎖/);
  assert.deepEqual(readFileSync(join(p.lock, "previous.json")), p.original);
  assert.deepEqual(readFileSync(run.archivePath), p.original);
});

for (const mode of ["unsupported", "io"]) {
  test("preserves the original when linking fails: " + mode, t => {
    const p = project(t);
    const run = p.prepare();
    p.change(run);
    p.reject(run.runId, /simulated link failure/, mode);
    assert.deepEqual(readFileSync(p.source), p.original);
    assert.equal(statSync(p.source).nlink, 1);
    assert.equal(existsSync(p.path("Logs/recovery/" + run.runId + ".json")), false);
    assert.equal(existsSync(p.lock), false);
  });
}

for (const offset of [-1, 0, 1]) {
  test("30-day boundary, offset in ms " + offset, t => {
    const all = [...ending, ...current];
    const now = cutoff + offset;
    const p = project(t, all, now);
    const run = p.prepare();
    const expected = offset > 0 ? current : all;
    assert.deepEqual(run.expiredIds, offset > 0 ? ending.map(e => e.id) : []);
    assert.deepEqual(read(run.candidatePath).events, expected);
    assert.deepEqual(selectEvents(all, { now, status: "ended" }).map(e => e.id).sort(),
      offset > 0 ? [] : ending.map(e => e.id).sort());
    assert.equal(p.apply(run).applied, offset > 0);
    assert.deepEqual(readFileSync(run.archivePath), p.original);
    if (offset > 0) assert.deepEqual(read(p.source), { events: current, updatedAt: run.updatedAt });
    else assert.deepEqual(readFileSync(p.source), p.original);
  });
}

test("invalid candidates and tampered backups cannot modify the original or strand the lock", t => {
  const p = project(t, [...ending, ...current]);
  const run = p.prepare();
  for (const events of [[], [...current, ending[0]], [...current, current[0]]]) {
    write(run.candidatePath, { updatedAt: run.updatedAt, events });
    p.reject(run.runId, /移除清單|重複/);
    assert.deepEqual(readFileSync(p.source), p.original);
    assert.equal(existsSync(p.lock), false);
  }
  writeFileSync(run.archivePath, "{}");
  p.reject(run.runId, /不符/);
  rmSync(run.archivePath);
  p.reject(run.runId, /ENOENT/);
  assert.deepEqual(readFileSync(p.source), p.original);
  assert.equal(existsSync(p.lock), false);
});

test("an unavailable archive directory prevents creation of any candidate", t => {
  const p = project(t, ending);
  mkdirSync(p.path("Logs"));
  writeFileSync(p.path("Logs/archives"), "blocked");
  const result = p.cli();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EEXIST|ENOTDIR/);
  assert.equal(existsSync(p.path("Logs/candidates")), false);
  assert.deepEqual(readFileSync(p.source), p.original);
});

test("a reordered candidate alone leaves the original bytes and updatedAt unchanged", t => {
  const p = project(t);
  const run = p.prepare();
  write(run.candidatePath, { updatedAt: run.updatedAt, events: [...current].reverse() });
  assert.equal(p.apply(run).applied, false);
  assert.deepEqual(readFileSync(p.source), p.original);
});
