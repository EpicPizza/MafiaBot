import { firebaseAdmin } from "../firebase";
import type { Instance } from "../instance";
import { getGameContext, type GameContext } from "./context";
import { grantMafiaAccess, revokeMafiaAccess } from "./main";
import { isAliveAnywhere, timeoutsRef } from "./state";

export const DEFAULT_TIMEOUT_MINUTES = 15;
export const MIN_TIMEOUT_MINUTES = 1;
export const MAX_TIMEOUT_MINUTES = 24 * 60; // 24 hours

export interface ActiveTimeout {
    userId: string;
    startedAt: number;
    endsAt: number;
    hadAliveRole: boolean;
    hadMafiaAccess: boolean;
    hadTertiaryAccess: boolean;
}

const scheduledTimers = new Map<string, { startedAt: number; timer: NodeJS.Timeout }>();

function timerKey(instanceId: string, gameId: string, userId: string) {
    return `${instanceId}/${gameId}/${userId}`;
}

export function parseTimeoutDuration(input?: string | null): number {
    if (input == null || input.trim() === "") {
        return DEFAULT_TIMEOUT_MINUTES;
    }

    const trimmed = input.trim().toLowerCase();

    // Plain numeric input is interpreted as minutes (e.g. "15" -> 15 minutes).
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const mins = Math.round(Number(trimmed));
        return validateDurationMinutes(mins);
    }

    const normalized = trimmed.replace(/\band\b/g, " ").replace(/,/g, " ").trim();
    const tokenPattern = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)(?=\s|\d|$)/g;

    let totalMinutes = 0;
    let lastIndex = 0;
    let matched = false;
    const seenUnits = new Set<string>();

    for (const match of normalized.matchAll(tokenPattern)) {
        const index = match.index ?? 0;
        const gap = normalized.slice(lastIndex, index).trim();
        if (gap.length > 0) {
            throw new Error(`Invalid duration "${input}". Try something like 15m, 30, or 1h30m.`);
        }

        const amount = Number(match[1]);
        const rawUnit = match[2];
        const unit = rawUnit.startsWith("d") ? "d" : rawUnit.startsWith("h") ? "h" : "m";

        if (seenUnits.has(unit)) {
            throw new Error(`Duplicate time unit in "${input}". Try something like 15m, 30, or 1h30m.`);
        }
        seenUnits.add(unit);

        if (unit === "d") {
            totalMinutes += amount * 24 * 60;
        } else if (unit === "h") {
            totalMinutes += amount * 60;
        } else {
            totalMinutes += amount;
        }

        matched = true;
        lastIndex = index + match[0].length;
    }

    const trailing = normalized.slice(lastIndex).trim();
    if (!matched || trailing.length > 0) {
        throw new Error(`Invalid duration "${input}". Try something like 15m, 30, or 1h30m.`);
    }

    return validateDurationMinutes(Math.round(totalMinutes));
}

function validateDurationMinutes(minutes: number): number {
    if (!Number.isFinite(minutes) || minutes < MIN_TIMEOUT_MINUTES) {
        throw new Error(`Timeout duration must be at least ${formatDuration(MIN_TIMEOUT_MINUTES)}.`);
    }
    if (minutes > MAX_TIMEOUT_MINUTES) {
        throw new Error(`Timeout duration cannot exceed ${formatDuration(MAX_TIMEOUT_MINUTES)}.`);
    }
    return minutes;
}

export function formatDuration(minutes: number): string {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;

    const parts: string[] = [];
    if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
    if (mins > 0 || parts.length === 0) parts.push(`${mins} ${mins === 1 ? "minute" : "minutes"}`);
    return parts.join(" ");
}

export async function getActiveTimeout(ctx: GameContext, userId: string): Promise<ActiveTimeout | null> {
    const doc = await timeoutsRef(ctx.instance, ctx.game.id).get();
    if (!doc.exists) return null;

    const active = (doc.data()?.active ?? {}) as Record<string, ActiveTimeout>;
    const entry = active[userId];
    if (!entry || entry.endsAt <= Date.now()) return null;

    return entry;
}

export function scheduleTimeoutRestore(instance: Instance, gameId: string, entry: ActiveTimeout) {
    const key = timerKey(instance.id, gameId, entry.userId);
    const existing = scheduledTimers.get(key);
    if (existing && existing.startedAt === entry.startedAt) return;

    if (existing) clearTimeout(existing.timer);

    const delay = Math.max(0, entry.endsAt - Date.now());
    const timer = setTimeout(() => {
        scheduledTimers.delete(key);
        void restoreSelfTimeout(instance, gameId, entry.userId, entry.startedAt).catch(err => {
            console.log("Failed to restore self-timeout:", err);
        });
    }, delay);

    scheduledTimers.set(key, { startedAt: entry.startedAt, timer });
}

export async function startSelfTimeout(ctx: GameContext, userId: string, durationMinutes: number): Promise<ActiveTimeout> {
    const { instance, game, gameSetup } = ctx;
    const db = firebaseAdmin.getFirestore();
    const ref = timeoutsRef(instance, game.id);

    const [main, mafia, aliveElsewhere] = await Promise.all([
        instance.setup.primary.guild.members.fetch(userId).catch(() => undefined),
        instance.setup.tertiary.guild.members.fetch(userId).catch(() => undefined),
        isAliveAnywhere(userId, instance, game.id),
    ]);

    const hadAliveRole = main != null && main.roles.cache.has(gameSetup.alive.id);
    const hadMafiaAccess = gameSetup.mafia.permissionOverwrites.cache.has(userId);
    const hadTertiaryAccess = mafia != null && mafia.roles.cache.has(instance.setup.tertiary.access.id) && !aliveElsewhere;

    const now = Date.now();
    const entry: ActiveTimeout = {
        userId,
        startedAt: now,
        endsAt: now + durationMinutes * 60 * 1000,
        hadAliveRole,
        hadMafiaAccess,
        hadTertiaryAccess,
    };

    await db.runTransaction(async t => {
        const doc = await t.get(ref);
        const active = { ...((doc.data()?.active ?? {}) as Record<string, ActiveTimeout>) };
        const current = active[userId];

        if (current && current.endsAt > now) {
            throw new Error(`You are already in a timeout until <t:${Math.round(current.endsAt / 1000)}:T>.`);
        }

        active[userId] = entry;
        t.set(ref, { active });
    });

    let removedAny = false;
    try {
        if (main != null && hadAliveRole) {
            await main.roles.remove(gameSetup.alive);
            removedAny = true;
        }

        if (mafia != null) {
            if (hadMafiaAccess) {
                await revokeMafiaAccess(mafia.id, instance.setup, gameSetup.mafia);
                removedAny = true;
            }
            if (hadTertiaryAccess) {
                await mafia.roles.remove(instance.setup.tertiary.access);
                removedAny = true;
            }
        }
    } catch (err) {
        if (!removedAny) {
            await clearSelfTimeout(instance, game.id, userId).catch(() => undefined);
        }
        throw err;
    }

    scheduleTimeoutRestore(instance, game.id, entry);

    return entry;
}

export async function restoreSelfTimeout(
    instance: Instance,
    gameId: string,
    userId: string,
    expectedStartedAt?: number,
): Promise<boolean> {
    const db = firebaseAdmin.getFirestore();
    const ref = timeoutsRef(instance, gameId);

    const claimed = await db.runTransaction(async t => {
        const doc = await t.get(ref);
        if (!doc.exists) return null;

        const active = { ...((doc.data()?.active ?? {}) as Record<string, ActiveTimeout>) };
        const entry = active[userId];
        if (!entry) return null;
        if (expectedStartedAt !== undefined && entry.startedAt !== expectedStartedAt) return null;
        if (entry.endsAt > Date.now() + 1000) return null;

        delete active[userId];
        t.set(ref, { active });
        return entry;
    });

    if (!claimed) return false;

    const key = timerKey(instance.id, gameId, userId);
    const existing = scheduledTimers.get(key);
    if (existing && existing.startedAt === claimed.startedAt) {
        clearTimeout(existing.timer);
        scheduledTimers.delete(key);
    }

    const fresh = await getGameContext(instance, gameId, true).catch(() => undefined);
    if (!fresh || !fresh.state.started || !fresh.state.players.some(player => player.id === userId)) {
        return false;
    }

    const [main, mafia] = await Promise.all([
        instance.setup.primary.guild.members.fetch(userId).catch(() => undefined),
        instance.setup.tertiary.guild.members.fetch(userId).catch(() => undefined),
    ]);

    if (main != null && claimed.hadAliveRole) {
        await main.roles.add(fresh.gameSetup.alive);
    }

    if (mafia != null) {
        if (claimed.hadMafiaAccess) {
            await grantMafiaAccess(mafia.id, instance.setup, fresh.gameSetup.mafia);
        }
        if (claimed.hadTertiaryAccess) {
            await mafia.roles.add(instance.setup.tertiary.access);
        }
    }

    return true;
}

export async function clearSelfTimeout(instance: Instance, gameId: string, userId: string): Promise<void> {
    const key = timerKey(instance.id, gameId, userId);
    const existing = scheduledTimers.get(key);
    if (existing) {
        clearTimeout(existing.timer);
        scheduledTimers.delete(key);
    }

    const db = firebaseAdmin.getFirestore();
    const ref = timeoutsRef(instance, gameId);

    await db.runTransaction(async t => {
        const doc = await t.get(ref);
        if (!doc.exists) return;

        const active = { ...((doc.data()?.active ?? {}) as Record<string, ActiveTimeout>) };
        if (!(userId in active)) return;

        delete active[userId];
        t.set(ref, { active });
    });
}

export async function checkExpiredTimeouts(ctx: GameContext): Promise<void> {
    const doc = await timeoutsRef(ctx.instance, ctx.game.id).get();
    if (!doc.exists) return;

    const active = (doc.data()?.active ?? {}) as Record<string, ActiveTimeout>;
    const now = Date.now();

    for (const entry of Object.values(active)) {
        if (entry.endsAt <= now) {
            await restoreSelfTimeout(ctx.instance, ctx.game.id, entry.userId, entry.startedAt).catch(err => {
                console.log("Failed to restore expired self-timeout:", err);
            });
        } else {
            scheduleTimeoutRestore(ctx.instance, ctx.game.id, entry);
        }
    }
}
