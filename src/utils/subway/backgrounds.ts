import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Asset, getAsset } from "../assets";
import { getGroup, getGroupAssets } from "../assetGroups";
import { firebaseAdmin } from "../firebase";
import { Instance } from "../instance";

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm"]);
const CACHE_DIR = path.join(os.tmpdir(), "mafiabot-subway-cache");
const DEFAULT_ASSET_NAME = "subway";

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/x-matroska": ".mkv",
    "video/webm": ".webm",
};

/** Deduplicates concurrent downloads targeting the same cache path. */
const inFlightDownloads = new Map<string, Promise<string>>();

export interface ResolvedBackground {
    path: string;
    name: string;
}

export interface ResolveBackgroundOptions {
    instance?: Instance;
    requestedName?: string;
}

function getLocalBackgroundsDir(): string {
    const envDir = process.env.SUBWAY_BACKGROUNDS_DIR?.trim();
    return envDir ? path.resolve(envDir) : path.resolve(process.cwd(), "assets", "subway");
}

function getExplicitBackgroundPath(): string | undefined {
    const envPath = process.env.SUBWAY_BACKGROUND_PATH?.trim();
    return envPath ? path.resolve(envPath) : undefined;
}

function isSupportedVideoPath(filePath: string): boolean {
    return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isVideoAsset(asset: Asset | undefined, requirePublic: boolean): asset is Asset {
    if (asset == undefined) return false;
    if (requirePublic && asset.visibility !== "public") return false;
    return asset.contentType.toLowerCase().startsWith("video/");
}

function backgroundStem(filePath: string): string {
    return path.basename(filePath, path.extname(filePath));
}

function matchesRequestedFile(filePath: string, requestedLower: string): boolean {
    const filename = path.basename(filePath).toLowerCase();
    const stem = backgroundStem(filePath).toLowerCase();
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

async function listLocalDirectoryClips(dirPath: string): Promise<ResolvedBackground[]> {
    let entries;
    try {
        entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
        return [];
    }

    const clips: ResolvedBackground[] = [];

    for (const entry of entries) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const fullPath = path.join(dirPath, entry.name);
        if (!isSupportedVideoPath(fullPath)) continue;

        // Verify symlinks actually resolve to a readable regular file.
        if (entry.isSymbolicLink() && !(await isExistingFile(fullPath))) continue;

        clips.push({ path: fullPath, name: backgroundStem(fullPath) });
    }

    clips.sort((a, b) => a.name.localeCompare(b.name));
    return clips;
}

function resolveCacheExtension(asset: Asset): string {
    const ext = path.extname(asset.filename).toLowerCase();
    if (VIDEO_EXTENSIONS.has(ext)) return ext;

    const mime = asset.contentType.split(";")[0].trim().toLowerCase();
    return CONTENT_TYPE_EXTENSIONS[mime] ?? ".mp4";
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
                    throw new Error(`HTTP ${response.status} downloading background asset "${asset.name}".`);
                }
                const data = Buffer.from(await response.arrayBuffer());
                if (data.length === 0) {
                    throw new Error(`Downloaded background asset "${asset.name}" is empty.`);
                }
                await fs.writeFile(partPath, data);
            }

            const stat = await fs.stat(partPath);
            if (stat.size === 0) {
                throw new Error(`Downloaded background asset "${asset.name}" is empty.`);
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

async function getGroupVideoAssets(instance: Instance, groupName: string, requirePublic: boolean): Promise<Asset[]> {
    try {
        const group = await getGroup(instance, groupName);
        if (!group) return [];
        if (requirePublic && group.visibility !== "public") return [];
        const assets = await getGroupAssets(instance, group, !requirePublic);
        return assets.filter(asset => isVideoAsset(asset, requirePublic));
    } catch {
        return [];
    }
}

async function getNamedVideoAsset(instance: Instance, name: string, requirePublic: boolean): Promise<Asset | undefined> {
    try {
        const asset = await getAsset(instance, name);
        return isVideoAsset(asset, requirePublic) ? asset : undefined;
    } catch {
        // Invalid assetKey characters or unavailable Firestore: treat as not found.
        return undefined;
    }
}

function buildMissingBackgroundError(): Error {
    const localDir = getLocalBackgroundsDir();
    return new Error(
        `No Subway Surfers background clip found. ` +
        `Drop an .mp4/.mov/.mkv/.webm file into ${localDir}, ` +
        `set SUBWAY_BACKGROUND_PATH (or SUBWAY_BACKGROUNDS_DIR), ` +
        `or upload a video asset named "${DEFAULT_ASSET_NAME}" (or in a "${DEFAULT_ASSET_NAME}" asset group) via ?asset add.`
    );
}

/**
 * Resolves a Subway Surfers (or other gameplay) background video clip in priority order:
 * 1. Explicit SUBWAY_BACKGROUND_PATH env var
 * 2. Local directory (SUBWAY_BACKGROUNDS_DIR or <cwd>/assets/subway)
 * 3. MafiaBot Firebase assets ('subway' group or matching/default 'subway' video asset), cached locally
 */
export async function resolveBackground(options: ResolveBackgroundOptions = {}): Promise<ResolvedBackground> {
    const requested = options.requestedName?.trim() || undefined;
    const requestedLower = requested?.toLowerCase();

    // 1. Explicit SUBWAY_BACKGROUND_PATH env var
    const explicitPath = getExplicitBackgroundPath();
    if (explicitPath && (await isExistingFile(explicitPath))) {
        if (!requestedLower || matchesRequestedFile(explicitPath, requestedLower)) {
            return { path: explicitPath, name: backgroundStem(explicitPath) };
        }
    }

    // 2. Local directory (SUBWAY_BACKGROUNDS_DIR or assets/subway)
    const localDir = getLocalBackgroundsDir();
    const localClips = await listLocalDirectoryClips(localDir);

    if (localClips.length > 0) {
        if (requestedLower) {
            const match = localClips.find(clip => matchesRequestedFile(clip.path, requestedLower));
            if (match) return match;
        } else {
            return pickRandom(localClips);
        }
    }

    // 3. MafiaBot's Firebase asset system
    if (options.instance) {
        let selectedAsset: Asset | undefined;

        if (requested && requestedLower) {
            // The designated 'subway' group/asset may be private (?asset add defaults to private);
            // arbitrary requested asset or group names must be public so private mod assets aren't exposed.
            const subwayGroupVideos = await getGroupVideoAssets(options.instance, DEFAULT_ASSET_NAME, false);
            selectedAsset = subwayGroupVideos.find(asset => asset.name.toLowerCase() === requestedLower);

            if (!selectedAsset) {
                const isDefaultName = requestedLower === DEFAULT_ASSET_NAME;
                selectedAsset = await getNamedVideoAsset(options.instance, requested, !isDefaultName);
            }

            if (!selectedAsset) {
                const isDefaultName = requestedLower === DEFAULT_ASSET_NAME;
                const requestedGroupVideos = await getGroupVideoAssets(options.instance, requested, !isDefaultName);
                if (requestedGroupVideos.length > 0) {
                    selectedAsset = pickRandom(requestedGroupVideos);
                }
            }
        } else {
            const subwayGroupVideos = await getGroupVideoAssets(options.instance, DEFAULT_ASSET_NAME, false);
            if (subwayGroupVideos.length > 0) {
                selectedAsset = pickRandom(subwayGroupVideos);
            } else {
                selectedAsset = await getNamedVideoAsset(options.instance, DEFAULT_ASSET_NAME, false);
            }
        }

        if (selectedAsset) {
            const cachedPath = await downloadAssetToCache(selectedAsset);
            return { path: cachedPath, name: selectedAsset.name };
        }
    }

    if (requested) {
        const available = await listBackgroundNames(options.instance);
        if (available.length > 0) {
            throw new Error(`Background clip "${requested}" not found. Available backgrounds: ${available.join(", ")}.`);
        }
    }

    throw buildMissingBackgroundError();
}

/**
 * Lists all available background clip names across SUBWAY_BACKGROUND_PATH,
 * the local backgrounds directory, and MafiaBot's Firebase 'subway' assets.
 */
export async function listBackgroundNames(instance?: Instance): Promise<string[]> {
    const seen = new Map<string, string>();
    const addName = (name: string) => {
        const key = name.toLowerCase();
        if (!seen.has(key)) seen.set(key, name);
    };

    const explicitPath = getExplicitBackgroundPath();
    if (explicitPath && (await isExistingFile(explicitPath))) {
        addName(backgroundStem(explicitPath));
    }

    const localClips = await listLocalDirectoryClips(getLocalBackgroundsDir());
    for (const clip of localClips) {
        addName(clip.name);
    }

    if (instance) {
        const groupVideos = await getGroupVideoAssets(instance, DEFAULT_ASSET_NAME, false);
        for (const asset of groupVideos) {
            addName(asset.name);
        }

        const singleAsset = await getNamedVideoAsset(instance, DEFAULT_ASSET_NAME, false);
        if (singleAsset) {
            addName(singleAsset.name);
        }
    }

    return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
