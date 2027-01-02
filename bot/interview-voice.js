"use strict";

const { Readable } = require("node:stream");
const {
  joinVoiceChannel, entersState, VoiceConnectionStatus, createAudioPlayer,
  AudioPlayerStatus, createAudioResource, StreamType, EndBehaviorType,
  NoSubscriberBehavior, generateDependencyReport, getVoiceConnection, version: voiceVersion
} = require("@discordjs/voice");
const prism = require("prism-media");
const daveVersion = require("@snazzah/davey/package.json").version;

const NETWORKING_STATES = ["OpeningWs", "Identifying", "UdpHandshaking", "SelectingProtocol", "Ready", "Resuming", "Closed"];

function networkingStateLabel(state) {
  const code = state?.code;
  return Number.isInteger(code) && NETWORKING_STATES[code] ? code + " (" + NETWORKING_STATES[code] + ")" : "unavailable";
}

function redactVoiceDebug(value) {
  let text = String(value || "");
  for (const secret of [process.env.DISCORD_BOT_TOKEN, process.env.GROQ_API_KEY, process.env.FISH_AUDIO_API_KEY]) {
    if (secret) text = text.split(secret).join("[redacted]");
  }
  return text.replace(/(["']?(?:access_?token|token|secret_?key|session_?id|user_?id|server_?id|channel_?id|authorization|password)["']?\s*:\s*)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\[[^\]]*\]|[^,}\s]+)/giu, "$1[redacted]").slice(0, 1200);
}

function voiceError(message, code, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

async function runVoiceAttempt(attempt, operation, onFailure, writeLog = console.info) {
  const startedAt = Date.now();
  const eventLog = (event, details = "") => {
    const message = "[Auto Interview voice] attempt=" + attempt + " t+" + (Date.now() - startedAt) + "ms " + event + (details ? " " + details : "");
    try {
      writeLog(message);
    } catch (error) {
      try { console.error("[Auto Interview voice] Diagnostic logger failed:", error?.message || error); } catch {}
    }
  };
  try {
    return { ok: true, value: await operation(eventLog) };
  } catch (error) {
    return { ok: false, value: await onFailure(error, eventLog) };
  }
}

function wavFromPcm(pcm, sampleRate = 48000, channels = 2) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8); header.write("fmt ", 12); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function pcm24MonoTo48Stereo(pcm) {
  if (pcm.length % 2) throw new Error("Realtime TTS returned an invalid PCM16 buffer.");
  const output = Buffer.allocUnsafe(pcm.length * 4);
  let out = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    for (let repeat = 0; repeat < 2; repeat++) {
      output.writeInt16LE(sample, out); output.writeInt16LE(sample, out + 2); out += 4;
    }
  }
  return output;
}

function wavTo48kStereoPcm(wav) {
  if (!Buffer.isBuffer(wav) || wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw voiceError("Fish Audio returned an invalid WAV file.", "TTS_INVALID_AUDIO");
  }
  let format = null, channels = 0, sampleRate = 0, bitsPerSample = 0, data = null;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString("ascii", offset, offset + 4);
    const declaredSize = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    // Fish Audio's hosted WAV endpoint uses placeholder RIFF/data sizes
    // (0xFFFFFF24 / 0xFFFFFF00). The actual buffered response length is authoritative.
    const isFishPlaceholderDataSize = id === "data" && declaredSize === 0xFFFFFF00;
    const size = isFishPlaceholderDataSize ? wav.length - body : declaredSize;
    if (body + size > wav.length) throw voiceError("Fish Audio returned a truncated WAV file.", "TTS_INVALID_AUDIO");
    if (id === "fmt " && size >= 16) {
      format = wav.readUInt16LE(body);
      channels = wav.readUInt16LE(body + 2);
      sampleRate = wav.readUInt32LE(body + 4);
      bitsPerSample = wav.readUInt16LE(body + 14);
    } else if (id === "data") data = wav.subarray(body, body + size);
    offset = body + size + (size % 2);
    if (isFishPlaceholderDataSize) break;
  }
  if (format !== 1 || ![1, 2].includes(channels) || bitsPerSample !== 16 || !sampleRate || !data || data.length % (channels * 2)) {
    throw voiceError("Fish Audio WAV must contain mono/stereo PCM16 audio.", "TTS_INVALID_AUDIO");
  }
  const sourceFrames = data.length / (channels * 2);
  const targetFrames = Math.max(1, Math.round(sourceFrames * 48000 / sampleRate));
  if (targetFrames > 48000 * 90) throw voiceError("Fish Audio speech exceeded the 90-second safety limit.", "TTS_AUDIO_LIMIT");
  const output = Buffer.allocUnsafe(targetFrames * 4);
  for (let frame = 0; frame < targetFrames; frame++) {
    const sourcePosition = frame * sampleRate / 48000;
    const leftIndex = Math.min(sourceFrames - 1, Math.floor(sourcePosition));
    const rightIndex = Math.min(sourceFrames - 1, leftIndex + 1);
    const mix = sourcePosition - leftIndex;
    for (let channel = 0; channel < 2; channel++) {
      const sourceChannel = channels === 1 ? 0 : channel;
      const a = data.readInt16LE((leftIndex * channels + sourceChannel) * 2);
      const b = data.readInt16LE((rightIndex * channels + sourceChannel) * 2);
      const sample = Math.max(-32768, Math.min(32767, Math.round(a + (b - a) * mix)));
      output.writeInt16LE(sample, frame * 4 + channel * 2);
    }
  }
  return output;
}

async function transcribePcm(pcm, apiKey = process.env.GROQ_API_KEY, model = process.env.INTERVIEW_STT_MODEL || "whisper-large-v3-turbo") {
  if (!apiKey) throw voiceError("GROQ_API_KEY is missing.", "GROQ_KEY_MISSING");
  const form = new FormData();
  form.append("file", new Blob([wavFromPcm(pcm)], { type: "audio/wav" }), "answer.wav");
  form.append("model", model);
  form.append("language", "ru");
  form.append("prompt", "Русская речь на собеседовании для GTIphoneXTools. Названия: XenoCore, Assistant, Media, GTIphoneXTools.");
  let response;
  try {
    response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST", headers: { Authorization: "Bearer " + apiKey }, body: form, signal: AbortSignal.timeout(60000)
    });
  } catch (error) {
    throw voiceError("Speech transcription network request failed: " + redactVoiceDebug(error?.message || error), "TRANSCRIPTION_NETWORK", true);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw voiceError("Groq speech transcription failed (" + response.status + "): " + redactVoiceDebug(payload.error?.message || payload.message || "unknown error").slice(0, 250), "TRANSCRIPTION_HTTP", retryable);
  }
  return String(payload.text || "").trim();
}

async function generateFishSpeechPcm(text, apiKey = process.env.FISH_AUDIO_API_KEY, model = process.env.INTERVIEW_TTS_MODEL || "s3-pro-free") {
  if (!apiKey) throw voiceError("FISH_AUDIO_API_KEY is missing.", "FISH_KEY_MISSING");
  const spokenText = String(text || "").trim().slice(0, 4000);
  if (!spokenText) throw voiceError("TTS text is empty.", "TTS_EMPTY_TEXT");
  let response;
  try {
    response = await fetch("https://api.fish.audio/v1/tts", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        model
      },
      body: JSON.stringify({ text: spokenText, format: "wav", sample_rate: 44100, language: "ru" }),
      signal: AbortSignal.timeout(60000)
    });
  } catch (error) {
    throw voiceError("Fish Audio TTS network request failed: " + redactVoiceDebug(error?.message || error), "TTS_NETWORK", true);
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw voiceError("Fish Audio TTS failed (" + response.status + "): " + redactVoiceDebug(payload.message || payload.error?.message || "unknown API error").slice(0, 250), "TTS_HTTP", retryable);
  }
  const wav = Buffer.from(await response.arrayBuffer());
  return wavTo48kStereoPcm(wav);
}

function createVoiceService({ groqApiKey = process.env.GROQ_API_KEY, fishApiKey = process.env.FISH_AUDIO_API_KEY } = {}) {
  let connection = null, player = null, receiver = null, activeUserId = null;
  let dependencyReportLogged = false;
  let cancelActiveCapture = null;
  let speechInProgress = false;

  async function generateSpeechPcm(text) {
    return generateFishSpeechPcm(text, fishApiKey);
  }

async function connect(channel) {
    if (!dependencyReportLogged) {
      console.info("[Auto Interview voice] Dependency report:\n" + generateDependencyReport());
      console.info("[Auto Interview voice] Loaded modules: Node.js " + process.version + ", @discordjs/voice " + voiceVersion + ", @snazzah/davey " + daveVersion + ".");
      dependencyReportLogged = true;
    }
    if (!channel || !channel.guild || channel.type !== 2) throw new Error("Interview voice channel is unavailable.");
    if (connection?.state?.status === VoiceConnectionStatus.Ready && player && receiver) return connection;

    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (connection) await disconnect();
      const result = await runVoiceAttempt(attempt, async eventLog => {
        let observedNetworking = null;
        let voiceEventSequence = 0;
        const existing = getVoiceConnection(channel.guild.id);
        if (existing && existing.state.status !== VoiceConnectionStatus.Destroyed) {
          eventLog("pre-existing voice connection detected; status=" + existing.state.status + "; channelMatch=" + (existing.joinConfig.channelId === channel.id) + ".");
          if (existing.joinConfig.channelId !== channel.id) {
            eventLog("destroying stale voice connection before joining the configured interview room.");
            existing.destroy();
          }
        }
        connection = joinVoiceChannel({
          channelId: channel.id,
          guildId: channel.guild.id,
          adapterCreator: methods => {
            const adapter = channel.guild.voiceAdapterCreator({
              ...methods,
              onVoiceStateUpdate(data) {
                voiceEventSequence++;
                eventLog("gateway VOICE_STATE_UPDATE #" + voiceEventSequence + " session=" + Boolean(data.session_id) + " channel=" + Boolean(data.channel_id));
                methods.onVoiceStateUpdate(data);
              },
              onVoiceServerUpdate(data) {
                voiceEventSequence++;
                eventLog("gateway VOICE_SERVER_UPDATE #" + voiceEventSequence + " endpoint=" + Boolean(data.endpoint) + " token=" + Boolean(data.token));
                methods.onVoiceServerUpdate(data);
              }
            });
            return {
              ...adapter,
              sendPayload(payload) {
                const accepted = adapter.sendPayload(payload);
                eventLog("gateway voice-state request accepted=" + accepted + " joining=" + Boolean(payload?.d?.channel_id));
                return accepted;
              },
              destroy() { return adapter.destroy(); }
            };
          },
          selfDeaf: false,
          selfMute: false,
          debug: true
        });
        connection.on("stateChange", (oldState, newState) => {
          const network = newState.networking?.state;
          eventLog("connection " + oldState.status + " -> " + newState.status + "; networking=" + networkingStateLabel(network) + "; closeCode=" + (newState.closeCode ?? "n/a") + "; reason=" + (newState.reason ?? "n/a"));
          if (newState.status !== VoiceConnectionStatus.Ready) cancelActiveCapture?.();
          if (newState.networking && newState.networking !== observedNetworking) {
            observedNetworking = newState.networking;
            observedNetworking.on("stateChange", (oldNetwork, newNetwork) => {
              eventLog("networking " + networkingStateLabel(oldNetwork) + " -> " + networkingStateLabel(newNetwork) + "; UDP=" + Boolean(newNetwork.udp) + "; DAVE=" + Boolean(newNetwork.dave));
              if (newNetwork.code === 2) eventLog("UDP socket created; waiting for IP-discovery datagram.");
              if (newNetwork.code === 3) eventLog("UDP IP discovery completed; protocol selection sent to voice server.");
              if (newNetwork.code === 4 && newNetwork.dave) eventLog("DAVE session initialized; negotiated protocol is active.");
              const socket = newNetwork.ws?.ws;
              socket?.once("close", (code, reason) => eventLog("voice WebSocket closed code=" + code + " reason=" + redactVoiceDebug(reason?.toString()).slice(0, 200)));
              newNetwork.udp?.once("close", () => eventLog("voice UDP socket closed."));
            });
            observedNetworking.once("close", code => eventLog("networking closed; voice WebSocket close code=" + code + "."));
            const socket = network?.ws?.ws;
            socket?.once("close", (code, reason) => eventLog("voice WebSocket closed code=" + code + " reason=" + redactVoiceDebug(reason?.toString()).slice(0, 200)));
          }
        });
        connection.on("error", error => {
          eventLog("connection/network error: " + redactVoiceDebug(error?.message || error));
        });
        connection.on("debug", message => eventLog("voice debug: " + redactVoiceDebug(message)));

        eventLog("Waiting for VoiceConnectionStatus.Ready (deadline=15000ms).");
        await entersState(connection, VoiceConnectionStatus.Ready, 15000);
        if (connection.joinConfig.channelId !== channel.id) throw new Error("Discord reported Ready for a different voice channel.");
        eventLog("VoiceConnectionStatus.Ready reached; ping=" + JSON.stringify(connection.ping));
        player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
        connection.subscribe(player);
        receiver = connection.receiver;
        eventLog("voice connection ready on attempt " + attempt + ".");
        return connection;
      }, async (error, eventLog) => {
        const current = connection?.state;
        const network = current?.networking?.state;
        const networkDetails = networkingStateLabel(network);
        lastError = new Error(
          "Discord voice connection attempt " + attempt + "/3 failed (connection=" +
          (current?.status || "unavailable") + ", networking=" + networkDetails + "): " +
          redactVoiceDebug(error?.message || error)
        );
        eventLog(lastError.message);
        await disconnect();
        return null;
      });
      if (result.ok) return result.value;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
    throw new Error("Не удалось подключить бота к голосовому каналу после 3 попыток. Проверьте голосовое соединение Discord и права бота. Последняя ошибка: " + String(lastError?.message || "unknown error").slice(0, 700));
  }

  async function speak(text) {
    if (!connection || !player) throw new Error("Voice connection is not ready.");
    if (speechInProgress || activeUserId) throw new Error("Voice service is busy with another audio operation.");
    speechInProgress = true;
    const playbackStartedAt = Date.now();
    try {
      const pcm = await generateSpeechPcm(text);
      if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) throw new Error("Discord voice connection was lost before audio playback.");
      const resource = createAudioResource(Readable.from([pcm]), { inputType: StreamType.Raw });
      console.info("[Auto Interview voice] TTS audio generated; pcmBytes=" + pcm.length + ", playback starting.");
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error("Discord voice playback timed out after 60000ms.")), 60000);
        let settled = false;
        const finish = error => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error);
          else resolve();
        };
        const onIdle = () => finish(null);
        const onError = error => finish(error);
        const onConnectionStateChange = (oldState, newState) => {
          if (newState.status !== VoiceConnectionStatus.Ready) finish(new Error("Discord voice connection left Ready during audio playback."));
        };
        const onStateChange = (oldState, newState) => console.info("[Auto Interview voice] AudioPlayer " + oldState.status + " -> " + newState.status + ".");
        const cleanup = () => {
          clearTimeout(timer);
          player.off(AudioPlayerStatus.Idle, onIdle);
          player.off("error", onError);
          player.off("stateChange", onStateChange);
          connection?.off("stateChange", onConnectionStateChange);
        };
        player.once(AudioPlayerStatus.Idle, onIdle);
        player.once("error", onError);
        player.on("stateChange", onStateChange);
        connection.on("stateChange", onConnectionStateChange);
        try { player.play(resource); } catch (error) { finish(error); }
      });
      console.info("[Auto Interview voice] AudioPlayer returned to Idle; playbackMs=" + (Date.now() - playbackStartedAt) + ".");
    } finally {
      speechInProgress = false;
    }
  }

  async function capturePcm(userId, { startTimeoutMs = 10000, maxDurationMs = 90000, silenceMs = 4500 } = {}) {
    if (!receiver) throw new Error("Voice receiver is not ready.");
    if (speechInProgress) throw new Error("Cannot capture a candidate response before bot playback has completed.");
    if (activeUserId) throw new Error("Another candidate is already being captured.");
    let opusStream;
    let decoder;
    try {
      opusStream = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: silenceMs } });
      decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    } catch (error) {
      opusStream?.destroy();
      throw error;
    }
    activeUserId = userId;
    const startedAt = Date.now();
    const chunks = []; let size = 0, encodedBytes = 0, packetCount = 0, started = false, settled = false, startTimer, maxTimer;
    opusStream.on("data", packet => {
      packetCount++;
      encodedBytes += packet.length;
      if (packetCount === 1) console.info("[Auto Interview voice] Candidate audio packet received; userId=" + userId + ", packetBytes=" + packet.length + ".");
    });
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(startTimer);
        clearTimeout(maxTimer);
        opusStream.unpipe(decoder);
        opusStream.destroy();
        decoder.destroy();
        activeUserId = null;
        cancelActiveCapture = null;
      };
      const finish = error => {
        if (settled) return;
        settled = true; cleanup();
        console.info("[Auto Interview voice] Candidate audio capture ended; userId=" + userId + ", packets=" + packetCount + ", opusBytes=" + encodedBytes + ", pcmBytes=" + size + ", elapsedMs=" + (Date.now() - startedAt) + ", result=" + (error?.code || (size ? "decoded" : "empty")) + ".");
        if (error) reject(error); else resolve(size ? Buffer.concat(chunks, size) : null);
      };
      cancelActiveCapture = () => finish(null);
      startTimer = setTimeout(() => finish(voiceError("No Opus audio from candidate " + userId + " within " + startTimeoutMs + "ms.", "NO_SPEECH", true)), startTimeoutMs);
      maxTimer = setTimeout(() => finish(voiceError("Candidate speech exceeded the " + maxDurationMs + "ms safety limit.", "ANSWER_TOO_LONG")), maxDurationMs);
      decoder.on("data", chunk => {
        if (!started) { started = true; clearTimeout(startTimer); }
        size += chunk.length;
        if (size > 48_000 * 2 * 2 * 90) return finish(voiceError("Decoded candidate audio exceeded the 90-second safety limit.", "AUDIO_BUFFER_LIMIT"));
        chunks.push(Buffer.from(chunk));
      });
      decoder.once("end", () => finish(size ? null : voiceError("Candidate audio stream ended without decoded PCM.", "NO_SPEECH", true)));
      decoder.once("error", finish);
      opusStream.once("error", finish);
      opusStream.pipe(decoder);
    });
  }

  async function answer(userId) {
    if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) throw new Error("Discord voice connection was lost before candidate audio capture.");
    const pcm = await capturePcm(userId);
    if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) throw new Error("Discord voice connection was lost during candidate audio capture.");
    if (!pcm) throw voiceError("Candidate audio capture was cancelled before speech was decoded.", "NO_SPEECH", true);
    console.info("[Auto Interview voice] Sending decoded candidate speech to Russian transcription; userId=" + userId + ", pcmBytes=" + pcm.length + ".");
    const transcript = await transcribePcm(pcm, groqApiKey);
    if (!transcript) throw voiceError("Speech recognition returned an empty transcript.", "EMPTY_TRANSCRIPTION", true);
    console.info("[Auto Interview voice] Candidate speech transcribed; userId=" + userId + ", characters=" + transcript.length + ".");
    return transcript;
  }

  async function disconnect() {
    cancelActiveCapture?.();
    try { player?.stop(true); } catch {}
    try { connection?.destroy(); } catch {}
    connection = null; player = null; receiver = null; activeUserId = null;
  }

  return { connect, speak, capturePcm, answer, disconnect, cancelCapture: () => cancelActiveCapture?.(), get connected() { return Boolean(connection && connection.state.status === VoiceConnectionStatus.Ready); } };
}

module.exports = { wavFromPcm, pcm24MonoTo48Stereo, wavTo48kStereoPcm, transcribePcm, generateFishSpeechPcm, createVoiceService, networkingStateLabel, redactVoiceDebug, runVoiceAttempt };
