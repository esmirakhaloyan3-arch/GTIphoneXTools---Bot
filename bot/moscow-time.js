"use strict";

const MOSCOW_UTC_OFFSET_MINUTES = 180;

// Offsets are relative to Moscow (UTC+3), not relative to UTC.
function parseMskOffset(input) {
  const raw = String(input ?? "").trim().toLocaleUpperCase("ru-RU").replace(/\\s+/gu, " ");
  if (/^(?:МСК|MSK)$/u.test(raw) || raw === "") return 0;
  const match = raw.match(/^([+-](?:\\d{1,2})(?:[.,]\\d{1,2})?)(?:\\s*(?:МСК|MSK))?$/u);
  if (!match) throw new TypeError("Укажите часовой пояс в формате «МСК», «+4 МСК» или «-2 МСК».");
  const deltaHours = Number(match[1].replace(",", "."));
  if (!Number.isFinite(deltaHours) || Math.round(deltaHours * 60) !== deltaHours * 60) {
    throw new RangeError("Смещение должно быть указано с точностью до минуты.");
  }
  const utcOffsetMinutes = MOSCOW_UTC_OFFSET_MINUTES + Math.round(deltaHours * 60);
  if (utcOffsetMinutes < -12 * 60 || utcOffsetMinutes > 14 * 60) {
    throw new RangeError("Такое смещение относительно МСК выходит за пределы поддерживаемых часовых поясов.");
  }
  return Math.round(deltaHours * 60);
}

function formatMskOffset(deltaMinutes) {
  const delta = Number(deltaMinutes);
  if (!Number.isInteger(delta)) throw new TypeError("Смещение должно быть целым количеством минут.");
  if (delta === 0) return "МСК";
  const sign = delta > 0 ? "+" : "-";
  const absolute = Math.abs(delta);
  const hours = Math.floor(absolute / 60);
  const minutes = absolute % 60;
  const amount = minutes ? hours + "." + String(minutes).padStart(2, "0") : String(hours);
  return sign + amount + " МСК";
}

function parseDate(dateInput) {
  const value = String(dateInput ?? "").trim();
  let year, month, day;
  let match = value.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/u);
  if (match) [, year, month, day] = match.map(Number);
  else {
    match = value.match(/^(\\d{2})[.](\\d{2})[.](\\d{4})$/u);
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
  const match = String(timeInput ?? "").trim().match(/^([01]\\d|2[0-3]):([0-5]\\d)$/u);
  if (!match) throw new TypeError("Время должно быть в формате ЧЧ:ММ (от 00:00 до 23:59).");
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function localDateTimeToUtc(dateInput, timeInput, offsetInput = "МСК") {
  const { year, month, day } = parseDate(dateInput);
  const { hour, minute } = parseTime(timeInput);
  const deltaMinutes = parseMskOffset(offsetInput);
  const utcOffsetMinutes = MOSCOW_UTC_OFFSET_MINUTES + deltaMinutes;
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - utcOffsetMinutes * 60_000);
}

function formatAtOffset(utcInput, deltaMinutes = 0) {
  const utc = utcInput instanceof Date ? utcInput : new Date(utcInput);
  if (!Number.isFinite(utc.getTime())) throw new TypeError("Некорректная UTC-дата.");
  if (!Number.isInteger(deltaMinutes)) throw new TypeError("Смещение должно быть целым количеством минут.");
  const shifted = new Date(utc.getTime() + (MOSCOW_UTC_OFFSET_MINUTES + deltaMinutes) * 60_000);
  const pad = value => String(value).padStart(2, "0");
  return pad(shifted.getUTCDate()) + "." + pad(shifted.getUTCMonth() + 1) + "." + shifted.getUTCFullYear()
    + " " + pad(shifted.getUTCHours()) + ":" + pad(shifted.getUTCMinutes()) + " " + formatMskOffset(deltaMinutes);
}

function toMoscow(utcInput) {
  return formatAtOffset(utcInput, 0);
}

module.exports = {
  MOSCOW_UTC_OFFSET_MINUTES,
  parseMskOffset,
  formatMskOffset,
  localDateTimeToUtc,
  formatAtOffset,
  toMoscow
};
