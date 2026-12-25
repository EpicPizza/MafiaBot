import { Command } from "commander";
import { ChannelType, ChatInputCommandInteraction, Colors, EmbedBuilder, SlashCommandSubcommandBuilder, type TextChannel } from "discord.js";
import { z } from "zod";
import { Event, type TextCommand } from '../../discord';
import client from "../../discord/client";
import { removeReactions } from "../../discord/helpers";
import { firebaseAdmin } from "../../utils/firebase";
import { Instance } from "../../utils/instance";
import { channelOf, findGameForChannel, getGameContext, labelReplies, type GameContext } from "../../utils/mafia/context";
import { getActiveGameDocs } from "../../utils/mafia/gameCache";
import { gameRef, getGameByName, type Signups } from "../../utils/mafia/games";
import { type RoleQueue } from "../../utils/mafia/invite";
import { revokeMafiaAccess, setupCoachOnChannel } from "../../utils/mafia/main";
import { coachKeepsSpectator, isGameStarted, type Coach } from "../../utils/mafia/state";
import { getUser, getUserByChannel, getUserByName, type User } from "../../utils/mafia/user";
import { Subcommand } from "../../utils/subcommands";
import { fromZod } from '../../utils/text';
import { grantMafiaChatAccess } from "./alignments";

async function isPlayerInMafiaChat(playerId: string, ctx: GameContext): Promise<boolean> {
    const alivePlayer = ctx.state.players.find(player => player.id == playerId);
    if(!alivePlayer) return false;

    if(ctx.state.day >= 1 && alivePlayer.alignment == 'mafia') return true;
    if(ctx.gameSetup.mafia.permissionOverwrites.cache.has(playerId)) return true;

    const queuedMafia = await firebaseAdmin.getFirestore()
        .collection('instances').doc(ctx.instance.id)
        .collection('roles')
        .where('id', '==', playerId)
        .where('server', '==', 'tertiary')
        .where('game', '==', ctx.game.id)
        .get();

    return queuedMafia.docs.some(doc => (doc.data() as RoleQueue).permissions?.channel == ctx.gameSetup.mafia.id);
}

async function resolveCoachGame(
    gameArg: string | undefined,
    channelId: string | null,
    dmChannel: TextChannel | null,
    activeGames: Signups[],
    instance: Instance,
): Promise<Signups | null> {
    if(gameArg) {
        return await getGameByName(gameArg, instance);
    }

    if(dmChannel) {
        const ownerDoc = activeGames.find(g => g.channels?.dms == dmChannel.parentId);
        if(ownerDoc) return ownerDoc;

        const running = await findGameForChannel(instance, dmChannel.id);
        if(running) return running.game;

        const legacy = activeGames.filter(g => g.channels?.dms == undefined);
        if(legacy.length == 1) return legacy[0];

        return null;
    }

    const running = await findGameForChannel(instance, channelId);
    if(running) return running.game;

    if(channelId != null) {
        const channel = client.channels.cache.get(channelId) ?? await client.channels.fetch(channelId).catch(() => null);
        const base = channel && channel.isThread() ? channel.parent : channel;
        const category = base && 'parentId' in base ? base.parentId : null;

        const owner = activeGames.find(game =>
            [game.channels.main, game.channels.spec, game.channels.mafia].includes(channelId) ||
            (base != null && [game.channels.main, game.channels.spec, game.channels.mafia].includes(base.id)) ||
            (category != null && category == game.channels.dms)
        );

        if(owner) return owner;
    }

    if(activeGames.length == 1) return activeGames[0];
    if(activeGames.length == 0) throw new Error("No active games found.");

    throw new Error("More than one active game exists (" + activeGames.map(g => g.name).join(", ") + "). Specify a game with -g or run this in the game's channels.");
}

async function replyMessage(interaction: Event<TextCommand | ChatInputCommandInteraction>, content: string) {
    if(interaction.type != 'text') {
        await interaction.editReply({ content });
    } else {
        await removeReactions(interaction.message);
        await interaction.reply({ content });
    }
}

async function replySuccess(interaction: Event<TextCommand | ChatInputCommandInteraction>, slashContent: string) {
    if(interaction.type != 'text') {
        await interaction.editReply({ content: slashContent });
    } else {
        await removeReactions(interaction.message);
        await interaction.message.react("✅");
    }
}

async function upsertCoach(instance: Instance, gameId: string, entry: Coach): Promise<(Coach | string)[]> {
    const db = firebaseAdmin.getFirestore();
    const ref = gameRef(instance, gameId);

    return await db.runTransaction(async t => {
        const doc = await t.get(ref);
        const existing = (doc.data()?.coaches ?? []) as (Coach | string)[];
        const filtered = existing.filter(c => {
            if(typeof c == 'string') return !(entry.player == null && c == entry.id);
            return !(c.id == entry.id && c.player == entry.player);
        });
        const next = [...filtered, entry];
        t.update(ref, { coaches: next });
        return next;
    });
}

export const CoachCommand = {
    name: "coach",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('coach')
        .setDescription('Adds, removes, or lists coaches for a game.')
        .addStringOption(option =>
            option
                .setName('coach')
                .setDescription('Nickname of the coach. Omit to list coaches.')
                .setRequired(false)
                .setAutocomplete(true)
        )
        .addStringOption(option =>
            option
                .setName('for')
                .setDescription('Nickname of the player being coached (optional inside a DM channel).')
                .setRequired(false)
                .setAutocomplete(true)
        )
        .addStringOption(option =>
            option
                .setName('game')
                .setDescription('Game name. Defaults to this channel\'s game or the only active game.')
                .setRequired(false)
                .setAutocomplete(true)
        )
        .addBooleanOption(option =>
            option
                .setName('spectator')
                .setDescription('Keep spectator roles instead of removing them.')
                .setRequired(false)
        )
        .addBooleanOption(option =>
            option
                .setName('remove')
                .setDescription('Remove this coach instead of adding them.')
                .setRequired(false)
        ),
    text: () => {
        return new Command()
            .name('coach')
            .description('Adds, removes, or lists coaches. Run `?mod coach <coach>` in a DM channel, `?mod coach <coach> <player> [-g <game>] [-s]` before or during a game, or `?mod coach [-g <game>]` to list.')
            .argument('[coach]', 'nickname of coach', fromZod(z.string().min(1).max(100)))
            .argument('[for]', 'nickname of player being coached (optional inside a DM channel)', fromZod(z.string().min(1).max(100)))
            .option('-g, --game <name>', 'game name, defaults to this channel\'s game or the only active game', fromZod(z.string().min(1).max(100)))
            .option('-s, --spectator', 'keep spectator roles instead of removing them')
            .option('-r, --remove', 'remove this coach instead of adding them');
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const setup = interaction.instance.setup;
        const channel = interaction.type == 'text' ? interaction.message.channel : interaction.channel;

        const coachArg = interaction.type == 'text'
            ? interaction.program.processedArgs[0] as string | undefined ?? undefined
            : interaction.options.getString('coach') ?? undefined;
        const forArg = interaction.type == 'text'
            ? interaction.program.processedArgs[1] as string | undefined ?? undefined
            : interaction.options.getString('for') ?? undefined;
        const gameArg = interaction.type == 'text'
            ? interaction.program.getOptionValue('game') as string | undefined ?? undefined
            : interaction.options.getString('game') ?? undefined;
        const spectator = interaction.type == 'text'
            ? interaction.program.getOptionValue('spectator') === true
            : interaction.options.getBoolean('spectator') === true;
        const remove = interaction.type == 'text'
            ? interaction.program.getOptionValue('remove') === true
            : interaction.options.getBoolean('remove') === true;

        const activeGameDocs = await getActiveGameDocs(interaction.instance.id);
        const activeGames = activeGameDocs.map(doc => ({ ...doc.data(), id: doc.id }) as Signups);

        const dmCategories = new Set([
            setup.secondary.dms.id,
            ...activeGames.map(g => g.channels?.dms).filter((id): id is string => id != undefined),
        ]);

        const dmChannel: TextChannel | null =
            channel != null &&
            channel.type == ChannelType.GuildText &&
            channel.guildId == setup.secondary.guild.id &&
            channel.parentId != null &&
            dmCategories.has(channel.parentId)
                ? channel
                : null;

        const game = await resolveCoachGame(gameArg, channelOf(interaction), dmChannel, activeGames, interaction.instance);
        const inTargetGameDm = dmChannel != null && (game == null || dmChannel.parentId == (game.channels.dms ?? setup.secondary.dms.id));

        if(game) labelReplies(interaction, game.name);

        // List mode
        if(coachArg == undefined) {
            if(forArg != undefined || remove || spectator) throw new Error("Coach nickname must be specified.");
            if(game == null) throw new Error("No active game found.");

            const started = await isGameStarted(interaction.instance, game.id);
            const entries = game.coaches ?? [];

            const lines = await Promise.all(entries.map(async entry => {
                const coachId = typeof entry == 'string' ? entry : entry.id;
                const playerId = typeof entry == 'string' ? null : entry.player;
                const keepsSpec = typeof entry != 'string' && entry.spectator === true;
                const suffix = keepsSpec ? " (spectator)" : "";

                const [coachUser, playerUser] = await Promise.all([
                    getUser(coachId, interaction.instance),
                    playerId != null ? getUser(playerId, interaction.instance) : undefined,
                ]);

                const coachName = coachUser?.nickname ?? `<@${coachId}>`;
                if(playerId == null) return `${coachName}${suffix}`;

                const playerName = playerUser?.nickname ?? `<@${playerId}>`;
                return `${coachName} → ${playerName}${suffix}`;
            }));

            const embed = new EmbedBuilder()
                .setTitle(`Coaches » ${game.name}`)
                .setColor(Colors.Blue)
                .setDescription(lines.length == 0 ? "No coaches set." : lines.join("\n"))
                .setFooter({ text: started ? "Game in progress" : "Will be added when the game starts" });

            if(interaction.type != 'text') {
                await interaction.editReply({ embeds: [embed] });
            } else {
                await removeReactions(interaction.message);
                await interaction.reply({ embeds: [embed] });
            }
            return;
        }

        // Resolve coach and coached player for Add and Remove modes
        const coachUser = await getUserByName(coachArg, interaction.instance, true);
        if(!coachUser || (coachUser.state != 1 && coachUser.state != 6)) throw new Error("Player not found.");

        let coachedPlayer: User | undefined = undefined;
        if(forArg != undefined) {
            coachedPlayer = await getUserByName(forArg, interaction.instance, true);
            if(!coachedPlayer || (coachedPlayer.state != 1 && coachedPlayer.state != 6)) throw new Error("Player not found.");
        } else if(inTargetGameDm && dmChannel != null) {
            coachedPlayer = await getUserByChannel(dmChannel.id, interaction.instance);
        } else if(!remove) {
            throw new Error("Specify the player being coached (`?mod coach <coach> <player>`), or run `?mod coach <coach>` inside a DM channel.");
        }

        if(coachedPlayer && coachUser.id == coachedPlayer.id) {
            throw new Error("A player cannot coach themselves.");
        }

        // Remove mode
        if(remove) {
            if(game == null) throw new Error("No active game found.");

            const gameDoc = await gameRef(interaction.instance, game.id).get();
            const existing = (gameDoc.data()?.coaches ?? []) as (Coach | string)[];

            const matchesRemoval = (c: Coach | string) => {
                if(coachedPlayer != undefined) {
                    return typeof c == 'string' ? c == coachUser.id : c.id == coachUser.id && c.player == coachedPlayer.id;
                } else if(inTargetGameDm) {
                    return typeof c == 'string' ? c == coachUser.id : c.id == coachUser.id && c.player == null;
                } else {
                    return typeof c == 'string' ? c == coachUser.id : c.id == coachUser.id;
                }
            };

            const removedEntries = existing.filter(matchesRemoval);
            const remaining = existing.filter(c => !matchesRemoval(c));

            const hasDmOverwrite = inTargetGameDm && dmChannel != null && dmChannel.permissionOverwrites.cache.has(coachUser.id);
            if(removedEntries.length == 0 && !hasDmOverwrite) {
                throw new Error(`${coachUser.nickname} is not set as a coach${coachedPlayer ? " for " + coachedPlayer.nickname : ""} in ${game.name}.`);
            }

            if(removedEntries.length > 0) {
                await gameRef(interaction.instance, game.id).update({ coaches: remaining });
            }

            const started = await isGameStarted(interaction.instance, game.id);

            const revokedChannels = new Map<string, { channel: TextChannel, ownerId: string | null }>();

            if(inTargetGameDm && dmChannel != null) {
                const dmOwner = await getUserByChannel(dmChannel.id, interaction.instance);
                revokedChannels.set(dmChannel.id, { channel: dmChannel, ownerId: dmOwner?.id ?? null });
            }

            await Promise.all(removedEntries.map(async entry => {
                if(typeof entry == 'string' || entry.player == null) return;

                const owner = await getUser(entry.player, interaction.instance);
                if(!owner?.channel) return;

                const fetched = await setup.secondary.guild.channels.fetch(owner.channel).catch(() => null);
                if(fetched == null || fetched.type != ChannelType.GuildText) return;

                if(started || (game.channels.dms != undefined && fetched.parentId == game.channels.dms)) {
                    revokedChannels.set(fetched.id, { channel: fetched, ownerId: owner.id });
                }
            }));

            await Promise.all([...revokedChannels.values()].map(async ({ channel: target, ownerId }) => {
                if(coachUser.id == ownerId) return;
                if(target.permissionOverwrites.cache.has(coachUser.id)) {
                    await target.permissionOverwrites.delete(coachUser.id);
                }
            }));

            let mafiaRevoked = false;
            let mafiaChannelId: string | null = null;

            if(started) {
                const ctx = await getGameContext(interaction.instance, game.id);
                mafiaChannelId = ctx.gameSetup.mafia.id;

                const stillCoachesMafia = (await Promise.all(
                    remaining
                        .filter((c): c is Coach => typeof c != 'string' && c.id == coachUser.id && c.player != null)
                        .map(c => isPlayerInMafiaChat(c.player!, ctx))
                )).some(Boolean);

                if(!stillCoachesMafia) {
                    await revokeMafiaAccess(coachUser.id, setup, ctx.gameSetup.mafia);
                    mafiaRevoked = true;
                }
            }

            const queuedDocs = await firebaseAdmin.getFirestore()
                .collection('instances').doc(interaction.instance.id)
                .collection('roles')
                .where('id', '==', coachUser.id)
                .where('game', '==', game.id)
                .get();

            await Promise.all(queuedDocs.docs.map(async doc => {
                const targetId = (doc.data() as RoleQueue).permissions?.channel;
                if(targetId == undefined) return;

                if(revokedChannels.has(targetId) || (mafiaRevoked && targetId == mafiaChannelId)) {
                    await doc.ref.delete();
                }
            }));

            const removedLive = revokedChannels.size > 0 || mafiaRevoked;
            const message = `Removed ${coachUser.nickname} as coach${coachedPlayer ? " for " + coachedPlayer.nickname : ""} in ${game.name}.${started || removedLive ? " Spectator roles were not changed." : ""}`;

            await replySuccess(interaction, message);
            return;
        }

        // Add mode
        const started = game != null ? await isGameStarted(interaction.instance, game.id) : false;

        let targetChannel: TextChannel | null = null;
        let runningCtx: GameContext | undefined = undefined;

        if(inTargetGameDm && dmChannel != null) {
            targetChannel = dmChannel;
            runningCtx = started && game != null ? await getGameContext(interaction.instance, game.id) : undefined;
        } else {
            if(game == null || coachedPlayer == undefined) {
                throw new Error("Specify the player being coached (`?mod coach <coach> <player>`), or run `?mod coach <coach>` inside a DM channel.");
            }

            if(started) {
                if(!game.signups.includes(coachedPlayer.id)) {
                    throw new Error(`${coachedPlayer.nickname} is not in ${game.name}.`);
                }

                runningCtx = await getGameContext(interaction.instance, game.id);

                if(coachedPlayer.channel == null) {
                    throw new Error(`${coachedPlayer.nickname} does not have an active DM channel in ${game.name}.`);
                }

                const fetched = await setup.secondary.guild.channels.fetch(coachedPlayer.channel).catch(() => null);
                if(fetched == null || fetched.type != ChannelType.GuildText) {
                    throw new Error(`${coachedPlayer.nickname} does not have an active DM channel in ${game.name}.`);
                }

                targetChannel = fetched;
            } else {
                // Check if Upick pregame already opened the player's DM channel in this game's DM category.
                if(game.channels.dms != undefined && coachedPlayer.channel != null) {
                    const fetched = await setup.secondary.guild.channels.fetch(coachedPlayer.channel).catch(() => null);
                    if(fetched != null && fetched.type == ChannelType.GuildText && fetched.parentId == game.channels.dms) {
                        targetChannel = fetched;
                    }
                }

                if(targetChannel == null) {
                    const coachEntry: Coach = {
                        id: coachUser.id,
                        player: coachedPlayer.id,
                        ...(spectator ? { spectator: true } : {}),
                    };

                    await upsertCoach(interaction.instance, game.id, coachEntry);

                    let message = `Set ${coachUser.nickname} as coach for ${coachedPlayer.nickname} in ${game.name}${spectator ? " (keeping spectator roles)" : ""}.`;
                    if(!game.signups.includes(coachedPlayer.id)) {
                        message += `\nNote: ${coachedPlayer.nickname} is not signed up for ${game.name} yet.`;
                    }

                    await replySuccess(interaction, message);
                    return;
                }
            }
        }

        // Live channel path
        let updatedCoaches: (Coach | string)[] | undefined = undefined;
        if(game != null) {
            const coachEntry: Coach = {
                id: coachUser.id,
                player: coachedPlayer?.id ?? null,
                ...(spectator ? { spectator: true } : {}),
            };

            updatedCoaches = await upsertCoach(interaction.instance, game.id, coachEntry);
        }

        const keepSpectator = updatedCoaches != undefined ? coachKeepsSpectator(updatedCoaches, coachUser.id) : spectator;

        const { deadInvite } = await setupCoachOnChannel(coachUser.id, targetChannel, interaction.instance, game?.id ?? null, { keepSpectator });

        let mafiaAdded = false;
        let mafiaInvite: string | null = null;

        if(runningCtx && coachedPlayer && await isPlayerInMafiaChat(coachedPlayer.id, runningCtx)) {
            const inMafiaServer = await grantMafiaChatAccess(coachUser.id, runningCtx, { keepSpectator });
            if(inMafiaServer) {
                mafiaAdded = true;
            } else {
                const invite = await setup.tertiary.guild.invites.create(runningCtx.gameSetup.mafia, { unique: true });
                mafiaInvite = `https://discord.com/invite/${invite.code}`;
            }
        }

        if(deadInvite == null && mafiaInvite == null) {
            await replySuccess(
                interaction,
                `Added ${coachUser.nickname} as coach in <#${targetChannel.id}>${mafiaAdded ? " and added them to mafia chat" : ""}${keepSpectator ? " (keeping spectator roles)" : ""}.`,
            );
        } else {
            const lines = [] as string[];

            if(deadInvite != null) {
                lines.push(`${coachUser.nickname} is not in the dead chat server. Here is an invite (they'll get access to <#${targetChannel.id}> when they join):\n${deadInvite}`);
            } else {
                lines.push(`Added ${coachUser.nickname} as coach in <#${targetChannel.id}>.`);
            }

            if(mafiaInvite != null) {
                lines.push(`${coachUser.nickname} is not in the mafia server. Here is an invite (they'll get access to mafia chat when they join):\n${mafiaInvite}`);
            } else if(mafiaAdded) {
                lines.push(`Also added ${coachUser.nickname} to mafia chat.`);
            }

            await replyMessage(interaction, lines.join("\n"));
        }
    }
} satisfies Subcommand;
