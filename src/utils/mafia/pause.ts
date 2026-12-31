import crypto from "node:crypto";
import { firebaseAdmin } from "../firebase";
import type { GameContext } from "./context";
import { defaultState, pauseRef, stateRef, type GameState } from "./state";

export const DEFAULT_REQUIRED_PAUSE_CONFIRMATIONS = 3;
export const PAUSE_REQUEST_EXPIRATION_MS = 10 * 60 * 1000; // 10 minutes

export interface PauseRequest {
    id: string;
    gameId: string;
    initiatorId: string;
    confirmations: string[];
    required: number;
    reason: string | null;
    createdAt: number;
    expiresAt: number;
    status: "pending" | "confirmed" | "cancelled" | "expired";
    messageId?: string;
    channelId?: string;
    cancelledBy?: string;
}

export type PauseConfirmResult =
    | { outcome: "stale"; message: string }
    | { outcome: "expired"; request: PauseRequest }
    | { outcome: "already_locked"; request: PauseRequest }
    | { outcome: "rejected"; message: string }
    | { outcome: "updated"; request: PauseRequest }
    | { outcome: "confirmed"; request: PauseRequest };

export type PauseCancelResult =
    | { outcome: "stale"; message: string }
    | { outcome: "expired"; request: PauseRequest }
    | { outcome: "rejected"; message: string }
    | { outcome: "cancelled"; request: PauseRequest };

export function getRequiredPauseConfirmations(alivePlayerCount: number): number {
    if (alivePlayerCount < 2) {
        throw new Error("Not enough alive players to request a pause.");
    }

    return Math.min(DEFAULT_REQUIRED_PAUSE_CONFIRMATIONS, alivePlayerCount - 1);
}

export function evaluatePauseConfirmation(
    request: PauseRequest | null,
    clickerId: string,
    alivePlayerIds: Set<string>,
    opts: {
        requestId: string;
        now: number;
        gameStarted: boolean;
        gameLocked: boolean;
    },
): PauseConfirmResult {
    if (!request || request.id !== opts.requestId) {
        return { outcome: "stale", message: "This pause request is no longer active." };
    }

    if (request.status !== "pending") {
        return { outcome: "stale", message: `This pause request has already been ${request.status}.` };
    }

    if (opts.now >= request.expiresAt) {
        return {
            outcome: "expired",
            request: { ...request, status: "expired" },
        };
    }

    if (!opts.gameStarted || opts.gameLocked) {
        return {
            outcome: "already_locked",
            request: { ...request, status: "cancelled" },
        };
    }

    if (!alivePlayerIds.has(clickerId)) {
        return { outcome: "rejected", message: "Only alive players in this game can confirm a pause." };
    }

    if (clickerId === request.initiatorId) {
        return {
            outcome: "rejected",
            message: `You started this pause request — ${request.required} other alive ${request.required === 1 ? "player needs" : "players need"} to confirm.`,
        };
    }

    if (request.confirmations.includes(clickerId)) {
        return { outcome: "rejected", message: "You have already confirmed this pause request." };
    }

    const nextConfirmations = [...request.confirmations, clickerId];
    const reachedThreshold = nextConfirmations.length >= request.required;

    const updated: PauseRequest = {
        ...request,
        confirmations: nextConfirmations,
        status: reachedThreshold ? "confirmed" : "pending",
    };

    return reachedThreshold
        ? { outcome: "confirmed", request: updated }
        : { outcome: "updated", request: updated };
}

export function evaluatePauseCancellation(
    request: PauseRequest | null,
    clickerId: string,
    canModCancel: boolean,
    opts: {
        requestId: string;
        now: number;
    },
): PauseCancelResult {
    if (!request || request.id !== opts.requestId) {
        return { outcome: "stale", message: "This pause request is no longer active." };
    }

    if (request.status !== "pending") {
        return { outcome: "stale", message: `This pause request has already been ${request.status}.` };
    }

    if (opts.now >= request.expiresAt) {
        return {
            outcome: "expired",
            request: { ...request, status: "expired" },
        };
    }

    if (clickerId !== request.initiatorId && !canModCancel) {
        return { outcome: "rejected", message: "Only the player who started the pause request (or a mod) can cancel it." };
    }

    return {
        outcome: "cancelled",
        request: { ...request, status: "cancelled", cancelledBy: clickerId },
    };
}

export async function createPauseRequest(
    ctx: GameContext,
    initiatorId: string,
    reason: string | null,
): Promise<PauseRequest> {
    if (ctx.state.locked) {
        throw new Error("Game is already locked.");
    }

    const required = getRequiredPauseConfirmations(ctx.state.players.length);
    const db = firebaseAdmin.getFirestore();
    const ref = pauseRef(ctx.instance, ctx.game.id);
    const now = Date.now();

    const next: PauseRequest = {
        id: crypto.randomBytes(6).toString("hex"),
        gameId: ctx.game.id,
        initiatorId,
        confirmations: [],
        required,
        reason: reason && reason.trim().length > 0 ? reason.trim() : null,
        createdAt: now,
        expiresAt: now + PAUSE_REQUEST_EXPIRATION_MS,
        status: "pending",
    };

    await db.runTransaction(async t => {
        const doc = await t.get(ref);
        const existing = (doc.data()?.request ?? null) as PauseRequest | null;

        if (existing && existing.status === "pending" && existing.expiresAt > now) {
            const jump = existing.channelId && existing.messageId
                ? ` (https://discord.com/channels/${ctx.instance.setup.primary.guild.id}/${existing.channelId}/${existing.messageId})`
                : "";
            throw new Error(`There is already an active pause request for this game${jump}.`);
        }

        t.set(ref, { request: next });
    });

    return next;
}

export async function attachPauseMessage(
    ctx: GameContext,
    requestId: string,
    channelId: string,
    messageId: string,
): Promise<void> {
    const db = firebaseAdmin.getFirestore();
    const ref = pauseRef(ctx.instance, ctx.game.id);

    await db.runTransaction(async t => {
        const doc = await t.get(ref);
        const existing = (doc.data()?.request ?? null) as PauseRequest | null;
        if (!existing || existing.id !== requestId) return;

        t.set(ref, { request: { ...existing, channelId, messageId } });
    });
}

export async function deletePauseRequestIfMatches(ctx: GameContext, requestId: string): Promise<void> {
    const db = firebaseAdmin.getFirestore();
    const ref = pauseRef(ctx.instance, ctx.game.id);

    await db.runTransaction(async t => {
        const doc = await t.get(ref);
        const existing = (doc.data()?.request ?? null) as PauseRequest | null;
        if (!existing || existing.id !== requestId) return;

        t.set(ref, { request: null });
    });
}

export async function confirmPauseRequest(
    ctx: GameContext,
    requestId: string,
    clickerId: string,
): Promise<PauseConfirmResult> {
    const db = firebaseAdmin.getFirestore();
    const pRef = pauseRef(ctx.instance, ctx.game.id);
    const sRef = stateRef(ctx.instance, ctx.game.id);
    const now = Date.now();

    return await db.runTransaction(async t => {
        const [pauseDoc, stateDoc] = await Promise.all([t.get(pRef), t.get(sRef)]);
        const request = (pauseDoc.data()?.request ?? null) as PauseRequest | null;
        const state = { ...defaultState, ...stateDoc.data() } as GameState;
        const aliveIds = new Set(state.players.map(player => player.id));

        const result = evaluatePauseConfirmation(request, clickerId, aliveIds, {
            requestId,
            now,
            gameStarted: state.started,
            gameLocked: state.locked,
        });

        if (
            result.outcome === "expired" ||
            result.outcome === "already_locked" ||
            result.outcome === "updated" ||
            result.outcome === "confirmed"
        ) {
            t.set(pRef, { request: result.request });
        }

        return result;
    });
}

export async function cancelPauseRequest(
    ctx: GameContext,
    requestId: string,
    clickerId: string,
    canModCancel: boolean,
): Promise<PauseCancelResult> {
    const db = firebaseAdmin.getFirestore();
    const pRef = pauseRef(ctx.instance, ctx.game.id);
    const now = Date.now();

    return await db.runTransaction(async t => {
        const pauseDoc = await t.get(pRef);
        const request = (pauseDoc.data()?.request ?? null) as PauseRequest | null;

        const result = evaluatePauseCancellation(request, clickerId, canModCancel, {
            requestId,
            now,
        });

        if (result.outcome === "expired" || result.outcome === "cancelled") {
            t.set(pRef, { request: result.request });
        }

        return result;
    });
}
