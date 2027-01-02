"use strict";
const assert = require("node:assert/strict");
const { wavFromPcm, transcribePcm, networkingStateLabel, redactVoiceDebug, runVoiceAttempt } = require("./interview-voice");

const input = Buffer.alloc(8);
const wav = wavFromPcm(input, 48000, 2);
assert.equal(wav.subarray(0, 4).toString(), "RIFF");
assert.equal(wav.subarray(8, 12).toString(), "WAVE");
assert.equal(wav.readUInt32LE(24), 48000);
assert.equal(wav.readUInt16LE(22), 2);
assert.equal(wav.readUInt32LE(40), input.length);
assert.equal(networkingStateLabel({ code: 6 }), "6 (Closed)");
assert.equal(networkingStateLabel({ code: 4 }), "4 (Ready)");
assert.equal(networkingStateLabel({ code: 99 }), "unavailable");
assert.equal(redactVoiceDebug('<< {"token":"voice-secret","session_id":"session-secret","secret_key":[1,2,3]}'), '<< {"token":[redacted],"session_id":[redacted],"secret_key":[redacted]}');
assert.equal(redactVoiceDebug('{"sessionId":"private","secretKey":[1,2],"accessToken":"private"}'), '{"sessionId":[redacted],"secretKey":[redacted],"accessToken":[redacted]}');

async function testLocalTranscriptionRejectsInvalidAudio() {
  await assert.rejects(
    transcribePcm(Buffer.alloc(0), {}),
    error => error.code === "INVALID_AUDIO"
  );
}

async function testVoiceAttemptFailureLogging() {
  const logs = [];
  const expected = new Error("simulated Discord voice handshake failure");
  const result = await runVoiceAttempt(
    2,
    async eventLog => {
      eventLog("joining interview channel");
      throw expected;
    },
    async (error, eventLog) => {
      eventLog("connection attempt failed: " + error.message);
      return error;
    },
    message => logs.push(message)
  );
  assert.equal(result.ok, false);
  assert.equal(result.value, expected, "the original connection failure must be preserved");
  assert.equal(logs.length, 2);
  assert.match(logs[1], /simulated Discord voice handshake failure/);
  assert.doesNotMatch(logs.join("\n"), /eventLog is not defined/);

  const loggerFailure = await runVoiceAttempt(
    1,
    async eventLog => { eventLog("log sink failure must not break voice"); return "connected"; },
    async error => { throw error; },
    () => { throw new Error("logger unavailable"); }
  );
  assert.deepEqual(loggerFailure, { ok: true, value: "connected" });
}

Promise.all([testLocalTranscriptionRejectsInvalidAudio(), testVoiceAttemptFailureLogging()]).then(() => {
  console.log("Auto Interview local audio and voice-attempt tests passed.");
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
