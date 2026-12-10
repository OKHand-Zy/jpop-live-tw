import { readFileSync } from "node:fs";

const taipeiOffset = 8 * 60 * 60 * 1_000;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const sourceDomains = {
  kktix: ["kktix.com", "kktix.cc"],
  ticketplus: ["ticketplus.com.tw"],
  kham: ["kham.com.tw"],
  era: ["ticket.com.tw"],
  ibon: ["ticket.ibon.com.tw"],
  tixcraft: ["tixcraft.com"],
};

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isTaipeiTimestamp(value) {
  if (typeof value !== "string" || !timestampPattern.test(value)) return false;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return false;
  // Date.parse can normalize an out-of-range calendar day. Round-trip the local time.
  return new Date(time + taipeiOffset).toISOString().slice(0, 19) === value.slice(0, 19);
}

function isTaipeiDate(value) {
  return typeof value === "string" && datePattern.test(value)
    && isTaipeiTimestamp(`${value}T00:00:00+08:00`);
}

function isTicketUrl(value, domains) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.port
    && domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
}

function validateRange(start, end, name, report) {
  if (isTaipeiTimestamp(start) && isTaipeiTimestamp(end) && Date.parse(end) <= Date.parse(start)) {
    report(`${name}的結束時間須晚於開始時間。`);
  }
}

function validateEvent(event, seenIds, report) {
  if (!isRecord(event)) {
    report("每場演出必須是物件。");
    return;
  }

  for (const key of ["id", "artist", "title"]) {
    if (!isText(event[key])) report(`${key} 必須是非空文字。`);
  }
  if (isText(event.id)) {
    if (seenIds.has(event.id)) report(`id ${JSON.stringify(event.id)} 重複。`);
    seenIds.add(event.id);
  }
  for (const key of ["organizer", "venue"]) {
    if (event[key] !== null && !isText(event[key])) report(`${key} 必須是非空文字或 null。`);
  }
  for (const key of ["salesStartAt", "salesEndAt", "startsAt", "endsAt"]) {
    if (event[key] !== null && !isTaipeiTimestamp(event[key])) {
      report(`${key} 必須是有效的 YYYY-MM-DDTHH:mm:ss+08:00 或 null。`);
    }
  }
  if (event.startsOn !== undefined && event.startsOn !== null && !isTaipeiDate(event.startsOn)) {
    report("startsOn 必須是有效的 YYYY-MM-DD 日期。");
  }
  for (const key of ["salesKind", "salesNote", "performanceNote"]) {
    if (Object.hasOwn(event, key) && !isText(event[key])) report(`${key} 必須是非空文字。`);
  }
  for (const key of ["salesClosed", "soldOut"]) {
    if (Object.hasOwn(event, key) && typeof event[key] !== "boolean") report(`${key} 必須是布林值。`);
  }

  if (typeof event.platform !== "string" || !Object.hasOwn(sourceDomains, event.platform)) {
    report(`platform 必須使用 ${Object.keys(sourceDomains).join("、")} 其中一個代碼。`);
  } else if (!isTicketUrl(event.url, sourceDomains[event.platform])) {
    report("url 必須是對應售票平台的 HTTPS 網址。");
  }
  const showStart = event.startsAt ?? (isTaipeiDate(event.startsOn) ? `${event.startsOn}T00:00:00+08:00` : null);
  validateRange(showStart, event.endsAt, "演出", report);
  validateRange(event.salesStartAt, event.salesEndAt, "售票", report);
}

function validateData(data) {
  if (!isRecord(data)) return ["最外層必須是物件。"];
  const errors = [];
  if (!isTaipeiTimestamp(data.updatedAt)) {
    errors.push("updatedAt 必須是有效的 YYYY-MM-DDTHH:mm:ss+08:00。");
  }
  if (!Array.isArray(data.events)) {
    errors.push("events 必須是陣列。");
    return errors;
  }

  const seenIds = new Set();
  for (const [index, event] of data.events.entries()) {
    validateEvent(event, seenIds, (message) => errors.push(`events[${index}] ${message}`));
  }
  return errors;
}

const path = process.argv[2] ?? new URL("../dist/events.json", import.meta.url);
try {
  const data = JSON.parse(readFileSync(path, "utf8"));
  const errors = validateData(data);
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(`活動資料驗證通過。共 ${data.events.length} 場。`);
} catch (error) {
  console.error(`活動資料驗證失敗。\n${error.message}`);
  process.exitCode = 1;
}
