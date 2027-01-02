"use strict";
const assert = require("node:assert/strict");
const time = require("./moscow-time");

// Germany winter: 18:00 local -> 20:00 Moscow.
assert.equal(time.localDateTimeToUtc("2027-01-03", "18:00", "Europe/Berlin").toISOString(), "2027-01-03T17:00:00.000Z");
assert.equal(time.toMoscow(time.localDateTimeToUtc("2027-01-03", "18:00", "Europe/Berlin")), "03.01.2027 20:00 МСК");

// Germany summer: 18:00 local -> 19:00 Moscow.
assert.equal(time.localDateTimeToUtc("2027-07-03", "18:00", "Europe/Berlin").toISOString(), "2027-07-03T16:00:00.000Z");
assert.equal(time.toMoscow(time.localDateTimeToUtc("2027-07-03", "18:00", "Europe/Berlin")), "03.07.2027 19:00 МСК");

// Other zones are independently converted.
assert.equal(time.toMoscow(time.localDateTimeToUtc("2027-01-03", "18:00", "Asia/Almaty")), "03.01.2027 16:00 МСК");
assert.equal(time.toMoscow(time.localDateTimeToUtc("2027-01-03", "18:00", "Europe/Istanbul")), "03.01.2027 18:00 МСК");
assert.equal(time.toMoscow(time.localDateTimeToUtc("2027-01-03", "18:00", "Hannover, Germany")), "03.01.2027 20:00 МСК");
assert.equal(time.resolveTimeZone("Astana"), "Asia/Almaty");

// Invalid dates/zones and DST gap/overlap are rejected instead of silently shifting.
assert.throws(() => time.localDateTimeToUtc("2027-02-30", "18:00", "Europe/Berlin"), /несуществующая календарная дата/u);
assert.throws(() => time.localDateTimeToUtc("2027-03-28", "02:30", "Europe/Berlin"), /не существует/u);
assert.throws(() => time.localDateTimeToUtc("2027-10-31", "02:30", "Europe/Berlin"), /встречается дважды/u);
assert.throws(() => time.localDateTimeToUtc("2027-01-03", "18:00", "Unknown/Zone"), /Неизвестный часовой пояс/u);
console.log("Candidate-local timezone tests passed.");