import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { promisify } from "node:util";
import { RenderOptions, RenderResult } from "./types";

const execFileAsync = promisify(execFile);

const DEFAULT_WIDTH = 540;
const DEFAULT_HEIGHT = 960;
const DEFAULT_FPS = 30;

const MIN_VIDEO_BITRATE_KBPS = 250;
const MAX_VIDEO_BITRATE_KBPS = 1800;
const DEFAULT_AUDIO_BITRATE_KBPS = 96;
const LOW_AUDIO_BITRATE_KBPS = 64;
const DEFAULT_MUSIC_VOLUME = 0.15;

/** Reserve headroom for MP4 container muxing overhead and x264 rate-control variance. */
const CONTAINER_HEADROOM_FACTOR = 0.88;

const VERSION_CHECK_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 30_000;
const RENDER_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_EXEC_BUFFER = 4 * 1024 * 1024;

function getFfmpegBinary(): string {
    return process.env.FFMPEG_PATH?.trim() || "ffmpeg";
}

function getFfprobeBinary(): string {
    return process.env.FFPROBE_PATH?.trim() || "ffprobe";
}

const MAX_STDERR_CHARS = 1400;

function trimStderr(stderr: unknown): string {
    if (typeof stderr !== "string") return "";
    const trimmed = stderr.trim();
    if (trimmed.length <= MAX_STDERR_CHARS) return trimmed;
    return "...\n" + trimmed.slice(-(MAX_STDERR_CHARS - 4));
}

function formatExecError(tool: string, err: unknown, timeoutMs: number): Error {
    const e = err as { code?: string | number; killed?: boolean; signal?: string; stderr?: string; message?: string };
    if (e?.code === "ENOENT") {
        return new Error(`${tool} is not installed or not on PATH. Install ffmpeg on the host VM (e.g. sudo apt-get install -y ffmpeg).`);
    }
    if (e?.killed) {
        return new Error(`${tool} timed out after ${Math.round(timeoutMs / 1000)}s.${trimStderr(e.stderr) ? "\n" + trimStderr(e.stderr) : ""}`);
    }
    const stderr = trimStderr(e?.stderr);
    const detail = stderr || e?.message || String(err);
    return new Error(`${tool} failed: ${detail}`);
}

/**
 * Escapes a filesystem path for FFmpeg's `ass=filename=...` video filter.
 * Applies FFmpeg's two-level filtergraph escaping (option-value level, then filter-description level)
 * without ever touching a shell.
 */
export function escapeAssFilterPath(filePath: string): string {
    // Level 1: escape option value characters (\, :, ')
    const level1 = filePath
        .replace(/\\/g, "\\\\")
        .replace(/:/g, "\\:")
        .replace(/'/g, "\\'");

    // Level 2: escape filtergraph description characters (\, ', [, ], ,, ;)
    return level1
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "\\'")
        .replace(/\[/g, "\\[")
        .replace(/\]/g, "\\]")
        .replace(/,/g, "\\,")
        .replace(/;/g, "\\;");
}

/**
 * Verifies that both `ffmpeg` and `ffprobe` are installed and executable.
 * Throws a clear, actionable Error if either binary is missing.
 */
export async function checkFfmpegAvailable(): Promise<void> {
    const ffmpeg = getFfmpegBinary();
    const ffprobe = getFfprobeBinary();

    try {
        await execFileAsync(ffmpeg, ["-version"], {
            timeout: VERSION_CHECK_TIMEOUT_MS,
            maxBuffer: MAX_EXEC_BUFFER,
        });
    } catch (err) {
        throw formatExecError("ffmpeg", err, VERSION_CHECK_TIMEOUT_MS);
    }

    try {
        await execFileAsync(ffprobe, ["-version"], {
            timeout: VERSION_CHECK_TIMEOUT_MS,
            maxBuffer: MAX_EXEC_BUFFER,
        });
    } catch (err) {
        throw formatExecError("ffprobe", err, VERSION_CHECK_TIMEOUT_MS);
    }
}

function parsePositiveDurationSec(raw: string): number | undefined {
    const values = raw
        .split(/\r?\n/)
        .map(line => Number.parseFloat(line.trim()))
        .filter(n => Number.isFinite(n) && n > 0);

    if (values.length === 0) return undefined;
    return Math.max(...values);
}

/**
 * Probes the duration of a media file in milliseconds using `ffprobe`.
 */
export async function probeDurationMs(filePath: string): Promise<number> {
    const ffprobe = getFfprobeBinary();

    const runProbe = async (entries: string) => {
        try {
            const { stdout } = await execFileAsync(
                ffprobe,
                [
                    "-v", "error",
                    "-show_entries", entries,
                    "-of", "default=noprint_wrappers=1:nokey=1",
                    filePath,
                ],
                {
                    timeout: PROBE_TIMEOUT_MS,
                    maxBuffer: MAX_EXEC_BUFFER,
                }
            );
            return parsePositiveDurationSec(stdout);
        } catch (err) {
            throw formatExecError("ffprobe", err, PROBE_TIMEOUT_MS);
        }
    };

    const formatSec = await runProbe("format=duration");
    if (formatSec !== undefined) return Math.round(formatSec * 1000);

    const streamSec = await runProbe("stream=duration");
    if (streamSec !== undefined) return Math.round(streamSec * 1000);

    throw new Error(`Could not determine media duration for "${filePath}".`);
}

function computeBitrates(maxBytes: number, durationMs: number): {
    videoBitrateKbps: number;
    maxrateKbps: number;
    bufsizeKbps: number;
    audioBitrateKbps: number;
} {
    const durationSec = Math.max(durationMs / 1000, 0.5);
    const targetBytes = Math.max(maxBytes * CONTAINER_HEADROOM_FACTOR, 128 * 1024);
    const totalKbps = (targetBytes * 8) / (durationSec * 1000);

    const audioBitrateKbps = totalKbps < 380 ? LOW_AUDIO_BITRATE_KBPS : DEFAULT_AUDIO_BITRATE_KBPS;
    const rawVideoKbps = Math.floor(totalKbps - audioBitrateKbps);
    const videoBitrateKbps = Math.max(MIN_VIDEO_BITRATE_KBPS, Math.min(MAX_VIDEO_BITRATE_KBPS, rawVideoKbps));
    const maxrateKbps = Math.round(videoBitrateKbps * 1.15);
    const bufsizeKbps = Math.round(videoBitrateKbps * 2);

    return { videoBitrateKbps, maxrateKbps, bufsizeKbps, audioBitrateKbps };
}

function chooseStartOffsetSec(bgDurationMs: number, narrationDurationMs: number, requestedOffsetSec?: number): number {
    const bgDurationSec = bgDurationMs / 1000;
    if (!Number.isFinite(bgDurationSec) || bgDurationSec <= 0.5) return 0;

    if (requestedOffsetSec !== undefined && Number.isFinite(requestedOffsetSec)) {
        const clamped = Math.max(0, requestedOffsetSec);
        if (clamped >= bgDurationSec) return Number((clamped % bgDurationSec).toFixed(2));
        return Number(clamped.toFixed(2));
    }

    const narrationSec = narrationDurationMs / 1000;
    // Prefer a contiguous window without a loop seam if the clip is longer than the narration.
    const maxOffset = bgDurationSec > narrationSec + 2
        ? bgDurationSec - narrationSec - 1
        : Math.max(0, bgDurationSec - 1);

    if (maxOffset <= 0) return 0;
    return Math.floor(Math.random() * maxOffset * 100) / 100;
}

function resolveMusicVolume(requested?: number): number {
    let raw = requested;
    if (raw === undefined) {
        const envRaw = process.env.SUBWAY_MUSIC_VOLUME?.trim();
        if (envRaw) {
            const parsed = Number.parseFloat(envRaw);
            if (Number.isFinite(parsed)) raw = parsed;
        }
    }
    if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_MUSIC_VOLUME;
    return Number(Math.max(0.01, Math.min(1, raw)).toFixed(3));
}

/**
 * Renders a vertical 9:16 H.264/AAC MP4 combining a looped gameplay background,
 * narration audio, optional looped background music, and burned-in ASS subtitles
 * sized to fit within `options.maxBytes`.
 */
export async function renderSubwayVideo(options: RenderOptions): Promise<RenderResult> {
    if (!Number.isFinite(options.durationMs) || options.durationMs <= 0) {
        throw new Error("Render durationMs must be a positive number.");
    }
    if (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0) {
        throw new Error("Render maxBytes must be a positive number.");
    }

    // yuv420p requires even width and height.
    const width = Math.max(2, Math.floor((options.width ?? DEFAULT_WIDTH) / 2) * 2);
    const height = Math.max(2, Math.floor((options.height ?? DEFAULT_HEIGHT) / 2) * 2);
    const fps = Math.max(1, Math.round(options.fps ?? DEFAULT_FPS));

    const bgDurationMs = await probeDurationMs(options.backgroundPath);
    const startOffsetSec = chooseStartOffsetSec(bgDurationMs, options.durationMs, options.startOffsetSec);
    const { videoBitrateKbps, maxrateKbps, bufsizeKbps, audioBitrateKbps } = computeBitrates(
        options.maxBytes,
        options.durationMs
    );

    const escapedSubtitlePath = escapeAssFilterPath(options.subtitlePath);
    const videoFilter = [
        `scale=${width}:${height}:force_original_aspect_ratio=increase`,
        `crop=${width}:${height}`,
        "setsar=1",
        `ass=filename=${escapedSubtitlePath}`,
    ].join(",");

    const args: string[] = [
        "-y",
        "-hide_banner",
        "-loglevel", "error",
        "-stream_loop", "-1",
    ];

    if (startOffsetSec > 0) {
        args.push("-ss", String(startOffsetSec));
    }

    args.push(
        "-i", options.backgroundPath,
        "-i", options.audioPath,
    );

    const durationSec = Math.max(options.durationMs / 1000, 0.5);

    if (options.musicPath) {
        let musicOffsetSec = 0;
        if (options.musicStartOffsetSec !== undefined && Number.isFinite(options.musicStartOffsetSec) && options.musicStartOffsetSec > 0) {
            const musicDurationMs = await probeDurationMs(options.musicPath).catch(() => 0);
            musicOffsetSec = musicDurationMs > 500
                ? chooseStartOffsetSec(musicDurationMs, options.durationMs, options.musicStartOffsetSec)
                : Number(options.musicStartOffsetSec.toFixed(2));
        }

        const musicInputDurationSec = (durationSec + 0.5).toFixed(3);

        args.push("-stream_loop", "-1");
        if (musicOffsetSec > 0) {
            args.push("-ss", String(musicOffsetSec));
        }
        // Cap demuxing on the looped music input so ffmpeg never spins infinitely behind atrim/amix.
        args.push("-t", musicInputDurationSec, "-i", options.musicPath);

        const musicVolume = resolveMusicVolume(options.musicVolume);
        const fadeDur = Number(Math.min(1.5, durationSec * 0.25).toFixed(2));
        const fadeStart = Number(Math.max(0, durationSec - fadeDur).toFixed(2));
        const fadeFilter = fadeDur >= 0.15 ? `,afade=t=out:st=${fadeStart}:d=${fadeDur}` : "";

        const filterComplex = [
            `[0:v:0]${videoFilter}[vout]`,
            "[1:a:0]aformat=sample_rates=48000:channel_layouts=stereo[voice]",
            `[2:a:0]aformat=sample_rates=48000:channel_layouts=stereo,volume=${musicVolume},atrim=0:${durationSec.toFixed(3)},asetpts=PTS-STARTPTS${fadeFilter}[bgm]`,
            "[voice][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95:attack=5:release=50[aout]",
        ].join(";");

        args.push(
            "-filter_complex", filterComplex,
            "-map", "[vout]",
            "-map", "[aout]",
        );
    } else {
        args.push(
            "-map", "0:v:0",
            "-map", "1:a:0",
            "-vf", videoFilter,
        );
    }

    args.push(
        "-r", String(fps),
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-pix_fmt", "yuv420p",
        "-b:v", `${videoBitrateKbps}k`,
        "-maxrate", `${maxrateKbps}k`,
        "-bufsize", `${bufsizeKbps}k`,
        "-c:a", "aac",
        "-b:a", `${audioBitrateKbps}k`,
        "-ac", "2",
        "-movflags", "+faststart",
        "-t", durationSec.toFixed(3),
        "-shortest",
        options.outputPath,
    );

    const ffmpeg = getFfmpegBinary();
    try {
        await execFileAsync(ffmpeg, args, {
            timeout: RENDER_TIMEOUT_MS,
            maxBuffer: MAX_EXEC_BUFFER,
        });
    } catch (err) {
        await fs.rm(options.outputPath, { force: true }).catch(() => {});
        throw formatExecError("ffmpeg", err, RENDER_TIMEOUT_MS);
    }

    const stat = await fs.stat(options.outputPath);
    if (!stat.isFile() || stat.size === 0) {
        throw new Error("ffmpeg completed but produced an empty output video.");
    }

    const renderedDurationMs = await probeDurationMs(options.outputPath).catch(() => Math.round(options.durationMs));

    return {
        outputPath: options.outputPath,
        sizeBytes: stat.size,
        durationMs: renderedDurationMs,
        width,
        height,
    };
}
