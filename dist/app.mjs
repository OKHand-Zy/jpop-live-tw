import { formatDate, formatTime, getEventState, getMonthKey, selectEvents } from "./events.mjs?v=b61c36e";

const platforms = {
  kktix: "KKTIX",
  ticketplus: "Ticket Plus 遠大",
  kham: "寬宏售票",
  era: "年代售票",
  ibon: "ibon 售票",
  tixcraft: "tixCraft 拓元",
};

const weekday = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", weekday: "short" });
const filters = [...document.querySelectorAll(".status-filters button")];
const search = document.querySelector("#search");
const platform = document.querySelector("#platform");
const list = document.querySelector("#event-list");
const template = document.querySelector("#event-template");
const resultCount = document.querySelector("#result-count");
const reset = document.querySelector("#reset-filters");
const updated = document.querySelector("#updated-at");

let events;
let status = "all";
let rendered;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function scheduleTime(iso) {
  return `${formatDate(iso)} ${formatTime(iso)}`;
}

function renderEvent(event, state) {
  const row = template.content.firstElementChild.cloneNode(true);
  const date = event.startsAt || event.startsOn;
  const startTime = formatTime(event.startsAt);
  const endTime = formatTime(event.endsAt);
  const day = row.querySelector(".event-day");
  if (date) {
    const weekdayDate = event.startsAt || `${event.startsOn}T00:00:00+08:00`;
    const dateLabel = formatDate(date);
    const weekdayLabel = weekday.format(new Date(weekdayDate));
    day.dateTime = date;
    day.append(dateLabel.slice(5), " ", element("span", "event-weekday", weekdayLabel));
    day.setAttribute("aria-label", `${dateLabel} ${weekdayLabel}`);
    if (state.id === "ended") day.after(element("span", "event-year", dateLabel.slice(0, 4)));
  } else {
    day.replaceWith(element("span", "event-day", "待公布"));
  }
  row.querySelector(".event-hour").textContent = endTime && startTime
    ? `${startTime}–${endTime}`
    : startTime || "時間待公布";
  row.querySelector(".event-artist").textContent = event.artist;
  row.querySelector(".event-title").textContent = event.title;
  row.querySelector(".event-organizer").textContent = event.organizer ? `主辦 ${event.organizer}` : "主辦待公布";
  row.querySelector(".event-venue").textContent = event.venue || "場地待公布";
  if (event.performanceNote) {
    row.querySelector(".event-name").append(element("span", "sale-note", event.performanceNote));
  }

  const badge = row.querySelector(".sale-status");
  badge.classList.add(state.id);
  badge.textContent = state.label;
  const countdown = row.querySelector(".sale-countdown");
  countdown.textContent = state.countdown;
  countdown.hidden = !state.countdown;
  const range = row.querySelector(".sale-range");
  const action = event.salesKind === "實名登記抽選" ? "登記" : event.salesKind || "開賣";
  appendSaleTime(range, action, event.salesStartAt);
  appendSaleTime(range, "截止", event.salesEndAt);
  const note = row.querySelector(".sale-note");
  note.textContent = event.salesNote || "";
  note.hidden = !event.salesNote;

  const link = row.querySelector(".ticket-link");
  link.href = event.url;
  link.dataset.eventId = event.id;
  link.setAttribute("aria-label", `${event.title} ${formatDate(date)} ${startTime} 售票資訊（另開分頁）`);
  row.querySelector(".event-platform").textContent = platforms[event.platform];
  return row;
}

function appendSaleTime(range, label, iso) {
  if (!iso) return;
  const line = element("span", "sale-time");
  const time = element("time", "", scheduleTime(iso));
  time.dateTime = iso;
  line.append(`${label} `, time);
  range.append(line);
}

function makeGroup(key) {
  const title = key.match(/^(\d{4})-(\d{2})$/);
  const ended = key === "ended";
  const group = element("section", ended ? "month-group ended-group" : "month-group");
  const heading = title ? `${title[1]} 年 ${Number(title[2])} 月` : key;
  group.append(element("h3", "month-heading", ended ? "已結束演出" : heading));
  const columns = element("div", "event-columns");
  columns.setAttribute("aria-hidden", "true");
  for (const name of ["演出時間", "演出 / 主辦", "場地", "售票狀態 / 時間", "售票平台"]) {
    columns.append(element("span", "", name));
  }
  const rows = element("ul", "event-rows");
  rows.setAttribute("role", "list");
  group.append(columns, rows);
  return { group, rows };
}

function render() {
  if (!events) return;
  const now = Date.now();
  const query = search.value;
  const selected = selectEvents(events, { status, query, platform: platform.value, now });
  const filtered = status !== "all" || Boolean(query.trim()) || platform.value !== "all";
  reset.hidden = !filtered;
  const count = `${selected.length} 場演出`;
  if (resultCount.textContent !== count) resultCount.textContent = count;

  const entries = selected.map((event) => ({ event, state: getEventState(event, now) }));
  const signature = JSON.stringify(entries.map(({ event, state }) => [event.id, state]));
  if (rendered === signature) return;
  rendered = signature;

  const focusedId = document.activeElement?.dataset.eventId;
  const content = document.createDocumentFragment();
  const groups = new Map();
  for (const { event, state } of entries) {
    const key = state.id === "ended" ? "ended" : getMonthKey(event.startsAt || event.startsOn) || "演出日期待公布";
    if (!groups.has(key)) {
      const group = makeGroup(key);
      groups.set(key, group);
      content.append(group.group);
    }
    groups.get(key).rows.append(renderEvent(event, state));
  }
  if (!entries.length) content.append(element("p", "empty", "目前沒有符合條件的演出。"));
  list.replaceChildren(content);
  if (focusedId) {
    const focusedLink = [...list.querySelectorAll(".ticket-link")].find((link) => link.dataset.eventId === focusedId);
    (focusedLink || filters.find((button) => button.dataset.status === status))?.focus({ preventScroll: true });
  }
}

function setStatus(value) {
  status = value;
  for (const button of filters) button.setAttribute("aria-pressed", String(button.dataset.status === value));
  render();
}

async function loadEvents() {
  list.setAttribute("aria-busy", "true");
  resultCount.textContent = "載入活動資料中…";
  try {
    const response = await fetch("events.json", { cache: "no-cache" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data.events)) throw new Error("Invalid events data");
    events = data.events;
    if (formatDate(data.updatedAt)) updated.textContent = `資料查核日 ${formatDate(data.updatedAt)}`;
    render();
  } catch (error) {
    console.error("Unable to load events", error);
    resultCount.textContent = "活動資料載入失敗";
    const message = element("div", "empty", "請重新載入活動資料。");
    const retry = element("button", "text-button", "再試一次");
    retry.type = "button";
    retry.addEventListener("click", loadEvents, { once: true });
    message.append(retry);
    list.replaceChildren(message);
  } finally {
    list.setAttribute("aria-busy", "false");
  }
}

for (const button of filters) button.addEventListener("click", () => setStatus(button.dataset.status));
search.addEventListener("input", render);
platform.addEventListener("change", render);
reset.addEventListener("click", () => {
  search.value = "";
  platform.value = "all";
  setStatus("all");
  filters[0].focus();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) render();
});
setInterval(render, 15_000);
loadEvents();
