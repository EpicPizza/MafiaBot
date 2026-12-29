const DEFAULT_MAX_QUEUE_SIZE = 5;
const DEFAULT_COOLDOWN_MS = 30_000;
const COOLDOWN_PRUNE_THRESHOLD = 200;

export interface EnqueueRenderOptions<T> {
    userId: string;
    bypassCooldown?: boolean;
    onQueued?: (position: number) => void | Promise<void>;
    task: () => Promise<T>;
}

export interface QueueStats {
    active: number;
    pending: number;
    maxQueueSize: number;
    cooldownMs: number;
}

interface QueuedJob {
    run: () => void;
}

function getCooldownMs(): number {
    const raw = process.env.SUBWAY_COOLDOWN_MS;
    if (raw === undefined || raw.trim() === "") return DEFAULT_COOLDOWN_MS;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_COOLDOWN_MS;
    return parsed;
}

let isRunning = false;
const pendingJobs: QueuedJob[] = [];
const userCooldownUntil = new Map<string, number>();

function pruneExpiredCooldowns(now: number): void {
    if (userCooldownUntil.size < COOLDOWN_PRUNE_THRESHOLD) return;
    for (const [userId, expiresAt] of userCooldownUntil) {
        if (expiresAt <= now) userCooldownUntil.delete(userId);
    }
}

function drainQueue(): void {
    if (isRunning) return;
    const next = pendingJobs.shift();
    if (!next) return;

    isRunning = true;
    next.run();
}

/**
 * Enqueues a Subway Surfers render task on a serial queue (concurrency = 1, maxQueueSize = 5)
 * with per-user cooldown enforcement (default 30s, configurable via SUBWAY_COOLDOWN_MS).
 */
export function enqueueRender<T>(options: EnqueueRenderOptions<T>): Promise<T> {
    const now = Date.now();
    const cooldownMs = getCooldownMs();

    pruneExpiredCooldowns(now);

    if (!options.bypassCooldown && cooldownMs > 0) {
        const expiresAt = userCooldownUntil.get(options.userId) ?? 0;
        if (expiresAt > now) {
            const remainingSec = Math.max(1, Math.ceil((expiresAt - now) / 1000));
            return Promise.reject(
                new Error(
                    `Please wait ${remainingSec} second${remainingSec === 1 ? "" : "s"} before generating another video.`
                )
            );
        }
    }

    if (isRunning && pendingJobs.length >= DEFAULT_MAX_QUEUE_SIZE) {
        return Promise.reject(
            new Error(
                `The video render queue is full (${DEFAULT_MAX_QUEUE_SIZE} jobs waiting). Please try again in a moment.`
            )
        );
    }

    if (!options.bypassCooldown && cooldownMs > 0) {
        userCooldownUntil.set(options.userId, now + cooldownMs);
    }

    return new Promise<T>((resolve, reject) => {
        const execute = () => {
            Promise.resolve()
                .then(() => options.task())
                .then(
                    value => {
                        isRunning = false;
                        drainQueue();
                        resolve(value);
                    },
                    err => {
                        isRunning = false;
                        drainQueue();
                        reject(err);
                    }
                );
        };

        if (!isRunning) {
            isRunning = true;
            execute();
            return;
        }

        pendingJobs.push({ run: execute });
        const position = pendingJobs.length;

        if (options.onQueued) {
            Promise.resolve()
                .then(() => options.onQueued!(position))
                .catch(() => {});
        }
    });
}

/**
 * Returns current render queue depth, active status, capacity, and cooldown configuration.
 */
export function getQueueStats(): QueueStats {
    return {
        active: isRunning ? 1 : 0,
        pending: pendingJobs.length,
        maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
        cooldownMs: getCooldownMs(),
    };
}
