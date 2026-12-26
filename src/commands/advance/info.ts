import { Command } from "commander";
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle, ChatInputCommandInteraction, Colors, EmbedBuilder, SlashCommandSubcommandBuilder } from "discord.js";
import { z } from "zod";
import { Event, type TextCommand } from '../../discord';
import { Subcommand, Subinteraction } from "../../utils/subcommands";
import { getRunningGames } from "../../utils/mafia/context";
import { getGameDocs } from "../../utils/mafia/gameCache";
import { getAllUsers } from "../../utils/mafia/user";

const ExportCustomId = z.object({
    name: z.literal("adv-info-export"),
    for: z.string(),
});

export const InfoCommand = {
    name: "info",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName("info")
        .setDescription("Show all games and their ids."),
    text: () => {
        return new Command()
            .name('info')
            .description('Show all games (active, completed and canned) and their ids.');
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        const docs = await getGameDocs(interaction.instance.id);

        const running = new Set((await getRunningGames(interaction.instance)).map(game => game.game.id));

        const games = docs
            .map(doc => ({ id: doc.id, name: (doc.data().name ?? "Unnamed") as string, state: (doc.data().state ?? "unknown") as string }))
            .sort((a, b) => a.name.localeCompare(b.name));

        const format = (game: typeof games[number]) => "**" + game.name + "** - `" + game.id + "`" + (running.has(game.id) ? " · running" : "") + (game.state != 'active' ? " · " + game.state : "");

        const active = games.filter(game => game.state == 'active').map(format);
        const inactive = games.filter(game => game.state != 'active').map(format);

        const sections = [
            ...(active.length > 0 ? ["### Active", ...active] : []),
            ...(inactive.length > 0 ? ["### Inactive", ...inactive] : []),
        ];

        // Embed descriptions cap at 4096 characters.
        let description = "";
        let shown = 0;

        for(const line of sections) {
            if(description.length + line.length + 40 > 4096) break;

            description += line + "\n";
            if(!line.startsWith("###")) shown++;
        }

        if(shown < games.length) description += "-# " + (games.length - shown) + " more not shown.";

        const embed = new EmbedBuilder()
            .setTitle("Games")
            .setColor(Colors.Orange)
            .setDescription(games.length == 0 ? "No games found." : description);

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId(JSON.stringify({ name: "adv-info-export", for: interaction.user.id }))
                .setLabel("Export")
                .setStyle(ButtonStyle.Secondary)
        );

        await interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
    }
} satisfies Subcommand;

export const InfoExportButton = {
    type: "button",
    name: "button-adv-info-export",
    subcommand: true,

    command: ExportCustomId,

    execute: async (interaction: Event<ButtonInteraction>) => {
        interaction.inInstance();

        const customId = ExportCustomId.parse(JSON.parse(interaction.customId));

        if(customId.for != interaction.user.id) {
            await interaction.reply({ content: "This button is locked to the person who ran `?adv info`.", ephemeral: true });
            return;
        }

        await interaction.deferReply({ ephemeral: true });

        const [docs, users] = await Promise.all([
            getGameDocs(interaction.instance.id),
            getAllUsers(interaction.instance),
        ]);

        const usersById = new Map(users.map(user => [user.id, user]));
        const players = new Map<string, { id: string, nickname: string | null, games: { id: string, name: string, state: string }[] }>();

        for(const user of users) {
            if(user.state == 3 || user.state == 4) continue;

            players.set(user.id, {
                id: user.id,
                nickname: user.nickname,
                games: [],
            });
        }

        const playedGames = docs
            .filter(doc => {
                const state = doc.data()?.state;
                return state == "completed" || state == "counting";
            })
            .sort((a, b) => ((a.data().name ?? "Unnamed") as string).localeCompare((b.data().name ?? "Unnamed") as string, undefined, { numeric: true }));

        for(const doc of playedGames) {
            const data = doc.data();
            const signups = data.signups as string[] | undefined;
            if(!Array.isArray(signups)) continue;

            const game = {
                id: doc.id,
                name: (data.name ?? "Unnamed") as string,
                state: data.state as string,
            };

            for(const id of new Set(signups)) {
                let entry = players.get(id);
                if(!entry) {
                    entry = {
                        id,
                        nickname: usersById.get(id)?.nickname ?? null,
                        games: [],
                    };
                    players.set(id, entry);
                }

                entry.games.push(game);
            }
        }

        const exportedPlayers = [...players.values()].sort((a, b) =>
            b.games.length - a.games.length || (a.nickname ?? a.id).localeCompare(b.nickname ?? b.id)
        );

        const payload = {
            instance: interaction.instance.id,
            exportedAt: new Date().toISOString(),
            players: exportedPlayers,
        };

        const attachment = new AttachmentBuilder(
            Buffer.from(JSON.stringify(payload, null, 2), "utf8"),
            { name: `${interaction.instance.id}-player-games.json` }
        );

        await interaction.editReply({
            content: `Exported ${exportedPlayers.length} players across ${playedGames.length} games.`,
            files: [attachment],
        });
    }
} satisfies Subinteraction;
