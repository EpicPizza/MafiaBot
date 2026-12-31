import { Command } from "commander";
import { ActionRowBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle, ChatInputCommandInteraction, Colors, EmbedBuilder, SlashCommandBuilder } from "discord.js";
import { z } from "zod"; 
import { Data, Event, TextCommand } from "../discord";
import { removeReactions } from "../discord/helpers";
import { channelOf, getCommandGame, getGameContext, getRunningGame } from "../utils/mafia/context";
import { lockGame } from "../utils/mafia/main";
import { attachPauseMessage, cancelPauseRequest, confirmPauseRequest, createPauseRequest, deletePauseRequestIfMatches, type PauseRequest } from "../utils/mafia/pause";
import { getUser } from "../utils/mafia/user";
import { isMod } from "../utils/mod";
import type { Instance } from "../utils/instance";

async function resolveNicknames(ids: string[], instance: Instance): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    const users = await Promise.all(unique.map(id => getUser(id, instance).catch(() => undefined)));
    const map = new Map<string, string>();
    for (const user of users) {
        if (user) map.set(user.id, user.nickname);
    }
    return map;
}

function displayName(id: string, nicknames: Map<string, string>) {
    return nicknames.get(id) ?? `<@${id}>`;
}

function buildPauseEmbedAndRow(
    request: PauseRequest,
    nicknames: Map<string, string>,
    overrideReason?: "already_locked",
) {
    const initiatorName = displayName(request.initiatorId, nicknames);
    const confirmerNames = request.confirmations.map(id => displayName(id, nicknames));

    if (request.status === "pending") {
        const remaining = Math.max(0, request.required - request.confirmations.length);
        const lines = [
            `**${initiatorName}** has requested to pause the game while mods are unavailable.`,
        ];
        if (request.reason) {
            lines.push(`**Reason:** ${request.reason}`);
        }
        lines.push(
            "",
            `**${remaining}** more alive ${remaining === 1 ? "player" : "players"} must press **Confirm Pause** to lock the game.`,
        );
        if (confirmerNames.length > 0) {
            lines.push(`**Confirmed (${request.confirmations.length}/${request.required}):** ${confirmerNames.join(", ")}`);
        }
        lines.push("", `-# Expires <t:${Math.round(request.expiresAt / 1000)}:R>`);

        const embed = new EmbedBuilder()
            .setTitle("Game Pause Requested")
            .setDescription(lines.join("\n"))
            .setColor(Colors.Orange);

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents([
            new ButtonBuilder()
                .setCustomId(JSON.stringify({ name: "pause-confirm", id: request.id }))
                .setStyle(ButtonStyle.Danger)
                .setLabel(`Confirm Pause (${request.confirmations.length}/${request.required})`),
            new ButtonBuilder()
                .setCustomId(JSON.stringify({ name: "pause-cancel", id: request.id }))
                .setStyle(ButtonStyle.Secondary)
                .setLabel("Cancel"),
        ]);

        return { embed, row };
    }

    if (request.status === "confirmed") {
        const lines = [
            "The game has been paused by player consensus and mods have been notified.",
        ];
        if (request.reason) {
            lines.push(`**Reason:** ${request.reason}`);
        }
        lines.push(
            "",
            `**Requested by:** ${initiatorName}`,
            `**Confirmed by:** ${confirmerNames.join(", ")}`,
        );

        const embed = new EmbedBuilder()
            .setTitle("Game Paused")
            .setDescription(lines.join("\n"))
            .setColor(Colors.Red);

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents([
            new ButtonBuilder()
                .setCustomId(JSON.stringify({ name: "pause-confirm", id: request.id }))
                .setStyle(ButtonStyle.Danger)
                .setDisabled(true)
                .setLabel(`Paused (${request.confirmations.length}/${request.required})`),
        ]);

        return { embed, row };
    }

    if (request.status === "expired") {
        const embed = new EmbedBuilder()
            .setTitle("Pause Request Expired")
            .setDescription(`Pause request from **${initiatorName}** expired without enough confirmations (${request.confirmations.length}/${request.required}).`)
            .setColor(Colors.Grey);

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents([
            new ButtonBuilder()
                .setCustomId(JSON.stringify({ name: "pause-confirm", id: request.id }))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true)
                .setLabel("Expired"),
        ]);

        return { embed, row };
    }

    const cancelledText = overrideReason === "already_locked"
        ? `Pause request from **${initiatorName}** was closed because the game is already locked or no longer running.`
        : request.cancelledBy && request.cancelledBy !== request.initiatorId
            ? `Pause request from **${initiatorName}** was cancelled by **${displayName(request.cancelledBy, nicknames)}**.`
            : `Pause request from **${initiatorName}** was cancelled.`;

    const embed = new EmbedBuilder()
        .setTitle("Pause Request Cancelled")
        .setDescription(cancelledText)
        .setColor(Colors.Grey);

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents([
        new ButtonBuilder()
            .setCustomId(JSON.stringify({ name: "pause-cancel", id: request.id }))
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true)
            .setLabel("Cancelled"),
    ]);

    return { embed, row };
}

module.exports = {
    data: [
        {
            type: "slash",
            name: "slash-pause",
            command: new SlashCommandBuilder()
                .setName("pause")
                .setDescription("Request a game-wide pause while mods are unavailable (requires 3 other players to confirm).")
                .addStringOption(option =>
                    option
                        .setName("reason")
                        .setDescription("Optional reason for pausing the game.")
                        .setRequired(false)
                        .setMaxLength(200)
                )
        },
        {
            type: "text",
            name: "text-pause",
            command: () => {
                return new Command()
                    .name("pause")
                    .description("Request a game-wide pause while mods are unavailable. Requires 3 other alive players to confirm before locking the game.")
                    .argument("[reason...]", "optional reason for pausing the game");
            }
        },
        {
            type: "button",
            name: "button-pause-confirm",
            command: z.object({
                name: z.literal("pause-confirm"),
                id: z.string().min(1).max(32),
            })
        },
        {
            type: "button",
            name: "button-pause-cancel",
            command: z.object({
                name: z.literal("pause-cancel"),
                id: z.string().min(1).max(32),
            })
        },
    ] satisfies Data[],

    execute: async (interaction: Event<ChatInputCommandInteraction | TextCommand | ButtonInteraction>) => {
        interaction.inInstance();

        if (!("customId" in interaction)) {
            if (interaction.type != "text") {
                await interaction.deferReply({ ephemeral: true });
            }

            const ctx = await getCommandGame(interaction);
            const global = ctx.state;

            if (global.locked) throw new Error("Game is already locked.");

            const user = await getUser(interaction.user.id, interaction.instance);
            if (!user) throw new Error("Player not found.");

            const alive = global.players.find(player => player.id == user.id);
            if (alive == undefined) throw new Error("You're not alive!");

            const rawReason = interaction.type == "text"
                ? (interaction.program.processedArgs[0] as string[] | undefined)?.join(" ") ?? null
                : interaction.options.getString("reason");
            const reason = rawReason && rawReason.trim().length > 0 ? rawReason.trim().slice(0, 200) : null;

            const request = await createPauseRequest(ctx, user.id, reason);

            const nicknames = new Map<string, string>([[user.id, user.nickname]]);
            const { embed, row } = buildPauseEmbedAndRow(request, nicknames);

            let sent;
            try {
                sent = await ctx.gameSetup.main.send({
                    content: `<@&${ctx.gameSetup.alive.id}>`,
                    embeds: [embed],
                    components: [row],
                });
            } catch (err) {
                await deletePauseRequestIfMatches(ctx, request.id).catch(() => undefined);
                throw err;
            }

            await attachPauseMessage(ctx, request.id, sent.channelId, sent.id);

            if (interaction.type != "text") {
                await interaction.editReply({ content: `Pause request posted in <#${ctx.gameSetup.main.id}>.` });
            } else {
                await removeReactions(interaction.message);
                if (interaction.message.channelId === ctx.gameSetup.main.id) {
                    await interaction.message.react("✅");
                } else {
                    await interaction.reply({ content: `Pause request posted in <#${ctx.gameSetup.main.id}>.` });
                }
            }

            return;
        }

        // Button interaction: confirm or cancel.
        const customId = JSON.parse(interaction.customId) as { name: "pause-confirm" | "pause-cancel"; id: string };
        const ctx = await getRunningGame(interaction.instance, channelOf(interaction));

        if (customId.name === "pause-cancel") {
            const canModCancel = await isMod(
                interaction.instance.setup,
                interaction.instance.global,
                interaction.user.id,
                interaction.guildId ?? "",
            );

            const result = await cancelPauseRequest(ctx, customId.id, interaction.user.id, canModCancel);

            if (result.outcome === "stale" || result.outcome === "rejected") {
                throw new Error(result.message);
            }

            const nicknames = await resolveNicknames(
                [result.request.initiatorId, ...result.request.confirmations, ...(result.request.cancelledBy ? [result.request.cancelledBy] : [])],
                interaction.instance,
            );
            const { embed, row } = buildPauseEmbedAndRow(result.request, nicknames);

            await interaction.update({ embeds: [embed], components: [row] });
            return;
        }

        const result = await confirmPauseRequest(ctx, customId.id, interaction.user.id);

        if (result.outcome === "stale" || result.outcome === "rejected") {
            throw new Error(result.message);
        }

        const nicknames = await resolveNicknames(
            [result.request.initiatorId, ...result.request.confirmations],
            interaction.instance,
        );

        if (result.outcome === "expired") {
            const { embed, row } = buildPauseEmbedAndRow(result.request, nicknames);
            await interaction.update({ embeds: [embed], components: [row] });
            return;
        }

        if (result.outcome === "already_locked") {
            const { embed, row } = buildPauseEmbedAndRow(result.request, nicknames, "already_locked");
            await interaction.update({ embeds: [embed], components: [row] });
            return;
        }

        if (result.outcome === "updated") {
            const { embed, row } = buildPauseEmbedAndRow(result.request, nicknames);
            await interaction.update({ embeds: [embed], components: [row] });
            return;
        }

        // Consensus reached: disable buttons, lock the game, and notify mods.
        const { embed, row } = buildPauseEmbedAndRow(result.request, nicknames);
        await interaction.update({ embeds: [embed], components: [row] });

        const initiatorName = displayName(result.request.initiatorId, nicknames);
        const confirmerNames = result.request.confirmations.map(id => displayName(id, nicknames));

        try {
            const fresh = await getGameContext(interaction.instance, ctx.game.id);
            if (!fresh.state.locked) {
                await lockGame(fresh);
            }

            const reasonSuffix = result.request.reason ? ` Reason: ${result.request.reason}` : "";
            await interaction.instance.setup.secondary.logs.send(
                `<@&${interaction.instance.setup.secondary.mod.id}> **${fresh.game.name}** has been paused by players! Requested by ${initiatorName}, confirmed by ${confirmerNames.join(", ")}.${reasonSuffix}`,
            );
        } catch (err) {
            console.log("Failed to lock game on pause:", err);
            await interaction.instance.setup.secondary.logs.send(
                `<@&${interaction.instance.setup.secondary.mod.id}> Player pause consensus was reached in **${ctx.game.name}** (requested by ${initiatorName}, confirmed by ${confirmerNames.join(", ")}), but locking the game failed!`,
            ).catch(() => undefined);
            await ctx.gameSetup.main.send("Pause was confirmed, but locking the channel failed. Mods have been notified.").catch(() => undefined);
        }
    }
};
