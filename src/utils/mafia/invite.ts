import client from "../../discord/client";
import { firebaseAdmin } from "../firebase";
import { Instance } from "../instance";
import { getActiveGameDocs } from "./gameCache";
import type { GameSetup, Signups } from "./games";

export type GameServer = 'secondary' | 'tertiary';

export interface RoleQueue {
    server: 'primary' | 'secondary' | 'tertiary',
    roles: {
        add?: string[],
        remove?: string[],
    }
    message?: {
        channel: string,
        content: string,
    },
    permissions?: {
        channel: string,
    },
    id: string,
    game?: string | null, // game the entry was queued for; missing on entries from before this was tracked
}

export async function onjoin(queue: RoleQueue, instance: Instance) {
    const db = firebaseAdmin.getFirestore();

    const ref = db.collection('instances').doc(instance.id).collection('roles');

    await ref.add({ ...queue, game: queue.game ?? null } satisfies RoleQueue);
}

// Ensures a game-tagged join entry exists for a player on secondary (dead chat) or tertiary (mafia server).
// Returns true if a new entry was created, false if a matching entry was already queued.
export async function ensureServerEntry(
    options: { id: string, server: GameServer, gameId: string, channelId?: string | null },
    instance: Instance,
): Promise<boolean> {
    const queued = firebaseAdmin.getFirestore()
        .collection('instances').doc(instance.id)
        .collection('roles');

    const existing = await queued
        .where('id', '==', options.id)
        .where('server', '==', options.server)
        .where('game', '==', options.gameId)
        .get();

    if(options.channelId) {
        const hasChannel = existing.docs.some(doc => (doc.data() as RoleQueue).permissions?.channel == options.channelId);
        if(hasChannel) return false;

        await onjoin({
            id: options.id,
            server: options.server,
            roles: {},
            permissions: { channel: options.channelId },
            game: options.gameId,
        }, instance);

        return true;
    }

    if(!existing.empty) return false;

    await onjoin({
        id: options.id,
        server: options.server,
        roles: {},
        game: options.gameId,
    }, instance);

    return true;
}

// Removes empty signup-only join entries for a player who left signups before game start,
// keeping any entry that grants roles, channel permissions, or sends a welcome message (e.g. upick).
export async function clearEmptySignupEntries(id: string, gameId: string, instance: Instance) {
    const existing = await firebaseAdmin.getFirestore()
        .collection('instances').doc(instance.id)
        .collection('roles')
        .where('id', '==', id)
        .where('game', '==', gameId)
        .get();

    await Promise.all(existing.docs.map(async doc => {
        const data = doc.data() as RoleQueue;
        const hasWork = (data.roles?.add?.length ?? 0) > 0
            || (data.roles?.remove?.length ?? 0) > 0
            || data.permissions != undefined
            || data.message != undefined;

        if(!hasWork) {
            await doc.ref.delete().catch(() => {});
        }
    }));
}

export async function createServerInvite(server: GameServer, gameSetup: GameSetup, instance: Instance): Promise<string> {
    const setup = instance.setup;
    const invite = server == 'secondary'
        ? await setup.secondary.guild.invites.create(gameSetup.spec, { unique: true })
        : await setup.tertiary.guild.invites.create(gameSetup.mafia, { unique: true });

    return "https://discord.com/invite/" + invite.code;
}

export function serverLabel(server: GameServer): string {
    return server == 'secondary' ? "Dead Chat" : "Mafia Server";
}

export interface ServerInviteResult {
    invited: GameServer[];
    links: { server: GameServer, link: string }[];
    sent: boolean;
}

// Queues join entries and DMs a single combined invite message for any requested servers the player isn't in.
export async function invitePlayerToServers(options: {
    id: string,
    game: Signups,
    gameSetup: GameSetup,
    instance: Instance,
    servers: GameServer[],
    skipIfQueued?: GameServer[],
    secondaryDmChannelId?: string | null,
    knownMissing?: Partial<Record<GameServer, boolean>>,
}): Promise<ServerInviteResult> {
    const { id, game, gameSetup, instance, servers, skipIfQueued, secondaryDmChannelId, knownMissing } = options;
    const setup = instance.setup;

    const links = [] as { server: GameServer, link: string }[];

    for(const server of servers) {
        const isMissing = knownMissing?.[server] !== undefined
            ? knownMissing[server]
            : (await setup[server].guild.members.fetch(id).catch(() => undefined)) == undefined;

        if(!isMissing) continue;

        const newlyQueued = await ensureServerEntry({
            id,
            server,
            gameId: game.id,
            channelId: server == 'secondary' ? secondaryDmChannelId : undefined,
        }, instance);

        if(skipIfQueued?.includes(server) && !newlyQueued) continue;

        const link = await createServerInvite(server, gameSetup, instance);
        links.push({ server, link });
    }

    if(links.length == 0) {
        return { invited: [], links: [], sent: false };
    }

    let content: string;
    if(links.length == 2) {
        const deadLink = links.find(entry => entry.server == 'secondary')!.link;
        const mafiaLink = links.find(entry => entry.server == 'tertiary')!.link;
        content = `Join the Dead Chat and Mafia servers to play in **${game.name}**!\nDead Chat: ${deadLink}\nMafia Server: ${mafiaLink}`;
    } else if(links[0].server == 'secondary') {
        content = `Join the Dead Chat server to play in **${game.name}**! Here's a server invite:\n${links[0].link}`;
    } else {
        content = `Join the Mafia server to play in **${game.name}**! Here's a server invite:\n${links[0].link}`;
    }

    const dm = await client.users.fetch(id).then(found => found.createDM()).catch(() => undefined);
    const sent = dm != undefined && await dm.send(content).then(() => true).catch(() => false);

    return {
        invited: links.map(entry => entry.server),
        links,
        sent,
    };
}

// Drops queued joins that no longer apply: untagged ones from before tagging, game-less ones (mod/spectator invites,
// cleared at each start as before), and ones for ended games. Keeps entries for every game that hasn't ended, running
// or not yet started (e.g. upick pregame invites). Replaces the old start-of-game wipe of the whole
// collection, which would also delete another running game's entries (and raced with the new game's own entries).
export async function pruneRoleQueue(instance: Instance) {
    const db = firebaseAdmin.getFirestore();

    const active = new Set((await getActiveGameDocs(instance.id)).map(doc => doc.id));

    const docs = (await db.collection('instances').doc(instance.id).collection('roles').get()).docs;

    await Promise.all(docs.filter(doc => doc.data().game == null || !active.has(doc.data().game)).map(doc => doc.ref.delete()));
}