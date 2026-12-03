import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ContainerBuilder,
  EmbedBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits, RESTJSONErrorCodes,
  TextDisplayBuilder, TextInputBuilder, TextInputStyle, ThreadAutoArchiveDuration,
} from 'discord.js';

const privateReply = {flags: MessageFlags.Ephemeral, allowedMentions: {parse: []}};
const decisions = new Map([
  ['idea_approve', '✅ Одобрена'],
  ['idea_reject', '❌ Отклонена'],
]);

function voteRow(up, down) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('idea_up').setLabel(String(up)).setEmoji('✅').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('idea_down').setLabel(String(down)).setEmoji('❌').setStyle(ButtonStyle.Secondary),
  );
}

function decisionRow(disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('idea_approve').setLabel('Одобрить').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId('idea_reject').setLabel('Отклонить').setStyle(ButtonStyle.Danger).setDisabled(disabled),
  );
}

export function createIdeas(client, brand, color) {
  const votes = new Map();
  const messageUpdates = new Map();
  const inboxUpdates = new Map();

  function panel(thread) {
    const button = new ButtonBuilder().setCustomId('idea_open').setLabel('Предложить идею').setStyle(ButtonStyle.Secondary);
    const intro = new TextDisplayBuilder().setContent(
      '### Идеи и предложения\nПредложения и голосование собраны в одной ветке.',
    );
    const buttons = new ActionRowBuilder().addComponents(button);
    if (thread) {
      buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Все предложения').setURL(thread.url));
    }
    return new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(intro)
      .addActionRowComponents(buttons);
  }

  function isPanel(message) {
    return message?.author?.id === client.user.id && message.components.some(container =>
      container.components?.some(row => row.components?.some(button => button.customId === 'idea_open')),
    );
  }

  async function findPanel(channel, sourceMessage) {
    let before;
    do {
      const {items, hasMore} = await channel.messages.fetchPins({before});
      const existing = items.find(item => isPanel(item.message));
      if (existing) return existing.message;
      before = hasMore ? items.at(-1)?.pinnedTimestamp : undefined;
    } while (before);
    if (sourceMessage?.channelId === channel.id && isPanel(sourceMessage)) return sourceMessage;
    const recent = await channel.messages.fetch({limit: 50});
    return recent.find(isPanel);
  }

  async function ensureInbox(channel, sourceMessage, setup) {
    const permissions = channel.permissionsFor(client.user);
    if (!permissions?.has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.EmbedLinks,
    ])) {
      throw new Error('Проверь права бота на просмотр канала и истории, отправку сообщений в ветках и вставку ссылок.');
    }
    let starter = await findPanel(channel, sourceMessage);
    if (!starter && !setup) throw new Error('Попроси администратора выполнить /setup-ideas в канале идей.');

    // Discord assigns a thread started from a message the same ID as that message.
    let thread = starter && await client.channels.fetch(starter.id, {force: true}).catch(error => {
      if (error.code === RESTJSONErrorCodes.UnknownChannel) return null;
      throw error;
    });
    if (!thread) {
      if (!permissions.has(PermissionFlagsBits.CreatePublicThreads)) {
        throw new Error('Выдай боту право создавать публичные ветки в канале идей.');
      }
      if (!starter) {
        starter = await channel.send({components: [panel()], flags: MessageFlags.IsComponentsV2});
      }
      thread = await starter.startThread({
        name: 'Предложения', autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      }).catch(error => {
        if (error.code === RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage) {
          return client.channels.fetch(starter.id, {force: true});
        }
        throw error;
      });
    }

    const hasLink = starter.components.some(container =>
      container.components?.some(row => row.components?.some(button => button.url === thread.url)),
    );
    if (!hasLink) await starter.edit({components: [panel(thread)]});

    let pinned = starter.pinned;
    if (setup && !pinned && permissions.has(PermissionFlagsBits.PinMessages)) {
      try {
        await starter.pin();
        pinned = true;
      } catch (error) {
        console.warn('Не удалось закрепить панель идей:', error.message);
      }
    }
    return {thread, pinned};
  }

  function inbox(channel, sourceMessage, setup = false) {
    const previous = inboxUpdates.get(channel.id);
    if (previous && !setup) return previous;
    const task = (previous || Promise.resolve()).catch(() => {}).then(() => ensureInbox(channel, sourceMessage, setup));
    inboxUpdates.set(channel.id, task);
    return task.finally(() => {
      if (inboxUpdates.get(channel.id) === task) inboxUpdates.delete(channel.id);
    });
  }

  function modal() {
    const text = new TextInputBuilder().setCustomId('idea_text').setLabel('Описание идеи')
      .setPlaceholder('Опиши предложение для сервера').setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true);
    return new ModalBuilder().setCustomId('idea_modal').setTitle('Предложить идею')
      .addComponents(new ActionRowBuilder().addComponents(text));
  }

  async function publish(interaction, input) {
    await interaction.deferReply({flags: MessageFlags.Ephemeral});
    const text = input.trim();
    if (!text) return interaction.editReply({content: 'Напиши, что предлагаешь изменить.'});
    const source = interaction.channel;
    const channel = source?.isThread() ? source.parent : source;
    if (channel?.type !== ChannelType.GuildText) {
      return interaction.editReply({content: 'Предложи идею в обычном текстовом канале сервера.'});
    }

    const {thread} = await inbox(channel, interaction.message);
    const safeText = text.replace(/```/g, 'ʼʼʼ');
    const embed = new EmbedBuilder().setColor(color).setTitle('Идея')
      .setDescription(`\`\`\`\n${safeText}\n\`\`\``)
      .addFields({name: 'Автор', value: `<@${interaction.user.id}>`}, {name: 'Статус', value: 'На рассмотрении'})
      .setFooter({text: brand}).setTimestamp();
    const message = await thread.send({
      embeds: [embed], components: [voteRow(0, 0), decisionRow()], allowedMentions: {parse: []},
    });
    return interaction.editReply({content: `[Предложение опубликовано](${message.url}) в ветке «Предложения».`});
  }

  async function handleButton(interaction) {
    const {customId} = interaction;
    const decision = decisions.get(customId);
    if (decision && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)
        && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageThreads)) {
      return interaction.reply({...privateReply, content: 'Решение может принять администратор или модератор веток.'});
    }
    await interaction.deferUpdate();

    const messageId = interaction.message.id;
    const update = (messageUpdates.get(messageId) || Promise.resolve()).catch(() => {}).then(async () => {
      const message = await interaction.message.fetch();
      const rows = [...message.components];
      if (decision) {
        const rowIndex = rows.findIndex(row => row.components.some(button => button.customId === customId && !button.disabled));
        if (rowIndex < 0) {
          return interaction.followUp({...privateReply, content: 'По этой идее уже принято решение.'});
        }
        const fields = message.embeds[0].fields.map(field => field.name === 'Статус'
          ? {...field, value: `${decision} · <@${interaction.user.id}>`}
          : field);
        const embed = EmbedBuilder.from(message.embeds[0]).setFields(fields);
        rows[rowIndex] = decisionRow(true);
        await message.edit({embeds: [embed], components: rows, allowedMentions: {parse: []}});
        return interaction.followUp({...privateReply, content: `${decision}. Решение сохранено в карточке идеи.`});
      }

      const rowIndex = rows.findIndex(row => row.components.some(button => button.customId === customId));
      if (rowIndex < 0) return;
      const currentVotes = new Map(votes.get(messageId));
      if (currentVotes.get(interaction.user.id) === customId) return;
      currentVotes.set(interaction.user.id, customId);
      const up = [...currentVotes.values()].filter(choice => choice === 'idea_up').length;
      rows[rowIndex] = voteRow(up, currentVotes.size - up);
      await message.edit({components: rows});
      votes.set(messageId, currentVotes);
    });
    messageUpdates.set(messageId, update);
    try {
      await update;
    } finally {
      if (messageUpdates.get(messageId) === update) messageUpdates.delete(messageId);
    }
  }

  return {setup: channel => inbox(channel, undefined, true), modal, publish, handleButton};
}
