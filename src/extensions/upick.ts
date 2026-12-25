import { Command } from "commander";
import { CategoryChannel, ChannelType, Role } from "discord.js";
import { FieldValue } from "firebase-admin/firestore";
import { Event, type TextCommand } from '../discord';
import client from "../discord/client";
import { removeReactions } from "../discord/helpers";
import { Extension, ExtensionInteraction } from "../utils/extensions";
import { firebaseAdmin } from "../utils/firebase";
import { GameSetup, getGameByID, Signups, getGameByName, getGameSetup } from "../utils/mafia/games";
import { onjoin } from "../utils/mafia/invite";
import { archiveChannels, deleteInvites, getStartedSignups, setupCoachOnChannel, setupDeadPlayer, viewOverwrites } from "../utils/mafia/main";
import { getPlayerObjects, getUser, getUserByName } from "../utils/mafia/user";
import { checkMod } from "../utils/mod";
import { Instance } from "../utils/instance";
import { canSpectate, coachKeepsSpectator, getCoachIds, getCoachesForPlayer, isGameStarted } from "../utils/mafia/state";

//Note: Errors are handled by bot, you can throw anywhere and the bot will put it in an ephemeral reply or message where applicable.

//                   Ongoing Chat          Archived Chats        DM Storage             Old Player DMs         Old Mafia
const categoryIds = ["723651039693373454", "723636076811386923", "1244509911098851452", "1363452733885255812", "1266670814082633828"];
//const categoryIds = ["1247776492029481081"];
export const playersRoleId = "1390130766842695681"; //prod
//export const playersRoleId = "1390188023529996400";

const help = `Upick Extension opens dm channels during signups. Signups stay open after pregame starts, and each new signup automatically gets their own dm channel. There are no checks in place to see if late signups had already seen other channels.

**?upick start {game}** Start pregame. Sets up dms for everyone currently signed up and keeps signups open, creating a dm for each new signup. Will create a temporary players role, which gives them access to all channels except other dm channels.

**?upick revert** Close all player dms and give back spectator roles as normal.

**?upick add {nickname}** Manually add a player after pregame has started. Will also add them to signups, even if signups are closed.
`

module.exports = {
    name: "Upick",
    emoji: "🖋️",
    commandName: "upick",
    description: "Used to open dm channels early in upick games.",
    priority: [], //events that need a return can only have one extensions modifying it, this prevents multiple extensions from modifying the same event
    help: help,
    commands: [
        () => {
            return new Command()
                .name('start')
                .description('start pregame, setting up dms for current and future signups')
                .argument('<game>', 'name of game');
        },
        () => {
            return new Command()
                .name('revert')
                .description('close all player dms and give back spectator roles as normal');
        },
        () => {
            return new Command()
                .name('add')
                .description('add a plyer after pregame has started')
                .argument('<player>', 'nickname');
        },
        () => {
            return new Command()
                .name('setup')
                .description('alejandro uses this to debug/fix')
        },
        () => {
            return new Command()
                .name('respec')
                .description('alejandro uses this to debug/fix')
        },
    ],
    interactions: [],
    onStart: async (ctx) => {
        const { instance, game } = ctx;

        /**
         * Runs during game start processes.
         */

        const setup = instance.setup;

        const ref = settingsRef(instance);
        const settings = (await ref.get()).data();
        const gameId = settings?.game as undefined | string;
        // Pregame is for one game; only that game's start ends it.
        if(gameId == undefined || gameId != game.id) return;
        const check = await getGameByID(gameId, instance);
        if(check == undefined) throw new Error("Game not found.");

        await ref.delete();

        const checkSetup = await getGameSetup(check, instance.setup);

        const { playersRole } = await clearPregamePermissions(instance, checkSetup.dms);

        const players = await Promise.all(check.signups.map(signup => getPlayerObjects(signup, instance)));

        await Promise.all(players.map(player => player.deadPlayer?.roles.remove(playersRole.id)));

        // Players who left during pregame: archive their dm channel and turn them back into spectators.
        const left = ((settings?.left ?? []) as string[]).filter(id => !check.signups.includes(id));

        await Promise.all(left.map(id => cleanupLeftPlayer(id, instance, playersRole, checkSetup.dms)));

        // Each pregame dm has its own spectator overwrite hiding it, so give spectators view access channel by channel.
        await Promise.all(players.map(async player => {
            const channel = await instance.setup.secondary.guild.channels.fetch(player.userProfile.channel ?? "").catch(() => null);
            if(channel == null || channel.type != ChannelType.GuildText) return;

            await channel.permissionOverwrites.edit(instance.setup.secondary.spec.id, viewOverwrites());
        }));

        //Throwing error doesn't stop game start, since extenion onStart runs concurrently to the rest of the game start processes. So the best thing we can do is send an error message and then I can tell the game mod what they need to fix.
        if(check.id != game.id) throw new Error("Started wrong game??? Things are messed up now???");

        return;

        /**
         * Nothing to return.
         */
    },
    onSignup: async (instance, game, id) => {
        /**
         * Runs whenever a player is newly added to a game's signups.
         * If pregame is running for this game, set up their dm channel right away.
         */

        if(await isGameStarted(instance, game.id)) return;

        const gameId = (await settingsRef(instance).get()).data()?.game as undefined | string;
        if(gameId == undefined || gameId != game.id) return;

        await settingsRef(instance).update({ left: FieldValue.arrayRemove(id) });

        const gameSetup = await getGameSetup(game, instance.setup);

        const playersRole = await fetchPlayersRole(instance);

        const player = await getPlayerObjects(id, instance);

        await pregameSetupPlayer(player, instance, playersRole, game, gameSetup);
    },
    onLeave: async (instance, game, id) => {
        /**
         * Runs whenever a player is removed from a game's signups.
         * If pregame is running for this game, let them know their dm channel stays open.
         */

        if(await isGameStarted(instance, game.id)) return;

        const gameId = (await settingsRef(instance).get()).data()?.game as undefined | string;
        if(gameId == undefined || gameId != game.id) return;

        await settingsRef(instance).update({ left: FieldValue.arrayUnion(id) });

        const player = await getPlayerObjects(id, instance);

        const channel = await instance.setup.secondary.guild.channels.fetch(player.userProfile.channel ?? "").catch(() => null);
        if(channel == null || channel.type != ChannelType.GuildText) return;

        await channel.send("<@" + id + "> You've left the game, but this channel will remain open in case you re-join the game.");
    },
    onLock: async (ctx) => {},
    onUnlock: async (ctx, incremented) => {},
    onCommand: async (command: Event<TextCommand>) => {
        /**
         * Text commands only for the forseeable future.
         * 
         * command: Command
         */

        command.inInstance();

        await command.message.react("<a:loading:1256150236112621578>");

        const db = firebaseAdmin.getFirestore();

        const instance = command.instance;
        const setup = instance.setup;
        const global = instance.global;

        await checkMod(setup, global, command.user.id, command.message.guildId ?? "---");
        
        if(command.name == "respec") {
            const gameId = (await settingsRef(instance).get()).data()?.game as undefined | string;
            if(gameId == undefined) throw new Error("Pregame has not started!");
            const pregameSetup = await getGameSetup(await getGameByID(gameId, instance), setup);

            await fetchCategories(instance);
            const playersRole = await fetchPlayersRole(instance);

            await applyPregamePermissions(instance, playersRole, pregameSetup.dms);
        } else if(command.name == "setup") {
            await fetchCategories(instance);
            await fetchPlayersRole(instance);
        } else if(command.name == "start") {
            const game = await getGameByName(command.program.processedArgs[0] as string, instance);
            if(game == undefined) throw new Error("Game not found.");
            const gameSetup = await getGameSetup(game, setup);

            if(await isGameStarted(instance, game.id)) throw new Error("Game has already started.");

            const ref = settingsRef(instance);
            if(((await ref.get()).data()?.game) as undefined | string != undefined) throw new Error("Already started pregame!");

            await deleteInvites(instance);

            const playersRole = await fetchPlayersRole(instance);

            await applyPregamePermissions(instance, playersRole, gameSetup.dms);

            // Mark pregame as started before setting up current signups, so anyone signing up mid-setup is handled by onSignup.
            await ref.set({ game: game.id, left: [] });

            const current = await getGameByID(game.id, instance);

            const players = await Promise.all(current.signups.map(signup => getPlayerObjects(signup, instance)));
            
            await Promise.all(players.map(player => pregameSetupPlayer(player, instance, playersRole, current, gameSetup) ));
        } else if(command.name == "revert") {
            const ref = settingsRef(instance);
            const gameId = (await ref.get()).data()?.game as undefined | string;
            if(gameId == undefined) throw new Error("Pregame has not started!");
            const check = await getGameByID(gameId, instance);
            if(check == undefined) throw new Error("Game not found.");

            await ref.delete();

            const revertSetup = await getGameSetup(check, setup);

            const { playersRole } = await clearPregamePermissions(instance, revertSetup.dms);

            // Put spectator access back to how a game leaves it.
            await revertSetup.dms.permissionOverwrites.edit(setup.secondary.spec.id, viewOverwrites());

            const players = await Promise.all(check.signups.map(signup => getPlayerObjects(signup, instance)));

            await Promise.all(players.map(player => player.deadPlayer?.roles.remove(playersRole)));
            await Promise.all(players.map(async player => {
                if(!player.deadPlayer) return;
                if(await canSpectate(player.userProfile.id, instance, check.id)) {
                    await player.deadPlayer.roles.add(setup.secondary.spec);
                }
            }));

            const coachIds = getCoachIds(check.coaches).filter(id => !check.signups.includes(id));
            await Promise.all(coachIds.map(async coachId => {
                if(!(await canSpectate(coachId, instance, check.id))) return;

                const [deadMember, mafiaMember] = await Promise.all([
                    setup.secondary.guild.members.fetch(coachId).catch(() => undefined),
                    setup.tertiary.guild.members.fetch(coachId).catch(() => undefined),
                ]);

                if(deadMember && !deadMember.roles.cache.has(setup.secondary.spec.id)) {
                    await deadMember.roles.add(setup.secondary.spec);
                }
                if(mafiaMember && !mafiaMember.roles.cache.has(setup.tertiary.spec.id)) {
                    await mafiaMember.roles.add(setup.tertiary.spec);
                }
            }));

            await archiveChannels(instance, revertSetup.dms, check.id);
        } else if(command.name == "add") {
            const user = await getUserByName(command.program.processedArgs[0] as string, instance);
            if(user == undefined) throw new Error("Player not found!");

            const ref = settingsRef(instance);
            const gameId = (await ref.get()).data()?.game as undefined | string;
            if(gameId == undefined) throw new Error("Pregame has not started!");
            const check = await getGameByID(gameId, instance);
            if(check == undefined) throw new Error("Game not found.");
            const gameSetup = await getGameSetup(check, setup);

            await db.collection('instances').doc(instance.id).collection('games').doc(check.id).update({
                signups: FieldValue.arrayUnion(user.id),
            })

            const playersRole = await fetchPlayersRole(instance);

            const player = await getPlayerObjects(user.id, instance);

            await pregameSetupPlayer(player, instance, playersRole, check, gameSetup);
        }

        await removeReactions(command.message);
        await command.message.react("✅");

        return;

        /**
         * Nothing to return.
         */
    },
    onInteraction: async (extensionInteraction: ExtensionInteraction) => {},
    onMessage: async (message) => {},
    onEnd: async (ctx) => {},
    onVote: async (ctx, voter, voting, type, users, transaction) => {},
    onVotes: async (ctx, board ) => {
        const { instance, game } = ctx;
 return ""; },
    onHammer: async (ctx, hammered) => {},
    onRemove: async (ctx, removed) => {},
    onDump: async (statsBatch, messageBatch, reactionBatch) => {},
} satisfies Extension;

async function cleanupLeftPlayer(id: string, instance: Instance, playersRole: Role, dms: CategoryChannel) {
    const setup = instance.setup;

    const player = await getPlayerObjects(id, instance);

    if(player.deadPlayer) {
        await player.deadPlayer.roles.remove(playersRole);

        // Someone who left this pregame for a game that's now running (or is coaching one) stays out of spectator.
        if(await canSpectate(id, instance)) await player.deadPlayer.roles.add(setup.secondary.spec);
    }

    const channel = await setup.secondary.guild.channels.fetch(player.userProfile.channel ?? "").catch(() => null);

    if(channel != null && channel.type == ChannelType.GuildText && channel.parentId == dms.id) {
        await channel.setParent(setup.secondary.archivedDms, { lockPermissions: true });
    }
}

function settingsRef(instance: Instance) {
    const db = firebaseAdmin.getFirestore();

    return db.collection('instances').doc(instance.id).collection('upick').doc('settings');
}

async function fetchCategories(instance: Instance) {
    const setup = instance.setup;

    const categories = (await Promise.all(categoryIds.map(id => setup.secondary.guild.channels.fetch(id)))).filter(category => category != null).filter(category => category.type == ChannelType.GuildCategory);
    if(categories.length != categoryIds.length) throw new Error("Failed to fetch all categories.");

    return categories;
}

async function fetchPlayersRole(instance: Instance) {
    const playersRole = await instance.setup.secondary.guild.roles.fetch(playersRoleId);
    if(playersRole == null) throw new Error("Players role not found!");

    return playersRole;
}

async function applyPregamePermissions(instance: Instance, playersRole: Role, dms: CategoryChannel) {
    const categories = await fetchCategories(instance);

    await Promise.all(categories.map(category => {
        if(category.permissionOverwrites.cache.get(playersRole.id)) {
            return category.permissionOverwrites.edit(playersRole.id, messageOverwrites());
        } else {
            return category.permissionOverwrites.create(playersRole.id, messageOverwrites());
        }
    }));


    if(dms.permissionOverwrites.cache.get(playersRole.id)) {
        await dms.permissionOverwrites.edit(playersRole.id, blockOverwrites());
    } else {
        await dms.permissionOverwrites.create(playersRole.id, blockOverwrites());
    }

    // Spectators keep view access to dms from the previous game, hide pregame dms from them. Game start gives it back.
    await dms.permissionOverwrites.edit(instance.setup.secondary.spec.id, { ViewChannel: false });
}

async function clearPregamePermissions(instance: Instance, dms: CategoryChannel) {
    const categories = await fetchCategories(instance);
    const playersRole = await fetchPlayersRole(instance);

    await Promise.all(categories.map(category => {
        if(category.permissionOverwrites.cache.get(playersRole.id)) {
            return category.permissionOverwrites.delete(playersRole.id);
        }
    }));


    if(dms.permissionOverwrites.cache.get(playersRole.id)) {
        await dms.permissionOverwrites.delete(playersRole.id);
    }

    return { playersRole };
}

export function blockOverwrites() {
    return {
        ViewChannel: false,
        SendMessages: false,
        AddReactions: false, 
        AttachFiles: false, 
        EmbedLinks: false, 
        SendPolls: false, 
        SendVoiceMessages: false,
        UseExternalEmojis: false,
        SendTTSMessages: false,
        UseApplicationCommands: false,
        ReadMessageHistory: false,
    }
}

export function messageOverwrites() {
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
        ReadMessageHistory: true
    }
}

export function readOverwrites() {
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
        ReadMessageHistory: true
    }
}

async function pregameSetupPlayer(player: Awaited<ReturnType<typeof getPlayerObjects>>, instance: Instance, playersRole: Role, game: Signups, gameSetup: GameSetup) {
    const db = firebaseAdmin.getFirestore();
    const setup = instance.setup;

    const signupMessage = "<@" + player.userProfile.id + "> You've signed up for " + game.name + ", please submit your role here!";

    // Someone still in a started game keeps their dm channel in that game's category. They'll be set up at this game's
    // start, which can't happen until they're out of the other game.
    if((await getStartedSignups(instance, game.id)).has(player.userProfile.id)) return;

    await setupDeadPlayer(player.deadPlayer, setup);

    let channel = await setup.secondary.guild.channels.fetch(player.userProfile.channel ?? "").catch(() => null);
    let newPlayer = channel == null;

    if(channel == null || channel.type != ChannelType.GuildText) {
        channel = await setup.secondary.guild.channels.create({ 
            parent: gameSetup.dms, 
            name: player.userProfile.nickname.toLowerCase()
        });

        await db.collection('instances').doc(instance.id).collection('users').doc(player.userProfile.id).update({
            channel: channel.id,
        });
    }

    if(channel.parentId != gameSetup.dms.id) {
        await channel.setParent(gameSetup.dms.id);
    }

    // In case the channel has its own spectator overwrite from a previous game. Game start gives view back.
    await channel.permissionOverwrites.edit(setup.secondary.spec.id, { ViewChannel: false });

    if(!player.deadPlayer) {
        const invite = await setup.secondary.guild.invites.create(channel, { unique: true });

        await onjoin({
            id: player.userProfile.id,
            server: "secondary",
            roles: {
                add: ["players"]
            },
            permissions: {
                channel: channel.id,
            },
            message: {
                channel: channel.id,
                content: signupMessage
            },
            game: game.id,
        }, instance);

        const dm = await client.users.fetch(player.userProfile.id).then(found => found.createDM()).catch(() => undefined);
        const sent = dm != undefined && await dm.send("Join the Dead Chat server to play in mafia! Here's a server invite: \nhttps://discord.com/invite/" + invite.code).then(() => true).catch(() => false);

        if(!sent) {
            await gameSetup.spec.send("Unable to send dms to " + player.userProfile.nickname + ". Dead Chat invite:\nhttps://discord.com/invite/" + invite.code);
        }
    } else if(newPlayer) {
        await player.deadPlayer.roles.add(playersRole);

        await channel.permissionOverwrites.create(player.userProfile.id, messageOverwrites());

        await channel.send(signupMessage);
    } else {
        await player.deadPlayer.roles.add(playersRole);

        await channel.permissionOverwrites.create(player.userProfile.id, messageOverwrites());

        await channel.send(signupMessage);
    }

    const coachIds = getCoachesForPlayer(game.coaches, player.userProfile.id).filter(id => id != player.userProfile.id);
    await Promise.all(coachIds.map(async coachId => {
        const { deadInvite } = await setupCoachOnChannel(coachId, channel, instance, game.id, {
            keepSpectator: coachKeepsSpectator(game.coaches, coachId),
        });
        if(deadInvite == null) return;

        const coachUser = await getUser(coachId, instance);
        const coachName = coachUser?.nickname ?? `<@${coachId}>`;

        const dm = await client.users.fetch(coachId).then(user => user.createDM()).catch(() => undefined);
        const sent = dm
            ? await dm.send(`You're coaching ${player.userProfile.nickname} in ${game.name}! Join the Dead Chat server to access their DM channel:\n${deadInvite}`).then(() => true).catch(() => false)
            : false;

        if(!sent) {
            await gameSetup.spec.send(`Unable to send dms to coach ${coachName} (for ${player.userProfile.nickname}). Dead Chat invite:\n${deadInvite}`);
        }
    }));
}