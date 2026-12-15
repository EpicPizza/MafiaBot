import { Command } from "commander";
import { ApplicationCommandType, ChannelType, CommandInteraction, ContextMenuCommandBuilder, ContextMenuCommandInteraction, SlashCommandBuilder, SlashCommandStringOption, WebhookClient } from "discord.js";
import { Data, Event } from '../discord';
import { ReactionCommand } from '../discord';
import { TextCommand } from '../discord';
import { archiveMessage } from "../utils/archive";
import { firebaseAdmin } from "../utils/firebase";
import { gameRef, getGameByID, getGameSetup } from "../utils/mafia/games";
import { getUser } from "../utils/mafia/user";
import { getSetup } from "../utils/setup";
import { purgeMessage } from "../utils/mafia/tracking";
import { getWebhook } from "../utils/webhook";
import { findCommandGame } from "../utils/mafia/context";

module.exports = {
    data: [
        {
            type: 'context',
            name: 'context-Note',
            command: new ContextMenuCommandBuilder()
                .setName('Note')
                .setType(ApplicationCommandType.Message)
        },
        {
            type: 'text',
            name: 'text-note',
            command: () => {
                return new Command()
                    .name('note')
                    .description('Note a message to send to your DM or mafia chat. Can be accessed in the apps section of message options. Set whether to send a note to your DM channel or mafia chat. Must be run in your dead chat DM.')
                    .option('-s, --send <where>', 'where to send dm (mafia, DM)');
            }
        },
        {   
            type: 'slash',
            name: 'slash-note',
            command: new SlashCommandBuilder()
                .setName('note')
                .setDescription('Select where to send notes.')
                .addStringOption(new SlashCommandStringOption()
                    .setName('send')
                    .setDescription('DM for your dead chat dm, or Mafia for mafia chat.')
                    .setRequired(true)
                    .addChoices(
                        { name: 'DM', value: 'DM' },
                        { name: 'mafia', value: 'mafia' },
                    )
                )
        },
        {
            type: 'reaction',
            name: 'reaction-note',
            command: '📝'
        }
    ] satisfies Data[],

    execute: async function(interaction: Event<ContextMenuCommandInteraction | TextCommand | CommandInteraction | ReactionCommand>) {
        interaction.inInstance();

        const setup = interaction.instance.setup;
        
        if(interaction.type == 'reaction' && interaction.message.guild?.id != setup.primary.guild.id) return;
        if(interaction.type != "text" && interaction.type != 'reaction') await interaction.deferReply({ ephemeral: true });

        const ctx = await findCommandGame(interaction);
        const global = ctx?.state;

        const user = await getUser(interaction.user.id, interaction.instance);
        if(ctx == undefined || global == undefined || user == undefined) {
            if(interaction.type == 'reaction') {
                return;
            } else {
                throw new Error("You're not in this game!");
            }
        }

        const player = global.players.find(p => p.id == user.id);
        const coach = player == undefined
            ? (await gameRef(interaction.instance, ctx.game.id).collection('coaches').doc(user.id).get()).data() as { channel: string, player?: string | null } | undefined
            : undefined;

        if(player == undefined && coach == undefined) {
            if(interaction.type == 'reaction') {
                return;
            } else {
                throw new Error("You're not in this game!");
            }
        }

        const targetChannelId = player ? user.channel : coach?.channel;

        const db = firebaseAdmin.getFirestore();

        if((interaction.type != 'text' && interaction.type != 'reaction' && interaction.isChatInputCommand()) || (interaction.type == 'text' && interaction.program.getOptionValue('send'))) {
            const channelId = (interaction.type != 'text' && interaction.isChatInputCommand()) ? interaction.channelId :  interaction.message.channelId;

            if(channelId != targetChannelId) throw new Error("Must be run in dead chat!");
            
            let sendTo = (interaction.type != 'text' && interaction.isChatInputCommand())  ? interaction.options.getString('send') : interaction.program.getOptionValue('send') as string;

            if(sendTo == null) throw new Error("Where to send not received.");

            sendTo = sendTo == 'mafia' ? sendTo : 'DM';

            if(!player) {
                if(sendTo == 'mafia') throw new Error("Not allowed! Coaches can only send notes to the player's DM channel.");
            } else {
                const alignment = player.alignment;

                if(alignment === undefined) throw new Error("Alignment not found.");

                if(alignment != 'mafia' && sendTo == 'mafia') throw new Error("Not allowed! You're not mafia!");
            }

            await gameRef(interaction.instance, ctx.game.id).collection('notes').doc(user.id).set({
                sendTo,
            });

            if(interaction.type == 'text') {
                await interaction.message.react("✅");
            } else {
                await interaction.editReply("Noted.");
            }

            return;
        }

        if(interaction.type != 'text' && interaction.type != 'reaction' && !interaction.isMessageContextMenuCommand()) throw new Error("Unable to fetch message.");

        const id = interaction.type == 'reaction' ? interaction.message.id : (interaction.type == 'text' ? interaction.message.reference?.messageId : interaction.targetMessage.id);
        if(id == undefined) throw new Error("Must refer to a message to note.");

        if(interaction.type == 'reaction') await interaction.reaction.remove();

        if(interaction.type == 'text' || interaction.type == 'reaction' ? interaction.message.channelId != ctx.gameSetup.main.id : interaction.channelId != ctx.gameSetup.main.id) return;

        const ref = gameRef(interaction.instance, ctx.game.id).collection('notes').doc(user.id); 
        const sendTo = player ? ((await ref.get()).data()?.sendTo ?? 'DM') as 'DM' | 'mafia' : 'DM';

        const channel = setup.secondary.guild.channels.cache.get(targetChannelId ?? "")
            ?? await setup.secondary.guild.channels.fetch(targetChannelId ?? "").catch(() => undefined);
        if(channel == undefined || !(channel.type == ChannelType.GuildText)) throw new Error("Channel not found.");

        const mafiaChannel = ctx.gameSetup.mafia;

        if(interaction.type == 'text') await interaction.message.react("✅");

        const webhook = await getWebhook(sendTo == 'mafia' ? mafiaChannel : channel);

        await archiveMessage({ webhook: webhook.client, message: await ctx.gameSetup.main.messages.fetch(id), nameNote: user.nickname, url: true });

        webhook.destroy();

        if(interaction.type == 'text') {
            purgeMessage(interaction.message);

            await interaction.message.delete();
        } else if(interaction.type != 'reaction') {
            await interaction.editReply("Noted.");
        }
    }
}
