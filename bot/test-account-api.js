"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const net = require("node:net");

async function run() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xenocore-account-api-"));
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  Object.assign(process.env, {
    AUTH_SESSION_SECRET: "test-session-secret-".repeat(3),
    BOT_DATA_DIR: dataDir,
    PORT: String(port),
    PLAYER_LOGIN: "legacy_player",
    PLAYER_PASSWORD: "legacy-player-password-123",
    CREATOR_LOGIN: "creator_bootstrap",
    CREATOR_PASSWORD: "creator-password-123",
    DEVELOPER_LOGIN: "developer_bootstrap",
    DEVELOPER_PASSWORD: "developer-password-123"
  });

  const server = require("./account-api");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object" && address.port === port);
    const base = "http://127.0.0.1:" + port;
    const request = async (route, method = "GET", body, token = null) => {
      const response = await fetch(base + route, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: "Bearer " + token } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: response.status, data: await response.json() };
    };

    const status = await request("/api/auth/registration-status");
    assert.equal(status.status, 200);
    assert.equal(status.data.registrationCodesConfigured.player, true);
    assert.equal(status.data.playerRegistrationOpen, true);
    assert.equal(status.data.allConfigured, true, "ordinary player registration must remain available without privileged codes");
    assert.equal(status.data.privilegedCodesConfigured, true);

    const creatorLogin = await request("/api/auth/login", "POST", {
      login: "creator_bootstrap",
      password: "creator-password-123"
    });
    const developerLogin = await request("/api/auth/login", "POST", {
      login: "developer_bootstrap",
      password: "developer-password-123"
    });
    assert.equal(creatorLogin.status, 200);
    assert.equal(developerLogin.status, 200);
    const creatorSetup = await request("/api/auth/complete-setup", "POST", {
      nickname: "Creator_Test",
      login: "creator_owner",
      newPassword: "creator-final-password-123",
      repeatPassword: "creator-final-password-123"
    }, creatorLogin.data.token);
    const developerSetup = await request("/api/auth/complete-setup", "POST", {
      nickname: "Developer_Test",
      login: "developer_user",
      newPassword: "developer-final-password-123",
      repeatPassword: "developer-final-password-123"
    }, developerLogin.data.token);
    assert.equal(creatorSetup.status, 200);
    assert.equal(developerSetup.status, 200);

    // Legacy PLAYER_LOGIN/PLAYER_PASSWORD values must not create or gate a
    // shared player account anymore.
    const legacyLogin = await request("/api/auth/login", "POST", {
      login: "legacy_player",
      password: "legacy-player-password-123"
    });
    assert.equal(legacyLogin.status, 401);

    const player = await request("/api/auth/register-account", "POST", {
      nickname: "Test_Player",
      login: "player_test",
      newPassword: "player-password-123",
      repeatPassword: "player-password-123"
    });
    assert.equal(player.status, 201);
    assert.equal(player.data.user.role, "player");
    assert.equal(player.data.user.login, "player_test");
    assert.ok(player.data.token);

    const login = await request("/api/auth/login", "POST", {
      login: "player_test",
      password: "player-password-123"
    });
    assert.equal(login.status, 200);
    assert.equal(login.data.user.role, "player");

    const duplicateCreator = await request("/api/auth/register-account", "POST", {
      accessLogin: "creator_bootstrap",
      accessPassword: "creator-password-123",
      nickname: "Second_Creator",
      login: "second_creator",
      newPassword: "second-creator-password-123",
      repeatPassword: "second-creator-password-123"
    });
    assert.equal(duplicateCreator.status, 409, "the system must keep a single creator account");

    const creatorAccounts = await request("/api/creator/accounts", "GET", undefined, creatorLogin.data.token);
    assert.equal(creatorAccounts.status, 200);
    const developerAccount = creatorAccounts.data.accounts.find(account => account.role === "developer");
    const creatorAccount = creatorAccounts.data.accounts.find(account => account.role === "creator");
    assert.ok(developerAccount && creatorAccount, "bootstrap staff accounts should be visible to the creator");

    const developerDeleteAttempt = await request("/api/developer/accounts/" + developerAccount.id + "/delete", "POST", {}, developerLogin.data.token);
    assert.equal(developerDeleteAttempt.status, 403, "developers must not delete staff accounts");

    const playerDeleteAttempt = await request("/api/creator/accounts/" + player.data.user.id + "/delete", "POST", {}, creatorLogin.data.token);
    assert.equal(playerDeleteAttempt.status, 409, "the staff deletion endpoint must not delete player accounts");

    const creatorDeleteAttempt = await request("/api/creator/accounts/" + creatorAccount.id + "/delete", "POST", {}, creatorLogin.data.token);
    assert.equal(creatorDeleteAttempt.status, 409, "the creator account must be protected from deletion");

    const creatorDeleteDeveloper = await request("/api/creator/accounts/" + developerAccount.id + "/delete", "POST", {}, creatorLogin.data.token);
    assert.equal(creatorDeleteDeveloper.status, 200, "the creator must be able to delete a developer account");

    const attemptedLegacyCode = await request("/api/auth/register-account", "POST", {
      accessLogin: "legacy_player",
      accessPassword: "legacy-player-password-123",
      nickname: "Another_Player",
      login: "another_player",
      newPassword: "another-password-123",
      repeatPassword: "another-password-123"
    });
    assert.equal(attemptedLegacyCode.status, 401, "legacy player credentials must not act as a shared registration code");

    console.log("Account API self-registration tests passed.");
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
