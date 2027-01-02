"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  waitingVoiceChannelId: null,
  interviewVoiceChannelId: null,
  resultVoiceChannelId: null,
  resultsTextChannelId: null,
  notificationsTextChannelId: null,
  systemLogTextChannelId: null,
  scheduleTextChannelId: null,
  candidateRoleId: null,
  assistantRoleId: null,
  mediaRoleId: null,
  reviewerRoleIds: []
});

function createInitialState() {
  return { version: 1, settings: { ...DEFAULT_SETTINGS }, candidates: {}, manualRequests: {}, scheduledInterviews: {}, announcedApplications: {}, notificationWarnings: {}, cycle: { status: "idle", startedAt: null, finishedAt: null, nextAt: null, currentCandidateId: null, stopReason: null }, results: {} };
}

function readState(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object") return createInitialState();
    return { ...createInitialState(), ...value, settings: { ...DEFAULT_SETTINGS, ...(value.settings || {}) }, candidates: value.candidates || {}, manualRequests: value.manualRequests || {}, scheduledInterviews: value.scheduledInterviews || {}, announcedApplications: value.announcedApplications || {}, notificationWarnings: value.notificationWarnings || {}, cycle: { ...createInitialState().cycle, ...(value.cycle || {}) }, results: value.results || {} };
  } catch { return createInitialState(); }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function validKind(kind) { return kind === "assistant" || kind === "media"; }
function roleForKind(settings, kind) {
  if (!validKind(kind)) throw new TypeError("Unknown application role.");
  return kind === "assistant" ? settings.assistantRoleId : settings.mediaRoleId;
}
function hasRequiredSettings(s) {
  return Boolean(s.waitingVoiceChannelId && s.interviewVoiceChannelId && s.resultVoiceChannelId && s.resultsTextChannelId && s.notificationsTextChannelId && s.systemLogTextChannelId && s.candidateRoleId && s.assistantRoleId && s.mediaRoleId);
}

function enqueueCandidate(state, { userId, guildId, kind, applicationId, now = Date.now() }) {
  if (!userId || !guildId || !applicationId || !validKind(kind)) throw new TypeError("A verified user, guild, application ID and assistant or media kind are required.");
  const old = state.candidates[userId];
  if (old && old.applicationId === applicationId) return { added: false, candidate: old };
  if (old && ["queued", "absent", "interviewing", "awaiting_decision", "needs_review"].includes(old.status)) return { added: false, reason: "another-application-pending", candidate: old };
  if (old?.lastInterviewAt && now - Date.parse(old.lastInterviewAt) < 3 * 86400000) return { added: false, reason: "cooldown", candidate: old };
  const candidate = { userId, guildId, kind, applicationId, status: "queued", queuedAt: new Date(now).toISOString(), answers: {}, questionIndex: 0, attempts: (old?.attempts || 0) + 1, lastInterviewAt: old?.lastInterviewAt || null, resultId: null };
  state.candidates[userId] = candidate;
  return { added: true, candidate };
}

function beginCycle(state, now = Date.now(), options = {}) {
  if (!state.settings.enabled) return { started: false, reason: "disabled" };
  if (!hasRequiredSettings(state.settings)) return { started: false, reason: "configuration-incomplete" };
  if (state.cycle.status === "running") return { started: false, reason: "already-running" };
  if (!options.force && state.cycle.nextAt && now < Date.parse(state.cycle.nextAt)) return { started: false, reason: "not-due" };
  const queued = Object.values(state.candidates).filter(x => (x.status === "queued" || x.status === "absent") && (!options.candidateUserId || x.userId === options.candidateUserId));
  if (!queued.length) return { started: false, reason: options.candidateUserId ? "candidate-not-queued" : "empty" };
  state.cycle = { status: "running", startedAt: new Date(now).toISOString(), finishedAt: null, nextAt: null, currentCandidateId: null, stopReason: null };
  return { started: true, candidateIds: queued.map(x => x.userId) };
}

function claimCandidate(state, userId, now = Date.now()) {
  if (state.cycle.status !== "running" || state.cycle.currentCandidateId) return false;
  const c = state.candidates[userId];
  if (!c || !["queued", "absent"].includes(c.status)) return false;
  c.status = "interviewing";
  c.interviewStartedAt = new Date(now).toISOString();
  state.cycle.currentCandidateId = userId;
  return true;
}

function markAbsent(state, userId, now = Date.now()) {
  const c = state.candidates[userId];
  if (!c || !["queued", "interviewing"].includes(c.status)) return false;
  c.status = "absent";
  c.lastAbsentAt = new Date(now).toISOString();
  if (state.cycle.currentCandidateId === userId) state.cycle.currentCandidateId = null;
  return true;
}

function completeCandidate(state, userId, resultId, now = Date.now()) {
  const c = state.candidates[userId];
  if (!c || c.status !== "interviewing" || state.cycle.currentCandidateId !== userId) return false;
  c.status = "awaiting_decision";
  c.resultId = resultId;
  c.lastInterviewAt = new Date(now).toISOString();
  state.cycle.currentCandidateId = null;
  return true;
}

function failCycle(state, reason, now = Date.now()) {
  const current = state.cycle.currentCandidateId && state.candidates[state.cycle.currentCandidateId];