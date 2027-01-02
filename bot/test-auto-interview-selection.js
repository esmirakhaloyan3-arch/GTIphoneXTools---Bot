"use strict";

const assert = require("node:assert/strict");
const { selectActiveApprovedApplication } = require("./auto-interview");

const rows = [
  { kind: "assistant", applicationId: "older-assistant", approvedAt: "2026-12-01T10:00:00.000Z" },
  { kind: "media", applicationId: "newest-media", approvedAt: "2027-01-02T10:00:00.000Z" },
  { kind: "admin", applicationId: "newer-unsupported", approvedAt: "2027-01-02T11:00:00.000Z" }
];

assert.equal(selectActiveApprovedApplication(rows)?.applicationId, "newest-media");
assert.equal(selectActiveApprovedApplication([{ kind: "admin", applicationId: "admin-only" }]), null);
assert.equal(selectActiveApprovedApplication([]), null);
assert.equal(selectActiveApprovedApplication(null), null);
assert.equal(rows.length, 3, "selection must not mutate the source rows");

const tied = [
  { kind: "assistant", applicationId: "application-a", approvedAt: "2027-01-02T10:00:00.000Z" },
  { kind: "media", applicationId: "application-b", approvedAt: "2027-01-02T10:00:00.000Z" }
];
assert.equal(selectActiveApprovedApplication(tied)?.applicationId, "application-b");

console.log("Auto Interview approved application selection tests passed.");
