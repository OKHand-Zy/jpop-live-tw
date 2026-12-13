import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isTrackingExpired } from "../dist/events.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourcePath = join(root, "dist/events.json");
const validator = join(root, "scripts/validate-events.mjs");
const logs = join(root, "Logs");
const lock = join(logs, "events.lock");
const owner = join(lock, "owner.json");
const previous = join(lock, "previous.json");
const staged = join(lock, "staged.json");
const createOnly = { flag: "wx", flush: true };
const idPattern = /^(\d{4}-\d\d-\d\dT)(\d\d)(\d\d)(\d\d\.\d{3})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function taipeiTime(ms) {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, -1);
}

function runTime(runId) {
  const match = idPattern.exec(runId);
  if (!match) throw new Error("請使用備份程式輸出的完整 runId，不能只提供 nowMs。");
  const [, date, hour, minute, second] = match;
  const local = `${date}${hour}:${minute}:${second}`;
  const ms = Date.parse(`${local}+08:00`);
  if (!Number.isFinite(ms) || taipeiTime(ms) !== local || ms > Date.now()) {
    throw new Error("查核時間無效或晚於目前時間。");
  }
  return ms;
}

function validate(path) {
  execFileSync(process.execPath, [validator, path], { stdio: ["ignore", "ignore", "inherit"] });
}

function assertSameFile(path, expected) {
  if (!readFileSync(path).equals(expected)) {
    throw new Error(`檔案內容與預期不符，停止發布。請檢查 ${path}`);
  }
}

function withWriteLock(runId, action) {
  // mkdir is exclusive. A second writer must never remove the first writer's lock.
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`寫入鎖已存在，停止套用。請檢查 ${lock}`);
    throw error;
  }
  try {
    writeFileSync(owner, JSON.stringify({ runId, pid: process.pid }), createOnly);
    return action();
  } finally {
    // A failed recovery or interrupted installation needs manual inspection.
    if (!existsSync(previous)) {
      rmSync(staged, { force: true });
      rmSync(owner, { force: true });
      rmdirSync(lock);
    }
  }
}

function installCandidate(original, bytes) {
  // Check hard-link support before moving the live file out of the way.
  const probe = join(lock, "probe");
  linkSync(staged, probe);
  rmSync(probe);

  // Capture the file actually at the path, including edits after the last read.
  // Both install and recovery create an absent name only. Never rename over a writer.
  renameSync(sourcePath, previous);
  try {
    assertSameFile(previous, original);
    linkSync(staged, sourcePath);
  } catch (error) {
    try {
      linkSync(previous, sourcePath);
    } catch (recoveryError) {
      if (recoveryError.code !== "EEXIST" || !readFileSync(previous).equals(original)) {
        throw new Error(`無法安全復原，保留寫入鎖與 ${previous}。原始錯誤：${error.message}。復原錯誤：${recoveryError.message}`);
      }
      // Another writer created the live path. The unchanged previous file is archived.
    }
    rmSync(previous);
    throw error;
  }
  // A process holding the old file open can still write to it after the move.
  assertSameFile(previous, original);
  rmSync(previous);
  assertSameFile(sourcePath, bytes);
}

function applyCandidate(summary, original, events) {
  const { candidatePath, archivePath, nowMs, updatedAt } = summary;
  const expiredIds = new Set(summary.expiredIds);
  const bytes = readFileSync(candidatePath);
  writeFileSync(staged, bytes, createOnly);
  validate(staged);
  const candidate = JSON.parse(bytes);
  const next = new Map(candidate.events.map(event => [event.id, event]));
  for (const event of events) {
    const shouldKeep = !expiredIds.has(event.id);
    if (next.has(event.id) !== shouldKeep) {
      throw new Error(`移除清單與到期場次不符：${event.id}`);
    }
  }
  if (candidate.events.some(event => isTrackingExpired(event, nowMs))) {
    throw new Error("候選檔仍含過期場次。");
  }
  const current = new Map(events.map(event => [event.id, event]));
  const changed = !isDeepStrictEqual(current, next);
  if (changed && candidate.updatedAt !== updatedAt) throw new Error("候選檔的 updatedAt 與本輪查核時間不符。");

  assertSameFile(staged, bytes);
  assertSameFile(candidatePath, bytes);
  assertSameFile(archivePath, original);
  assertSameFile(sourcePath, original);
  if (changed) installCandidate(original, bytes);
  return changed;
}

function processRun(runId, nowMs, apply) {
  const updatedAt = `${taipeiTime(nowMs).slice(0, 19)}+08:00`;
  const archivePath = join(logs, "archives", `${runId}.json`);
  const candidatePath = join(logs, "candidates", `${runId}.json`);
  if (!lstatSync(sourcePath).isFile()) throw new Error("正式資料必須是一般檔案。");
  const original = readFileSync(sourcePath);

  if (!apply) {
    validate(sourcePath);
    mkdirSync(join(logs, "archives"), { recursive: true });
    writeFileSync(archivePath, original, createOnly);
  }
  assertSameFile(archivePath, original);
  validate(archivePath);
  const data = JSON.parse(original);
  const expiredIds = [];
  const events = [];
  for (const event of data.events) {
    if (isTrackingExpired(event, nowMs)) expiredIds.push(event.id);
    else events.push(event);
  }
  const summary = {
    runId, nowMs, updatedAt, archivePath, candidatePath,
    sha256: createHash("sha256").update(original).digest("hex"),
    originalCount: data.events.length,
    expiredIds,
  };

  if (apply) {
    summary.applied = applyCandidate(summary, original, data.events);
  } else {
    mkdirSync(join(logs, "candidates"), { recursive: true });
    const candidate = expiredIds.length ? JSON.stringify({ ...data, updatedAt, events }, null, 2) + "\n" : original;
    writeFileSync(candidatePath, candidate, createOnly);
    validate(candidatePath);
    assertSameFile(sourcePath, original);
  }
  return summary;
}

function run(args) {
  if (args.length === 0) {
    if (existsSync(lock)) throw new Error(`寫入鎖已存在，停止備份。請檢查 ${lock}`);
    const nowMs = Date.now();
    const runId = `${taipeiTime(nowMs).replaceAll(":", "")}-${randomUUID()}`;
    return processRun(runId, nowMs, false);
  }
  if (args.length !== 2 || args[0] !== "--apply") {
    throw new Error("用法：node scripts/archive-events.mjs [--apply RUN_ID]");
  }
  const runId = args[1];
  const nowMs = runTime(runId);
  return withWriteLock(runId, () => processRun(runId, nowMs, true));
}

try {
  console.log(JSON.stringify(run(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
