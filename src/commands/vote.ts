import { Command } from "commander";
import { ApplicationCommandType, AutocompleteInteraction, ChatInputCommandInteraction, ContextMenuCommandBuilder, ContextMenuCommandInteraction, PermissionsBitField, SlashCommandBuilder } from "discord.js";
import { z } from "zod";
import { Data, Event } from '../discord';
import { TextCommand } from '../discord';
import { fromZod } from '../utils/text';
import { getEnabledExtensions } from "../utils/extensions";
import { firebaseAdmin } from "../utils/firebase";
import { capitalize, placeVote, removeVote, retrieveVotes, storeVotes, wipeVotes } from "../utils/mafia/fakevotes";
import { getGameByID } from "../utils/mafia/games";
import { getAliasesForUsers, getAllNicknames, getUserByName, getUsersArray, type User } from "../utils/mafia/user";
import { formatAmbiguousCandidates, matchDirectVoteTarget, matchVoteTarget, type VoteMatchResult } from "../utils/mafia/fuzzyVote";
import { TransactionResult, defaultVote, handleHammer } from "../utils/mafia/vote";
import { getSetup } from "../utils/setup";
import { getCommandGame, type GameContext } from "../utils/mafia/context";

module.exports = {
    data: [
        { 
            type: 'slash',
            name: 'slash-vote',
            command: new SlashCommandBuilder()
                .setName('vote')
                .setDescription('Vote for a player.')
                .addStringOption(option =>
                    option  
                        .setName('player')
                        .setDescription('Which player to vote for?')
                        .setRequired(true)
                        .setAutocomplete(true)
                )
        },
        { 
            type: 'slash',
            name: 'slash-unvote',
            command: new SlashCommandBuilder()
                .setName('unvote')
                .setDescription('Remove your vote.')
        },
        {
            type: 'context',
            name: 'context-Vote',
            command: new ContextMenuCommandBuilder()
                .setName('Vote')
                 .setType(ApplicationCommandType.User)
        },
        {
            type: 'text',
            name: 'text-vote',
            command: () => {
                return new Command()
                    .name('vote')
                    .description('Vote for a player.')
                    .argument('[vote]', 'which player to vote for', fromZod(z.string().min(1).max(100)))
                    .option('--fuzzy', 'use fuzzy matching for player names');
            }
        },
        {
            type: 'text',
            name: 'text-unvote',
            command: () => {
                return new Command()
                    .name('unvote')
                    .description('Remove your vote.');
            }
        }
    ] satisfies Data[],

    execute: async (interaction: Event<ChatInputCommandInteraction | ContextMenuCommandInteraction | TextCommand | AutocompleteInteraction>) => {
        interaction.inInstance();

        const ctx = await getCommandGame(interaction);

        const global = ctx.state;
        
        if(interaction.type != 'text' && interaction.isAutocomplete()) {
            if(global.started == false) {
                await interaction.respond(
                    [ { name: "Use text command!", value: "Aarav" } ]
                );
            }

            const focusedValue = interaction.options.getFocused();

            const nicknames = await getAllNicknames(interaction.instance);

            const filtered = nicknames.filter(choice => choice.toLowerCase().startsWith(focusedValue.toLowerCase())).slice(0, 25);;

            await interaction.respond(
                filtered.map(choice => ({ name: choice, value: choice })),
            );

            return;
        }

        const player = (() => {
            if(interaction.type == 'text') {
                return interaction.program.processedArgs[0] ?? null;
            } else if (interaction.isChatInputCommand()) {
                return interaction.options.getString('player');
            } else {
                return interaction.targetId;
            }
        })();

        if(global.started == false) {
            if(!(interaction.type == 'text')) throw new Error("Use text command!");
                
            const votes = await retrieveVotes(interaction.message.channelId);
            

            if(interaction.name == 'unvote' || player == null) {
                removeVote(interaction.user.id, votes);
            } else if(interaction.program.processedArgs[0] == "clear") {
                if(!interaction.message.guild) throw new Error("not here?");
                
                const member = await interaction.message.guild.members.fetch({ user: interaction.user.id, cache: true });

                if(!member.permissions.has(PermissionsBitField.Flags.ManageMessages)) throw new Error("Invalid permissions! (Manage Messages)");

                wipeVotes(votes);
            } else {
                placeVote({
                    name: capitalize(interaction.program.processedArgs[0] as string),
                    timestamp: new Date().valueOf(),
                    id: interaction.user.id,
                }, votes);
            }
            
            await storeVotes(interaction.message.channelId, votes);

            await interaction.message.react('✅');
            
            return;
        }

        if(global.locked == true) throw new Error("Game is locked!");
        if(global.grace == true) throw new Error("Game is in grace period.");

        if(interaction.type != 'text') await interaction.deferReply();
        
        const setup = interaction.instance.setup;
        const game = ctx.game;

        if(interaction.type == 'text') {
            if(interaction.message.channelId != ctx.gameSetup.main.id) throw new Error("Must vote in main chat.");
        } else {
            if(interaction.channelId != ctx.gameSetup.main.id) throw new Error("Must vote in main chat.");
        }

        const users = await getUsersArray(game.signups, interaction.instance);

        const author = (interaction.type == 'text') ? interaction.message.author : interaction.user;
        const voter = users.find(user => user.id == author.id);

        const type = (!(interaction.type == 'text') ? interaction.commandName == "unvote" : (interaction.name == "unvote" || interaction.program.args.length == 0)) ? "unvote" : "vote";

        if(voter == undefined) throw new Error("You're not in this game?");

        const useFuzzy = interaction.type == 'text' && interaction.program.getOptionValue('fuzzy') === true;

        let voting: User | undefined = undefined;
        let shouldReplyOnText = false;

        if(type == 'vote') {
            if(typeof player != 'string') throw new Error("Player not found!");

            const aliveIds = new Set(global.players.map(p => p.id));
            const aliveUsers = users.filter(user => aliveIds.has(user.id));
            const deadUsers = users.filter(user => !aliveIds.has(user.id));

            let match: VoteMatchResult | null = matchDirectVoteTarget(player, aliveUsers, deadUsers);
            if(match == null) {
                if(useFuzzy) {
                    const aliases = await getAliasesForUsers(game.signups, interaction.instance);
                    match = matchVoteTarget(player, aliveUsers, deadUsers, aliases);
                } else {
                    const exactAlias = await getUserByName(player, interaction.instance, true);
                    match = exactAlias && aliveIds.has(exactAlias.id)
                        ? { status: 'exact', user: exactAlias }
                        : { status: 'none' };
                }
            }

            if(match.status == 'none') throw new Error("Player not found!");
            if(match.status == 'ambiguous') {
                throw new Error(`Ambiguous player! Did you mean ${formatAmbiguousCandidates(match.candidates)}?`);
            }

            voting = match.user;
            shouldReplyOnText = match.status == 'fuzzy';
        }

        const extensions = await getEnabledExtensions(ctx);
        const extension = extensions.find(extension => extension.priority.includes("onVote"));

        const db = firebaseAdmin.getFirestore();

        const result = await db.runTransaction(async t => {
            let result: undefined | TransactionResult = undefined;

            if(extension) result = await extension.onVote(ctx, voter, voting, type, users, t) ?? undefined;

            if(result == undefined) result = await defaultVote(ctx, voter, voting, type, users, t);

            return result;
        }) satisfies TransactionResult;

        if(interaction.type == 'text') {
            await interaction.message.react(result.reply.emoji);

            if(shouldReplyOnText) {
                const replyContent = voting && result.reply.typed.endsWith("vote is unchanged!")
                    ? `${result.reply.typed} (${voting.nickname})`
                    : result.reply.typed;

                await interaction.reply({ content: replyContent });
            }

            if(result.setMessage) await result.setMessage(interaction.message.id);
        } else {
            const message = await interaction.editReply({ content: result.reply.typed });

            if(result.setMessage) await result.setMessage(message.id);
        }

        await handleHammer(result.hammer, ctx);
    }
}

