"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

function commandError(command, code, stderr) {
  const error = new Error(command + " failed" + (code === null ? "" : " (exit " + code + ")") + (stderr ? ": " + String(stderr).slice(-1200) : "."));
  error.code = "LOCAL_SPEECH_COMMAND_FAILED";
  error.retryable = false;
  return error;
}

function runCommand(command, args, { input, timeoutMs = 120000, maxOutputBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(Object.assign(new Error(command + " timed out after " + timeoutMs + "ms."), { code: "LOCAL_SPEECH_TIMEOUT", retryable: true }));
    }, timeoutMs);
    child.stdout.on("data", chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        child.kill("SIGKILL");
        finish(new Error(command + " output exceeded the safety limit."));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxOutputBytes) stderr.push(chunk);
    });
    child.once("error", error => finish(Object.assign(new Error("Cannot start " + command + ": " + error.message), { code: "LOCAL_SPEECH_NOT_INSTALLED" })));
    child.once("close", code => {
      if (settled) return;
      const out = Buffer.concat(stdout);
      const err = Buffer.concat(stderr).toString("utf8");
      if (code !== 0) finish(commandError(command, code, err));
      else finish(null, { stdout: out, stderr: err });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function wavFromPcm(pcm, sampleRate = 48000, channels = 2) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function getLocalSpeechConfig(env = process.env) {
  return {
    whisperCommand: env.WHISPER_CPP_BIN || "whisper-cli",
    whisperModel: env.WHISPER_MODEL_PATH || "/opt/models/ggml-small-q5_1.bin",
    piperCommand: env.PIPER_BIN || "piper",
    piperModel: env.PIPER_MODEL_PATH || "/opt/models/ru_RU-ruslan-medium.onnx",
    ffmpegCommand: env.FFMPEG_BIN || "ffmpeg",
    threads: Math.max(1, Math.min(8, Number(env.INTERVIEW_STT_THREADS) || 2))
  };
}

async function assertLocalSpeechReady(config = getLocalSpeechConfig()) {
  for (const [label, file] of [["Whisper model", config.whisperModel], ["Piper voice model", config.piperModel], ["Piper voice config", config.piperModel + ".json"]]) {
    try { await fs.access(file); }
    catch { throw Object.assign(new Error(label + " is missing: " + file), { code: "LOCAL_SPEECH_MODEL_MISSING" }); }
  }
  await runCommand(config.whisperCommand, ["--help"], { timeoutMs: 10000, maxOutputBytes: 128 * 1024 });
  await runCommand(config.piperCommand, ["--help"], { timeoutMs: 10000, maxOutputBytes: 128 * 1024 });
  await runCommand(config.ffmpegCommand, ["-version"], { timeoutMs: 10000, maxOutputBytes: 128 * 1024 });
  return true;
}

function buildWhisperArgs(wavPath, config = getLocalSpeechConfig()) {
  return ["-m", config.whisperModel, "-l", "ru", "-t", String(config.threads), "-bs", "5", "-bo", "5", "-tp", "0", "--prompt", "GTIphoneXTools, XenoCore, Discord, Assistant, Media, администратор, разработчик, модератор, собеседование", "-nt", "-np", "-f", wavPath];
}

async function transcribePcm(pcm, config = getLocalSpeechConfig()) {
  if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 4 !== 0) {
    throw Object.assign(new Error("Decoded voice audio is empty or not 48 kHz stereo PCM16."), { code: "INVALID_AUDIO" });
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xenocore-stt-"));
  const wavPath = path.join(dir, "candidate.wav");
  const enhancedPath = path.join(dir, "candidate-enhanced.wav");
  try {
    await fs.writeFile(wavPath, wavFromPcm(pcm));
    await runCommand(config.ffmpegCommand, [
      "-hide_banner", "-loglevel", "error", "-y", "-i", wavPath,
      "-af", "highpass=f=90,lowpass=f=7500,afftdn=nf=-25,dynaudnorm=f=150:g=15:p=0.9",
      "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", enhancedPath
    ], { timeoutMs: 30000, maxOutputBytes: 256 * 1024 });
    const result = await runCommand(config.whisperCommand, [
      ...buildWhisperArgs(enhancedPath, config)
    ], { timeoutMs: 240000, maxOutputBytes: 1024 * 1024 });
    const transcript = result.stdout.toString("utf8").replace(/\u001b\[[0-9;]*m/g, "").trim();
    if (!transcript) {
      throw Object.assign(new Error("Локальное распознавание не разобрало речь кандидата."), { code: "EMPTY_TRANSCRIPTION", retryable: true });
    }
    return transcript;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function synthesizeSpeechPcm(text, config = getLocalSpeechConfig()) {
  const phrase = String(text || "").trim();
  if (!phrase) throw new TypeError("Speech text is required.");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xenocore-tts-"));
  const wavPath = path.join(dir, "question.wav");
  try {
    await runCommand(config.piperCommand, ["--model", config.piperModel, "--output_file", wavPath], {
      input: phrase.slice(0, 4000), timeoutMs: 90000, maxOutputBytes: 128 * 1024
    });
    const converted = await runCommand(config.ffmpegCommand, [
      "-hide_banner", "-loglevel", "error", "-i", wavPath, "-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", "pipe:1"
    ], { timeoutMs: 30000, maxOutputBytes: 20 * 1024 * 1024 });
    if (!converted.stdout.length || converted.stdout.length % 4 !== 0) {
      throw new Error("Piper produced an invalid audio stream.");
    }
    return converted.stdout;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { runCommand, wavFromPcm, getLocalSpeechConfig, buildWhisperArgs, assertLocalSpeechReady, transcribePcm, synthesizeSpeechPcm };
