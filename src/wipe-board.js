import {readFileSync} from 'node:fs';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  ContainerBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder,
  MessageFlags, RESTJSONErrorCodes, TextDisplayBuilder,
} from 'discord.js';
import {PNG} from 'pngjs';

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const week = 7 * day;
const moscowOffset = 3 * hour;
const bannerName = 'friday-x2-banner.webp';
const bannerPath = fileURLToPath(new URL(`./assets/${bannerName}`, import.meta.url));
const minute = 60_000;
const progressTrack = PNG.sync.read(readFileSync(new URL('./assets/wipe-track.png', import.meta.url)));
const gradientStops = [
  [0, [238, 231, 243]],     // #EEE7F3
  [0.20, [227, 157, 220]],  // #E39DDC
  [0.45, [244, 70, 203]],   // #F446CB
  [0.68, [217, 47, 160]],   // #D92FA0
  [0.85, [154, 93, 163]],   // #9A5DA3
  [1, [90, 47, 95]],       // #5A2F5F
];
const moscowDate = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric',
});

export const wipeServer = {name: 'Friday x2', weekday: 5, time: '17:00'};

export function nextWipe(now = Date.now()) {
  const moscow = new Date(now + moscowOffset);
  const daysUntilFriday = (wipeServer.weekday - moscow.getUTCDay() + 7) % 7;
  const [hours, minutes] = wipeServer.time.split(':').map(Number);
  const friday = Date.UTC(
    moscow.getUTCFullYear(), moscow.getUTCMonth(), moscow.getUTCDate() + daysUntilFriday,
    hours, minutes,
  ) - moscowOffset;
  return friday <= now ? friday + week : friday;
}

export function wipeProgress(now, wipeAt = nextWipe(now)) {
  return 1 - (wipeAt - now) / week;
}

function countdown(ms) {
  const minutes = Math.ceil(ms / minute);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return [days && `${days} дн.`, hours && `${hours} ч.`, minutes % 60 && `${minutes % 60} мин.`]
    .filter(Boolean).join(' ');
}

export function renderWipeProgress(fraction) {
  const {width, height, data} = progressTrack;
  const start = 188;
  const trackWidth = 704 - start;
  const fillWidth = Math.round(trackWidth * Math.max(0, Math.min(1, fraction)));
  const png = new PNG({width, height});
  data.copy(png.data);
  const rowOpacity = [0.35, 0.85, 1, 1, 0.85, 0.35];

  for (let x = 0; x < fillWidth; x++) {
    const position = x / Math.max(fillWidth - 1, 1);
    const upperStop = gradientStops.findIndex(([stop], index) => index > 0 && position <= stop);
    const [low, from] = gradientStops[upperStop - 1];
    const [high, to] = gradientStops[upperStop];
    const mix = (position - low) / (high - low);
    for (const [row, opacity] of rowOpacity.entries()) {
      const offset = ((15 + row) * width + start + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const color = from[channel] + (to[channel] - from[channel]) * mix;
        png.data[offset + channel] = Math.round(color * opacity + data[offset + channel] * (1 - opacity));
      }
    }
  }
  return PNG.sync.write(png);
}

function media(filename, description) {
  return new MediaGalleryBuilder().addItems(
    new MediaGalleryItemBuilder().setURL(`attachment://${filename}`).setDescription(description),
  );
}

export function wipeBoardPayload(color, now, retainedBanner) {
  const wipeAt = nextWipe(now);
  const progress = wipeProgress(now, wipeAt);
  const progressName = `friday-x2-progress-${Math.floor(now / minute)}.png`;
  const text = [
    `### ${wipeServer.name}`,
    `**Ближайший вайп** · ${moscowDate.format(wipeAt)} в **${wipeServer.time} МСК**`,
    `**До вайпа** · ${countdown(wipeAt - now)}`,
  ].join('\n');
  const card = new ContainerBuilder().setAccentColor(color)
    .addMediaGalleryComponents(media(bannerName, 'Зимний баннер DeadLockRust'))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
    .addMediaGalleryComponents(media(progressName, `С прошлого вайпа прошло ${Math.floor(progress * 100)}% недели`));
  const files = [{attachment: renderWipeProgress(progress), name: progressName}];
  if (!retainedBanner) files.unshift({attachment: bannerPath, name: bannerName});
  return {
    components: [card],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: {parse: []},
    files,
    ...(retainedBanner && {attachments: [{id: retainedBanner.id}]}),
  };
}

export function createWipeBoard(client, color) {
  const configuredChannel = process.env.WIPE_CHANNEL_ID?.trim();
  const statePath = resolve(process.env.WIPE_STATE_PATH?.trim() || '.wipe-board.json');
  let message = null;
  let restored = false;
  let lastRendered = '';
  let queue = Promise.resolve();

  function enqueue(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  function bannerOf(candidate) {
    return candidate?.attachments.find(attachment => attachment.name === bannerName);
  }

  function isBoard(candidate) {
    return candidate?.author.id === client.user.id && Boolean(bannerOf(candidate));
  }

  async function findBoard(channel) {
    let before;
    do {
      const {items, hasMore} = await channel.messages.fetchPins({before});
      const pinned = items.find(item => isBoard(item.message));
      if (pinned) return pinned.message;
      before = hasMore ? items.at(-1)?.pinnedTimestamp : undefined;
    } while (before);
    const recent = await channel.messages.fetch({limit: 50});
    return recent.find(isBoard) || null;
  }

  async function discoverBoard() {
    // Railway can lose local state on redeploy. Only recover our own existing card.
    const guildId = process.env.DISCORD_GUILD_ID?.trim();
    const guild = guildId ? client.guilds.cache.get(guildId)
      : client.guilds.cache.size === 1 ? client.guilds.cache.first() : null;
    if (!guild) return null;
    const channels = guild.channels.cache.filter(channel =>
      channel.isSendable() && channel.messages && /wipe|вайп/i.test(channel.name));
    if (channels.size !== 1) return null;
    return findBoard(channels.first());
  }

  async function restore() {
    if (restored) return;
    let saved;
    try {
      saved = JSON.parse(await readFile(statePath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Не удалось прочитать состояние панели вайпов:', error.message);
    }
    const channelId = configuredChannel || saved?.channelId;
    if (channelId) {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isSendable()) throw new Error('Канал расписания недоступен.');
      if (saved?.channelId === channelId && saved.messageId) {
        try {
          const existing = await channel.messages.fetch(saved.messageId);
          if (isBoard(existing)) message = existing;
        } catch (error) {
          if (error.code !== RESTJSONErrorCodes.UnknownMessage) throw error;
        }
      }
      if (!message) message = await findBoard(channel);
    } else {
      message = await discoverBoard();
    }
    if (message && message.id !== saved?.messageId) await saveMessage();
    restored = true;
  }

  async function saveMessage() {
    const temporaryPath = `${statePath}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(statePath), {recursive: true});
      await writeFile(temporaryPath, JSON.stringify({channelId: message.channelId, messageId: message.id}));
      await rename(temporaryPath, statePath);
    } catch (error) {
      console.warn('Не удалось сохранить состояние панели вайпов:', error.message);
    }
  }

  async function update(now, force = false) {
    if (!message) return;
    const key = Math.floor(now / minute);
    if (!force && key === lastRendered) return;
    try {
      message = await message.edit(wipeBoardPayload(color, now, force ? undefined : bannerOf(message)));
      lastRendered = key;
    } catch (error) {
      if (error.code !== RESTJSONErrorCodes.UnknownMessage) throw error;
      message = null;
    }
  }

  return {
    refresh: () => enqueue(async () => {
      await restore();
      await update(Date.now());
    }),
    publish: channel => enqueue(async () => {
      await restore();
      const boardChannel = configuredChannel || message?.channelId;
      if (boardChannel && boardChannel !== channel.id) {
        throw new Error(`Запусти /setup-wipes в канале <#${boardChannel}>.`);
      }
      if (!message) message = await findBoard(channel);
      const now = Date.now();
      await update(now, true);
      if (!message) {
        message = await channel.send(wipeBoardPayload(color, now));
        lastRendered = Math.floor(now / minute);
      }
      await saveMessage();
      let pinned = message.pinned;
      if (!pinned) {
        try {
          await message.pin();
          pinned = true;
        } catch (error) {
          console.warn('Не удалось закрепить расписание вайпов:', error.message);
        }
      }
      return {url: message.url, pinned};
    }),
  };
}
