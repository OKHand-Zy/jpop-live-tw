import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isTrackingExpired } from "../dist/events.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourcePath = join(root, "dist/events.json");
const validator = join(root, "scripts/validate-events.mjs");
const logs = join(root, "Logs");
const recovery = join(logs, "recovery");
const manifestPath = join(logs, "recovery-manifest.json");
const digestPath = join(logs, "recovery-manifest.sha256");
const lock = join(logs, "events.lock");
const owner = join(lock, "owner.json");
const previous = join(lock, "previous.json");
const staged = join(lock, "staged.json");
const nextManifest = join(lock, "manifest.json");
const nextDigest = join(lock, "manifest.sha256");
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

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readManifest() {
  const file = lstatSync(manifestPath, { throwIfNoEntry: false });
  const digest = lstatSync(digestPath, { throwIfNoEntry: false });
  if (!file && !digest) return { entries: [], hash: null };
  if (!file?.isFile() || !digest?.isFile()) throw new Error(`復原清冊或校驗檔缺失或異常：${manifestPath}`);
  const bytes = readFileSync(manifestPath);
  const hash = sha256(bytes);
  if (readFileSync(digestPath, "utf8") !== hash + "\n") throw new Error(`復原清冊校驗失敗：${manifestPath}`);
  const data = JSON.parse(bytes);
  if (data?.version !== 1 || !Array.isArray(data.entries) || data.entries.length === 0) {
    throw new Error(`復原清冊格式錯誤：${manifestPath}`);
  }
  const seen = new Set();
  for (const entry of data.entries) {
    if (typeof entry?.runId !== "string" || !idPattern.test(entry.runId) || seen.has(entry.runId)
      || typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)
      || typeof entry.inode !== "string" || !/^\d+$/.test(entry.inode)) {
      throw new Error(`復原清冊紀錄無效或重複：${manifestPath}`);
    }
    seen.add(entry.runId);
  }
  return { entries: data.entries, hash };
}

// Only installed changes have a displaced file. Neither the archives nor the
// surviving recovery files alone can tell us which pairs must still exist.
function checkRecovery(requiredId) {
  const manifest = readManifest();
  const directory = lstatSync(recovery, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) throw new Error(`復原目錄異常：${recovery}`);
  const files = new Set(directory ? readdirSync(recovery).filter(name => name.endsWith(".json")) : []);
  if (requiredId && !files.has(`${requiredId}.json`)) {
    throw new Error(`缺少本輪復原檔，停止發布。請檢查 ${recovery}/${requiredId}.json`);
  }
  for (const entry of manifest.entries) {
    const file = `${entry.runId}.json`;
    const path = join(recovery, file);
    const archive = join(logs, "archives", file);
    if (!files.delete(file)) throw new Error(`清冊中的復原檔遺失：${path}`);
    const retained = lstatSync(path, { bigint: true });
    const backup = lstatSync(archive, { bigint: true, throwIfNoEntry: false });
    if (!backup?.isFile() || !retained.isFile() || retained.ino.toString() !== entry.inode
      || (backup.dev === retained.dev && backup.ino === retained.ino)) {
      throw new Error(`復原檔或備份遺失、遭替換或不再獨立：${path} 和 ${archive}`);
    }
    const bytes = readFileSync(archive);
    if (sha256(bytes) !== entry.sha256) throw new Error(`備份與復原清冊不符：${archive}`);
    assertSameFile(path, bytes);
  }
  if (files.size) throw new Error(`復原檔未列入清冊，請核對歷次套用紀錄：${join(recovery, files.values().next().value)}`);
  return manifest;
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
    if (!existsSync(previous) && !existsSync(nextManifest) && !existsSync(nextDigest)) {
      rmSync(staged, { force: true });
      rmSync(owner, { force: true });
      rmdirSync(lock);
    }
  }
}

function installCandidate(original, bytes, recoveryPath, inode) {
  mkdirSync(recovery, { recursive: true });
  if (existsSync(recoveryPath)) throw new Error(`本輪已留存復原檔，禁止覆寫 ${recoveryPath}`);

  // Check hard-link support before moving the live file out of the way.
  const probe = join(lock, "probe");
  linkSync(staged, probe);
  rmSync(probe);

  // Capture the file actually at the path, including edits after the last read.
  // Both install and recovery create an absent name only. Never rename over a writer.
  renameSync(sourcePath, previous);
  let retained = false;
  try {
    if (lstatSync(previous, { bigint: true }).ino.toString() !== inode) throw new Error("套用期間正式檔已遭替換。");
    assertSameFile(previous, original);
    // Keep the actual inode, not a copy. Never unlink its last name, even if
    // another writer recreates the live path before the exclusive install.
    linkSync(previous, recoveryPath);
    retained = true;
    linkSync(staged, sourcePath);
  } catch (error) {
    try {
      linkSync(previous, sourcePath);
      // Installation failed and we restored the live name. Cancel only this
      // attempt's provisional link so future live edits do not alter recovery.
      if (retained) rmSync(recoveryPath);
    } catch (recoveryError) {
      if (recoveryError.code !== "EEXIST" || !retained || !readFileSync(previous).equals(original)) {
        throw new Error(`無法安全復原，保留寫入鎖與 ${previous}。原始錯誤：${error.message}。復原錯誤：${recoveryError.message}`);
      }
      // Another writer owns the live path. The displaced file is in recovery.
    }
    rmSync(previous);
    throw error;
  }
  assertSameFile(previous, original);
  rmSync(previous);
  assertSameFile(sourcePath, bytes);
  assertSameFile(recoveryPath, original);
}

function installAndRecord(summary, original, bytes, manifest) {
  const { runId, archivePath } = summary;
  summary.recoveryPath = join(recovery, `${runId}.json`);
  const inode = lstatSync(sourcePath, { bigint: true }).ino.toString();
  const entries = [...manifest.entries, { runId, sha256: summary.sha256, inode }];
  const next = JSON.stringify({ version: 1, entries }, null, 2) + "\n";
  try {
    // Prepare both files before touching the live data. Failed or no-op runs
    // must never add an entry to the committed history.
    writeFileSync(nextManifest, next, createOnly);
    writeFileSync(nextDigest, sha256(next) + "\n", createOnly);
    if (checkRecovery().hash !== manifest.hash) throw new Error("套用前復原清冊已變動。");
    assertSameFile(archivePath, original);
    assertSameFile(sourcePath, original);
    installCandidate(original, bytes, summary.recoveryPath, inode);
  } catch (error) {
    rmSync(nextManifest, { force: true });
    rmSync(nextDigest, { force: true });
    throw error;
  }
  // A failure between these renames leaves the lock and pending file intact.
  if (readManifest().hash !== manifest.hash) throw new Error("套用期間復原清冊已變動，保留寫入鎖。");
  renameSync(nextManifest, manifestPath);
  renameSync(nextDigest, digestPath);
  checkRecovery(runId);
  assertSameFile(sourcePath, bytes);
}

function applyCandidate(summary, original, events, manifest) {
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
  if (changed) installAndRecord(summary, original, bytes, manifest);
  return changed;
}

function processRun(runId, nowMs, manifest = null) {
  const updatedAt = `${taipeiTime(nowMs).slice(0, 19)}+08:00`;
  const archivePath = join(logs, "archives", `${runId}.json`);
  const candidatePath = join(logs, "candidates", `${runId}.json`);
  if (!lstatSync(sourcePath).isFile()) throw new Error("正式資料必須是一般檔案。");
  const original = readFileSync(sourcePath);

  if (!manifest) {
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
    sha256: sha256(original),
    originalCount: data.events.length,
    expiredIds,
  };

  if (manifest) {
    summary.applied = applyCandidate(summary, original, data.events, manifest);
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
    return processRun(runId, nowMs);
  }
  if (args[0] === "--check-recovery" && args.length <= 2) {
    if (args.length === 2) runTime(args[1]);
    if (existsSync(lock)) throw new Error(`寫入鎖已存在，停止發布。請檢查 ${lock}`);
    const manifest = checkRecovery(args[1]);
    if (existsSync(lock) || readManifest().hash !== manifest.hash) {
      throw new Error("檢查期間有其他寫入程序或復原清冊異動，停止發布。");
    }
    return { checked: manifest.entries.length, verified: true };
  }
  if (args.length !== 2 || args[0] !== "--apply") {
    throw new Error("用法：node scripts/archive-events.mjs [--apply RUN_ID | --check-recovery [RUN_ID]]");
  }
  const runId = args[1];
  const nowMs = runTime(runId);
  return withWriteLock(runId, () => processRun(runId, nowMs, checkRecovery()));
}

try {
  console.log(JSON.stringify(run(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
