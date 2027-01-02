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
import { getUserByName } from "../../utils/mafia/user";
import { getSetup, Setup, } from "../../utils/setup";
import { Subcommand } from "../../utils/subcommands";
import { Instance } from "../../utils/instance";
import { clearCoachesForPlayer, revokeMafiaAccess, type Player } from "../../utils/mafia/main";
import { isAliveAnywhere, stateRef } from "../../utils/mafia/state";
import { clearSelfTimeout } from "../../utils/mafia/timeout";
import { getCommandGame, updateCachedContext, type GameContext } from "../../utils/mafia/context";

export const KillCommand = {
    name: "kill",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName("kill")
        .setDescription("Kill a player without giving them spectator.")
        .addStringOption(option =>
            option
                .setName("player")
                .setDescription("Which player to add.")
                .setRequired(true)
                .setAutocomplete(true)),
    text: () => {
        return new Command()
            .name('kill')
            .description('Does not add spectator roles immediently after removing. Will remove their mafia chat permissions if they are mafia. Use /mod spectator or ?mod spectator to add spectator roles to them later or ending the game will add spectator roles as well.')
            .argument('<player>', 'nickname of player', fromZod(z.string().min(1).max(100)));
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const playerInput = interaction.type == 'text' ? interaction.program.processedArgs[0] as string : interaction.options.getString('player');
        if(playerInput == null) throw new Error("Choose a player.");

        await killPlayer(playerInput, await getCommandGame(interaction));
        
        if(interaction.type != 'text') {
            await interaction.editReply({ content: "Player killed."});
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;

export async function onRemove(ctx: GameContext, removed: string) {
    const extensions = getEnabledExtensions(ctx);

    const promises = [] as Promise<any>[];

    extensions.forEach(extension => { promises.push(extension.onRemove(ctx, removed)) });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function killPlayer(name: string, ctx: GameContext) {
    const { instance, game, gameSetup, state: global } = ctx;
    
    const user = await getUserByName(name, instance);
    if(!user) throw new Error("Player not found.");

    const main = await instance.setup.primary.guild.members.fetch(user.id).catch(() => undefined);
    if(main != null) await main.roles.remove(ctx.gameSetup.alive);
    
    const mafia = await instance.setup.tertiary.guild.members.fetch(user.id).catch(() => undefined);
    if(mafia != null) {
        await revokeMafiaAccess(mafia.id, instance.setup, gameSetup.mafia);
        if(!(await isAliveAnywhere(user.id, instance, game.id)) && mafia.roles.cache.has(instance.setup.tertiary.access.id)) {
            await mafia.roles.remove(instance.setup.tertiary.access);
        }
    }

    const db = firebaseAdmin.getFirestore();

    const ref = stateRef(instance, game.id);

    await db.runTransaction(async t => {
        const doc = await t.get(ref);
        const current = (doc.data()?.players ?? global.players) as Player[];
        const next = current.filter(player => player.id != user.id);

        t.update(ref, {
            players: next
        });

        global.players = next;
    });

    updateCachedContext(ctx);

    await clearCoachesForPlayer(user.id, ctx, { restoreSpectator: false });

    await clearSelfTimeout(instance, game.id, user.id).catch(() => undefined);

    await onRemove(ctx, user.id);
}
