"use strict";

const assert = require("node:assert/strict");
const { captureAnswerWithRetries, isRepeatQuestionRequest } = require("./interview-dialogue");

async function run() {
  for (const phrase of ["Я не понял вопроса, повторите пожалуйста.", "Повторите вопрос.", "Можно повторить?", "Не расслышал вопрос.", "Я не поняла, повторите ещё раз.", "Я не понял.", "Не понял, что вы спросили.", "Не расслышал.", "Можете повторить вопрос?", "Повторите ещё раз, пожалуйста."]) {
    assert.equal(isRepeatQuestionRequest(phrase), true, "must detect repeat request: " + phrase);
  }
  for (const phrase of ["Я понял вопрос.", "Повторю свой ответ.", "Не знаю ответа.", "Я не понял ответ.", "Повторю свой ответ ещё раз."]) {
    assert.equal(isRepeatQuestionRequest(phrase), false, "must not treat an answer as a repeat request: " + phrase);
  }

  let captures = 0;
  let retries = 0;
  let repeatedQuestions = 0;
  const outcome = await captureAnswerWithRetries({
    capture: async () => {
      captures++;
      if (captures === 1) throw Object.assign(new Error("silence"), { code: "NO_SPEECH", retryable: true });
      if (captures === 2) return "   ";
      return "Я умею работать в команде.";
    },
    isPresent: async () => true,
    announceRetry: async () => { retries++; return true; },
    repeatQuestion: async () => { repeatedQuestions++; return true; },
    maxAttempts: 3
  });
  assert.deepEqual(outcome, { answer: "Я умею работать в команде." });
  assert.equal(captures, 3);
  assert.equal(retries, 2);
  assert.equal(repeatedQuestions, 2);

  captures = 0;
  retries = 0;
  await assert.rejects(captureAnswerWithRetries({
    capture: async () => { captures++; throw Object.assign(new Error("no speech"), { code: "NO_SPEECH", retryable: true }); },
    isPresent: async () => true,
    announceRetry: async () => { retries++; return true; },
    repeatQuestion: async () => true,
    maxAttempts: 3
  }), error => error.code === "ANSWER_RETRIES_EXHAUSTED");
  assert.equal(captures, 3, "silence must stop after the configured number of attempts");
  assert.equal(retries, 2, "the final exhausted attempt must not trigger an unbounded retry");

  let retryPrompted = false;
  await assert.rejects(captureAnswerWithRetries({
    capture: async () => { throw Object.assign(new Error("invalid credentials"), { code: "TRANSCRIPTION_HTTP", retryable: false }); },
    isPresent: async () => true,
    announceRetry: async () => { retryPrompted = true; return true; },
    repeatQuestion: async () => true
  }), error => error.code === "TRANSCRIPTION_HTTP");
  assert.equal(retryPrompted, false, "permanent transcription errors must stop rather than score or retry");

  const disconnected = await captureAnswerWithRetries({
    capture: async () => { throw Object.assign(new Error("silence"), { retryable: true }); },
    isPresent: async () => false,
    announceRetry: async () => true,
    repeatQuestion: async () => true
  });
  assert.deepEqual(disconnected, { disconnected: true });

  await assert.rejects(captureAnswerWithRetries({
    capture: async () => "answer",
    isPresent: async () => true,
    announceRetry: async () => true,
    repeatQuestion: async () => true,
    maxAttempts: 6
  }), RangeError);

  console.log("Auto Interview answer retry tests passed.");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
