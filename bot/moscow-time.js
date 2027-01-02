"use strict";

const MOSCOW_TIME_ZONE = "Europe/Moscow";
const MOSCOW_UTC_OFFSET_MINUTES = 180;

function partsAt(utcInput, timeZone) {
  const date = utcInput instanceof Date ? utcInput : new Date(utcInput);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Некорректная UTC-дата.");
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
  return { year: values.year, month: values.month, day: values.day, hour: values.hour, minute: values.minute, second: values.second };
}

const COMMON_TIME_ZONES = Object.freeze({
  "berlin": "Europe/Berlin", "hannover": "Europe/Berlin", "hanover": "Europe/Berlin", "munich": "Europe/Berlin", "мюнхен": "Europe/Berlin", "германия": "Europe/Berlin", "germany": "Europe/Berlin",
  "paris": "Europe/Paris", "france": "Europe/Paris", "франция": "Europe/Paris",
  "london": "Europe/London", "united kingdom": "Europe/London", "великобритания": "Europe/London",
  "istanbul": "Europe/Istanbul", "turkey": "Europe/Istanbul", "турция": "Europe/Istanbul",
  "moscow": "Europe/Moscow", "москва": "Europe/Moscow",
  "almaty": "Asia/Almaty", "astana": "Asia/Almaty", "астана": "Asia/Almaty", "астана": "Asia/Almaty", "kazakhstan": "Asia/Almaty", "казахстан": "Asia/Almaty",
  "tashkent": "Asia/Tashkent", "uzbekistan": "Asia/Tashkent", "узбекистан": "Asia/Tashkent",
  "dubai": "Asia/Dubai", "uae": "Asia/Dubai", "оаэ": "Asia/Dubai",
  "new york": "America/New_York", "los angeles": "America/Los_Angeles", "chicago": "America/Chicago", "toronto": "America/Toronto",
  "tokyo": "Asia/Tokyo", "beijing": "Asia/Shanghai", "singapore": "Asia/Singapore", "seoul": "Asia/Seoul"
});

function resolveTimeZone(timeZone) {
  const raw = String(timeZone || "").trim();
  const direct = COMMON_TIME_ZONES[raw.toLocaleLowerCase("ru-RU")];
  if (direct) return direct;
  const city = raw.split(",")[0].trim().toLocaleLowerCase("ru-RU");
  return COMMON_TIME_ZONES[city] || raw;
}

function validateTimeZone(timeZone) {
  const value = resolveTimeZone(timeZone);
  if (!value) throw new TypeError("Укажите часовой пояс, например Europe/Berlin.");
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0); }
  catch { throw new RangeError("Неизвестный часовой пояс. Укажите IANA-зону, например Europe/Berlin или Asia/Almaty."); }
  return value;
}

function parseDate(dateInput) {
  const value = String(dateInput ?? "").trim();
  let match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
  let year, month, day;
  if (match) [, year, month, day] = match.map(Number);
  else {
    match = value.match(/^(\d{2})[.](\d{2})[.](\d{4})$/u);
    if (!match) throw new TypeError("Дата должна быть в формате ГГГГ-ММ-ДД или ДД.ММ.ГГГГ.");
    [, day, month, year] = match.map(Number);
  }
  const stamp = Date.UTC(year, month - 1, day);
  const check = new Date(stamp);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new RangeError("Указана несуществующая календарная дата.");
  }
  return { year, month, day };
}

function parseTime(timeInput) {
  const match = String(timeInput ?? "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/u);
  if (!match) throw new TypeError("Время должно быть в формате ЧЧ:ММ (от 00:00 до 23:59).");
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function offsetMinutesAt(utcInput, timeZone) {
  const date = utcInput instanceof Date ? utcInput : new Date(utcInput);
  const p = partsAt(date, validateTimeZone(timeZone));
  const representedAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((representedAsUtc - date.getTime()) / 60000);
}

// Converts a candidate's wall-clock time using the IANA timezone database.
// DST gaps are rejected; ambiguous fall-back times require an explicit choice.
function localDateTimeToUtc(dateInput, timeInput, timeZone) {
  const zone = validateTimeZone(timeZone);
  const date = parseDate(dateInput);
  const time = parseTime(timeInput);
  const wallClockUtc = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);
  const offsets = new Set();
  for (const deltaHours of [-36, -24, -12, 0, 12, 24, 36]) {
    offsets.add(offsetMinutesAt(wallClockUtc + deltaHours * 3600000, zone));
  }
  const candidates = [...offsets]
    .map(offset => new Date(wallClockUtc - offset * 60000))
    .filter(candidate => {
      const p = partsAt(candidate, zone);
      return p.year === date.year && p.month === date.month && p.day === date.day
        && p.hour === time.hour && p.minute === time.minute && p.second === 0;
    })
    .sort((a, b) => a - b);
  if (!candidates.length) throw new RangeError("Это местное время не существует из-за перехода на летнее время. Укажите другое время.");
  if (candidates.length > 1) throw new RangeError("Это местное время встречается дважды из-за перехода на зимнее время. Уточните время или выберите другой час.");
  return candidates[0];
}

function formatAtTimeZone(utcInput, timeZone, suffix = "") {
  const p = partsAt(utcInput, validateTimeZone(timeZone));
  const pad = value => String(value).padStart(2, "0");
  return pad(p.day) + "." + pad(p.month) + "." + p.year + " " + pad(p.hour) + ":" + pad(p.minute) + (suffix ? " " + suffix : "");
}

function toMoscow(utcInput) {
  return formatAtTimeZone(utcInput, MOSCOW_TIME_ZONE, "МСК");
}

// Backward-compatible explicit offsets relative to Moscow (e.g. +4 МСК).
function parseMskOffset(input) {
  const raw = String(input ?? "").trim().toLocaleUpperCase("ru-RU").replace(/\s+/gu, " ");
  if (/^(?:МСК|MSK)$/u.test(raw) || raw === "") return 0;
  const match = raw.match(/^([+-](?:\d{1,2})(?:[.,]\d{1,2})?)(?:\s*(?:МСК|MSK))?$/u);
  if (!match) throw new TypeError("Укажите часовой пояс в формате «МСК», «+4 МСК» или «-2 МСК».");
  const deltaHours = Number(match[1].replace(",", "."));
  if (!Number.isFinite(deltaHours) || Math.round(deltaHours * 60) !== deltaHours * 60) throw new RangeError("Смещение должно быть указано с точностью до минуты.");
  const utcOffsetMinutes = MOSCOW_UTC_OFFSET_MINUTES + Math.round(deltaHours * 60);
  if (utcOffsetMinutes < -12 * 60 || utcOffsetMinutes > 14 * 60) throw new RangeError("Такое смещение относительно МСК выходит за пределы поддерживаемых часовых поясов.");
  return Math.round(deltaHours * 60);
}

function localDateTimeAtMskOffsetToUtc(dateInput, timeInput, offsetInput = "МСК") {
  const date = parseDate(dateInput), time = parseTime(timeInput);
  const offset = MOSCOW_UTC_OFFSET_MINUTES + parseMskOffset(offsetInput);
  return new Date(Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute) - offset * 60000);
}

module.exports = {
  MOSCOW_TIME_ZONE, MOSCOW_UTC_OFFSET_MINUTES, COMMON_TIME_ZONES, resolveTimeZone, validateTimeZone,
  partsAt, offsetMinutesAt, localDateTimeToUtc, formatAtTimeZone, toMoscow,
  parseMskOffset, localDateTimeAtMskOffsetToUtc
};