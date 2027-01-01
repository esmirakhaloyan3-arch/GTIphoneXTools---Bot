"use strict";

async function captureAnswerWithRetries({
  capture,
  isPresent,
  announceRetry,
  repeatQuestion,
  isRetryable = error => Boolean(error?.retryable),
  maxAttempts = 3
}) {
  if (typeof capture !== "function" || typeof isPresent !== "function" ||
      typeof announceRetry !== "function" || typeof repeatQuestion !== "function") {
    throw new TypeError("All interview answer callbacks are required.");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) {
    throw new RangeError("maxAttempts must be an integer from 1 to 5.");
  }

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!await isPresent()) return { disconnected: true };

    try {
      const answer = String(await capture() || "").trim();
      if (answer) return { answer };
      lastError = Object.assign(new Error("Speech recognition returned an empty answer."), {
        code: "EMPTY_TRANSCRIPTION",
        retryable: true
      });
    } catch (error) {
      lastError = error;
    }

    if (!isRetryable(lastError)) throw lastError;
    if (attempt === maxAttempts) {
      const exhausted = new Error("Не удалось распознать ответ после " + maxAttempts + " попыток. Текущий вопрос сохранён для безопасного возобновления.");
      exhausted.code = "ANSWER_RETRIES_EXHAUSTED";
      exhausted.cause = lastError;
      throw exhausted;
    }

    if (!await announceRetry(lastError, attempt + 1)) return { disconnected: true };
    if (!await isPresent()) return { disconnected: true };
    if (!await repeatQuestion()) return { disconnected: true };
  }
}

module.exports = { captureAnswerWithRetries };
