import { Command } from "commander";
import { ChatInputCommandInteraction, SlashCommandSubcommandBuilder } from "discord.js";
import { z } from "zod";
import { Event, type TextCommand } from '../../discord';
import { fromZod } from '../../utils/text';
import { removeReactions } from "../../discord/helpers";
import { getEnabledExtensions } from "../../utils/extensions";
import { firebaseAdmin } from "../../utils/firebase";
import { type Global } from '../../utils/global';
import { getGameByID, getGameSetup, Signups } from "../../utils/mafia/games";
import { getUser, User } from "../../utils/mafia/user";
import { getSetup, Setup, } from "../../utils/setup";
import { Subcommand } from "../../utils/subcommands";
import { confirmAlignments } from "../mod/alignments";
import { setAlignments } from "../mod/start";
import { Instance } from "../../utils/instance";
import { stateRef } from "../../utils/mafia/state";
import { getCommandGame, type GameContext } from "../../utils/mafia/context";

export const AlignmentCommand = {
    name: "alignment",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName("alignment")
        .setDescription("Set a players alignment midgame.")
        .addStringOption(option =>
            option
                .setName("player")
                .setDescription("Which player to set alignment to.")
                .setRequired(true)
                .setAutocomplete(true))
        .addStringOption(option =>
            option
                .setName("alignment")
                .setDescription("What alignment to set to.")
                .setRequired(true)),
    text: () => {
        return new Command()
            .name('alignment')
            .description('Set the alignment of a player midgame. (This is only changes alignment in database, it does not invite to mafia server if alignment is set to mafia).')
            .argument('<player>', 'nickname of player', fromZod(z.string().min(1).max(100)))
            .argument('<alignment>', 'alignment to set', fromZod(z.string().min(1).max(100)));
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
        const alignment = interaction.type == 'text' ? interaction.program.processedArgs[1] as string : interaction.options.getString('alignment');

        if(player == null) throw new Error("Choose a player.");
        if(alignment == null || alignment == "") throw new Error("Alignment must be specified.");

        const list = [] as User[];
        
        for(let i = 0; i < global.players.length; i++) {
            const user = await getUser(global.players[i].id, interaction.instance);

            if(user == null) throw new Error("User not registered.");

            list.push(user);
        }

        const user = list.find(user => user.nickname.toLowerCase() == player.toLowerCase());

        if(!user) throw new Error("Player not found.");

        const db = firebaseAdmin.getFirestore();

        const ref = stateRef(interaction.instance, ctx.game.id);

        await db.runTransaction(async t => {
            for(let i = 0; i < global.players.length; i++) {
                if(global.players[i].id == user.id) {
                    global.players[i].alignment = alignment == "null" || alignment == "default" ? null : alignment;
                }
            }

            t.update(ref, {
                players: global.players
            });
        });
        
        if(interaction.type != 'text') {
            await interaction.editReply({ content: "Alignment set."});
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;

export const InitialCommand = {
    name: "initial",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName("initial")
        .setDescription("Resend alignment picker."),
    text: () => {
        return new Command()
            .name('initial')
            .description('resend alignment picker');
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply();
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }
       
        await setAlignments(interaction.instance, (await getCommandGame(interaction)).game.name);

        if(interaction.type != 'text') {
            await interaction.editReply({ content: "Message sent."});
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;

export const ConfirmCommand = {
    name: "confirm",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName("confirm")
        .setDescription("Confirm current alignments, add mafia players, and start day 1."),
    text: () => {
        return new Command()
            .name('confirm')
            .description('Confirm current alignments, add mafia players (and their coaches) to mafia chat, send mafia invite, and initialize day 1.');
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        await confirmAlignments(await getCommandGame(interaction));

        if(interaction.type != 'text') {
            await interaction.editReply({ content: "Alignments confirmed." });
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