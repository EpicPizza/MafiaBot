import { Message, MessageType, PermissionFlagsBits } from "discord.js";
import { getAuthority } from "../instance";
import { findGameForChannel } from "./context";

export interface SlowmodeViolation {
    slowmodeSeconds: number;
    remainingSeconds: number;
    streak: number;
}

interface SlowmodeEntry {
    lastMessageAt: number;
    expiresAt: number;
    streak: number;
}

const FIRST_YELL = "Hey! Slowmode is on! Just because you have mod perms doesn't mean you get to bypass it!";
const REPEAT_YELL = "Again?! Stop bypassing slowmode!";

const STALE_PRUNE_AFTER_MS = 60_000;
const MAX_ENTRIES_BEFORE_PRUNE = 50;

export class SlowmodeTracker {
    private channels = new Map<string, Map<string, SlowmodeEntry>>();

    recordMessage(channelId: string, userId: string, timestamp: number, slowmodeSeconds: number): SlowmodeViolation | null {
        if (slowmodeSeconds <= 0) {
            this.channels.delete(channelId);
            return null;
        }

        const slowmodeMs = slowmodeSeconds * 1000;
        const toleranceMs = Math.min(250, Math.floor(slowmodeMs / 4));

        let users = this.channels.get(channelId);
        if (!users) {
            users = new Map<string, SlowmodeEntry>();
            this.channels.set(channelId, users);
        }

        if (users.size > MAX_ENTRIES_BEFORE_PRUNE) {
            this.pruneChannel(users, timestamp);
        }

        const prev = users.get(userId);
        if (!prev) {
            users.set(userId, {
                lastMessageAt: timestamp,
                expiresAt: timestamp + slowmodeMs,
                streak: 0,
            });
            return null;
        }

        if (timestamp >= prev.lastMessageAt) {
            // Respect both lowering slowmode (new shorter window) and raising slowmode (don't retroactively extend an older shorter window).
            const effectiveExpiresAt = Math.min(prev.expiresAt, prev.lastMessageAt + slowmodeMs);
            const remainingMs = effectiveExpiresAt - timestamp;

            if (remainingMs > toleranceMs) {
                const streak = prev.streak + 1;
                users.set(userId, {
                    lastMessageAt: timestamp,
                    expiresAt: timestamp + slowmodeMs,
                    streak,
                });

                return {
                    slowmodeSeconds,
                    remainingSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
                    streak,
                };
            }

            users.set(userId, {
                lastMessageAt: timestamp,
                expiresAt: timestamp + slowmodeMs,
                streak: 0,
            });
            return null;
        }

        // Out-of-order concurrent message arriving with an earlier timestamp than the newest recorded message.
        const deltaMs = prev.lastMessageAt - timestamp;
        const remainingMs = slowmodeMs - deltaMs;

        if (remainingMs > toleranceMs) {
            const streak = prev.streak + 1;
            users.set(userId, {
                lastMessageAt: prev.lastMessageAt,
                expiresAt: Math.max(prev.expiresAt, timestamp + slowmodeMs),
                streak,
            });

            return {
                slowmodeSeconds,
                remainingSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
                streak,
            };
        }

        return null;
    }

    clearChannel(channelId: string) {
        this.channels.delete(channelId);
    }

    clearAll() {
        this.channels.clear();
    }

    private pruneChannel(users: Map<string, SlowmodeEntry>, now: number) {
        for (const [userId, entry] of users) {
            if (now > entry.expiresAt + STALE_PRUNE_AFTER_MS) {
                users.delete(userId);
            }
        }
    }
}

export function formatDuration(seconds: number): string {
    const whole = Math.max(1, Math.round(seconds));
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor((whole % 3600) / 60);
    const secs = whole % 60;

    const parts: string[] = [];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    if (secs > 0 || parts.length === 0) parts.push(`${secs}s`);

    return parts.join(" ");
}

export function formatSlowmodeYell(violation: SlowmodeViolation): string {
    const line = violation.streak >= 2 ? REPEAT_YELL : FIRST_YELL;

    const slowmodeText = formatDuration(violation.slowmodeSeconds);
    const remainingText = formatDuration(violation.remainingSeconds);
    const streakSuffix = violation.streak >= 2 ? ` (${violation.streak} violations in a row)` : "";

    return `${line}\n-# Slowmode is ${slowmodeText} — you still had ${remainingText} left${streakSuffix}.`;
}

export async function memberBypassesSlowmode(message: Message): Promise<boolean> {
    if (!message.guild || !('permissionsFor' in message.channel)) return false;

    const member = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
    if (!member) return false;

    const permissions = message.channel.permissionsFor(member);
    if (!permissions) return false;

    // Discord lets users with Manage Messages, Manage Channels, or Administrator (checked implicitly by .has) bypass slowmode.
    return permissions.has(PermissionFlagsBits.ManageMessages) || permissions.has(PermissionFlagsBits.ManageChannels);
}

const tracker = new SlowmodeTracker();

export function clearSlowmodeChannel(channelId: string) {
    tracker.clearChannel(channelId);
}

export async function checkSlowmodeBypass(message: Message): Promise<boolean> {
    if (!message.guildId || message.author.bot || message.webhookId != null || 'spoofed' in message) return false;
    if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return false;

    const slowmodeSeconds = 'rateLimitPerUser' in message.channel ? (message.channel.rateLimitPerUser ?? 0) : 0;
    if (slowmodeSeconds <= 0) {
        tracker.clearChannel(message.channelId);
        return false;
    }

    if (!(await memberBypassesSlowmode(message))) return false;

    const instance = await getAuthority(message.guildId);
    if (!instance) return false;

    const ctx = await findGameForChannel(instance, message.channelId, true);
    if (!ctx) return false;

    // Only yell at alive players in this game — never at the game's actual moderators.
    const isPlaying = ctx.state.players.some(player => player.id === message.author.id);
    const isGameMod = ctx.game.mods.includes(message.author.id);
    if (!isPlaying || isGameMod) return false;

    const violation = tracker.recordMessage(message.channelId, message.author.id, message.createdTimestamp, slowmodeSeconds);
    if (!violation) return false;

    await message.reply({
        content: formatSlowmodeYell(violation),
        allowedMentions: { repliedUser: true },
    }).catch(e => console.log(e));

    return true;
}
