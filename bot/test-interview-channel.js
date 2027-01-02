"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { waitForVoiceChannel } = require("./auto-interview");

function setup({ cachedChannelId = "waiting", fetchedChannelId = "interview" } = {}) {
  const client = new EventEmitter();
  const guild = {
    id: "guild-1",
    members: {
      cache: new Map([["candidate-1", { voice: { channelId: cachedChannelId } }]]),
      fetch: async () => ({ voice: { channelId: fetchedChannelId } })
    }
  };
  return { client, guild };
}

async function run() {
  // A stale cache must be refreshed after the listener is attached. This
  // covers a Discord voiceStateUpdate event that arrived before the waiter.
  {
    const { client, guild } = setup();
    assert.equal(await waitForVoiceChannel(guild, "candidate-1", "interview", 100, client), true);
    assert.equal(client.listenerCount("voiceStateUpdate"), 0, "listener must be removed after REST confirmation");
  }

  // A live gateway event should resolve even if the REST refresh is stale.
  {
    const { client, guild } = setup({ fetchedChannelId: "waiting" });
    const waiting = waitForVoiceChannel(guild, "candidate-1", "interview", 100, client);
    client.emit("voiceStateUpdate", {}, { guild, id: "candidate-1", channelId: "interview" });
    assert.equal(await waiting, true);
    assert.equal(client.listenerCount("voiceStateUpdate"), 0, "listener must be removed after gateway confirmation");
  }

  // A real disconnect must reject instead of waiting for the full timeout.
  {
    const { client, guild } = setup({ fetchedChannelId: "waiting" });
    const waiting = waitForVoiceChannel(guild, "candidate-1", "interview", 100, client);
    client.emit("voiceStateUpdate", {}, { guild, id: "candidate-1", channelId: null });
    await assert.rejects(waiting, /отключился/);
  }

  // A missing event and stale REST state must fail with a clear timeout.
  {
    const { client, guild } = setup({ fetchedChannelId: "waiting" });
    await assert.rejects(waitForVoiceChannel(guild, "candidate-1", "interview", 5, client), /не подтвердил перемещение/);
  }

  console.log("Auto Interview voice channel confirmation tests passed.");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
