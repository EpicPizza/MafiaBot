import { Command } from "commander";
import { ActionRowBuilder, APIActionRowComponent, APIButtonComponent, ButtonBuilder, ButtonInteraction, ButtonStyle, ChatInputCommandInteraction, Colors, ComponentType, EmbedBuilder, SlashCommandSubcommandBuilder } from "discord.js";
import { z } from "zod";
import { Event, type TextCommand } from '../../discord';
import client from "../../discord/client";
import { removeReactions } from "../../discord/helpers";
import { Instance } from "../../utils/instance";
import { channelOf, findRunningGame, labelReplies } from "../../utils/mafia/context";
import { getActiveGameDocs } from "../../utils/mafia/gameCache";
import { getGameByID, getGameByName, getGameSetup, type Signups } from "../../utils/mafia/games";
import { invitePlayerToServers, serverLabel, type GameServer } from "../../utils/mafia/invite";
import { stateRef } from "../../utils/mafia/state";
import { getUser } from "../../utils/mafia/user";
import { Subcommand, Subinteraction } from "../../utils/subcommands";
import { fromZod } from '../../utils/text';

// Guard against concurrent double-clicks before Discord disables the button.
const clickedMessages = new Set<string>();

type CheckInviteTarget = 'all' | GameServer;

async function resolveCheckGame(name: string | null | undefined, instance: Instance, event: any): Promise<Signups> {
    if(name) {
        const game = await getGameByName(name, instance);
        labelReplies(event, game.name);
        return game;
    }

    const channelId = channelOf(event);
    const running = await findRunningGame(instance, channelId);
    if(running) {
        labelReplies(event, running.game.name);
        return running.game;
    }

    // Also resolve unstarted active games by channel or when only one active game exists.
    const activeDocs = await getActiveGameDocs(instance.id);
    const activeGames = activeDocs.map(doc => ({ ...doc.data(), id: doc.id }) as Signups);

    if(channelId != null) {
        const channel = client.channels.cache.get(channelId) ?? await client.channels.fetch(channelId).catch(() => null);
        const base = channel && channel.isThread() ? channel.parent : channel;
        const category = base && 'parentId' in base ? base.parentId : null;

        const owner = activeGames.find(game =>
            [game.channels.main, game.channels.spec, game.channels.mafia].includes(channelId) ||
            (base != null && [game.channels.main, game.channels.spec, game.channels.mafia].includes(base.id)) ||
            (category != null && category == game.channels.dms)
        );

        if(owner) {
            labelReplies(event, owner.name);
            return owner;
        }
    }

    if(activeGames.length == 1) {
        labelReplies(event, activeGames[0].name);
        return activeGames[0];
    }

    if(activeGames.length == 0) throw new Error("No active games found.");

    throw new Error("More than one active game exists (" + activeGames.map(game => game.name).join(", ") + "). Specify a game or run this in the game's channels.");
}

async function getGamePlayers(instance: Instance, game: Signups): Promise<{ started: boolean, playerIds: string[] }> {
    const stateDoc = await stateRef(instance, game.id).get();
    const state = stateDoc.data();

    if(state?.started === true && Array.isArray(state.players)) {
        return {
            started: true,
            playerIds: (state.players as { id: string }[]).map(player => player.id),
        };
    }

    return {
        started: false,
        playerIds: game.signups,
    };
}

function formatServerList(entries: { name: string, inServer: boolean }[], cross: string): string {
    const lines = entries.map(entry => `${entry.inServer ? "✅" : cross} ${entry.name}`);
    let result = "";

    for(let i = 0; i < lines.length; i++) {
        const next = result.length == 0 ? lines[i] : `${result}\n${lines[i]}`;
        if(next.length > 1000) {
            const remaining = lines.length - i;
            return `${result}\n...and ${remaining} more`;
        }
        result = next;
    }

    return result || "None";
}

export const CheckCommand = {
    name: "check",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('check')
        .setDescription('Checks if everyone in the game is in the dead chat and mafia servers.')
        .addStringOption(option =>
            option
                .setName('game')
                .setDescription('Game to check. Defaults to the running or active game.')
                .setRequired(false)
                .setAutocomplete(true)
        ),
    text: () => {
        return new Command()
            .name('check')
            .description('Checks if everyone in the game is in the dead chat and mafia servers, with buttons to send invites.')
            .argument('[game]', 'name of game (defaults to running or active game)', fromZod(z.string().min(1).max(100)));
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const name = interaction.type == 'text' ? interaction.program.processedArgs[0] as string | undefined : interaction.options.getString('game');
        const game = await resolveCheckGame(name, interaction.instance, interaction);
        const setup = interaction.instance.setup;

        const { playerIds } = await getGamePlayers(interaction.instance, game);

        const statuses = await Promise.all(playerIds.map(async id => {
            const [user, deadMember, mafiaMember] = await Promise.all([
                getUser(id, interaction.instance),
                setup.secondary.guild.members.fetch(id).catch(() => undefined),
                setup.tertiary.guild.members.fetch(id).catch(() => undefined),
            ]);

            return {
                id,
                name: user?.nickname ?? `<@${id}>`,
                inDead: deadMember != undefined,
                inMafia: mafiaMember != undefined,
            };
        }));

        const missingDead = statuses.filter(status => !status.inDead);
        const missingMafia = statuses.filter(status => !status.inMafia);
        const allIn = missingDead.length == 0 && missingMafia.length == 0;
        const cross = process.env.FALSE ?? "❌";

        const embed = new EmbedBuilder()
            .setTitle(`Server Check » ${game.name}`)
            .setColor(allIn ? Colors.Green : Colors.Yellow);

        if(statuses.length == 0) {
            embed.setDescription("No players.");
        } else {
            embed.addFields(
                {
                    name: `Dead Chat (${statuses.length - missingDead.length}/${statuses.length})`,
                    value: formatServerList(statuses.map(status => ({ name: status.name, inServer: status.inDead })), cross),
                    inline: true,
                },
                {
                    name: `Mafia Server (${statuses.length - missingMafia.length}/${statuses.length})`,
                    value: formatServerList(statuses.map(status => ({ name: status.name, inServer: status.inMafia })), cross),
                    inline: true,
                },
            );
        }

        const footerParts = [] as string[];
        if(missingDead.length > 0) footerParts.push(`${missingDead.length} of ${statuses.length} missing Dead Chat`);
        if(missingMafia.length > 0) footerParts.push(`${missingMafia.length} of ${statuses.length} missing Mafia Server`);

        embed.setFooter({
            text: allIn
                ? `All ${statuses.length} player${statuses.length == 1 ? "" : "s"} in Dead Chat and the Mafia server.`
                : footerParts.join(" • "),
        });

        const buttons = [] as ButtonBuilder[];
        if(missingDead.length > 0 && missingMafia.length > 0) {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(JSON.stringify({ name: "check-invite", game: game.id, server: "all" }))
                    .setStyle(ButtonStyle.Primary)
                    .setLabel("Send All Invites"),
                new ButtonBuilder()
                    .setCustomId(JSON.stringify({ name: "check-invite", game: game.id, server: "secondary" }))
                    .setStyle(ButtonStyle.Secondary)
                    .setLabel("Send Dead Chat Invites"),
                new ButtonBuilder()
                    .setCustomId(JSON.stringify({ name: "check-invite", game: game.id, server: "tertiary" }))
                    .setStyle(ButtonStyle.Secondary)
                    .setLabel("Send Mafia Invites"),
            );
        } else if(missingDead.length > 0) {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(JSON.stringify({ name: "check-invite", game: game.id, server: "secondary" }))
                    .setStyle(ButtonStyle.Primary)
                    .setLabel("Send Dead Chat Invites"),
            );
        } else if(missingMafia.length > 0) {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(JSON.stringify({ name: "check-invite", game: game.id, server: "tertiary" }))
                    .setStyle(ButtonStyle.Primary)
                    .setLabel("Send Mafia Invites"),
            );
        }

        const components = buttons.length > 0
            ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)]
            : [];

        if(interaction.type != 'text') {
            await interaction.editReply({ embeds: [embed], components });
        } else {
            await removeReactions(interaction.message);
            await interaction.reply({ embeds: [embed], components });
        }
    }
} satisfies Subcommand;

function cloneRows(interaction: Event<ButtonInteraction>) {
    return ((interaction.message.toJSON() as any).components ?? []) as APIActionRowComponent<APIButtonComponent>[];
}

export const CheckInviteButton = {
    type: 'button',
    name: 'button-check-invite',
    subcommand: true,

    command: z.object({
        name: z.literal('check-invite'),
        game: z.string().min(1).max(100),
        server: z.enum(['all', 'secondary', 'tertiary']).optional(),
    }),

    execute: async (interaction: Event<ButtonInteraction>) => {
        interaction.inInstance();

        if(clickedMessages.has(interaction.message.id)) {
            await interaction.reply({ content: "Invites are already being sent.", ephemeral: true });
            return;
        }
        clickedMessages.add(interaction.message.id);

        try {
            const payload = JSON.parse(interaction.customId) as { game: string, server?: CheckInviteTarget };
            const gameId = payload.game;
            const target: CheckInviteTarget = payload.server ?? 'tertiary';
            const servers: GameServer[] = target == 'all' ? ['secondary', 'tertiary'] : [target];

            const originalRows = cloneRows(interaction);
            const sendingRows = cloneRows(interaction);

            for(const row of sendingRows) {
                for(const component of row.components) {
                    if(component.type != ComponentType.Button || component.style == ButtonStyle.Link) continue;
                    component.disabled = true;
                    if('custom_id' in component && component.custom_id == interaction.customId) {
                        component.label = "Sending Invites...";
                    }
                }
            }

            await interaction.update({ components: sendingRows });

            const setup = interaction.instance.setup;
            const game = await getGameByID(gameId, interaction.instance);
            const gameSetup = await getGameSetup(game, setup);
            const { started, playerIds } = await getGamePlayers(interaction.instance, game);

            const sentTo = [] as string[];
            const failedDMs = [] as string[];

            for(const id of playerIds) {
                const user = await getUser(id, interaction.instance);
                const label = user?.nickname ?? `<@${id}>`;

                const result = await invitePlayerToServers({
                    id,
                    game,
                    gameSetup,
                    instance: interaction.instance,
                    servers,
                    secondaryDmChannelId: started && user?.channel ? user.channel : null,
                });

                if(result.links.length == 0) continue;

                if(result.sent) {
                    const suffix = target == 'all'
                        ? ` (${result.invited.map(serverLabel).join(", ")})`
                        : "";
                    sentTo.push(`${label}${suffix}`);
                } else {
                    const formatted = result.links.map(entry =>
                        target == 'all'
                            ? `${serverLabel(entry.server)}: ${entry.link}`
                            : entry.link
                    ).join(" | ");
                    failedDMs.push(`${label}: ${formatted}`);
                }
            }

            const doneRows = originalRows.map(row => ({
                ...row,
                components: row.components.map(component => {
                    if(component.type != ComponentType.Button || component.style == ButtonStyle.Link) return component;
                    const button = { ...component };

                    if(!('custom_id' in button)) return button;

                    const parsed = JSON.parse(button.custom_id) as { server?: CheckInviteTarget };
                    const buttonTarget: CheckInviteTarget = parsed.server ?? 'tertiary';

                    if(target == 'all' || button.custom_id == interaction.customId || buttonTarget == 'all') {
                        button.disabled = true;
                        button.style = ButtonStyle.Secondary;
                        if(button.custom_id == interaction.customId) {
                            button.label = target == 'secondary'
                                ? "Dead Chat Invites Sent"
                                : target == 'tertiary'
                                    ? "Mafia Invites Sent"
                                    : "Invites Sent";
                        }
                    }

                    return button;
                }),
            }));

            await interaction.editReply({ components: doneRows });

            const targetName = target == 'all'
                ? "server"
                : target == 'secondary'
                    ? "Dead Chat"
                    : "Mafia server";

            let summary = sentTo.length == 0 && failedDMs.length == 0
                ? target == 'all'
                    ? "Everyone is already in Dead Chat and the Mafia server."
                    : `Everyone is already in ${target == 'secondary' ? "Dead Chat" : "the Mafia server"}.`
                : `Sent ${targetName} invites to ${sentTo.length} player${sentTo.length == 1 ? "" : "s"}${sentTo.length > 0 ? `: ${sentTo.join(", ")}` : ""}.`;

            if(failedDMs.length > 0) {
                summary += "\n\nCouldn't DM these players, send them these links manually:\n" + failedDMs.join("\n");
            }

            await interaction.followUp({ content: summary, ephemeral: true });
        } finally {
            clickedMessages.delete(interaction.message.id);
        }
    }
} satisfies Subinteraction;
