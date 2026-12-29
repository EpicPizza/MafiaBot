import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Asset, getAsset } from "../assets";
import { getGroup, getGroupAssets } from "../assetGroups";
import { firebaseAdmin } from "../firebase";
import { Instance } from "../instance";

const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"]);
const CACHE_DIR = path.join(os.tmpdir(), "mafiabot-subway-cache", "music");
const DEFAULT_ASSET_NAME = "subway-music";
const DISABLE_VALUES = new Set(["none", "off", "false", "mute", "no"]);

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/ogg": ".ogg",
    "audio/flac": ".flac",
    "audio/aac": ".aac",
    "audio/opus": ".opus",
    "audio/webm": ".opus",
};

/** Deduplicates concurrent downloads targeting the same cache path. */
const inFlightDownloads = new Map<string, Promise<string>>();

export interface ResolvedMusic {
    path: string;
    name: string;
}

export interface ResolveMusicOptions {
    instance?: Instance;
    requestedName?: string;
}

export function isMusicDisabled(requestedName?: string): boolean {
    const trimmed = requestedName?.trim().toLowerCase();
    return Boolean(trimmed && DISABLE_VALUES.has(trimmed));
}

function getLocalMusicDir(): string {
    const envDir = process.env.SUBWAY_MUSIC_DIR?.trim();
    return envDir ? path.resolve(envDir) : path.resolve(process.cwd(), "assets", "subway", "music");
}

function getExplicitMusicPath(): string | undefined {
    const envPath = process.env.SUBWAY_MUSIC_PATH?.trim();
    return envPath ? path.resolve(envPath) : undefined;
}

function isSupportedAudioPath(filePath: string): boolean {
    return AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isAudioAsset(asset: Asset | undefined): asset is Asset {
    if (asset == undefined) return false;
    const type = asset.contentType.toLowerCase();
    if (type.startsWith("audio/")) return true;
    return isSupportedAudioPath(asset.filename) && (type === "video/mp4" || type === "application/octet-stream");
}

function trackStem(filePath: string): string {
    return path.basename(filePath, path.extname(filePath));
}

function matchesRequestedFile(filePath: string, requestedLower: string): boolean {
    const filename = path.basename(filePath).toLowerCase();
    const stem = trackStem(filePath).toLowerCase();
    return stem === requestedLower || filename === requestedLower;
}

function pickRandom<T>(items: T[]): T {
    return items[Math.floor(Math.random() * items.length)];
}

async function isExistingFile(filePath: string): Promise<boolean> {
    try {
        const stat = await fs.stat(filePath);
        return stat.isFile();
    } catch {
        return false;
    }
}

async function listLocalDirectoryTracks(dirPath: string): Promise<ResolvedMusic[]> {
    let entries;
    try {
        entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
        return [];
    }

    const tracks: ResolvedMusic[] = [];

    for (const entry of entries) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const fullPath = path.join(dirPath, entry.name);
        if (!isSupportedAudioPath(fullPath)) continue;

        if (entry.isSymbolicLink() && !(await isExistingFile(fullPath))) continue;

        tracks.push({ path: fullPath, name: trackStem(fullPath) });
    }

    tracks.sort((a, b) => a.name.localeCompare(b.name));
    return tracks;
}

function resolveCacheExtension(asset: Asset): string {
    const ext = path.extname(asset.filename).toLowerCase();
    if (AUDIO_EXTENSIONS.has(ext)) return ext;

    const mime = asset.contentType.split(";")[0].trim().toLowerCase();
    return CONTENT_TYPE_EXTENSIONS[mime] ?? ".mp3";
}

function buildCachePath(asset: Asset): string {
    const key = createHash("sha256")
        .update(`${asset.path}:${asset.createdAt}:${asset.size}`)
        .digest("hex")
        .slice(0, 24);
    const ext = resolveCacheExtension(asset);
    return path.join(CACHE_DIR, `${key}${ext}`);
}

async function downloadAssetToCache(asset: Asset): Promise<string> {
    const cachePath = buildCachePath(asset);

    try {
        const stat = await fs.stat(cachePath);
        if (stat.isFile() && stat.size > 0) return cachePath;
    } catch {
        // Cache miss; proceed to download.
    }

    const existing = inFlightDownloads.get(cachePath);
    if (existing) return await existing;

    const downloadPromise = (async () => {
        await fs.mkdir(CACHE_DIR, { recursive: true });

        const partPath = `${cachePath}.${randomUUID()}.part`;
        try {
            let downloaded = false;

            if (asset.path) {
                try {
                    await firebaseAdmin.getBucket().file(asset.path).download({ destination: partPath });
                    downloaded = true;
                } catch (bucketErr) {
                    if (!asset.url) throw bucketErr;
                }
            }

            if (!downloaded) {
                const response = await fetch(asset.url);
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status} downloading music asset "${asset.name}".`);
                }
                const data = Buffer.from(await response.arrayBuffer());
                if (data.length === 0) {
                    throw new Error(`Downloaded music asset "${asset.name}" is empty.`);
                }
                await fs.writeFile(partPath, data);
            }

            const stat = await fs.stat(partPath);
            if (stat.size === 0) {
                throw new Error(`Downloaded music asset "${asset.name}" is empty.`);
            }

            await fs.rename(partPath, cachePath);
            return cachePath;
        } catch (err) {
            await fs.rm(partPath, { force: true }).catch(() => {});
            throw err;
        }
    })();

    inFlightDownloads.set(cachePath, downloadPromise);
    try {
        return await downloadPromise;
    } finally {
        inFlightDownloads.delete(cachePath);
    }
}

async function getGroupAudioAssets(instance: Instance, groupName: string): Promise<Asset[]> {
    try {
        const group = await getGroup(instance, groupName);
        if (!group) return [];
        const assets = await getGroupAssets(instance, group, true);
        return assets.filter(asset => isAudioAsset(asset));
    } catch {
        return [];
    }
}

async function getNamedAudioAsset(instance: Instance, name: string): Promise<Asset | undefined> {
    try {
        const asset = await getAsset(instance, name);
        return isAudioAsset(asset) ? asset : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Resolves an optional background music track in priority order:
 * 1. Explicit SUBWAY_MUSIC_PATH env var
 * 2. Local directory (SUBWAY_MUSIC_DIR or <cwd>/assets/subway/music)
 * 3. MafiaBot Firebase assets ('subway-music' group or matching/default 'subway-music' audio asset), cached locally
 *
 * Returns `undefined` when music is explicitly disabled (`none`/`off`) or when no music is
 * configured and no specific track was requested. Throws an actionable Error if a specific
 * track name was requested but not found.
 */
export async function resolveMusic(options: ResolveMusicOptions = {}): Promise<ResolvedMusic | undefined> {
    const requested = options.requestedName?.trim() || undefined;
    if (isMusicDisabled(requested)) return undefined;

    const requestedLower = requested?.toLowerCase();

    // 1. Explicit SUBWAY_MUSIC_PATH env var
    const explicitPath = getExplicitMusicPath();
    if (explicitPath && (await isExistingFile(explicitPath))) {
        if (!requestedLower || matchesRequestedFile(explicitPath, requestedLower)) {
            return { path: explicitPath, name: trackStem(explicitPath) };
        }
    }

    // 2. Local directory (SUBWAY_MUSIC_DIR or assets/subway/music)
    const localDir = getLocalMusicDir();
    const localTracks = await listLocalDirectoryTracks(localDir);

    if (localTracks.length > 0) {
        if (requestedLower) {
            const match = localTracks.find(track => matchesRequestedFile(track.path, requestedLower));
            if (match) return match;
        } else {
            return pickRandom(localTracks);
        }
    }

    // 3. MafiaBot's Firebase asset system
    if (options.instance) {
        let selectedAsset: Asset | undefined;

        if (requested && requestedLower) {
            const groupTracks = await getGroupAudioAssets(options.instance, DEFAULT_ASSET_NAME);
            selectedAsset = groupTracks.find(asset => asset.name.toLowerCase() === requestedLower);

            if (!selectedAsset) {
                selectedAsset = await getNamedAudioAsset(options.instance, requested);
            }

            if (!selectedAsset) {
                const requestedGroupTracks = await getGroupAudioAssets(options.instance, requested);
                if (requestedGroupTracks.length > 0) {
                    selectedAsset = pickRandom(requestedGroupTracks);
                }
            }
        } else {
            const groupTracks = await getGroupAudioAssets(options.instance, DEFAULT_ASSET_NAME);
            if (groupTracks.length > 0) {
                selectedAsset = pickRandom(groupTracks);
            } else {
                selectedAsset = await getNamedAudioAsset(options.instance, DEFAULT_ASSET_NAME);
            }
        }

        if (selectedAsset) {
            const cachedPath = await downloadAssetToCache(selectedAsset);
            return { path: cachedPath, name: selectedAsset.name };
        }
    }

    if (requested) {
        const available = await listMusicNames(options.instance);
        if (available.length > 0) {
            throw new Error(`Music track "${requested}" not found. Available tracks: ${available.join(", ")} (or use "none" to disable music).`);
        }
        throw new Error(
            `Music track "${requested}" not found. ` +
            `Drop an .mp3/.wav/.m4a/.ogg file into ${localDir}, ` +
            `set SUBWAY_MUSIC_PATH (or SUBWAY_MUSIC_DIR), ` +
            `or upload an audio asset named "${DEFAULT_ASSET_NAME}" (or in a "${DEFAULT_ASSET_NAME}" asset group) via ?asset add.`
        );
    }

    return undefined;
}

/**
 * Lists all available background music track names across SUBWAY_MUSIC_PATH,
 * the local music directory, and MafiaBot's Firebase 'subway-music' assets.
 */
export async function listMusicNames(instance?: Instance): Promise<string[]> {
    const seen = new Map<string, string>();
    const addName = (name: string) => {
        const key = name.toLowerCase();
        if (!seen.has(key)) seen.set(key, name);
    };

    const explicitPath = getExplicitMusicPath();
    if (explicitPath && (await isExistingFile(explicitPath))) {
        addName(trackStem(explicitPath));
    }

    const localTracks = await listLocalDirectoryTracks(getLocalMusicDir());
    for (const track of localTracks) {
        addName(track.name);
    }

    if (instance) {
        const groupTracks = await getGroupAudioAssets(instance, DEFAULT_ASSET_NAME);
        for (const asset of groupTracks) {
            addName(asset.name);
        }

        const singleAsset = await getNamedAudioAsset(instance, DEFAULT_ASSET_NAME);
        if (singleAsset) {
            addName(singleAsset.name);
        }
    }

    return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
