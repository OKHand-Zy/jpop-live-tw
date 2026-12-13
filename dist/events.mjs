const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const trackingPeriodAfterEnd = 30 * day;
const timeZone = "Asia/Taipei";
const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;

const dateFormatter = new Intl.DateTimeFormat("zh-TW", {
  timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const timeFormatter = new Intl.DateTimeFormat("zh-TW", {
  timeZone,
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});

const labels = {
  "on-sale": "售票中",
  upcoming: "即將開賣",
  "sales-ended": "售票已截止",
  ended: "演出已結束",
  unconfirmed: "售票時間待確認",
};

const registrationLabels = {
  "on-sale": "登記中",
  upcoming: "即將開始登記",
  "sales-ended": "登記已截止",
  unconfirmed: "登記時間待確認",
};

function timestamp(iso) {
  if (typeof iso !== "string") return null;
  const dateOnly = dateOnlyPattern.test(iso);
  const value = Date.parse(dateOnly ? `${iso}T00:00:00+08:00` : iso);
  if (!Number.isFinite(value) || (dateOnly && taipeiDateKey(value) !== iso)) return null;
  return value;
}

function taipeiDateKey(value) {
  const parts = Object.fromEntries(
    dateFormatter.formatToParts(value).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function performanceStart(event) {
  const start = timestamp(event.startsAt);
  if (start !== null) return start;
  return dateOnlyPattern.test(event.startsOn) ? timestamp(event.startsOn) : null;
}

function performanceEnd(event) {
  const end = timestamp(event.endsAt);
  if (end !== null) return end;

  const start = performanceStart(event);
  if (start === null) return null;

  // A show without a published end time remains active through its Taipei date.
  return Date.parse(`${taipeiDateKey(start)}T00:00:00+08:00`) + day;
}

export function isTrackingExpired(event, nowMs = Date.now()) {
  const end = performanceEnd(event);
  return end !== null && nowMs > end + trackingPeriodAfterEnd;
}

function remainingTime(duration) {
  if (duration >= day) return `${Math.floor(duration / day)} 天`;
  if (duration >= hour) return `${Math.floor(duration / hour)} 小時`;
  if (duration >= minute) return `${Math.floor(duration / minute)} 分鐘`;
  return "";
}

function state(id, label = labels[id], countdown = "") {
  return { id, label, countdown };
}

export function getEventState(event, nowMs = Date.now()) {
  const showEnd = performanceEnd(event);
  if (showEnd !== null && nowMs >= showEnd) return state("ended");
  if (event.soldOut === true) return state("sales-ended", "已完售");

  const registration = event.salesKind === "實名登記抽選";
  const salesLabels = registration ? registrationLabels : labels;
  const salesEnd = timestamp(event.salesEndAt);
  if (event.salesClosed === true || (salesEnd !== null && nowMs >= salesEnd)) {
    return state("sales-ended", salesLabels["sales-ended"]);
  }

  const salesStart = timestamp(event.salesStartAt);
  if (salesStart === null) return state("unconfirmed", salesLabels.unconfirmed);

  if (nowMs < salesStart) {
    const remaining = remainingTime(salesStart - nowMs);
    const action = registration ? "開始登記" : "開賣";
    const countdown = remaining ? `距${action} ${remaining}` : `距${action}不到 1 分鐘`;
    return state("upcoming", salesLabels.upcoming, countdown);
  }

  if (salesEnd === null) return state("on-sale", registration ? "登記中" : "已開賣");

  const remaining = remainingTime(salesEnd - nowMs);
  return state("on-sale", salesLabels["on-sale"], remaining ? `剩 ${remaining}截止` : "即將截止");
}

function normalize(text) {
  return text.normalize("NFKC").toLowerCase();
}

export function selectEvents(events, { status = "all", query = "", platform = "all", now = Date.now() } = {}) {
  const terms = normalize(query).trim().split(/\s+/).filter(Boolean);

  return events
    .filter((event) => {
      if (platform !== "all" && platform !== event.platform) return false;
      if (isTrackingExpired(event, now)) return false;
      const text = normalize([event.artist, event.title, event.organizer, event.venue, event.platform].join(" "));
      return terms.every((term) => text.includes(term));
    })
    .map((event) => ({
      event,
      status: getEventState(event, now).id,
      time: performanceStart(event) ?? timestamp(event.endsAt),
    }))
    .filter((entry) => status === "all" || status === entry.status)
    .sort((left, right) => {
      const leftEnded = left.status === "ended";
      const rightEnded = right.status === "ended";
      if (leftEnded !== rightEnded) return Number(leftEnded) - Number(rightEnded);
      if (left.time === right.time) return 0;
      if (left.time === null) return 1;
      if (right.time === null) return -1;
      return leftEnded ? right.time - left.time : left.time - right.time;
    })
    .map(({ event }) => event);
}

export function formatDate(iso) {
  const value = timestamp(iso);
  return value === null ? "" : dateFormatter.format(value);
}

export function formatTime(iso) {
  if (dateOnlyPattern.test(iso)) return "";
  const value = timestamp(iso);
  return value === null ? "" : timeFormatter.format(value);
}

export function getMonthKey(iso) {
  const value = timestamp(iso);
  return value === null ? "" : taipeiDateKey(value).slice(0, 7);
}
