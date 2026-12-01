import {ChannelType, OverwriteType, PermissionFlagsBits} from 'discord.js';

export const statsInterval = 5 * 60_000;
const statsCategoryName = '📊 DS SERVER STATS 📊';
const categoryNames = new Set(['DS SERVER STATS', 'DC SERVER STATS', 'DISCORD SERVER STATS']);
const reason = 'Счётчики участников Discord';

function boldSerif(name) {
  return name.replace(/[A-Za-z0-9]/g, character => {
    const code = character.codePointAt(0);
    if (code >= 97) return String.fromCodePoint(0x1d41a + code - 97);
    if (code >= 65) return String.fromCodePoint(0x1d400 + code - 65);
    return String.fromCodePoint(0x1d7ce + code - 48);
  });
}

function isStatsCategory(channel) {
  return channel.type === ChannelType.GuildCategory
    && categoryNames.has(channel.name.normalize('NFKC').toUpperCase().replace(/[^A-Z]+/g, ' ').trim());
}

function findCounter(channels, category, label) {
  const pattern = new RegExp(`^[^a-z0-9]*${label}\\s*(?::|$)`, 'i');
  return channels.find(channel => channel.type === ChannelType.GuildVoice
    && channel.parentId === category.id && pattern.test(channel.name.normalize('NFKC')));
}

function counterPermissions(category, guildId) {
  const connect = PermissionFlagsBits.Connect;
  const overwrites = category.permissionOverwrites.cache.map(({id, type, allow, deny}) => ({
    id, type, allow: allow.bitfield & ~connect,
    deny: id === guildId ? deny.bitfield | connect : deny.bitfield,
  }));
  if (!overwrites.some(({id}) => id === guildId)) {
    overwrites.push({id: guildId, type: OverwriteType.Role, deny: connect});
  }
  return overwrites;
}

export function createServerStats(client, configuredGuildId) {
  const pending = new Map();

  async function sync(guild, setup) {
    const channels = await guild.channels.fetch();
    let category = channels.find(isStatsCategory);
    if (!category && !setup) return;

    const totals = await client.guilds.fetch({guild: guild.id, force: true, withCounts: true});
    if (!category) {
      if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
        throw new Error('Выдай боту право «Управлять каналами», чтобы создать категорию.');
      }
      category = await guild.channels.create({name: boldSerif(statsCategoryName), type: ChannelType.GuildCategory, reason});
    }

    const categoryName = boldSerif(category.name.normalize('NFKC'));
    if (category.name !== categoryName && category.permissionsFor(client.user)?.has(PermissionFlagsBits.ManageChannels)) {
      await category.setName(categoryName, reason).catch(error => {
        console.warn(`Не удалось оформить категорию счётчиков Discord (${category.id}): ${error.message}`);
      });
    }

    const counters = [
      {label: 'MEMBERS', count: guild.memberCount ?? totals.approximateMemberCount},
      {label: 'ONLINE', count: totals.approximatePresenceCount},
    ];
    const results = await Promise.allSettled(counters.map(async ({label, count}) => {
      const current = findCounter(channels, category, label);
      if (current) {
        const name = boldSerif(Number.isInteger(count) ? `${label}: ${count}` : current.name.normalize('NFKC'));
        if (current.name === name) return current;
        if (!current.permissionsFor(client.user)?.has(PermissionFlagsBits.ManageChannels)) {
          throw new Error(`Выдай боту право «Управлять каналами» в канале ${label}.`);
        }
        return current.setName(name, reason);
      }
      if (!setup) return null;
      if (!category.permissionsFor(client.user)?.has(PermissionFlagsBits.ManageChannels)) {
        throw new Error(`Выдай боту право «Управлять каналами» в категории ${category.name}.`);
      }
      return guild.channels.create({
        name: boldSerif(`${label}: ${Number.isInteger(count) ? count : '—'}`),
        type: ChannelType.GuildVoice,
        parent: category.id,
        permissionOverwrites: counterPermissions(category, guild.id),
        reason,
      });
    }));

    const errors = results.filter(result => result.status === 'rejected');
    if (errors.length) throw new Error(errors.map(result => result.reason.message).join(' '));
    return results.map(result => result.value);
  }

  function run(guild, setup = false) {
    const previous = pending.get(guild.id);
    if (previous && !setup) return previous;
    const task = (previous || Promise.resolve()).catch(() => {}).then(() => sync(guild, setup));
    pending.set(guild.id, task);
    return task.finally(() => {
      if (pending.get(guild.id) === task) pending.delete(guild.id);
    });
  }

  async function refresh() {
    const guilds = client.guilds.cache.filter(guild => guild.available && (
      configuredGuildId ? guild.id === configuredGuildId : guild.channels.cache.some(isStatsCategory)
    ));
    await Promise.all(guilds.map(guild => run(guild).catch(error => {
      console.warn(`Не удалось обновить счётчики Discord (${guild.id}): ${error.message}`);
    })));
  }

  return {refresh, setup: guild => run(guild, true)};
}
