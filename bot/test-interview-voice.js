"use strict";
const assert = require("node:assert/strict");
const { wavFromPcm, pcm24MonoTo48Stereo, wavTo48kStereoPcm, transcribePcm, generateFishSpeechPcm, networkingStateLabel, redactVoiceDebug, runVoiceAttempt } = require("./interview-voice");
const input = Buffer.alloc(4);
input.writeInt16LE(1200, 0); input.writeInt16LE(-2400, 2);
const output = pcm24MonoTo48Stereo(input);
assert.equal(output.length, 16);
assert.deepEqual([0, 2, 4, 6, 8, 10, 12, 14].map(i => output.readInt16LE(i)), [1200, 1200, 1200, 1200, -2400, -2400, -2400, -2400]);
const wav = wavFromPcm(input, 48000, 2);
assert.equal(wav.subarray(0, 4).toString(), "RIFF");
assert.equal(wav.subarray(8, 12).toString(), "WAVE");
assert.equal(wav.readUInt32LE(24), 48000);
assert.equal(wav.readUInt16LE(22), 2);
assert.equal(wav.readUInt32LE(40), input.length);
const monoWav = wavFromPcm(input, 48000, 1);
const normalized = wavTo48kStereoPcm(monoWav);
assert.equal(normalized.length, 8);
const fishPlaceholderWav = Buffer.from(monoWav);
fishPlaceholderWav.writeUInt32LE(4294967076, 4);
fishPlaceholderWav.writeUInt32LE(4294967040, 40);
assert.deepEqual(wavTo48kStereoPcm(fishPlaceholderWav), normalized, "Fish Audio placeholder WAV sizes must use the actual response length");
assert.deepEqual([normalized.readInt16LE(0), normalized.readInt16LE(2), normalized.readInt16LE(4), normalized.readInt16LE(6)], [1200, 1200, -2400, -2400]);
assert.throws(() => pcm24MonoTo48Stereo(Buffer.from([1])), /invalid PCM16/);
assert.equal(networkingStateLabel({ code: 6 }), "6 (Closed)");
assert.equal(networkingStateLabel({ code: 4 }), "4 (Ready)");
assert.equal(networkingStateLabel({ code: 99 }), "unavailable");
assert.equal(redactVoiceDebug('<< {"token":"voice-secret","session_id":"session-secret","secret_key":[1,2,3]}'), '<< {"token":[redacted],"session_id":[redacted],"secret_key":[redacted]}');
assert.equal(redactVoiceDebug('{"sessionId":"private","secretKey":[1,2],"accessToken":"private"}'), '{"sessionId":[redacted],"secretKey":[redacted],"accessToken":[redacted]}');

async function testRussianTranscriptionRequest() {
  const originalFetch = global.fetch;
  try {
    let request;
    global.fetch = async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ text: "  Проверка русского ответа.  " }) };
    };
    assert.equal(await transcribePcm(input, "test-api-key", "test-model"), "Проверка русского ответа.");
    assert.equal(request.url, "https://api.groq.com/openai/v1/audio/transcriptions");
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.headers.Authorization, "Bearer test-api-key");
    assert.equal(request.options.body.get("language"), "ru");
    assert.equal(request.options.body.get("model"), "test-model");
    assert.equal(request.options.body.get("file").type, "audio/wav");

    global.fetch = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "rate limited" } }) });
    await assert.rejects(transcribePcm(input, "test-api-key"), error => error.code === "TRANSCRIPTION_HTTP" && error.retryable);

    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: "invalid audio" } }) });
    await assert.rejects(transcribePcm(input, "test-api-key"), error => error.code === "TRANSCRIPTION_HTTP" && !error.retryable);
  } finally {
    global.fetch = originalFetch;
  }
}

async function testFishAudioTtsRequest() {
  const originalFetch = global.fetch;
  try {
    const sourceWav = wavFromPcm(input, 48000, 1);
    let request;
    global.fetch = async (url, options) => {
      request = { url, options };
      return { ok: true, arrayBuffer: async () => sourceWav.buffer.slice(sourceWav.byteOffset, sourceWav.byteOffset + sourceWav.byteLength) };
    };
    const pcm = await generateFishSpeechPcm("Проверка голоса", "fish-test-key");
    assert.equal(request.url, "https://api.fish.audio/v1/tts");
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.headers.Authorization, "Bearer fish-test-key");
    assert.equal(request.options.headers.model, "s3-pro-free");
    assert.deepEqual(JSON.parse(request.options.body), { text: "Проверка голоса", format: "wav", sample_rate: 44100, language: "ru" });
    assert.equal(pcm.length, 8);
    global.fetch = async () => ({ ok: false, status: 429, json: async () => ({ message: "rate limited" }) });
    await assert.rejects(generateFishSpeechPcm("Повтор", "fish-test-key"), error => error.code === "TTS_HTTP" && error.retryable);
  } finally {
    global.fetch = originalFetch;
  }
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
  assert.equal(logs.length, 2, "the same initialized logger must work in the operation and its failure handler");
  assert.match(logs[1], /simulated Discord voice handshake failure/);
  assert.doesNotMatch(logs.join("\n"), /eventLog is not defined/);

  const loggerFailure = await runVoiceAttempt(
    1,
    async eventLog => { eventLog("log sink failure must not break voice"); return "connected"; },
    async error => { throw error; },
    () => { throw new Error("logger unavailable"); }
  );
  assert.deepEqual(loggerFailure, { ok: true, value: "connected" }, "a diagnostic sink failure must not fail voice setup");
}

Promise.all([testRussianTranscriptionRequest(), testFishAudioTtsRequest(), testVoiceAttemptFailureLogging()]).then(() => {
  console.log("Auto Interview audio-format, Groq transcription, and Fish Audio TTS tests passed.");
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
