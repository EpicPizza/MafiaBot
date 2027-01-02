import { EmbedBuilder } from "@discordjs/builders";
import Discord, { ButtonInteraction, CategoryChannel, ChannelType, ChatInputCommandInteraction, Colors, GuildMember, OverwriteType, PermissionsBitField, TextChannel } from "discord.js";
import { CollectionReference, DocumentSnapshot, Firestore, Query } from "firebase-admin/firestore";
import client from "../../discord/client";
import { removeReactions } from "../../discord/helpers";
import { type TextCommand } from '../../discord';
import { getExtensions } from "../extensions";
import { firebaseAdmin } from "../firebase";
import { clearFiles } from "../google/doc";
import { type Setup } from "../setup";
import { GameSetup, Signups, gameRef, getGameByID, getGameByName, getGameSetup, refreshSignup, setChatPermissions } from "./games";
import { invitePlayerToServers, onjoin, pruneRoleQueue, type RoleQueue } from "./invite";
import { User, getPlayerObjects, getUser, getUsersArray } from "./user";
import { Instance } from "../instance";
import { canSpectate, coachKeepsSpectator, createGameState, getCoachIds, getCoachesForPlayer, isAliveAnywhere, isCoachingAnywhere, isGameStarted, settingsRef, stateRef, type Coach } from "./state";
import { channelOf, clearRunningCache, getGameContext, getRunningGame, labelReplies, updateCachedContext, clearCachedContext, type GameContext } from "./context";
import { refreshVoteBoard } from "./voteBoard";
import { getActiveGameDocs } from "./gameCache";

const pings = true;

export interface Player {
    id: string,
    alignment: 'mafia' | 'neutral' | string | null;
}

export function generateOverwrites(id: string) {
    return [
        {
            id: id,
            allow: [
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
                PermissionsBitField.Flags.AddReactions, 
                PermissionsBitField.Flags.AttachFiles, 
                PermissionsBitField.Flags.EmbedLinks, 
                //PermissionsBitField.Flags.SendPolls, 
                PermissionsBitField.Flags.SendVoiceMessages,
                PermissionsBitField.Flags.UseExternalEmojis,
                PermissionsBitField.Flags.UseApplicationCommands,
            ],
            deny: [
                PermissionsBitField.Flags.SendTTSMessages
            ]
        }
    ] 
}

export function editOverwrites() {
    return {
        ViewChannel: true,
        SendMessages: true,
        AddReactions: true, 
        AttachFiles: true, 
        EmbedLinks: true, 
        SendPolls: true, 
        SendVoiceMessages: true,
        UseExternalEmojis: true,
        SendTTSMessages: false,
        UseApplicationCommands: true,
        PinMessages: true,
    }
}

export function viewOverwrites() {
    return {
        ViewChannel: true,
        SendMessages: false,
        AddReactions: false, 
        AttachFiles: false, 
        EmbedLinks: false, 
        SendPolls: false, 
        SendVoiceMessages: false,
        UseExternalEmojis: false,
        SendTTSMessages: false,
        UseApplicationCommands: false,
        PinMessages: false,
    }
}

export async function unlockExtensions(ctx: GameContext, increment: boolean) {
    const extensions = getExtensions(ctx.state.extensions);

    const promises = [] as Promise<any>[];

    extensions.forEach(extension => { promises.push(extension.onUnlock(ctx, increment)) });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function unlockGame(ctx: GameContext, increment: boolean = false, ping: boolean = true) {
    const { instance, game, state: global } = ctx;
    const setup = instance.setup;
    const { main, alive } = ctx.gameSetup;

    if(setup == undefined) throw new Error("Setup not complete.");
    if(typeof setup == 'string') throw new Error("An unexpected error occurred.");
    if(!global.started) return await main.send("Failed to unlock channel, game has not started.");
    if(!global.locked) throw new Error("Already unlocked.");

    await main.permissionOverwrites.create(alive.id, {
        SendMessages: true,
        AddReactions: true, 
        AttachFiles: true, 
        EmbedLinks: true, 
        //SendPolls: true, 
        SendVoiceMessages: true,
        UseExternalEmojis: true,
        SendTTSMessages: false,
        UseApplicationCommands: true,
    });

    await main.permissionOverwrites.create(setup.primary.gang.id, {
        ViewChannel: true,
        SendMessages: false,
        AddReactions: true,
        AttachFiles: false,
        EmbedLinks: false,
        //SendPolls: false,
        SendVoiceMessages: false,
        UseExternalEmojis: true,
        UseApplicationCommands: false,
        CreatePublicThreads: false,
        CreatePrivateThreads: false, 
        SendMessagesInThreads: false
    });

    const db = firebaseAdmin.getFirestore();

    const ref = stateRef(instance, game.id);

    const day = increment ? global.day + 1 : global.day;

    await ref.update({
        started: true,
        locked: false,
        day: day,
    });

    global.locked = false;
    global.day = day;
    updateCachedContext(ctx);

    await db.collection('instances').doc(instance.id).collection('games').doc(game.id).collection('days').doc(day.toString()).set({
        game: game.id,
    }, { merge: true });

    const message = await main.send((pings && ping ? "<@&" + alive.id + ">" : "") + " Game has unlocked!");

    if(increment == true) {
        await db.collection('instances').doc(instance.id).collection('games').doc(game.id).collection('days').doc(day.toString()).set({
            game: game.id,
            players: global.players.map((player) => player.id),
            start: message.createdTimestamp,
        });
    }

    await unlockExtensions(ctx, increment);

    refreshVoteBoard(instance, game.id);
}

export async function lockExtensions(ctx: GameContext) {
    const extensions = getExtensions(ctx.state.extensions);

    const promises = [] as Promise<any>[];

    extensions.forEach(extension => { promises.push(extension.onLock(ctx)) });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function lockGame(ctx: GameContext) {
    const { instance, game, state: global } = ctx;
    const setup = instance.setup;
    const { main, alive } = ctx.gameSetup;

    if(setup == undefined) throw new Error("Setup not complete.");
    if(typeof setup == 'string') throw new Error("An unexpected error occurred.");
    if(!global.started) throw new Error("Failed to unlock channel, game has not started.");
    if(global.locked) throw new Error("Already locked.");

    await main.permissionOverwrites.create(alive.id, {});

    await main.permissionOverwrites.create(setup.primary.gang.id, {
        ViewChannel: true,
        SendMessages: false,
        AddReactions: true,
        AttachFiles: false,
        EmbedLinks: false,
        //SendPolls: false,
        SendVoiceMessages: false,
        UseExternalEmojis: true,
        UseApplicationCommands: false,
        CreatePublicThreads: false,
        CreatePrivateThreads: false, 
        SendMessagesInThreads: false
    });

    const db = firebaseAdmin.getFirestore();

    const ref = stateRef(instance, game.id);

    await ref.update({
        started: true,
        locked: true,
    });

    global.locked = true;
    updateCachedContext(ctx);

    await main.send("Game has locked!");

    await lockExtensions(ctx);

    refreshVoteBoard(instance, game.id);
}

export async function checkSignups(signups: string[], instance: Instance) {
    const setup = instance.setup;

    const results = await Promise.all(signups.map(async id => {
        const [primary, secondary, tertiary, user] = await Promise.all([
            setup.primary.guild.members.fetch(id).catch(() => undefined),
            setup.secondary.guild.members.fetch(id).catch(() => undefined),
            setup.tertiary.guild.members.fetch(id).catch(() => undefined),
            getUser(id, instance),
        ]);

        return {
            label: user?.nickname ?? `<@${id}>`,
            inPrimary: primary != undefined,
            inSecondary: secondary != undefined,
            inTertiary: tertiary != undefined,
        };
    }));

    const missingPrimary = results.filter(r => !r.inPrimary).map(r => r.label);
    const missingSecondary = results.filter(r => !r.inSecondary).map(r => r.label);
    const missingTertiary = results.filter(r => !r.inTertiary).map(r => r.label);

    const lines = [] as string[];
    if(missingPrimary.length > 0) lines.push("Not in Main Server: " + missingPrimary.join(", "));
    if(missingSecondary.length > 0) lines.push("Not in Dead Chat: " + missingSecondary.join(", "));
    if(missingTertiary.length > 0) lines.push("Not in Mafia Server: " + missingTertiary.join(", "));

    if(lines.length > 0) {
        throw new Error(
            "Cannot start game, not all players have joined the required servers:\n"
            + lines.join("\n")
            + (missingSecondary.length > 0 || missingTertiary.length > 0 ? "\n\nUse `?mod check` to send invites to missing players." : "")
        );
    }
}

// Deletes stale mafia server invites, keeping invites into active games' mafia channels
// (except clearGame when specified, e.g. at game start after all players have joined).
export async function deleteInvites(instance: Instance, clearGame?: string) {
    const setup = instance.setup;

    const activeDocs = await getActiveGameDocs(instance.id);
    const keep = new Set(
        activeDocs
            .filter(doc => doc.id != clearGame)
            .map(doc => (doc.data() as Signups).channels?.mafia)
            .filter((id): id is string => id != null)
    );

    const invites = Array.from((await setup.tertiary.guild.invites.fetch()).values());

    const promises = invites.filter(invite => invite.deletable && !keep.has(invite.channelId ?? "")).map(invite => invite.delete());

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function prepareGame(game: Signups, instance: Instance) {
    const db = firebaseAdmin.getFirestore();

    const state = {
        started: true,
        locked: true,
        players: game.signups.map((signup) => { return { id: signup, alignment: null } }),
        day: 0,
        grace: false,
    }

    await createGameState(instance, game.id, state);
}

export async function finishSignups(game: Signups, instance: Instance) {
    const db = firebaseAdmin.getFirestore();

    const ref = db.collection('instances').doc(instance.id).collection('games').doc(game.id);

    await ref.update({
        closed: true,
    })

    await refreshSignup(game.name, instance);
}

export async function setupPermissions(setup: Setup, gameSetup: GameSetup, lock: boolean) {
    await setChatPermissions(gameSetup.main, gameSetup.alive, setup.primary.gang, lock);
}

export async function setupDeadPlayer(player: Discord.GuildMember | undefined, setup: Setup) {
    if(player != undefined) {
        await player.roles.remove(setup.secondary.mod);
        await player.roles.remove(setup.secondary.spec);
    }
}

export async function setupMainPlayer(player: Discord.GuildMember, setup: Setup, gameSetup: GameSetup) {
    await player.roles.add(gameSetup.alive);
    await player.roles.remove(setup.primary.mod);
}

export async function setupMafiaPlayer(mafiaPlayer: GuildMember | undefined, setup: Setup, gameSetup: GameSetup) {
    if(mafiaPlayer?.joinedTimestamp) {
        await mafiaPlayer.roles.remove(setup.tertiary.mod);
        await mafiaPlayer.roles.remove(setup.tertiary.spec);
        await mafiaPlayer.roles.add(setup.tertiary.access);
    }
}

// Mafia chat access is a member permission overwrite on the game's mafia channel only. Never put member overwrites on the shared
// tertiary ongoing category: anyone who can view one of its channels receives its overwrite list, which would expose other games' mafia.
export async function grantMafiaAccess(id: string, setup: Setup, mafia: TextChannel) {
    await mafia.permissionOverwrites.edit(id, editOverwrites(), { type: OverwriteType.Member });
}

// Also removes any legacy member overwrite on the category from before access was per channel.
export async function revokeMafiaAccess(id: string, setup: Setup, mafia: TextChannel | undefined) {
    if(setup.tertiary.ongoing.permissionOverwrites.cache.has(id)) await setup.tertiary.ongoing.permissionOverwrites.delete(id);
    if(mafia?.permissionOverwrites.cache.has(id)) await mafia.permissionOverwrites.delete(id);
}

export async function clearMafiaAccess(setup: Setup, gameSetup: GameSetup) {
    const channels = [ setup.tertiary.ongoing, gameSetup.mafia ];

    for(const channel of channels) {
        const members = channel.permissionOverwrites.cache.filter(overwrite => overwrite.type == OverwriteType.Member);

        await Promise.all(members.map(overwrite => overwrite.delete()));
    }
}

async function setTag(userProfile: User, player: GuildMember) {
    const db = firebaseAdmin.getFirestore();

    await db.collection('tags').doc(player.id).set({
        id: player.id,
        color: player.displayHexColor,
        nickname: userProfile.nickname,
        pfp: player.avatarURL() ?? player.displayAvatarURL() ?? client.user?.displayAvatarURL() ?? "https://cdn.discordapp.com/avatars/1248187665548054588/cc206768cd2ecf8dfe96c1b047caa60f.webp?size=160"
    });
}

export async function setupPlayer(id: string, ctx: GameContext): Promise<TextChannel> {
    const { instance, gameSetup } = ctx;
    const setup = instance.setup;

    const db = firebaseAdmin.getFirestore();

    const { deadPlayer, userProfile, player, mafiaPlayer } = await getPlayerObjects(id, instance);

    if(player) await setupMainPlayer(player, setup, gameSetup);
    await setupDeadPlayer(deadPlayer, setup)
    await setupMafiaPlayer(mafiaPlayer, setup, gameSetup);
    if(player) await setTag(userProfile, player);

    let channel = await setup.secondary.guild.channels.fetch(userProfile.channel ?? "").catch(() => null);
    let newPlayer = channel == null;

    if(channel == null || channel.type != ChannelType.GuildText) {
        channel = await setup.secondary.guild.channels.create({ 
            parent: gameSetup.dms, 
            name: userProfile.nickname.toLowerCase()
        });

        await db.collection('instances').doc(instance.id).collection('users').doc(userProfile.id).update({
            channel: channel.id,
        });
    } else {
        await channel.setName(userProfile.nickname.toLowerCase());
    }

    if(channel.parentId != gameSetup.dms.id) {
        await channel.setParent(gameSetup.dms.id);
    } else {
        await channel.permissionOverwrites.edit(setup.secondary.spec.id, viewOverwrites());
    }

    if(!deadPlayer) {
        const invite = await setup.secondary.guild.invites.create(channel, { unique: true });

        await onjoin({
            id: userProfile.id,
            server: "secondary",
            roles: {},
            permissions: {
                channel: channel.id,
            },
            message: {
                channel: channel.id,
                content: "Welcome <@" + userProfile.id + ">! Check out the pins in the main mafia channel if you're still unsure how to play. You can also ask questions here to the game mod."
            },
            game: ctx.game.id,
        }, instance);

        const dm = await client.users.fetch(id).then(found => found.createDM()).catch(() => undefined);
        const sent = dm != undefined && (!pings || await dm.send("Join the Dead Chat server to play in mafia! Here's a server invite: \nhttps://discord.com/invite/" + invite.code).then(() => true).catch(() => false));

        if(!sent) {
            await gameSetup.spec.send("Unable to send dms to " + userProfile.nickname + ". Dead Chat invite:\nhttps://discord.com/invite/" + invite.code);
        }
    } else if(newPlayer) {
        await channel.permissionOverwrites.create(userProfile.id, editOverwrites());

        channel.send("Welcome <@" + userProfile.id + ">! Check out the pins in the main mafia channel if you're still unsure how to play. You can also ask questions here to the game mod.");
    } else {
        await channel.permissionOverwrites.create(userProfile.id, editOverwrites());
    }

    if(!mafiaPlayer) {
        const inviteResult = await invitePlayerToServers({
            id: userProfile.id,
            game: ctx.game,
            gameSetup,
            instance,
            servers: ['tertiary'],
            knownMissing: { tertiary: true },
        });

        if(inviteResult.links.length > 0 && !inviteResult.sent) {
            await gameSetup.spec.send("Unable to send dms to " + userProfile.nickname + ". Mafia Server invite:\n" + inviteResult.links[0].link);
        }
    }

    return channel;
}

function ignoreNotFound(e: any) {
    if(e?.code == 5) return; // NOT_FOUND (e.g. concurrently deleted by pruneRoleQueue)

    throw e;
}

// Clear any pending spectator invites so joining later won't re-add spectator.
export async function clearPendingSpectatorInvites(userId: string, instance: Instance) {
    const queued = await firebaseAdmin.getFirestore()
        .collection('instances').doc(instance.id)
        .collection('roles').where('id', '==', userId).get();

    await Promise.all(queued.docs.map(async doc => {
        const data = doc.data() as RoleQueue;
        if(!data.roles?.add?.includes("spectator")) return;

        const remaining = data.roles.add.filter(role => role != "spectator");
        const hasOtherWork = remaining.length > 0 || (data.roles.remove?.length ?? 0) > 0 || data.permissions != undefined || data.message != undefined;

        if(hasOtherWork) {
            await doc.ref.update({ "roles.add": remaining }).catch(ignoreNotFound);
        } else {
            await doc.ref.delete().catch(ignoreNotFound);
        }
    }));
}

export async function setupCoachOnChannel(
    coachId: string,
    channel: TextChannel,
    instance: Instance,
    gameId: string | null,
    options?: { keepSpectator?: boolean },
): Promise<{ deadInvite: string | null }> {
    const setup = instance.setup;
    const keepSpectator = options?.keepSpectator === true;

    const [deadMember, mafiaMember] = await Promise.all([
        setup.secondary.guild.members.fetch(coachId).catch(() => undefined),
        setup.tertiary.guild.members.fetch(coachId).catch(() => undefined),
        keepSpectator ? Promise.resolve() : clearPendingSpectatorInvites(coachId, instance),
    ]);

    if(!keepSpectator && mafiaMember?.roles.cache.has(setup.tertiary.spec.id)) {
        await mafiaMember.roles.remove(setup.tertiary.spec);
    }

    if(deadMember) {
        if(!keepSpectator && deadMember.roles.cache.has(setup.secondary.spec.id)) {
            await deadMember.roles.remove(setup.secondary.spec);
        }

        await channel.permissionOverwrites.edit(deadMember.id, editOverwrites(), { type: OverwriteType.Member });

        return { deadInvite: null };
    } else {
        const existing = await firebaseAdmin.getFirestore()
            .collection('instances').doc(instance.id)
            .collection('roles')
            .where('id', '==', coachId)
            .where('server', '==', 'secondary')
            .where('game', '==', gameId)
            .get();

        const alreadyQueued = existing.docs.some(doc => (doc.data() as RoleQueue).permissions?.channel == channel.id);

        if(!alreadyQueued) {
            await onjoin({
                id: coachId,
                server: "secondary",
                roles: {},
                permissions: {
                    channel: channel.id,
                },
                game: gameId,
            }, instance);
        }

        const invite = await setup.secondary.guild.invites.create(channel, { unique: true });

        return { deadInvite: "https://discord.com/invite/" + invite.code };
    }
}

async function setupStartCoach(coachId: string, playerId: string, channel: TextChannel, ctx: GameContext) {
    const keepSpectator = coachKeepsSpectator(ctx.game.coaches, coachId);
    const { deadInvite } = await setupCoachOnChannel(coachId, channel, ctx.instance, ctx.game.id, { keepSpectator });

    if(deadInvite != null) {
        const [coachUser, playerUser] = await Promise.all([
            getUser(coachId, ctx.instance),
            getUser(playerId, ctx.instance),
        ]);

        const coachName = coachUser?.nickname ?? `<@${coachId}>`;
        const playerName = playerUser?.nickname ?? `<@${playerId}>`;

        const sent = pings
            ? await client.users.fetch(coachId)
                .then(user => user.createDM())
                .then(dm => dm.send(`You're coaching ${playerName} in ${ctx.game.name}! Join the Dead Chat server to access their DM channel:\n${deadInvite}`))
                .then(() => true)
                .catch(() => false)
            : false;

        if(!sent) {
            await ctx.gameSetup.spec.send(`Unable to send dms to coach ${coachName} (for ${playerName}). Dead Chat invite:\n${deadInvite}`);
        }
    }
}

export async function startExtensions(ctx: GameContext) {
    const extensions = getExtensions(ctx.state.extensions);

    const promises = [] as Promise<any>[];

    extensions.forEach(extension => { promises.push(extension.onStart(ctx)) });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function startGame(interaction: ChatInputCommandInteraction | TextCommand | ButtonInteraction, name: string, instance: Instance) {
    if(interaction.type != 'text') {
        await interaction.deferReply({ ephemeral: true });
    } else {
        await interaction.message.react("<a:loading:1256150236112621578>");
    }

    const game = await getGameByName(name, instance);

    // Several games can run at once; only this one mustn't be running already.
    if(game != null && await isGameStarted(instance, game.id)) throw new Error(game.name + " has already started.");
    const setup = instance.setup;
    const db = firebaseAdmin.getFirestore();

    if(setup == undefined) throw new Error("Setup not complete.");
    if(typeof setup == 'string') throw new Error("An unexpected error occurred.");
    if(game == null) throw new Error("Game not found.");
    if(game.signups.length == 0) throw new Error("Game must have more than one player.");

    const gameSetup = await getGameSetup(game, setup);

    await checkSignups(game.signups, instance);
    await checkNotInStartedGame(game.signups, instance, game.id);

    await prepareGame(game, instance);

    clearRunningCache(instance);

    const ctx = await getGameContext(instance, game.id);

    labelReplies(interaction, game.name);

    // Prune stale coach entries whose coached player is no longer in signups.
    const signupSet = new Set(game.signups);
    const allCoaches = ctx.game.coaches ?? [];
    const activeCoaches = allCoaches.filter(coach =>
        typeof coach == 'string' || coach.player == null || signupSet.has(coach.player)
    );
    const activeCoachIds = new Set(getCoachIds(activeCoaches));
    const prunedCoachIds = getCoachIds(allCoaches).filter(id => !signupSet.has(id) && !activeCoachIds.has(id));

    if(activeCoaches.length != allCoaches.length) {
        await gameRef(instance, game.id).update({ coaches: activeCoaches });
        ctx.game.coaches = activeCoaches;
        updateCachedContext(ctx);
    }

    //at this point, things have been checked and accounted for and we can do multiple things at once now!

    await Promise.all([
        pruneRoleQueue(instance),
        deleteInvites(instance, game.id),
    ]);

    const promises = [] as Promise<unknown>[];

    promises.push((async () => {
        const db = firebaseAdmin.getFirestore();

        const days = await db.collection('instances').doc(instance.id).collection('games').doc(game.id).collection('days').listDocuments();

        for(let i = 0; i < days.length; i++) {
            const dayDoc = db.collection('instances').doc(instance.id).collection('games').doc(game.id).collection('days').doc((days[i].id).toString());

            await deleteCollection(db, dayDoc.collection('votes'), 20);
            await deleteCollection(db, dayDoc.collection('players'), 20);
            await dayDoc.delete();
        }  
    })());

    promises.push(clearMafiaAccess(setup, gameSetup));
    promises.push(finishSignups(game, instance));
    promises.push(setupPermissions(setup, ctx.gameSetup, true));
    promises.push(startExtensions(ctx));
    promises.push(ctx.gameSetup.dms.permissionOverwrites.edit(setup.secondary.spec.id, viewOverwrites()));

    const handledCoaches = new Set<string>();

    for(let i = 0; i < game.signups.length; i++) {
        const signupId = game.signups[i];
        const playerCoaches = getCoachesForPlayer(ctx.game.coaches, signupId).filter(id => id != signupId);
        playerCoaches.forEach(coachId => handledCoaches.add(coachId));

        promises.push((async () => {
            // Set up coaches after setupPlayer moves the DM channel into gameSetup.dms so setParent won't wipe overwrites.
            const channel = await setupPlayer(signupId, ctx);

            if(playerCoaches.length > 0) {
                await Promise.all(playerCoaches.map(coachId => setupStartCoach(coachId, signupId, channel, ctx)));
            }
        })());
    }

    for(const coachId of getCoachIds(ctx.game.coaches)) {
        if(handledCoaches.has(coachId)) continue;
        if(coachKeepsSpectator(ctx.game.coaches, coachId)) continue;

        promises.push((async () => {
            const [deadMember, mafiaMember] = await Promise.all([
                setup.secondary.guild.members.fetch(coachId).catch(() => undefined),
                setup.tertiary.guild.members.fetch(coachId).catch(() => undefined),
                clearPendingSpectatorInvites(coachId, instance),
            ]);

            if(deadMember?.roles.cache.has(setup.secondary.spec.id)) {
                await deadMember.roles.remove(setup.secondary.spec);
            }
            if(mafiaMember?.roles.cache.has(setup.tertiary.spec.id)) {
                await mafiaMember.roles.remove(setup.tertiary.spec);
            }
        })());
    }

    // Restore spectator roles for coaches whose player left signups (e.g. stripped during Upick pregame).
    for(const coachId of prunedCoachIds) {
        promises.push(clearCoach(coachId, ctx));
    }

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");
    
    if(fails.length > 0) {
        console.log(fails);

        const embed = new EmbedBuilder()
            .setTitle("Game Start Failed")
            .setColor(Colors.Red)
            .setDescription(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""))

        await ctx.gameSetup.main.send((pings ? "<@&" + ctx.gameSetup.alive.id + "> " : "") + ":warning: Game has locked (mods, check errors).");

        if(interaction.type != 'text') {
            return await interaction.editReply({ embeds: [embed] });
        } else {
            await removeReactions(interaction.message);

            return await interaction.reply({ embeds: [embed] });
        }
    }

    const message = await ctx.gameSetup.main.send((pings ? "<@&" + ctx.gameSetup.alive.id + "> " : "") + "Game has locked!");

    await markGame(game.start ? undefined : message.createdTimestamp, game.id, instance, 'start');

    if(interaction.type != 'text') {
        await interaction.editReply({ content: "Game is starting!" });
    } else {
        await removeReactions(interaction.message);

        await interaction.message.react("✅")
    }

    //await startLog(setup, ctx, instance);
}

export async function markGame(timestamp: number | undefined, gameId: string, instance: Instance, type: 'start' | 'end') {
    const db = firebaseAdmin.getFirestore();

    const ref = db.collection('instances').doc(instance.id).collection('games').doc(gameId);

    await ref.update({
        ...(timestamp != undefined && { [type]: timestamp }),
        state: type == 'end' ? 'completed' : undefined,
    });
}

export async function startLog(setup: Setup, ctx: GameContext, instance: Instance) {
    const game = ctx.game;
    const users = await getUsersArray(game.signups, instance);

    const embed = new EmbedBuilder()
        .setTitle('Game Started')
        .setFields([
            {
                name: "Players",
                value: users.map(user => user.nickname).join("\n"),
                inline: true,
            },
            {
                name: "Extensions",
                value: ctx.state.extensions.join("\n"),
                inline: true,
            },
            {
                name: "GM",
                value: setup.primary.mod.members.map(member => "<@" + member.id + ">").join("\n"),
                inline: true,
            },
        ])
        .setColor(Colors.Orange);

    const secondaryEmbed = new EmbedBuilder()
        .setTitle('Secondary Server - dead chat')
        .setFields([
            {
                name: "Members",
                value: setup.secondary.guild.members.cache.map(member => "<@" + member.id + ">").join("\n"),
                inline: true,
            },
            {
                name: "Spectator",
                value: setup.secondary.spec.members.map(member => "<@" + member.id + ">").join("\n"),
                inline: true,
            },
            {
                name: "GM",
                value: setup.secondary.mod.members.map(member => "<@" + member.id + ">").join("\n"),
                inline: true,
            }
        ])
        .setColor(Colors.Orange);
    
    const tertiaryEmbed = new EmbedBuilder()
        .setTitle('Tertiary Server - mafia chat')
        .setFields([
            {
                name: "Members",
                value: setup.tertiary.guild.members.cache.map(member => "<@" + member.id + ">").join("\n"),
                inline: true,
            },
            {
                name: "Spectator",
                value: setup.tertiary.spec.members.map(member => "<@" + member.id + ">").join("\n"),
                inline: true,
            },
            {
                name: "GM",
                value: setup.tertiary.mod.members.map(member => "<@" + member.id + ">").join("\n"),
                inline: true,
            }
        ])
        .setColor(Colors.Orange);

    await setup.secondary.logs.send({ embeds: [ embed ] });
    await setup.secondary.logs.send({ embeds: [ secondaryEmbed ] });
    await setup.secondary.logs.send({ embeds: [ tertiaryEmbed ] });
}

export async function clearGame(ctx: GameContext) {
    const { instance, game, state } = ctx;
    const db = firebaseAdmin.getFirestore();

    // The game's state doc is kept (with started: false) as a record of how it ended.
    await stateRef(instance, game.id).update({ started: false, locked: false });

    state.started = false;
    state.locked = false;
    clearCachedContext(instance, game.id);

    const gameRef = db.collection('instances').doc(instance.id).collection('games').doc(game.id);

    await gameRef.update({
        state: "completed",
        days: state.day,
    } satisfies Partial<Signups>)
}

// Archives everything in a game's dm category: player dm channels plus extension channels (chats, threads). A dm channel
// whose player is signed up for another started game stays put; that can only happen in the shared dms category used by
// games made before per-game dm categories, since a player can't be in two started games.
export async function archiveChannels(instance: Instance, dms: CategoryChannel, exceptGame?: string) {
    const setup = instance.setup;

    await setup.secondary.guild.channels.fetch();

    const busy = await getStartedSignups(instance, exceptGame);
    const busyChannels = new Set((await Promise.all([...busy].map(id => getUser(id, instance)))).map(user => user?.channel).filter(channel => channel != null));

    const promises = [] as Promise<any>[];

    dms.children.cache.forEach(channel => {
        if(busyChannels.has(channel.id)) return;

        promises.push(channel.setParent(setup.secondary.archivedDms, { lockPermissions: true }));
    });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

// A player can only be in one started game at a time (their single dm channel lives in that game's dm category).
export async function checkNotInStartedGame(ids: string[], instance: Instance, exceptGame?: string) {
    const busy = await getStartedSignups(instance, exceptGame);

    const conflicts = ids.filter(id => busy.has(id));

    if(conflicts.length > 0) throw new Error("Already playing in another game: " + conflicts.map(id => "<@" + id + ">").join(", ") + ". A player can only be in one started game at a time.");
}

// Everyone signed up for a started game other than exceptGame.
export async function getStartedSignups(instance: Instance, exceptGame?: string) {
    const games = (await getActiveGameDocs(instance.id)).filter(doc => doc.id != exceptGame);

    const started = await Promise.all(games.map(async doc => (await isGameStarted(instance, doc.id)) ? (doc.data().signups ?? []) as string[] : []));

    return new Set(started.flat());
}

export async function setMafiaSpectator(mafiaPlayer: GuildMember | undefined, id: string, userProfile: User, ctx: GameContext, dm: boolean = true) {
    const { instance, gameSetup } = ctx;
    const setup = instance.setup;

    const [alive, coaching] = await Promise.all([
        isAliveAnywhere(id, instance, ctx.game.id),
        isCoachingAnywhere(id, instance, ctx.game.id),
    ]);
    const spectate = !alive && !coaching;
    
    if(mafiaPlayer) {
        await revokeMafiaAccess(mafiaPlayer.id, setup, gameSetup.mafia);

        if(!alive && mafiaPlayer.roles.cache.has(setup.tertiary.access.id)) {
            await mafiaPlayer.roles.remove(setup.tertiary.access);
        }

        if(spectate) {
            await mafiaPlayer.roles.add(setup.tertiary.spec);
        }
    } else if(dm && spectate) {
        const invite = await setup.tertiary.guild.invites.create(gameSetup.mafia.id, { unique: true });

        await onjoin({
            id: userProfile.id,
            server: "tertiary",
            roles: {
                add: ["spectator"],
                remove: ["access"],
            },
            game: ctx.game.id,
        }, instance);
            
        const dm = await client.users.cache.get(id)?.createDM();

        if(!dm) return await gameSetup.spec.send("Unable to send dms to " + userProfile.nickname + ".");

        if(pings) {
            await dm.send("Here's a server invite to spectate mafia chat: \nhttps://discord.com/invite/" + invite.code);
        }
    }
}

export async function clearPlayer(id: string, ctx: GameContext) {
    const { instance } = ctx;
    const setup = instance.setup;

    const promises = [] as Promise<any>[];

    const { deadPlayer, userProfile, player, mafiaPlayer } = await getPlayerObjects(id, instance);

    if(player) promises.push(player.roles.remove(ctx.gameSetup.alive));

    if(deadPlayer && await canSpectate(id, instance, ctx.game.id)) {
        promises.push(deadPlayer.roles.add(setup.secondary.spec));
    }

    promises.push(setMafiaSpectator(mafiaPlayer, id, userProfile, ctx, true));

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function isPlayerInMafiaChat(playerId: string, ctx: GameContext): Promise<boolean> {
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

// Updates coaches of a player who was just removed/killed (after state.players has been updated).
// Revokes mafia chat access if the coach no longer needs it in this game, and (when restoreSpectator is true)
// restores spectator roles if the coach is no longer alive in or coaching any started game.
export async function clearCoachesForPlayer(playerId: string, ctx: GameContext, options?: { restoreSpectator?: boolean }) {
    const { instance, game, gameSetup } = ctx;
    const setup = instance.setup;
    const restoreSpectator = options?.restoreSpectator ?? true;

    const coachIds = getCoachesForPlayer(game.coaches, playerId).filter(id => id != playerId);
    if(coachIds.length == 0) return;

    const promises = coachIds.map(async coachId => {
        const hasUntargetedEntry = (game.coaches ?? []).some(c =>
            typeof c == 'string' ? c == coachId : c.id == coachId && c.player == null
        );

        const otherCoachedPlayers = (game.coaches ?? [])
            .filter((c): c is Coach => typeof c != 'string' && c.id == coachId && c.player != null && c.player != playerId)
            .map(c => c.player!);

        const stillNeedsMafia = hasUntargetedEntry
            || await isPlayerInMafiaChat(coachId, ctx)
            || (await Promise.all(otherCoachedPlayers.map(id => isPlayerInMafiaChat(id, ctx)))).some(Boolean);

        if(!stillNeedsMafia) {
            await revokeMafiaAccess(coachId, setup, gameSetup.mafia);

            const queuedMafia = await firebaseAdmin.getFirestore()
                .collection('instances').doc(instance.id)
                .collection('roles')
                .where('id', '==', coachId)
                .where('server', '==', 'tertiary')
                .where('game', '==', game.id)
                .get();

            await Promise.all(queuedMafia.docs.map(async doc => {
                if((doc.data() as RoleQueue).permissions?.channel == gameSetup.mafia.id) {
                    await doc.ref.delete().catch(ignoreNotFound);
                }
            }));
        }

        if(restoreSpectator && await canSpectate(coachId, instance)) {
            const [deadMember, mafiaMember] = await Promise.all([
                setup.secondary.guild.members.fetch(coachId).catch(() => undefined),
                setup.tertiary.guild.members.fetch(coachId).catch(() => undefined),
            ]);

            await Promise.all([
                deadMember && !deadMember.roles.cache.has(setup.secondary.spec.id)
                    ? deadMember.roles.add(setup.secondary.spec)
                    : Promise.resolve(),
                mafiaMember && !mafiaMember.roles.cache.has(setup.tertiary.spec.id)
                    ? mafiaMember.roles.add(setup.tertiary.spec)
                    : Promise.resolve(),
            ]);
        }
    });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function clearCoach(id: string, ctx: GameContext) {
    const { instance } = ctx;
    const setup = instance.setup;

    const promises = [] as Promise<any>[];

    promises.push(revokeMafiaAccess(id, setup, ctx.gameSetup.mafia));

    if(await canSpectate(id, instance, ctx.game.id)) {
        const [deadMember, mafiaMember] = await Promise.all([
            setup.secondary.guild.members.fetch(id).catch(() => undefined),
            setup.tertiary.guild.members.fetch(id).catch(() => undefined),
        ]);

        if(deadMember && !deadMember.roles.cache.has(setup.secondary.spec.id)) {
            promises.push(deadMember.roles.add(setup.secondary.spec));
        }

        if(mafiaMember && !mafiaMember.roles.cache.has(setup.tertiary.spec.id)) {
            promises.push(mafiaMember.roles.add(setup.tertiary.spec));
        }
    }

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function endExtensions(ctx: GameContext) {
    const extensions = getExtensions(ctx.state.extensions);

    const promises = [] as Promise<any>[];

    extensions.forEach(extension => { promises.push(extension.onEnd(ctx)) });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}

export async function endGame(interaction: ChatInputCommandInteraction | ButtonInteraction | TextCommand, instance: Instance, gameName: string | null = null) {
    if(interaction.type != 'text') {
        // The /mod end confirm button has already updated its message; the result edits that message.
        if(!interaction.deferred && !interaction.replied) await interaction.deferReply({ ephemeral: true });
    } else {
        await interaction.message.react("<a:loading:1256150236112621578>");
    }

    const ctx = await getRunningGame(instance, channelOf(interaction), false, gameName);
    const { game } = ctx;

    labelReplies(interaction, game.name);
    const setup = instance.setup;
    
    if(setup == undefined) throw new Error("Setup not complete.");
    if(typeof setup == 'string') throw new Error("An unexpected error occurred." );

    //await checkSignups(game.signups, setup);

    await clearGame(ctx);

    const promises = [] as Promise<unknown>[];

    promises.push((async () => {
        const message = await ctx.gameSetup.main.send((pings ? "<@&" + ctx.gameSetup.alive.id + "> " : "") + "Game has ended!");

        await markGame(message.createdTimestamp, game.id, instance, 'end');
    })())
    
    promises.push(setupPermissions(setup, ctx.gameSetup, false));
    promises.push(archiveChannels(instance, ctx.gameSetup.dms, game.id));
    promises.push(endExtensions(ctx));
    promises.push(clearFiles());

    for(let i = 0; i < game.signups.length; i++) {
        promises.push(clearPlayer(game.signups[i], ctx));
    }

    const signups = new Set(game.signups);
    for(const coach of getCoachIds(game.coaches)) {
        if(signups.has(coach)) continue;

        promises.push(clearCoach(coach, ctx));
    }

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if(fails.length > 0) {
        console.log(fails);

        const embed = new EmbedBuilder()
            .setTitle("Game End Failed")
            .setColor(Colors.Red)
            .setDescription(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""))

        if(interaction.type != 'text') {
            return await interaction.editReply({ embeds: [embed] });
        } else {
            return await interaction.reply({ embeds: [embed] });
        }
    }

    if(interaction.type != 'text') {
        return await interaction.editReply({ content: game.name + " has ended!", embeds: [] });
    } else {
        await removeReactions(interaction.message);

        await interaction.message.react("✅");
    }
}

export async function editPlayer(options: { id: string, alignment: 'mafia' | null }, ctx: GameContext) {
    const db = firebaseAdmin.getFirestore();

    const ref = stateRef(ctx.instance, ctx.game.id);

    await db.runTransaction(async t => {
        const global = ctx.state;

        const player = global.players.find((value) => { value.id == options.id });

        if(player) {
            player.alignment = options.alignment;
        }

        t.update(ref, {
            players: global.players
        })
    })
}


// Deletes the first page repeatedly until the collection is empty. Paging with an offset while deleting skipped
// documents, since every deleted page shifts the rest up and the next offset jumps past them.
export async function deleteCollection(db: Firestore, collection: CollectionReference, batchSize: number) {
    const query = collection.orderBy('__name__').limit(batchSize);

    while(true) {
        const deleted = await deleteQueryBatch(db, query, batchSize);

        if(deleted < batchSize) return;
    }
}

async function deleteQueryBatch(db: Firestore, query: Query, batchSize: number) {
    const docs = (await query.get()).docs;

    if(docs.length == 0) return 0;

    let toDelete = [] as DocumentSnapshot[];

    for(let i = 0; i < docs.length; i++) {
        const doc = docs[i].ref;

        const collections = await doc.listCollections();

        for(let j = 0; j < collections.length; j++) {
            await deleteCollection(db, collections[j], batchSize);

            await tick();
        }

        toDelete.push(docs[i]);

        if(toDelete.length >= batchSize) {
            await deleteDocs(db, toDelete);

            toDelete = [];
        }
    }

    if(toDelete.length > 0) await deleteDocs(db, toDelete);

    return docs.length;
}

async function deleteDocs(db: Firestore, docs: DocumentSnapshot[]) {
    const batch = db.batch();

    docs.forEach((doc) => {
        batch.delete(doc.ref);
    })

    await batch.commit();

    await tick();
}

function tick() {
    return new Promise((resolve) => {
        process.nextTick(() => {
            resolve(0);
        })
    })
}