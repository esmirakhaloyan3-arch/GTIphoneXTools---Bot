"use strict";

const assert = require("node:assert/strict");
const time = require("./moscow-time");

assert.equal(time.parseMskOffset("МСК"), 0);
assert.equal(time.parseMskOffset("msk"), 0);
assert.equal(time.parseMskOffset("+4 МСК"), 240);
assert.equal(time.parseMskOffset("+7 мск"), 420);
assert.equal(time.parseMskOffset("-2 МСК"), -120);
assert.equal(time.parseMskOffset("+5,5 МСК"), 330);
assert.equal(time.formatMskOffset(0), "МСК");
assert.equal(time.formatMskOffset(240), "+4 МСК");
assert.equal(time.formatMskOffset(-120), "-2 МСК");

const plusFour = time.localDateTimeToUtc("2027-01-02", "10:00", "+4 МСК");
assert.equal(plusFour.toISOString(), "2027-01-02T03:00:00.000Z");
assert.equal(time.toMoscow(plusFour), "02.01.2027 06:00 МСК");
assert.equal(time.formatAtOffset(plusFour, 240), "02.01.2027 10:00 +4 МСК");

const minusTwo = time.localDateTimeToUtc("02.01.2027", "10:00", "-2 МСК");
assert.equal(minusTwo.toISOString(), "2027-01-02T09:00:00.000Z");
assert.equal(time.toMoscow(minusTwo), "02.01.2027 12:00 МСК");
assert.equal(time.formatAtOffset(minusTwo, -120), "02.01.2027 10:00 -2 МСК");

assert.throws(() => time.parseMskOffset("4"), /формате/u);
assert.throws(() => time.parseMskOffset("+12 МСК"), /пределы/u);
assert.throws(() => time.localDateTimeToUtc("31.02.2027", "10:00", "МСК"), /несуществующая/u);
assert.throws(() => time.localDateTimeToUtc("2027-01-02", "24:00", "МСК"), /ЧЧ:ММ/u);
console.log("Moscow timezone tests passed.");
