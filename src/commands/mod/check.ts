import { Command } from "commander";
import { ActionRowBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle, ChatInputCommandInteraction, Colors, EmbedBuilder, SlashCommandSubcommandBuilder } from "discord.js";
import { z } from "zod";
import { Event, type TextCommand } from '../../discord';
import client from "../../discord/client";
import { removeReactions } from "../../discord/helpers";
import { firebaseAdmin } from "../../utils/firebase";
import { Instance } from "../../utils/instance";
import { channelOf, findRunningGame, labelReplies } from "../../utils/mafia/context";
import { getActiveGameDocs } from "../../utils/mafia/gameCache";
import { getGameByID, getGameByName, getGameSetup, type Signups } from "../../utils/mafia/games";
import { onjoin } from "../../utils/mafia/invite";
import { stateRef } from "../../utils/mafia/state";
import { getUser } from "../../utils/mafia/user";
import { Subcommand, Subinteraction } from "../../utils/subcommands";
import { fromZod } from '../../utils/text';

// Guard against concurrent double-clicks before Discord disables the button.
const clickedMessages = new Set<string>();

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

async function getPlayerIds(instance: Instance, game: Signups): Promise<string[]> {
    const stateDoc = await stateRef(instance, game.id).get();
    const state = stateDoc.data();

    if(state?.started === true && Array.isArray(state.players)) {
        return (state.players as { id: string }[]).map(player => player.id);
    }

    return game.signups;
}

export const CheckCommand = {
    name: "check",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('check')
        .setDescription('Checks if everyone in the game is in the mafia server.')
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
            .description('Checks if everyone in the game is in the mafia server, with a button to send invites.')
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

        const playerIds = await getPlayerIds(interaction.instance, game);

        const statuses = await Promise.all(playerIds.map(async id => {
            const [user, member] = await Promise.all([
                getUser(id, interaction.instance),
                setup.tertiary.guild.members.fetch(id).catch(() => undefined),
            ]);

            return {
                id,
                name: user?.nickname ?? `<@${id}>`,
                inServer: member != undefined,
            };
        }));

        const missing = statuses.filter(status => !status.inServer);
        const cross = process.env.FALSE ?? "❌";

        const embed = new EmbedBuilder()
            .setTitle(`Mafia Server Check — ${game.name}`)
            .setColor(missing.length == 0 ? Colors.Green : Colors.Yellow)
            .setDescription(
                statuses.length == 0
                    ? "No players."
                    : statuses.map(status => `${status.inServer ? "✅" : cross} ${status.name}`).join("\n")
            )
            .setFooter({
                text: missing.length == 0
                    ? `All ${statuses.length} player${statuses.length == 1 ? "" : "s"} in the mafia server.`
                    : `${missing.length} of ${statuses.length} player${statuses.length == 1 ? "" : "s"} not in the mafia server.`,
            });

        const components = missing.length > 0 ? [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId(JSON.stringify({ name: "check-invite", game: game.id }))
                    .setStyle(ButtonStyle.Primary)
                    .setLabel("Send Invites")
            )
        ] : [];

        if(interaction.type != 'text') {
            await interaction.editReply({ embeds: [embed], components });
        } else {
            await removeReactions(interaction.message);
            await interaction.reply({ embeds: [embed], components });
        }
    }
} satisfies Subcommand;

export const CheckInviteButton = {
    type: 'button',
    name: 'button-check-invite',
    subcommand: true,

    command: z.object({
        name: z.literal('check-invite'),
        game: z.string().min(1).max(100),
    }),

    execute: async (interaction: Event<ButtonInteraction>) => {
        interaction.inInstance();

        if(clickedMessages.has(interaction.message.id)) {
            await interaction.reply({ content: "Invites are already being sent.", ephemeral: true });
            return;
        }
        clickedMessages.add(interaction.message.id);

        try {
            const gameId = JSON.parse(interaction.customId).game as string;

            const sendingRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId(interaction.customId)
                    .setStyle(ButtonStyle.Primary)
                    .setLabel("Sending Invites...")
                    .setDisabled(true)
            );

            await interaction.update({ components: [sendingRow] });

            const setup = interaction.instance.setup;
            const game = await getGameByID(gameId, interaction.instance);
            const gameSetup = await getGameSetup(game, setup);
            const playerIds = await getPlayerIds(interaction.instance, game);

            const queued = firebaseAdmin.getFirestore()
                .collection('instances').doc(interaction.instance.id)
                .collection('roles');

            const sentTo = [] as string[];
            const alreadyIn = [] as string[];
            const failedDMs = [] as string[];

            for(const id of playerIds) {
                const member = await setup.tertiary.guild.members.fetch(id).catch(() => undefined);
                if(member != undefined) {
                    alreadyIn.push(id);
                    continue;
                }

                const user = await getUser(id, interaction.instance);
                const label = user?.nickname ?? `<@${id}>`;

                const existing = await queued
                    .where('id', '==', id)
                    .where('server', '==', 'tertiary')
                    .where('game', '==', game.id)
                    .limit(1)
                    .get();

                if(existing.empty) {
                    await onjoin({
                        id,
                        server: "tertiary",
                        roles: {},
                        game: game.id,
                    }, interaction.instance);
                }

                const invite = await setup.tertiary.guild.invites.create(gameSetup.mafia, { unique: true });
                const link = "https://discord.com/invite/" + invite.code;

                const dm = await client.users.fetch(id).then(found => found.createDM()).catch(() => undefined);
                const sent = dm && await dm.send("Join the mafia server to play! Here's a server invite: \n" + link).then(() => true).catch(() => false);

                if(sent) {
                    sentTo.push(label);
                } else {
                    failedDMs.push(`${label}: ${link}`);
                }
            }

            const doneRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId(interaction.customId)
                    .setStyle(ButtonStyle.Secondary)
                    .setLabel("Invites Sent")
                    .setDisabled(true)
            );

            await interaction.editReply({ components: [doneRow] });

            let summary = sentTo.length == 0 && failedDMs.length == 0
                ? "Everyone is already in the mafia server."
                : `Sent mafia server invites to ${sentTo.length} player${sentTo.length == 1 ? "" : "s"}${sentTo.length > 0 ? `: ${sentTo.join(", ")}` : ""}.`;

            if(failedDMs.length > 0) {
                summary += "\n\nCouldn't DM these players — send them these links manually:\n" + failedDMs.join("\n");
            }

            await interaction.followUp({ content: summary, ephemeral: true });
        } finally {
            clickedMessages.delete(interaction.message.id);
        }
    }
} satisfies Subinteraction;
