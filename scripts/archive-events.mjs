import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isTrackingExpired } from "../dist/events.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourcePath = join(root, "dist/events.json");
const validator = join(root, "scripts/validate-events.mjs");
const createOnly = { flag: "wx", flush: true };

function validate(path) {
  execFileSync(process.execPath, [validator, path], { stdio: ["ignore", "ignore", "inherit"] });
}

function assertSameFile(path, expected) {
  if (!readFileSync(path).equals(expected)) {
    throw new Error(`檔案與備份內容不符，停止清理：${path}`);
  }
}

function applyCandidate(summary, original, events) {
  const { candidatePath, archivePath, nowMs, updatedAt } = summary;
  const expiredIds = new Set(summary.expiredIds);
  const bytes = readFileSync(candidatePath);
  const tempPath = `${sourcePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, bytes, createOnly);
    validate(tempPath);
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
    const previous = new Map(events.map(event => [event.id, event]));
    if (isDeepStrictEqual(previous, next)) return false;
    if (candidate.updatedAt !== updatedAt) throw new Error("候選檔的 updatedAt 與本輪查核時間不符。");

    // The source may have changed while Dot was checking the ticket sites.
    assertSameFile(tempPath, bytes);
    assertSameFile(archivePath, original);
    assertSameFile(sourcePath, original);
    renameSync(tempPath, sourcePath);
    return true;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function run(args) {
  const apply = args[0] === "--apply";
  if (args.length && (!apply || args.length !== 2 || !/^\d{13}$/.test(args[1]))) {
    throw new Error("用法：node scripts/archive-events.mjs [--apply 本輪的 nowMs]");
  }
  const nowMs = apply ? Number(args[1]) : Date.now();
  if (apply && nowMs > Date.now()) throw new Error("查核時間不可晚於目前時間。");
  const taipeiTime = new Date(nowMs + 8 * 60 * 60 * 1000).toISOString();
  const updatedAt = `${taipeiTime.slice(0, 19)}+08:00`;
  const runId = taipeiTime.slice(0, -1).replaceAll(":", "");
  const archivePath = join(root, "Logs/archives", `${runId}.json`);
  const candidatePath = join(root, "Logs/candidates", `${runId}.json`);
  const original = readFileSync(sourcePath);

  if (!apply) {
    validate(sourcePath);
    mkdirSync(join(root, "Logs/archives"), { recursive: true });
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
    mkdirSync(join(root, "Logs/candidates"), { recursive: true });
    const candidate = expiredIds.length ? JSON.stringify({ ...data, updatedAt, events }, null, 2) + "\n" : original;
    writeFileSync(candidatePath, candidate, createOnly);
    validate(candidatePath);
  }
  console.log(JSON.stringify(summary, null, 2));
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
