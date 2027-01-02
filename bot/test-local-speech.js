"use strict";

const assert = require("node:assert/strict");
const { wavFromPcm, getLocalSpeechConfig, buildWhisperArgs } = require("./local-speech");

const pcm = Buffer.alloc(8);
const wav = wavFromPcm(pcm, 48000, 2);
assert.equal(wav.subarray(0, 4).toString(), "RIFF");
assert.equal(wav.subarray(8, 12).toString(), "WAVE");
assert.equal(wav.readUInt32LE(24), 48000);
assert.equal(wav.readUInt16LE(22), 2);
assert.equal(wav.readUInt32LE(40), pcm.length);

const config = getLocalSpeechConfig({
  WHISPER_CPP_BIN: "/tools/whisper-cli",
  WHISPER_MODEL_PATH: "/models/test.bin",
  PIPER_BIN: "/tools/piper",
  PIPER_MODEL_PATH: "/models/test.onnx",
  FFMPEG_BIN: "/tools/ffmpeg",
  INTERVIEW_STT_THREADS: "4"
});
assert.equal(config.whisperCommand, "/tools/whisper-cli");
assert.equal(config.whisperModel, "/models/test.bin");
assert.equal(config.piperCommand, "/tools/piper");
assert.equal(config.piperModel, "/models/test.onnx");
assert.equal(config.ffmpegCommand, "/tools/ffmpeg");
assert.equal(config.threads, 4);
assert.deepEqual(buildWhisperArgs("/tmp/candidate.wav", config), [
  "-m", "/models/test.bin", "-l", "ru", "-t", "4", "-bs", "5", "-bo", "5", "-tp", "0", "--prompt", "GTIphoneXTools, XenoCore, Discord, Assistant, Media, администратор, разработчик, модератор, собеседование", "-nt", "-np", "-f", "/tmp/candidate.wav"
]);
assert.equal(getLocalSpeechConfig({ INTERVIEW_STT_THREADS: "99" }).threads, 8);
assert.equal(getLocalSpeechConfig({ INTERVIEW_STT_THREADS: "0" }).threads, 2);
assert.equal(getLocalSpeechConfig({}).whisperModel, "/opt/models/ggml-small-q5_1.bin");
assert.equal(getLocalSpeechConfig({}).piperModel, "/opt/models/ru_RU-ruslan-medium.onnx");

console.log("Local speech adapter configuration and WAV tests passed.");
