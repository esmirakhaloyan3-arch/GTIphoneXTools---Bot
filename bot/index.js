require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  ModalBuilder,
  PermissionsBitField,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle
} = require("discord.js");

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const OWNER_ID = process.env.BOT_OWNER_ID || "1424314972795830282";
const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const PENDING_FILE = path.join(DATA_DIR, "pending.json");
const updates = require("./updates");
const rolePanel = require("./role-panel");
const applications = require("./applications");
const recruitment = require("./recruitment");
const interview = require("./auto-interview");
// A stale GITHUB_REPOSITORY (e.g. the old bkiki7784-ux/Tools) is remapped to the target repo.
const GITHUB_REPO = updates.resolveRepo(process.env.GITHUB_REPOSITORY || process.env.GITHUB_REPO);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const github = updates.makeGitHub({ repo: GITHUB_REPO, token: GITHUB_TOKEN });
const RELEASE_POLL_MS = 90_000;
const RUN_POLL_MS = Number(process.env.RUN_POLL_MS || 15_000);
const RUN_MAX_MS = 75 * 60_000;
const publishing = new Set();
const pendingNews = new Map();
let updateInProgress = false;

if (!TOKEN || !CLIENT_ID) {
  console.error("Missing DISCORD_BOT_TOKEN or DISCORD_CLIENT_ID in environment.");
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const temp = file + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}

let config = readJson(CONFIG_FILE, { guildId: null, channelId: null, reviewerRoleIds: [] });
let pending = readJson(PENDING_FILE, {});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
  partials: [Partials.Channel]
});

const commands = [
  new SlashCommandBuilder().setName("help").setDescription("Show all bot commands and how to use them").toJSON(),
  new SlashCommandBuilder().setName("menu").setDescription("Open the bot management menu").toJSON(),
  new SlashCommandBuilder().setName("update").setDescription("Build and track the latest app release").addBooleanOption(option => option.setName("force").setDescription("Build even if no app changes were detected").setRequired(false)).toJSON(),
  new SlashCommandBuilder().setName("news").setDescription("Создать официальную новость XenoCore | HQ").addStringOption(option => option.setName("title").setDescription("Заголовок новости").setMaxLength(100).setRequired(true)).addStringOption(option => option.setName("text").setDescription("Что обновлено и что важно знать пользователям").setMaxLength(3500).setRequired(true)).addChannelOption(option => option.setName("channel").setDescription("Канал публикации (необязательно)").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false)).toJSON(),
  ...rolePanel.commands,
  ...applications.commands
];

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  const names = commands.map(command => command.name);
  if (new Set(names).size !== names.length) throw new Error("Duplicate Discord slash command names: " + names.join(", "));
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  const guildIds = [...client.guilds.cache.keys()];
  for (const guildId of guildIds) {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, guildId), { body: commands });
  }
  console.log("Registered " + commands.length + " slash commands globally and in " + guildIds.length + " guild(s): " + names.map(name => "/" + name).join(", "));
}

function isOwner(userId) {
  return userId === OWNER_ID;
}