"use strict";

const path = require("node:path");
const crypto = require("node:crypto");
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, RoleSelectMenuBuilder, ChannelType, EmbedBuilder } = require("discord.js");
const stateApi = require("./interview-state");
const questions = require("./interview-questions");
const { createVoiceService } = require("./interview-voice");
const recruitment = require("./recruitment");

const OWNER_ID = process.env.BOT_OWNER_ID || "1424314972795830282";
const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "auto-interview.json");
const TICK_MS = 15_000;
const COOLDOWN_MS = 3 * 86400000;
let state = stateApi.readState(STATE_FILE), clientRef = null, callbacks = {}, timer = null, cycleRunning = false;
const decisionLocks = new Set();
const save = () => stateApi.writeState(STATE_FILE, state);
const isOwner = id => id === OWNER_ID;

// Owner alerts must never break the scheduler or hide the original interview error.
async function notifyOwner(content) {
  try {
    if (!clientRef?.users) throw new Error("Discord client is not ready.");
    const owner = await clientRef.users.fetch(OWNER_ID);
    await owner.send({
      content: String(content || "Auto Interview notification.").slice(0, 1900),
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("dm:delete:" + OWNER_ID).setLabel("🗑️").setStyle(ButtonStyle.Danger)
      )]
    });
  } catch (error) {
    console.error("Auto Interview owner notification failed:", error?.message || error);
  }
}

function panel() {
  const s = state.settings;
  const lines = [
    "**Состояние:** " + (s.enabled ? "🟢 Включён" : "🔴 Выключен"),
    "**Ожидание:** " + (s.waitingVoiceChannelId ? "<#" + s.waitingVoiceChannelId + ">" : "не настроено"),
    "**Обзвон:** " + (s.interviewVoiceChannelId ? "<#" + s.interviewVoiceChannelId + ">" : "не настроено"),
    "**Ожидание результата:** " + (s.resultVoiceChannelId ? "<#" + s.resultVoiceChannelId + ">" : "не настроено"),
    "**Отчёты:** " + (s.resultsTextChannelId ? "<#" + s.resultsTextChannelId + ">" : "не настроено"),
    "**Уведомления об обзвоне:** " + (s.notificationsTextChannelId ? "<#" + s.notificationsTextChannelId + ">" : "не настроено"),
    "**Роль кандидата:** " + (s.candidateRoleId ? "<@&" + s.candidateRoleId + ">" : "не настроена"),
    "**Assistant:** " + (s.assistantRoleId ? "<@&" + s.assistantRoleId + ">" : "не настроена"),
    "**Media:** " + (s.mediaRoleId ? "<@&" + s.mediaRoleId + ">" : "не настроена"),
    "**Следующий цикл:** " + (state.cycle.nextAt ? "<t:" + Math.floor(Date.parse(state.cycle.nextAt) / 1000) + ":F>" : "после завершения текущего цикла"),
    "**Текущий статус:** " + state.cycle.status + (state.cycle.stopReason ? " — " + state.cycle.stopReason : ""),
    "",
    "15 вопросов по роли кандидата. ИИ оценивает ответы от 0 до 15, порог 8,5. Окончательное решение принимает только руководство.",
    "Перед ответами бот запрашивает согласие на отправку голоса в OpenAI для распознавания и ИИ-оценки. Аудиофайлы на сервере не сохраняются."
  ];
  return {
    embeds: [new EmbedBuilder().setColor(0xD4AF37).setTitle("🤖 XenoCore Auto Interview").setDescription(lines.join("\n"))],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("interview:toggle").setLabel(s.enabled ? "🔴 Выключить обзвон" : "🟢 Включить обзвон").setStyle(s.enabled ? ButtonStyle.Danger : ButtonStyle.Success),
        new ButtonBuilder().setCustomId("interview:channels").setLabel("Каналы").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId("interview:roles").setLabel("Роли").setStyle(ButtonStyle.Secondary)
      ),
      new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("interview:resume").setLabel("Возобновить после сбоя").setStyle(ButtonStyle.Secondary).setDisabled(state.cycle.status !== "failed"))
    ],
    ephemeral: true
  };
}

function updatePayload(payload) { const copy = { ...payload }; delete copy.ephemeral; return copy; }

function channelPanel(page = 0) {
  const defs = [
    ["waitingVoiceChannelId", "Канал ожидания собеседования", [ChannelType.GuildVoice]],
    ["interviewVoiceChannelId", "Канал обзвона", [ChannelType.GuildVoice]],
    ["resultVoiceChannelId", "Канал ожидания результата", [ChannelType.GuildVoice]],
    ["resultsTextChannelId", "Текстовый канал результатов", [ChannelType.GuildText, ChannelType.GuildAnnouncement]],
    ["notificationsTextChannelId", "Канал уведомлений и тегов обзвона", [ChannelType.GuildText, ChannelType.GuildAnnouncement]]
  ];
  const currentPage = page === 1 ? 1 : 0;
  const visible = currentPage === 0 ? defs.slice(0, 3) : defs.slice(3);
  // Discord allows at most five ActionRows per message. Channel selects each
  // occupy a full row, so show the three voice channels and two text channels
  // on separate pages instead of adding a sixth row for navigation.
  const rows = visible.map(([key, placeholder, types]) =>
    new ActionRowBuilder().addComponents(
      new ChannelSelectMenuBuilder()
        .setCustomId("interview:channel:" + key)
        .setPlaceholder(placeholder)
        .setChannelTypes(...types)
        .setMinValues(1)
        .setMaxValues(1)
    )
  );
  const navigation = new ActionRowBuilder();
  if (currentPage === 0) {
    navigation.addComponents(
      new ButtonBuilder().setCustomId("interview:channels:next").setLabel("Далее →").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("interview:back").setLabel("В меню Auto Interview").setStyle(ButtonStyle.Secondary)
    );
  } else {
    navigation.addComponents(
      new ButtonBuilder().setCustomId("interview:channels:prev").setLabel("← Голосовые каналы").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("interview:back").setLabel("В меню Auto Interview").setStyle(ButtonStyle.Secondary)
    );
  }
  rows.push(navigation);
  const description = currentPage === 0
    ? "Страница 1/2 — выберите три голосовых канала. Затем нажмите «Далее» для текстовых каналов."
    : "Страница 2/2 — выберите канал отчётов и отдельный текстовый канал для уведомлений и упоминаний кандидатов.";
  return { content: description + " Настройки сохраняются автоматически.", components: rows, ephemeral: true };
}

function rolePanel() {
  const defs = [["candidateRoleId", "Роль «Кандидат на собеседование»"], ["assistantRoleId", "Роль «Assistant»"], ["mediaRoleId", "Роль «Media»"]];
  const rows = defs.map(([key, placeholder]) => new ActionRowBuilder().addComponents(
    new RoleSelectMenuBuilder().setCustomId("interview:role:" + key).setPlaceholder(placeholder).setMinValues(1).setMaxValues(1)
  ));
  rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("interview:back").setLabel("Назад").setStyle(ButtonStyle.Secondary)));
  return { content: "Выберите роли. При одобрении бот повторно проверит тип заявления и выдаст только соответствующую роль.", components: rows, ephemeral: true };
}

async function preflight(guild) {
  const s = state.settings;
  if (!process.env.OPENAI_API_KEY) throw new Error("В Railway не настроена переменная OPENAI_API_KEY.");
  if (!stateApi.hasRequiredSettings(s)) throw new Error("Не настроены все каналы и роли Auto Interview.");
  if (recruitment.getInterviewSettings().roleId !== s.candidateRoleId) throw new Error("Роль «Кандидат на собеседование» должна совпадать с ролью обзвона в настройках «Автоматический набор».");
  const ids = [s.waitingVoiceChannelId, s.interviewVoiceChannelId, s.resultVoiceChannelId, s.resultsTextChannelId, s.notificationsTextChannelId];
  const channels = await Promise.all(ids.map(id => guild.channels.fetch(id).catch(() => null)));
  if (channels.some(x => !x)) throw new Error("Один или несколько каналов удалены или недоступны.");
  if (channels[0].type !== ChannelType.GuildVoice || channels[1].type !== ChannelType.GuildVoice || channels[2].type !== ChannelType.GuildVoice || !channels[3].isTextBased() || !channels[4].isTextBased()) throw new Error("Выберите три голосовых канала, текстовый канал результатов и текстовый канал уведомлений.");
  if (new Set(ids).size !== ids.length) throw new Error("Для Auto Interview выберите пять разных каналов.");
  const roles = await Promise.all([s.candidateRoleId, s.assistantRoleId, s.mediaRoleId].map(id => guild.roles.fetch(id).catch(() => null)));
  if (roles.some(x => !x || x.managed)) throw new Error("Одна из ролей не найдена или управляется интеграцией.");
  if (new Set([s.candidateRoleId, s.assistantRoleId, s.mediaRoleId]).size !== 3) throw new Error("Для кандидата, Assistant и Media нужны три разные роли.");
  const me = guild.members.me || await guild.members.fetchMe();
  if (!me.permissions.has("MoveMembers") || !me.permissions.has("Connect") || !me.permissions.has("Speak") || !me.permissions.has("ManageRoles")) throw new Error("Боту нужны права «Перемещать участников», «Подключаться», «Говорить» и «Управлять ролями».");
  if (roles.some(x => x.position >= me.roles.highest.position)) throw new Error("Роли Auto Interview должны находиться ниже высшей роли бота.");
  for (const channel of channels) if (!channel.permissionsFor(me)?.has("ViewChannel")) throw new Error("У бота нет доступа к одному из каналов Auto Interview.");
  for (const voiceChannel of channels.slice(0, 3)) {
    if (!voiceChannel.permissionsFor(me)?.has("MoveMembers")) throw new Error("Bot needs Move Members in each interview voice channel.");
  }
  const interviewPerms = channels[1].permissionsFor(me);
  if (!interviewPerms?.has("Connect") || !interviewPerms.has("Speak")) throw new Error("В канале обзвона нужны права «Подключаться» и «Говорить» для бота.");
  const reportPerms = channels[3].permissionsFor(me);
  if (!reportPerms?.has("SendMessages") || !reportPerms.has("EmbedLinks") || !reportPerms.has("ReadMessageHistory")) throw new Error("В канале результатов нужны права «Отправлять сообщения», «Встраивать ссылки» и «Читать историю сообщений».");
  const notificationPerms = channels[4].permissionsFor(me);
  if (!notificationPerms?.has("SendMessages") || !notificationPerms.has("ViewChannel")) throw new Error("В канале уведомлений боту нужны права «Просматривать канал» и «Отправлять сообщения».");
  if (!roles[0].mentionable && !notificationPerms.has("MentionEveryone")) throw new Error("Чтобы тегать роль кандидатов, включите «Упоминать @everyone, @here и все роли» у бота или сделайте роль кандидатов упоминаемой.");
  if (channels[3].permissionsFor(guild.roles.everyone)?.has("ViewChannel")) throw new Error("Канал результатов должен быть закрыт для @everyone, так как содержит ответы кандидатов.");
  const reviewerIds = callbacks.reviewerRoleIds || [];
  const ownerMember = await guild.members.fetch(OWNER_ID).catch(() => null);
  if (!ownerMember || !channels[3].permissionsFor(ownerMember)?.has("ViewChannel")) throw new Error("Создателю нужно выдать доступ к закрытому каналу результатов.");
  for (const roleId of reviewerIds) {
    const role = await guild.roles.fetch(roleId).catch(() => null);
    if (role && !channels[3].permissionsFor(role)?.has("ViewChannel")) throw new Error("Роль проверяющих должна иметь доступ к каналу результатов.");
  }
  return { waiting: channels[0], interview: channels[1], result: channels[2], reports: channels[3], notifications: channels[4] };
}

async function discoverExistingSettings() {
  const normalize = value => String(value || "").toLocaleLowerCase("ru-RU").replace(/[^a-zа-яё0-9]+/giu, "");
  const unique = values => values.length === 1 ? values[0] : null;
  let changed = false;
  const matches = [];
  for (const guild of clientRef.guilds.cache.values()) {
    const channels = await guild.channels.fetch().catch(() => null);
    const roles = await guild.roles.fetch().catch(() => null);
    if (!channels || !roles) continue;
    const voice = [...channels.values()].filter(ch => ch.type === ChannelType.GuildVoice);
    const textChannels = [...channels.values()].filter(ch => ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement);
    const roleList = [...roles.values()];
    const findVoice = predicate => unique(voice.filter(ch => predicate(normalize(ch.name))));
    const findText = predicate => unique(textChannels.filter(ch => predicate(normalize(ch.name))));
    const findRole = predicate => unique(roleList.filter(role => predicate(normalize(role.name))));
    const found = {
      guildId: guild.id,
      waitingVoiceChannelId: findVoice(name => name.includes("ожид") && (name.includes("собесед") || name.includes("интервью"))),
      interviewVoiceChannelId: findVoice(name => name.includes("обзвон")),
      resultVoiceChannelId: findVoice(name => name.includes("ожид") && (name.includes("результ") || name.includes("ответ"))),
      resultsTextChannelId: findText(name => name.includes("результ") && (name.includes("собесед") || name.includes("интервью") || name.includes("обзвон")) || name === "results" || name === "результаты"),
      notificationsTextChannelId: findText(name => name.includes("уведом") && (name.includes("обзвон") || name.includes("собесед") || name.includes("кандидат"))),
      candidateRoleId: (roleList.some(role => role.id === recruitment.getInterviewSettings().roleId) ? recruitment.getInterviewSettings().roleId : null) || findRole(name => name.includes("кандидат") && (name.includes("собесед") || name.includes("интервью"))),
      assistantRoleId: findRole(name => name === "assistant" || name.includes("assistant") || name.includes("ассистент")),
      mediaRoleId: findRole(name => name === "media" || name.includes("media") || name.includes("медиа"))
    };
    const score = Object.entries(found).filter(([key, value]) => key !== "guildId" && value).length;
    if (score) matches.push({ guild, found, score });
  }
  if (!matches.length) return false;
  const maxScore = Math.max(...matches.map(item => item.score));
  const topMatches = matches.filter(item => item.score === maxScore);
  if (topMatches.length !== 1) return false;
  const { found } = topMatches[0];
  for (const key of ["waitingVoiceChannelId", "interviewVoiceChannelId", "resultVoiceChannelId", "resultsTextChannelId", "notificationsTextChannelId", "candidateRoleId", "assistantRoleId", "mediaRoleId"]) {
    if (!state.settings[key] && found[key]) { state.settings[key] = found[key]; changed = true; }
  }
  if (changed) save();
  return changed;
}

async function syncCandidates() {
  const groups = new Map();
  for (const row of recruitment.getApprovedInterviewCandidates()) {
    const list = groups.get(row.userId) || [];
    list.push(row); groups.set(row.userId, list);
  }
  const previous = state.ambiguousApplications || {};
  const ambiguous = {};
  const notices = [];
  for (const [userId, rows] of groups) {
    if (rows.length > 1 || !["assistant", "media"].includes(rows[0].kind)) {
      const ids = rows.map(x => x.applicationId).sort();
      ambiguous[userId] = ids;
      const current = state.candidates[userId];
      if (current && ["queued", "absent", "needs_review"].includes(current.status)) current.status = "needs_review";
      if (JSON.stringify(previous[userId] || []) !== JSON.stringify(ids)) notices.push({ userId, guildId: rows[0].guildId, ids, unresolvedRole: rows.length === 1 });
      continue;
    }
    const row = rows[0];
    const current = state.candidates[userId];
    if (current?.status === "needs_review" && current.applicationId === row.applicationId) current.status = "queued";
    stateApi.enqueueCandidate(state, { userId: row.userId, guildId: row.guildId, kind: row.kind, applicationId: row.applicationId });
  }
  state.ambiguousApplications = ambiguous;
  save();
  if (state.settings.notificationsTextChannelId && state.settings.candidateRoleId) {
    const notify = await clientRef.channels.fetch(state.settings.notificationsTextChannelId).catch(() => null);
    if (notify?.isTextBased()) {
      for (const candidate of Object.values(state.candidates)) {
        if (!["queued", "absent"].includes(candidate.status) || state.announcedApplications[candidate.applicationId]) continue;
        try {
          await notify.send({
            content: "📣 Новый кандидат готов к обзвону: <@" + candidate.userId + ">\n<@&" + state.settings.candidateRoleId + "> — кандидат добавлен в очередь. Ожидайте приглашения в <#" + state.settings.waitingVoiceChannelId + ">.",
            allowedMentions: { parse: [], users: [candidate.userId], roles: [state.settings.candidateRoleId] }
          });
          state.announcedApplications[candidate.applicationId] = new Date().toISOString();
          save();
        } catch (error) { console.error("Auto Interview candidate notification failed:", error.message); }
      }
    }
  }
  if (notices.length && state.settings.resultsTextChannelId) {
    const channel = await clientRef.channels.fetch(state.settings.resultsTextChannelId).catch(() => null);
    if (channel?.isTextBased()) for (const notice of notices) {
      await channel.send({ content: "⚠️ Заявление кандидата ID " + notice.userId + (notice.unresolvedRole ? " не содержит подтверждённую роль Assistant или Media." : " имеет несколько одобренных направлений.") + " Автообзвон приостановлен до проверки руководством: " + notice.ids.map(id => "https://discord.com/channels/" + notice.guildId + "/" + id).join(" | "), allowedMentions: { parse: [] } });
    }
  }
}

function splitReportText(value, limit = 430) {
  let rest = String(value || "");
  if (!rest) return ["Ответ не получен."];
  const parts = [];
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(" ", limit);
    if (cut < Math.floor(limit * 0.65)) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

function reportEmbeds(result) {
  const recommendation = String(result.assessment.recommendation || (result.assessment.passedThreshold ? "Порог достигнут; можно рассмотреть заявку." : "Рекомендуется дополнительная проверка.")).slice(0, 800);
  const header = new EmbedBuilder().setColor(result.assessment.passedThreshold ? 0x2ECC71 : 0xE67E22)
    .setTitle("🤖 Auto Interview — " + result.assessment.label)
    .setDescription("**Кандидат:** <@" + result.userId + "> (" + result.userId + ")\n**Заявление:** https://discord.com/channels/" + result.guildId + "/" + result.applicationId + "\n**Результат:** " + result.assessment.total + "/15\n**Порог:** 8,5/15 — " + (result.assessment.passedThreshold ? "достигнут" : "не достигнут") + "\n**Рекомендация ИИ:** " + recommendation + "\n\nРешение принимает только руководство.")
    .addFields({ name: "Имя кандидата", value: String(result.candidateName || "Без имени").slice(0, 100) });
  const details = [];
  let fields = [], chars = 0;
  const flush = () => {
    if (!fields.length) return;
    details.push(new EmbedBuilder().setColor(0x34495E).setTitle("Полные ответы — часть " + (details.length + 1)).addFields(fields));
    fields = []; chars = 0;
  };
  result.assessment.details.forEach((item, index) => {
    const number = index + 1;
    const answerParts = splitReportText(item.answer);
    const reason = String(item.reason || "Без пояснения.").slice(0, 180);
    const questionText = String(item.question || "Вопрос").slice(0, 300);
    const firstValue = "**Вопрос:** " + questionText + "\n**Ответ:** " + answerParts[0] + "\n**Оценка:** " + item.points + "/1\n**Пояснение:** " + reason;
    const questionField = { name: "Вопрос " + number, value: firstValue };
    if (fields.length >= 5 || chars + questionField.name.length + firstValue.length > 5000) flush();
    fields.push(questionField); chars += questionField.name.length + firstValue.length;
    for (let p = 1; p < answerParts.length; p++) {
      const field = { name: "Вопрос " + number + " — продолжение ответа", value: answerParts[p] };
      if (fields.length >= 5 || chars + field.name.length + field.value.length > 5000) flush();
      fields.push(field); chars += field.name.length + field.value.length;
    }
  });
  flush();
  return { header, details };
}

async function publishResult(result) {
  const channel = await clientRef.channels.fetch(state.settings.resultsTextChannelId).catch(() => null);
  if (!channel?.isTextBased()) throw new Error("Текстовый канал результатов недоступен.");
  const report = reportEmbeds(result);
  let stage = Number(result.deliveryStage || 0);
  if (stage === 0) {
    const headerMessage = await channel.send({ embeds: [report.header], allowedMentions: { parse: [] } });
    result.headerMessageId = headerMessage.id; result.deliveryStage = 1; save(); stage = 1;
  }
  const detailIndex = stage - 1;
  if (detailIndex < report.details.length) {
    const isLast = detailIndex === report.details.length - 1;
    const payload = { embeds: [report.details[detailIndex]], allowedMentions: { parse: [] } };
    if (isLast) payload.components = [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("interview:decision:approved:" + result.id).setLabel("✅ Одобрить").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("interview:decision:rejected:" + result.id).setLabel("❌ Отказать").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId("interview:decision:reinterview:" + result.id).setLabel("🔄 Повторное собеседование").setStyle(ButtonStyle.Secondary)
    )];
    const message = await channel.send(payload);
    result.detailMessageIds = result.detailMessageIds || [];
    result.detailMessageIds.push(message.id);
    result.deliveryStage = stage + 1;
    if (isLast) {
      result.messageId = message.id; result.deliveryPending = false; result.deliveredAt = new Date().toISOString();
    }
    save();
  } else if (result.deliveryPending) {
    result.deliveryPending = false; result.deliveredAt = new Date().toISOString(); save();
  }
}
async function sendCandidateDm(userId, decision, kind) {
  try {
    const user = await clientRef.users.fetch(userId);
    const text = decision === "approved" ? "✅ Ваше собеседование в XenoCore | HQ одобрено. Вам выдана роль " + (kind === "assistant" ? "Assistant" : "Media") + "."
      : decision === "rejected" ? "❌ По итогам собеседования руководство отказало в назначении."
      : "🔄 Руководство назначило повторное собеседование. Вы будете добавлены в очередь.";
    await user.send({ content: text, components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("dm:delete:" + userId).setLabel("🗑️").setStyle(ButtonStyle.Danger))] });
  } catch (error) { console.warn("Auto Interview candidate DM could not be delivered:", error.message); }
}

async function sendAbsentPrompt(userId) {
  const candidate = state.candidates[userId];
  if (!candidate) return;
  candidate.attendConfirmedAt = null;
  candidate.attendPromptExpiresAt = Date.now() + 300000;
  save();
  try {
    const user = await clientRef.users.fetch(userId);
    await user.send({
      content: "⏳ Вас не удалось вызвать на собеседование XenoCore | HQ. Готовы пройти его сейчас? Нажмите «Я готов» в течение 5 минут и подключитесь к голосовому каналу ожидания собеседования.",
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("interview:attend:" + userId).setLabel("Я готов").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId("dm:delete:" + userId).setLabel("🗑️").setStyle(ButtonStyle.Danger)
      )]
    });
  } catch (error) { console.warn("Auto Interview absent-candidate DM could not be delivered:", error.message); }
}

async function sendConsentPrompt(candidate) {
  candidate.consentChoice = null;
  candidate.consentPromptExpiresAt = Date.now() + 60000;
  save();
  try {
    const user = await clientRef.users.fetch(candidate.userId);
    await user.send({
      content: "🔐 Перед собеседованием подтвердите согласие. Голосовые ответы будут отправлены в OpenAI для распознавания; текст ответов сохранится в закрытом отчёте для руководства. Исходные аудиофайлы бот не сохраняет. Вы можете отказаться.",
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("interview:consent:yes:" + candidate.userId).setLabel("Согласен").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId("interview:consent:no:" + candidate.userId).setLabel("Не согласен").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId("dm:delete:" + candidate.userId).setLabel("🗑️").setStyle(ButtonStyle.Secondary)
      )]
    });
    return true;
  } catch (error) {
    console.warn("Auto Interview consent DM could not be delivered:", error.message);
    return false;
  }
}

async function waitForConsent(candidate) {
  for (let waited = 0; waited < 60000; waited += 500) {
    if (candidate.consentChoice === "yes") return true;
    if (candidate.consentChoice === "no") return false;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return false;
}

async function interviewCandidate(candidate, channels, voice) {
  const guild = await clientRef.guilds.fetch(candidate.guildId);
  const member = await guild.members.fetch(candidate.userId).catch(() => null);
  if (!member || ![channels.waiting.id, channels.interview.id].includes(member.voice.channelId)) {
    stateApi.markAbsent(state, candidate.userId); save(); return { absent: true };
  }
  // The candidate only needs Connect in the interview channel to be moved
  // there. Requiring Connect in the result channel here blocked valid moves
  // before the interview even began; the bot can move them after completion.
  if (!member.permissionsIn(channels.interview).has("Connect")) {
    throw new Error("Кандидату " + candidate.userId + " запрещено подключаться к каналу обзвона. Проверьте разрешение Connect для его роли/категории.");
  }
  if (!stateApi.claimCandidate(state, candidate.userId)) return { skipped: true };
  save();
  if (member.voice.channelId !== channels.interview.id) {
    console.info("[Auto Interview] Moving candidate " + candidate.userId + " from waiting to interview channel " + channels.interview.id);
    await member.voice.setChannel(channels.interview.id, "XenoCore Auto Interview");
    console.info("[Auto Interview] Candidate " + candidate.userId + " moved successfully.");
  } else {
    console.info("[Auto Interview] Candidate " + candidate.userId + " is already in the interview channel; resuming.");
  }
  // Do not move the candidate back just because the bot's Discord voice
  // handshake failed. Keep them in the interview room and keep their queue
  // entry/answers so a retry can resume without making them wait again.
  await voice.connect(channels.interview);
  if (!candidate.consent) {
    const sent = await sendConsentPrompt(candidate);
    await voice.speak("Здравствуйте! Это автоматическое собеседование XenoCore. Я голосовой ИИ, а не человек. Проверьте личные сообщения и подтвердите или отклоните согласие. Собеседование начнётся только после вашего согласия.");
    candidate.consent = sent ? await waitForConsent(candidate) : false;
    candidate.consentDeclined = !candidate.consent;
    save();
  }
  if (candidate.consent) {
    const track = questions.getTrack(candidate.kind);
    if (!track || track.questions.length !== 15) throw new Error("Validated interview track is unavailable.");
    candidate.answers = candidate.answers || {};
    for (let i = Number(candidate.questionIndex || 0); i < track.questions.length; i++) {
      const q = track.questions[i];
      await voice.speak(q.question);
      const answer = await voice.answer(candidate.userId);
      candidate.answers[q.id] = answer || "";
      candidate.questionIndex = i + 1;
      candidate.lastAnswerSavedAt = new Date().toISOString();
      save();
    }
  }
  let assessment;
  if (candidate.consentDeclined) {
    const track = questions.getTrack(candidate.kind);
    assessment = { kind: candidate.kind, label: track.label, maxPoints: 15, passThreshold: 8.5, total: 0, passedThreshold: false, details: track.questions.map(q => ({ questionId: q.id, question: q.question, answer: "", points: 0, reason: "Согласие на обработку голосового ответа не получено.", criteria: q.criteria })), assessmentSource: "consent-declined", recommendation: "Согласие на обработку голоса не получено; требуется решение руководства." };
  } else assessment = await questions.evaluateInterviewWithAI(candidate.kind, candidate.answers || {});
  const resultId = crypto.randomUUID();
  const result = { id: resultId, userId: candidate.userId, candidateName: member.displayName, guildId: candidate.guildId, kind: candidate.kind, applicationId: candidate.applicationId, assessment, status: "pending", createdAt: new Date().toISOString(), deliveryPending: true };
  state.results[resultId] = result;
  if (!stateApi.completeCandidate(state, candidate.userId, resultId)) throw new Error("Could not complete candidate state transition.");
  save();
  await member.voice.setChannel(channels.result.id, "Interview completed; waiting for leadership decision").catch(() => {});
  await publishResult(result);
  return { completed: true, result };
}

async function runCycle(guild, channels, options = {}) {
  if (cycleRunning) return;
  cycleRunning = true;
  const voice = createVoiceService();
  try {
    const started = stateApi.beginCycle(state, Date.now(), options);
    if (!started.started) {
      if (started.reason === "empty") { state.cycle.finishedAt = new Date().toISOString(); state.cycle.nextAt = new Date(Date.now() + 2 * 3600000).toISOString(); save(); }
      return;
    }
    save();
    // Voice connection is established per candidate, only after the candidate
    // has been moved into the interview channel (see interviewCandidate).
    const absent = [];
    for (const userId of started.candidateIds) {
      if (!state.settings.enabled) break;
      const c = state.candidates[userId];
      if (!c || !["queued", "absent"].includes(c.status)) continue;
      const outcome = await interviewCandidate(c, channels, voice);
      if (outcome.absent) absent.push(userId);
    }
    if (absent.length && state.settings.enabled) {
      await channels.reports.send({ content: "⏳ Кандидаты, которых не удалось вызвать в этом цикле: " + absent.join(", ") + ". Им отправлено личное сообщение с подтверждением посещения на 5 минут.", allowedMentions: { parse: [] } });
      await Promise.all(absent.map(sendAbsentPrompt));
      for (let waited = 0; waited < 300000 && state.settings.enabled; waited += 1000) await new Promise(resolve => setTimeout(resolve, 1000));
      for (const userId of absent) {
        if (!state.settings.enabled) break;
        const c = state.candidates[userId];
        if (!c || c.status !== "absent" || !c.attendConfirmedAt || c.attendConfirmedAt > c.attendPromptExpiresAt) continue;
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member || member.voice.channelId !== channels.waiting.id) { c.attendConfirmedAt = null; save(); continue; }
        c.status = "queued"; c.attendConfirmedAt = null; save();
        await interviewCandidate(c, channels, voice);
      }
    }
    stateApi.finishCycle(state);
    if (options.candidateUserId) delete state.manualRequests[options.candidateUserId];
    if (!state.settings.enabled) state.cycle.nextAt = null;
    save();
  } catch (error) {
    stateApi.failCycle(state, error.message); save();
    const alert = "🚨 Auto Interview остановлен из-за технической ошибки. " + String(error.message).slice(0, 900) + " Сохранённые ответы оставлены в очереди. После исправления нажмите «Возобновить после сбоя».";
    await channels.reports.send({ content: alert, allowedMentions: { parse: [] } }).catch(() => {});
    await notifyOwner(alert);
    console.error("Auto Interview cycle stopped:", error);
  } finally {
    await voice.disconnect().catch(() => {});
    cycleRunning = false;
  }
}

async function tick() {
  if (!clientRef?.isReady?.() || !state.settings.enabled || cycleRunning) return;
  try {
    await syncCandidates();
    for (const result of Object.values(state.results).filter(r => r.deliveryPending && r.status === "pending")) await publishResult(result);
    if (state.cycle.status === "failed" || state.cycle.status === "running") return;
    const manual = Object.entries(state.manualRequests || {}).find(([, request]) => request && request.expiresAt > Date.now());
    if (manual) {
      const [userId] = manual;
      const candidate = state.candidates[userId];
      if (!candidate || !["queued", "absent"].includes(candidate.status)) {
        delete state.manualRequests[userId]; save();
      } else {
        const guild = await clientRef.guilds.fetch(candidate.guildId);
        const channels = await preflight(guild);
        const member = await guild.members.fetch(userId).catch(() => null);
        if (member?.voice.channelId === channels.waiting.id) {
          await runCycle(guild, channels, { force: true, candidateUserId: userId });
          return;
        }
        return;
      }
    }
    for (const [userId, request] of Object.entries(state.manualRequests || {})) {
      if (request && request.expiresAt <= Date.now()) { delete state.manualRequests[userId]; save(); }
    }
    const due = !state.cycle.nextAt || Date.now() >= Date.parse(state.cycle.nextAt);
    if (!due) return;
    const guildIds = [...new Set(Object.values(state.candidates).filter(c => ["queued", "absent"].includes(c.status)).map(c => c.guildId))];
    if (!guildIds.length) return;
    if (guildIds.length > 1) throw new Error("Auto Interview supports one configured Discord server at a time; multiple candidate guilds were found.");
    const guild = await clientRef.guilds.fetch(guildIds[0]);
    const channels = await preflight(guild);
    await runCycle(guild, channels);
  } catch (error) {
    const message = String(error.message || error).slice(0, 900);
    if (state.lastSchedulerAlert !== message || Date.now() - Number(state.lastSchedulerAlertAt || 0) > 3600000) {
      state.lastSchedulerAlert = message; state.lastSchedulerAlertAt = Date.now(); save();
      await notifyOwner("⚠️ Auto Interview не может запустить цикл: " + message);
    }
    console.error("Auto Interview scheduler error:", error);
  }
}

async function handle(interaction) {
  const id = String(interaction.customId || "");
  if (!id.startsWith("interview:")) return false;
  if (id.startsWith("interview:attend:")) {
    const userId = id.split(":")[2];
    if (interaction.user.id !== userId) { await interaction.deferUpdate(); return true; }
    const candidate = state.candidates[userId];
    if (!candidate || candidate.status !== "absent" || !candidate.attendPromptExpiresAt || Date.now() > candidate.attendPromptExpiresAt) {
      await interaction.update({ content: "⏰ Время подтверждения истекло или вызов уже закрыт.", components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("dm:delete:" + userId).setLabel("🗑️").setStyle(ButtonStyle.Danger))] });
      return true;
    }
    candidate.attendConfirmedAt = Date.now(); save();
    await interaction.update({ content: "✅ Подтверждение получено. Подключитесь к голосовому каналу ожидания собеседования. Бот проверит ваше присутствие до истечения 5 минут.", components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("dm:delete:" + userId).setLabel("🗑️").setStyle(ButtonStyle.Danger))] });
    return true;
  }
  if (id.startsWith("interview:consent:")) {
    const [, , choice, userId] = id.split(":");
    if (interaction.user.id !== userId) { await interaction.deferUpdate(); return true; }
    const candidate = state.candidates[userId];
    if (!["yes", "no"].includes(choice) || !candidate || candidate.status !== "interviewing" || !candidate.consentPromptExpiresAt || Date.now() > candidate.consentPromptExpiresAt) {
      await interaction.update({ content: "⏰ Запрос согласия уже закрыт.", components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("dm:delete:" + userId).setLabel("🗑️").setStyle(ButtonStyle.Danger))] });
      return true;
    }
    candidate.consentChoice = choice;
    candidate.consent = choice === "yes";
    candidate.consentDeclined = choice === "no";
    save();
    await interaction.update({
      content: choice === "yes" ? "✅ Согласие получено. Собеседование начнётся." : "❌ Вы отказались от обработки голоса. Руководство получит уведомление.",
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("dm:delete:" + userId).setLabel("🗑️").setStyle(ButtonStyle.Danger))]
    });
    return true;
  }
  if (!isOwner(interaction.user.id) && !id.startsWith("interview:decision:")) {
    await interaction.reply({ content: "Настраивать и запускать Auto Interview может только Создатель.", ephemeral: true }); return true;
  }
  if (id === "interview:toggle") {
    if (!state.settings.enabled) {
      try { await preflight(interaction.guild); }
      catch (error) { await interaction.reply({ content: "❌ Не удалось включить обзвон: " + error.message, ephemeral: true }); return true; }
      state.settings.enabled = true; state.cycle.nextAt = new Date().toISOString();
    } else state.settings.enabled = false;
    save(); await interaction.update(updatePayload(panel())); tick().catch(console.error); return true;
  }
  if (id === "interview:channels") { await interaction.reply(channelPanel()); return true; }
  if (id === "interview:roles") { await interaction.reply(rolePanel()); return true; }
  if (id === "interview:channels:next") { await interaction.update(updatePayload(channelPanel(1))); return true; }
  if (id === "interview:channels:prev") { await interaction.update(updatePayload(channelPanel(0))); return true; }
  if (id === "interview:back") { await interaction.update(updatePayload(panel())); return true; }
  if (id === "interview:resume") {
    if (state.cycle.status !== "failed") { await interaction.reply({ content: "Нет остановленного цикла.", ephemeral: true }); return true; }
    if (!stateApi.resumeAfterFailure(state)) { await interaction.reply({ content: "Не удалось возобновить цикл. Проверьте, включён ли обзвон.", ephemeral: true }); return true; }
    save(); await interaction.update(updatePayload(panel())); tick().catch(console.error); return true;
  }
  if (interaction.isChannelSelectMenu() && id.startsWith("interview:channel:")) {
    const key = id.split(":")[2];
    if (!["waitingVoiceChannelId", "interviewVoiceChannelId", "resultVoiceChannelId", "resultsTextChannelId", "notificationsTextChannelId"].includes(key)) { await interaction.reply({ content: "Неизвестный параметр канала.", ephemeral: true }); return true; }
    const channel = await interaction.guild.channels.fetch(interaction.values[0]).catch(() => null);
    if (!channel || (["resultsTextChannelId", "notificationsTextChannelId"].includes(key) ? !channel.isTextBased() : !channel.isVoiceBased())) { await interaction.reply({ content: "Выбран канал неподходящего типа.", ephemeral: true }); return true; }
    state.settings[key] = channel.id; save(); await interaction.update(updatePayload(channelPanel(["resultsTextChannelId", "notificationsTextChannelId"].includes(key) ? 1 : 0))); return true;
  }
  if (interaction.isRoleSelectMenu() && id.startsWith("interview:role:")) {
    const key = id.split(":")[2];
    if (!["candidateRoleId", "assistantRoleId", "mediaRoleId"].includes(key)) { await interaction.reply({ content: "Неизвестный параметр роли.", ephemeral: true }); return true; }
    const role = await interaction.guild.roles.fetch(interaction.values[0]).catch(() => null);
    const me = interaction.guild.members.me || await interaction.guild.members.fetchMe();
    if (!role || role.managed || role.position >= me.roles.highest.position || !me.permissions.has("ManageRoles")) { await interaction.reply({ content: "Бот не может управлять этой ролью. Проверьте право «Управлять ролями» и иерархию.", ephemeral: true }); return true; }
    state.settings[key] = role.id;
    if (key === "candidateRoleId") recruitment.setInterviewCandidateRole(role.id);
    save(); await interaction.update(updatePayload(rolePanel())); return true;
  }
  if (id.startsWith("interview:decision:")) {
    const [, , decision, resultId] = id.split(":");
    if (!["approved", "rejected", "reinterview"].includes(decision) || !callbacks.isReviewer?.(interaction)) { await interaction.reply({ content: "Недостаточно прав для решения по собеседованию.", ephemeral: true }); return true; }
    if (decisionLocks.has(resultId)) { await interaction.reply({ content: "Это решение уже обрабатывается.", ephemeral: true }); return true; }
    const result = state.results[resultId];
    if (!result || result.status !== "pending" || result.guildId !== interaction.guildId) { await interaction.reply({ content: "Отчёт уже обработан или недоступен.", ephemeral: true }); return true; }
    if (decision === "reinterview" && Date.now() - Date.parse(result.createdAt) < COOLDOWN_MS) { await interaction.reply({ content: "Повторное собеседование возможно только через 3 дня после предыдущего.", ephemeral: true }); return true; }
    const member = await interaction.guild.members.fetch(result.userId).catch(() => null);
    if (!member) { await interaction.reply({ content: "Кандидат больше не состоит на сервере.", ephemeral: true }); return true; }
    const verifiedApplication = recruitment.getApprovedInterviewCandidates().find(x => x.userId === result.userId && x.guildId === result.guildId && x.applicationId === result.applicationId && x.kind === result.kind);
    if (!verifiedApplication) { await interaction.reply({ content: "Не удалось повторно подтвердить тип заявления кандидата. Роль не выдана; требуется ручная проверка.", ephemeral: true }); return true; }
    const correctRoleId = stateApi.roleForKind(state.settings, result.kind);
    if (decision === "approved") {
      const role = correctRoleId && await interaction.guild.roles.fetch(correctRoleId).catch(() => null);
      const bot = interaction.guild.members.me || await interaction.guild.members.fetchMe();
      if (!role || role.managed || role.position >= bot.roles.highest.position || !bot.permissions.has("ManageRoles")) { await interaction.reply({ content: "Нельзя выдать правильную роль. Проверьте настройки и иерархию ролей.", ephemeral: true }); return true; }
    }
    decisionLocks.add(resultId);
    try {
      if (decision !== "reinterview" && state.settings.candidateRoleId) await member.roles.remove(state.settings.candidateRoleId, "Auto Interview decision");
      if (decision === "approved") await member.roles.add(correctRoleId, "Auto Interview approved by leadership");
      const outcome = stateApi.decideResult(state, resultId, decision, interaction.user.id);
      if (!outcome.ok) throw new Error(outcome.reason);
      save();
      await interaction.update({ content: "Решение сохранено: **" + (decision === "approved" ? "одобрено" : decision === "rejected" ? "отказ" : "повторное собеседование") + "**.", embeds: interaction.message.embeds, components: [] });
      await sendCandidateDm(result.userId, decision, result.kind);
    } catch (error) { await interaction.reply({ content: "Не удалось применить решение: " + error.message, ephemeral: true }).catch(() => {}); }
    finally { decisionLocks.delete(resultId); }
    return true;
  }
  return false;
}

async function handleMessage(message) {
  if (!message || message.author?.bot || !message.guild || !message.mentions?.users?.has(clientRef?.user?.id)) return false;
  const content = String(message.content || "").toLocaleLowerCase("ru-RU");
  if (!content.includes("обзвон") || !/(сейчас|прямо сейчас|можешь|можно|проведи|срочно|раньше)/u.test(content)) return false;
  if (!state.settings.enabled) {
    await message.reply("Сейчас автоматический обзвон выключен. Попросите Создателя включить его.");
    return true;
  }
  await syncCandidates();
  const candidate = state.candidates[message.author.id];
  const approved = recruitment.getApprovedInterviewCandidates().some(row => row.userId === message.author.id && row.guildId === message.guild.id && row.applicationId === candidate?.applicationId);
  if (!candidate || !approved || !["queued", "absent"].includes(candidate.status)) {
    await message.reply("Я не нашёл для вас активную одобренную заявку на собеседование. Сначала подайте заявку и дождитесь её одобрения.");
    return true;
  }
  if (cycleRunning || state.cycle.status === "running" || state.cycle.status === "failed") {
    await message.reply("Сейчас обзвон занят или остановлен после сбоя. Попробуйте позже.");
    return true;
  }
  if (state.manualRequests[message.author.id]?.expiresAt > Date.now()) {
    await message.reply("Ваш запрос уже принят. Подключитесь к каналу ожидания: <#" + state.settings.waitingVoiceChannelId + ">.");
    return true;
  }
  state.manualRequests[message.author.id] = { requestedAt: Date.now(), expiresAt: Date.now() + 10 * 60 * 1000 };
  save();
  await message.reply("✅ Да, могу провести обзвон раньше расписания. Подключитесь к голосовому каналу ожидания <#" + state.settings.waitingVoiceChannelId + ">. Когда вы подключитесь, я приглашу вас на собеседование.");
  const notify = await clientRef.channels.fetch(state.settings.notificationsTextChannelId).catch(() => null);
  if (notify?.isTextBased()) await notify.send({
    content: "⏩ <@" + message.author.id + "> запросил досрочный обзвон и ожидает в <#" + state.settings.waitingVoiceChannelId + ">.",
    allowedMentions: { parse: [], users: [message.author.id] }
  }).catch(error => console.error("Manual interview notification failed:", error.message));
  return true;
}

function start(client, options = {}) {
  clientRef = client; callbacks = options;
  if (!state.settings.candidateRoleId && recruitment.getInterviewSettings().roleId) { state.settings.candidateRoleId = recruitment.getInterviewSettings().roleId; save(); }
  if (state.cycle.status === "running") { stateApi.failCycle(state, "Bot restarted during an active interview.", Date.now()); save(); }
  if (timer) clearInterval(timer);
  timer = setInterval(() => tick().catch(error => console.error("Auto Interview tick:", error)), TICK_MS);
  discoverExistingSettings().then(() => tick()).catch(error => console.error("Auto Interview settings discovery:", error));
}

module.exports = { handle, handleMessage, panel, channelPanel, start, tick, getState: () => state };
