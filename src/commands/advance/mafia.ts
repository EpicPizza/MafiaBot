import { Command } from "commander";
import { ChatInputCommandInteraction, SlashCommandSubcommandBuilder } from "discord.js";
import { z } from "zod";
import { Event, type TextCommand } from '../../discord';
import { fromZod } from '../../utils/text';
import { removeReactions } from "../../discord/helpers";
import { getEnabledExtensions } from "../../utils/extensions";
import { type Global } from '../../utils/global';
import { getGameByID, getGameSetup, Signups } from "../../utils/mafia/games";
import { getUser, User } from "../../utils/mafia/user";
import { getSetup, Setup, } from "../../utils/setup";
import { Subcommand } from "../../utils/subcommands";
import { addMafiaPlayer } from "../mod/alignments";
import { Instance } from "../../utils/instance";
import { getCommandGame, type GameContext } from "../../utils/mafia/context";

export const MafiaCommand = {
    name: "mafia",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName("mafia")
        .setDescription("Add an additional mafia player.")
        .addStringOption(option =>
            option
                .setName("player")
                .setDescription("Which player to add to mafia.")
                .setRequired(true)
                .setAutocomplete(true)),
    text: () => {
        return new Command()
            .name('mafia')
            .description('Convert a player to mafia. Gives them access to mafia chat (creates an invite if they are not in the mafia server).')
            .argument('<player>', 'which player', fromZod(z.string().min(1).max(100)));
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }
       
        const ctx = await getCommandGame(interaction);
       
        const global = ctx.state;
        const setup  = interaction.instance.setup;

        const game = ctx.game;
         const gameSetup = ctx.gameSetup;

        const player = interaction.type == 'text' ? interaction.program.processedArgs[0] as string : interaction.options.getString('player');

        if(player == null) throw new Error("Choose a player.");

        const list = [] as User[];
        
        for(let i = 0; i < global.players.length; i++) {
            const user = await getUser(global.players[i].id, interaction.instance);

            if(user == null) throw new Error("User not registered.");

            list.push(user);
        }

        const user = list.find(user => user.nickname.toLowerCase() == player.toLowerCase());

        if(!user) throw new Error("Player not found.");

        const { inServer, coaches } = await addMafiaPlayer({ id: user.id, alignment: null }, ctx);

        const coachUsers = await Promise.all(coaches.map(async coach => ({
            ...coach,
            name: (await getUser(coach.id, interaction.instance))?.nickname ?? `<@${coach.id}>`,
        })));

        const addedNames = [
            ...(inServer ? [user.nickname] : []),
            ...coachUsers.filter(coach => coach.inServer).map(coach => `${coach.name} (coach)`),
        ];
        const missingNames = [
            ...(!inServer ? [user.nickname] : []),
            ...coachUsers.filter(coach => !coach.inServer).map(coach => `${coach.name} (coach)`),
        ];

        const lines = [] as string[];
        if(addedNames.length > 0) {
            lines.push(`${addedNames.join(", ")} ${addedNames.length == 1 ? "has" : "have"} been given access to mafia chat.`);
        }
        if(missingNames.length > 0) {
            const invite = await setup.tertiary.guild.invites.create(gameSetup.mafia, { unique: true });
            lines.push(`${missingNames.join(", ")} ${missingNames.length == 1 ? "is" : "are"} not in the mafia server, here is the invite link for mafia server (they'll get access when they join): \nhttps://discord.com/invite/${invite.code}`);
        }

        await gameSetup.spec.send("<@" + interaction.user.id + "> " + lines.join("\n"));

        if(interaction.type != 'text') {
            await interaction.editReply({ content: "Mafia added."});
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;

async function hammerExtensions(ctx: GameContext, hammered: string) {
    const extensions = getEnabledExtensions(ctx);

    const promises = [] as Promise<any>[];

    extensions.forEach(extension => { promises.push(extension.onHammer(ctx, hammered)) });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}