import { FieldValue, Firestore } from "firebase-admin/firestore";
import { firebaseAdmin } from "../firebase";
import type { Global } from "../global";
import type { Instance } from "../instance";
import type { Player } from "./main";
import { getActiveGameDocs } from "./gameCache";

// Per-game state, stored at instances/{instance}/games/{game}/state/{game|lock|grace}.
// Per-game options (extensions, hammer) live on the game doc itself, since they're set before the game starts.
// Instance-wide settings (admins) stay in instances/{instance}/settings/game. Which games are running comes from each
// game's state (see getRunningGames in context.ts).

export interface GameState {
    started: boolean,
    locked: boolean,
    players: Player[],
    day: number,
    grace: boolean,
}

export interface GameOptions {
    extensions: string[],
    hammer: boolean,
}

export type InstanceSettings = Global;

// 'game' was the running-game pointer, replaced by each game's own state (getRunningGames) once several games could run.
const legacyFields = ['bulletin', 'extensions', 'hammer', 'game'];

export const defaultState: GameState = {
    started: false,
    locked: false,
    players: [],
    day: 0,
    grace: false,
};

const stateFields = Object.keys(defaultState) as (keyof GameState)[];

function getDB(db?: Firestore) {
    return db ?? firebaseAdmin.getFirestore();
}

export function settingsRef(instance: Instance | string, db?: Firestore) {
    return getDB(db).collection('instances').doc(typeof instance == 'string' ? instance : instance.id).collection('settings').doc('game');
}

function stateCollection(instanceId: string, game: string, db?: Firestore) {
    return getDB(db).collection('instances').doc(instanceId).collection('games').doc(game).collection('state');
}

function activeGame(instance: Instance, game?: string | null) {
    if(game == null) throw new Error("No game given.");

    return game;
}

export function stateRef(instance: Instance, game?: string | null) {
    return stateCollection(instance.id, activeGame(instance, game)).doc('game');
}

export function lockRef(instance: Instance, game?: string | null) {
    return stateCollection(instance.id, activeGame(instance, game)).doc('lock');
}

export function graceRef(instance: Instance, game?: string | null) {
    return stateCollection(instance.id, activeGame(instance, game)).doc('grace');
}

export function timeoutsRef(instance: Instance, game?: string | null) {
    return stateCollection(instance.id, activeGame(instance, game)).doc('timeouts');
}

export function pauseRef(instance: Instance, game?: string | null) {
    return stateCollection(instance.id, activeGame(instance, game)).doc('pause');
}

export async function createGameState(instance: Instance, game: string, state: Partial<GameState>) {
    const collection = stateCollection(instance.id, game);

    await Promise.all([
        collection.doc('game').set({ ...defaultState, ...state } satisfies GameState),
        collection.doc('lock').set({ increment: false, when: null, type: false, grace: true }),
        collection.doc('grace').set({ when: null, type: false }),
        collection.doc('timeouts').set({ active: {} }),
        collection.doc('pause').set({ request: null }),
    ]);
}

// Whether this specific game has started and not ended. Works for any game, not just the one the pointer names.
export async function isGameStarted(instance: Instance, game: string) {
    const data = (await stateCollection(instance.id, game).doc('game').get()).data();

    return data?.started == true;
}

// Spectator rule: someone alive in any started game gets no spectator access until they're out of every game.
// `except` skips the game the player is dying/ending in, since its state may not be updated yet.
export async function isAliveAnywhere(id: string, instance: Instance, except?: string | null) {
    const games = await getActiveGameDocs(instance.id);

    const states = await Promise.all(games
        .filter(game => game.id != except)
        .map(game => stateCollection(instance.id, game.id).doc('game').get()));

    return states.some(state => {
        const data = state.data() as GameState | undefined;

        return data?.started == true && data.players.some(player => player.id == id);
    });
}

export interface Coach {
    id: string,
    player: string | null,
    spectator?: boolean, // when true, coach retains spectator roles
}

export function getCoachIds(coaches: (Coach | string)[] | undefined): string[] {
    return [...new Set((coaches ?? []).map(coach => typeof coach == 'string' ? coach : coach.id))];
}

export function getCoachesForPlayer(coaches: (Coach | string)[] | undefined, playerId: string): string[] {
    return [...new Set((coaches ?? [])
        .filter((coach): coach is Coach => typeof coach != 'string' && coach.player == playerId)
        .map(coach => coach.id))];
}

// True when the user has coach entries in this game and every one of them retains spectator permissions.
export function coachKeepsSpectator(coaches: (Coach | string)[] | undefined, coachId: string): boolean {
    const entries = (coaches ?? []).filter(coach => (typeof coach == 'string' ? coach : coach.id) == coachId);

    return entries.length > 0 && entries.every(coach => typeof coach != 'string' && coach.spectator === true);
}

// True when the user has an active coach entry in this game that does not retain spectator permissions.
// When `alivePlayerIds` is given, entries for dead/removed players are ignored.
export function hasBlockingCoachEntry(coaches: (Coach | string)[] | undefined, coachId: string, alivePlayerIds?: Set<string>): boolean {
    return (coaches ?? []).some(coach => {
        if(typeof coach == 'string') return coach == coachId;
        if(coach.id != coachId || coach.spectator === true) return false;
        return alivePlayerIds == undefined || coach.player == null || alivePlayerIds.has(coach.player);
    });
}

// Whether someone is coaching an alive player (or untargeted) in any started game without retaining spectator permissions.
// `except` skips a game that is ending.
export async function isCoachingAnywhere(id: string, instance: Instance, except?: string | null) {
    const games = (await getActiveGameDocs(instance.id)).filter(game => {
        if(game.id == except) return false;

        const coaches = game.data().coaches as (Coach | string)[] | undefined;

        return hasBlockingCoachEntry(coaches, id);
    });

    if(games.length == 0) return false;

    const states = await Promise.all(games.map(game => stateCollection(instance.id, game.id).doc('game').get()));

    return states.some((state, index) => {
        const data = state.data() as GameState | undefined;
        if(data?.started != true) return false;

        const coaches = games[index].data().coaches as (Coach | string)[] | undefined;
        const aliveIds = new Set(data.players.map(player => player.id));

        return hasBlockingCoachEntry(coaches, id, aliveIds);
    });
}

// Someone alive in or coaching a started game (unless retaining spectator) gets no spectator access until they're out of every started game.
export async function canSpectate(id: string, instance: Instance, except?: string | null) {
    const [alive, coaching] = await Promise.all([
        isAliveAnywhere(id, instance, except),
        isCoachingAnywhere(id, instance, except),
    ]);

    return !alive && !coaching;
}

// Reads instance settings (admins). Game data is loaded separately as a GameContext.
export async function loadGlobal(instanceId: string, db: Firestore): Promise<Global | undefined> {
    const ref = settingsRef(instanceId, db);
    let settings = (await ref.get()).data();

    if(settings == undefined) return undefined;

    const legacy = settings;

    if('started' in legacy || legacyFields.some(field => field in legacy)) {
        await migrateLegacyState(instanceId, legacy, db);
        settings = (await ref.get()).data() ?? settings;
    }

    const instance = {
        admin: settings.admin ?? [],
    } satisfies InstanceSettings;

    return instance;
}

// One-time move of settings/game, settings/lock and settings/grace into the running game's state docs,
// and of instance-wide extensions/hammer onto every active game that doesn't have its own yet.
async function migrateLegacyState(instanceId: string, settings: FirebaseFirestore.DocumentData, db: Firestore) {
    const settingsDoc = settingsRef(instanceId, db);

    if('extensions' in settings || 'hammer' in settings) {
        const games = await getDB(db).collection('instances').doc(instanceId).collection('games').where('state', '==', 'active').get();

        await Promise.all(games.docs.map(game => {
            const data = game.data();
            const update: Partial<GameOptions> = {};

            if(data.extensions == undefined) update.extensions = settings.extensions ?? [];
            if(data.hammer == undefined) update.hammer = settings.hammer ?? true;

            return Object.keys(update).length > 0 ? game.ref.update(update) : undefined;
        }));
    }

    if(settings.game && 'started' in settings) {
        const collection = stateCollection(instanceId, settings.game, db);
        const legacy = settingsDoc.parent;

        const [lock, grace] = await Promise.all([legacy.doc('lock').get(), legacy.doc('grace').get()]);

        const state = Object.fromEntries(stateFields.map(field => [field, settings[field] ?? defaultState[field]])) as unknown as GameState;

        await Promise.all([
            collection.doc('game').create(state).catch(ignoreExists),
            collection.doc('lock').create(lock.data() ?? { increment: false, when: null, type: false, grace: true }).catch(ignoreExists),
            collection.doc('grace').create(grace.data() ?? { when: null, type: false }).catch(ignoreExists),
        ]);
    }

    await settingsDoc.update(Object.fromEntries([...stateFields, ...legacyFields].filter(field => field in settings).map(field => [field, FieldValue.delete()])));

    console.log("Migrated game state for instance " + instanceId + (settings.game ? " (game " + settings.game + ")." : "."));
}

function ignoreExists(e: any) {
    if(e?.code == 6) return; // ALREADY_EXISTS

    throw e;
}
