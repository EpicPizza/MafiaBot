import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { firebaseAdmin } from "../firebase";
import { Instance } from "../instance";
import { resolveBackground } from "./backgrounds";
import { resolveMusic } from "./music";
import { enqueueRender } from "./queue";
import { generateAssSubtitles } from "./subtitles";
import { sanitizeMessageText } from "./text";
import { resolveVoice, synthesizeSpeech } from "./tts";
import { SubwayOptions } from "./types";
import { checkFfmpegAvailable, renderSubwayVideo } from "./video";

export interface GenerateSubwayVideoOptions extends SubwayOptions {
    userId: string;
    instance?: Instance;
    bypassCooldown?: boolean;
}

export interface GenerateSubwayVideoResult {
    videoPath: string;
    sizeBytes: number;
    durationMs: number;
    truncated: boolean;
    voice: string;
    backgroundName: string;
    musicName?: string;
    cleanup: () => Promise<void>;
}

async function safeProgress(onProgress: SubwayOptions["onProgress"], stage: string): Promise<void> {
    if (!onProgress) return;
    try {
        await onProgress(stage);
    } catch {
        // Ignore progress reporting errors so UI updates never abort rendering.
    }
}

export async function generateSubwayVideo(options: GenerateSubwayVideoOptions): Promise<GenerateSubwayVideoResult> {
    // Validate and sanitize input text before entering the queue or consuming cooldown.
    const { text: cleanText, truncated } = sanitizeMessageText(options.text, {
        maxChars: options.maxChars,
    });

    // Validate voice selection upfront when specified.
    const selectedVoice = resolveVoice(options.voice);

    // Ensure ffmpeg/ffprobe are installed before reserving a queue slot.
    await checkFfmpegAvailable();

    return enqueueRender({
        userId: options.userId,
        bypassCooldown: options.bypassCooldown,
        onQueued: async (position?: number) => {
            const label = typeof position === "number" && position > 0
                ? `Queued (#${position})...`
                : "Queued...";
            await safeProgress(options.onProgress, label);
        },
        task: async () => {
            const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mafiabot-subway-"));
            let cleaned = false;

            const cleanup = async () => {
                if (cleaned) return;
                cleaned = true;
                await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
            };

            try {
                await safeProgress(options.onProgress, "Generating narration...");

                const [tts, bg, music] = await Promise.all([
                    synthesizeSpeech(cleanText, tempDir, selectedVoice.id),
                    resolveBackground({
                        instance: options.instance,
                        requestedName: options.background,
                    }),
                    resolveMusic({
                        instance: options.instance,
                        requestedName: options.music,
                    }),
                ]);

                const subtitlePath = path.join(tempDir, "captions.ass");
                await generateAssSubtitles(tts.words, subtitlePath);

                await safeProgress(options.onProgress, "Rendering video...");

                const outputPath = path.join(tempDir, "subway.mp4");
                const rendered = await renderSubwayVideo({
                    audioPath: tts.audioPath,
                    subtitlePath,
                    backgroundPath: bg.path,
                    outputPath,
                    durationMs: tts.durationMs,
                    maxBytes: options.maxBytes,
                    musicPath: music?.path,
                    musicVolume: options.musicVolume,
                });

                return {
                    videoPath: rendered.outputPath,
                    sizeBytes: rendered.sizeBytes,
                    durationMs: rendered.durationMs,
                    truncated,
                    voice: tts.voice,
                    backgroundName: bg.name,
                    musicName: music?.name,
                    cleanup,
                };
            } catch (err) {
                await cleanup();
                throw err;
            }
        },
    });
}

function sanitizeStorageFilename(name: string): string {
    return name.replace(/[^\w.\-]+/g, "_").slice(-100) || "subway.mp4";
}

function buildFirebaseDownloadUrl(bucket: string, storagePath: string, token: string): string {
    return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(storagePath)}?alt=media&token=${token}`;
}

/**
 * Uploads a rendered video to Firebase Storage and returns a permanent token-based download URL.
 * Used as a fallback when a video still exceeds Discord's attachment upload limit.
 */
export async function uploadVideoFallback(videoPath: string, filename: string): Promise<string> {
    const safeName = sanitizeStorageFilename(filename);
    const storagePath = `subway/${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`;
    const bucket = firebaseAdmin.getBucket();
    const file = bucket.file(storagePath);
    const token = randomUUID();

    await bucket.upload(videoPath, {
        destination: storagePath,
        resumable: false,
        metadata: {
            contentType: "video/mp4",
            metadata: {
                firebaseStorageDownloadTokens: token,
            },
        },
    }).catch((e: any) => {
        throw new Error(
            "Firebase Storage upload failed (is Storage enabled and FIREBASE_STORAGE_BUCKET set?): " +
            (e?.message ?? e)
        );
    });

    return buildFirebaseDownloadUrl(file.bucket.name, storagePath, token);
}
