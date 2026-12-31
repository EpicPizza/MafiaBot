import { Command } from "commander";
import { ActionRowBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle, ChatInputCommandInteraction, Colors, EmbedBuilder, SlashCommandBuilder } from "discord.js";
import { z } from "zod";
import { Data, Event, TextCommand } from '../discord';
import { removeReactions } from "../discord/helpers";
import { getCommandGame } from "../utils/mafia/context";
import {
    MAX_TIMEOUT_MINUTES,
    MIN_TIMEOUT_MINUTES,
    formatDuration,
    getActiveTimeout,
    parseTimeoutDuration,
    startSelfTimeout,
} from "../utils/mafia/timeout";
import { getUser } from "../utils/mafia/user";

module.exports = {
    data: [
        {
            type: 'slash',
            name: 'slash-timeout',
            command: new SlashCommandBuilder()
                .setName("timeout")
                .setDescription("Take a self-timeout. Temporarily removes your chat roles without leaving the game or pausing votes.")
                .addStringOption(option =>
                    option
                        .setName("duration")
                        .setDescription("How long to time yourself out (e.g. 15m, 30, 1h; default 15m, max 24h).")
                        .setRequired(false)
                )
        },
        {
            type: 'text',
            name: 'text-timeout',
            command: () => {
                return new Command()
                    .name('timeout')
                    .description('Take a self-timeout. Temporarily removes your chat roles without leaving the game or pausing votes.')
                    .argument('[duration...]', 'duration (e.g. 15m, 30, 1h; default 15m, max 24h)');
            }
        },
        {
            type: 'button',
            name: 'button-timeout-confirm',
            command: z.object({
                name: z.literal('timeout-confirm'),
                u: z.string().min(1),
                m: z.number().int().min(MIN_TIMEOUT_MINUTES).max(MAX_TIMEOUT_MINUTES),
            })
        },
        {
            type: 'button',
            name: 'button-timeout-cancel',
            command: z.object({
                name: z.literal('timeout-cancel'),
                u: z.string().min(1),
            })
        },
    ] satisfies Data[],

    execute: async (interaction: Event<ChatInputCommandInteraction | TextCommand | ButtonInteraction>) => {
        interaction.inInstance();

        if (!("customId" in interaction) && interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        }

        const ctx = await getCommandGame(interaction);
        const global = ctx.state;

        if (!("customId" in interaction)) {
            const user = await getUser(interaction.user.id, interaction.instance);
            if (!user) throw new Error("Player not found.");

            const alive = global.players.find(player => player.id == user.id);
            if (alive == undefined) throw new Error("You're not alive!");

            const existing = await getActiveTimeout(ctx, user.id);
            if (existing) {
                throw new Error(`You are already in a timeout until <t:${Math.round(existing.endsAt / 1000)}:T>.`);
            }

            const rawDuration = interaction.type == 'text'
                ? (interaction.program.processedArgs[0] as string[] | undefined)?.join(" ")
                : interaction.options.getString("duration");

            const durationMinutes = parseTimeoutDuration(rawDuration);
            const durationLabel = formatDuration(durationMinutes);

            const embed = new EmbedBuilder()
                .setTitle("Confirm Self-Timeout")
                .setDescription(`This will temporarily remove your chat roles for **${durationLabel}**. You will remain in the game and votes will not be paused. This cannot be undone.`)
                .setColor(Colors.Red);

            const row = new ActionRowBuilder<ButtonBuilder>()
                .addComponents([
                    new ButtonBuilder()
                        .setCustomId(JSON.stringify({ name: "timeout-confirm", u: interaction.user.id, m: durationMinutes }))
                        .setStyle(ButtonStyle.Danger)
                        .setLabel(`Confirm (${durationLabel})`),
                    new ButtonBuilder()
                        .setCustomId(JSON.stringify({ name: "timeout-cancel", u: interaction.user.id }))
                        .setStyle(ButtonStyle.Secondary)
                        .setLabel("Cancel"),
                ]);

            if (interaction.type != 'text') {
                await interaction.editReply({
                    embeds: [embed],
                    components: [row],
                });
            } else {
                await removeReactions(interaction.message);

                await interaction.reply({
                    embeds: [embed],
                    components: [row],
                });
            }
        } else {
            const id = JSON.parse(interaction.customId) as
                | { name: "timeout-confirm"; u: string; m: number }
                | { name: "timeout-cancel"; u: string };

            if (id.u !== interaction.user.id) {
                throw new Error("Only the player who ran this command can use these buttons.");
            }

            if (id.name == "timeout-cancel") {
                const row = new ActionRowBuilder<ButtonBuilder>()
                    .addComponents([
                        new ButtonBuilder()
                            .setCustomId(JSON.stringify({ name: "timeout-cancel", u: id.u }))
                            .setStyle(ButtonStyle.Secondary)
                            .setDisabled(true)
                            .setLabel("Cancelled"),
                    ]);

                await interaction.update({
                    components: [row],
                });

                return;
            }

            const user = await getUser(interaction.user.id, interaction.instance);
            if (!user) throw new Error("Player not found.");

            const alive = global.players.find(player => player.id == user.id);
            if (alive == undefined) throw new Error("You're not alive!");

            const entry = await startSelfTimeout(ctx, user.id, id.m);

            const row = new ActionRowBuilder<ButtonBuilder>()
                .addComponents([
                    new ButtonBuilder()
                        .setCustomId(JSON.stringify({ name: "timeout-confirm", u: id.u, m: id.m }))
                        .setStyle(ButtonStyle.Danger)
                        .setDisabled(true)
                        .setLabel("Confirmed"),
                ]);

            await interaction.update({
                components: [row],
            });

            const endsAtSec = Math.round(entry.endsAt / 1000);
            const durationLabel = formatDuration(id.m);

            const embed = new EmbedBuilder()
                .setTitle(`${user.nickname} is taking a self-timeout.`)
                .setDescription(`They have stepped away from chat for ${durationLabel} (until <t:${endsAtSec}:T>, <t:${endsAtSec}:R>). They remain in the game and voting continues normally. Please respect their space!`)
                .setColor(Colors.Yellow);

            await ctx.gameSetup.main.send({ embeds: [embed] });
            await interaction.instance.setup.secondary.logs.send(`${user.nickname} triggered a ${durationLabel} self-timeout in ${ctx.game.name} (ends <t:${endsAtSec}:T>).`);
        }
    }
};