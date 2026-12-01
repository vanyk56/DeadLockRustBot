import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ContainerBuilder,
  EmbedBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits,
  TextDisplayBuilder, TextInputBuilder, TextInputStyle, ThreadAutoArchiveDuration,
} from 'discord.js';

const privateReply = {flags: MessageFlags.Ephemeral, allowedMentions: {parse: []}};
const decisions = new Map([
  ['idea_approve', '✅ Одобрена'],
  ['idea_reject', '❌ Отклонена'],
]);

function voteRow(up, down) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('idea_up').setLabel(String(up)).setEmoji('👍').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('idea_down').setLabel(String(down)).setEmoji('👎').setStyle(ButtonStyle.Secondary),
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

  function panel() {
    const button = new ButtonBuilder().setCustomId('idea_open').setLabel('Предложить идею').setStyle(ButtonStyle.Secondary);
    const intro = new TextDisplayBuilder().setContent(
      '### Идеи и предложения\nПредложи улучшение для сервера. Бот создаст ветку для обсуждения и голосования.',
    );
    return new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(intro)
      .addActionRowComponents(new ActionRowBuilder().addComponents(button));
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

    const botPermissions = channel.permissionsFor(client.user);
    if (!botPermissions?.has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.CreatePublicThreads,
      PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.PinMessages,
    ])) {
      return interaction.editReply({
        content: 'Проверь права бота на просмотр канала и истории, отправку сообщений в канале и ветках, создание публичных веток, вставку ссылок и закрепление.',
      });
    }

    const safeText = text.replace(/```/g, 'ʼʼʼ');
    const embed = new EmbedBuilder().setColor(color).setTitle('Идея')
      .setDescription(`\`\`\`\n${safeText}\n\`\`\``)
      .addFields({name: 'Автор', value: `<@${interaction.user.id}>`})
      .setFooter({text: brand}).setTimestamp();
    const starter = await channel.send({embeds: [embed], allowedMentions: {parse: []}});
    const title = Array.from(text.replace(/\s+/gu, ' '));
    let thread;
    let message;
    try {
      thread = await starter.startThread({
        name: `Идея · ${title.slice(0, 40).join('')}${title.length > 40 ? '…' : ''}`,
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      });
      const threadEmbed = EmbedBuilder.from(embed).addFields({name: 'Статус', value: 'На рассмотрении'});
      message = await thread.send({
        embeds: [threadEmbed], components: [voteRow(0, 0), decisionRow()], allowedMentions: {parse: []},
      });
    } catch (error) {
      try {
        if (thread) await thread.delete('Не удалось опубликовать идею');
        await starter.delete();
      } catch (cleanupError) {
        console.warn('Не удалось убрать незавершённую публикацию идеи:', cleanupError.message);
      }
      throw error;
    }
    const discussion = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Открыть обсуждение').setURL(thread.url);
    await starter.edit({components: [new ActionRowBuilder().addComponents(discussion)]}).catch(error => {
      console.warn('Не удалось добавить кнопку обсуждения к идее:', error.message);
    });
    try {
      await message.pin();
    } catch (error) {
      console.warn('Не удалось закрепить идею:', error.message);
      return interaction.editReply({content: `Ветка <#${thread.id}> создана. Проверь право бота закреплять сообщения.`});
    }
    return interaction.editReply({content: `Идея закреплена в ветке <#${thread.id}>. Там можно её обсудить.`});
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

  return {panel, modal, publish, handleButton};
}
