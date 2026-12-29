import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { EdgeTTS, EdgeTTSError, type SentenceBoundary, type WordBoundary } from '@andresaya/edge-tts';
import type { SubwayVoiceOption, TtsResult, WordTiming } from './types';

const execFileAsync = promisify(execFile);

const TICKS_PER_MS = 10_000;
const EDGE_OUTPUT_FORMAT = 'audio-24khz-96kbitrate-mono-mp3';
const TTS_TIMEOUT_MS = 30_000;
const FFPROBE_TIMEOUT_MS = 10_000;
const MAX_SYNTHESIS_ATTEMPTS = 2;

export const VOICES: SubwayVoiceOption[] = [
    { id: 'andrew', label: 'Andrew (US Male)', edgeVoice: 'en-US-AndrewNeural' },
    { id: 'guy', label: 'Guy (US Male)', edgeVoice: 'en-US-GuyNeural' },
    { id: 'brian', label: 'Brian (US Male)', edgeVoice: 'en-US-BrianNeural' },
    { id: 'aria', label: 'Aria (US Female)', edgeVoice: 'en-US-AriaNeural' },
    { id: 'jenny', label: 'Jenny (US Female)', edgeVoice: 'en-US-JennyNeural' },
    { id: 'ryan', label: 'Ryan (UK Male)', edgeVoice: 'en-GB-RyanNeural' },
];

export const DEFAULT_VOICE = 'andrew';

/**
 * Resolves a voice identifier (short id, display label, or Edge neural voice name)
 * to a configured SubwayVoiceOption. Defaults to `DEFAULT_VOICE` when omitted.
 */
export function resolveVoice(input?: string): SubwayVoiceOption {
    const defaultOption = VOICES.find((v) => v.id === DEFAULT_VOICE) ?? VOICES[0];
    if (!input || !input.trim()) {
        return defaultOption;
    }

    const needle = input.trim().toLowerCase();
    const match = VOICES.find(
        (v) =>
            v.id.toLowerCase() === needle ||
            v.edgeVoice.toLowerCase() === needle ||
            v.label.toLowerCase() === needle,
    );

    if (!match) {
        const available = VOICES.map((v) => v.id).join(', ');
        throw new Error(`Unknown voice "${input.trim()}". Available voices: ${available}.`);
    }

    return match;
}

/**
 * Fallback word-level timing estimator used when Edge TTS does not emit
 * WordBoundary metadata events. Weights each word by length and trailing
 * punctuation pause so captions stay naturally paced.
 */
export function estimateWordTimings(
    text: string,
    durationMs: number,
    startOffsetMs = 0,
): WordTiming[] {
    const tokens = text
        .trim()
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean);

    if (tokens.length === 0) {
        return [];
    }

    const safeDuration = Math.max(durationMs, tokens.length * 40);
    const weights = tokens.map((token) => {
        const coreLength = token.replace(/[^\p{L}\p{N}]/gu, '').length;
        const baseWeight = Math.max(2, coreLength);
        let pauseWeight = 0;
        if (/[.!?]["')\]”’]*$/.test(token)) {
            pauseWeight = 4;
        } else if (/[,;:—–]["')\]”’]*$/.test(token)) {
            pauseWeight = 2;
        }
        return { token, speakWeight: baseWeight, totalWeight: baseWeight + pauseWeight };
    });

    const totalWeight = weights.reduce((sum, item) => sum + item.totalWeight, 0);
    let cursor = startOffsetMs;
    const endLimit = startOffsetMs + safeDuration;

    return weights.map((item, idx) => {
        const slotMs = (item.totalWeight / totalWeight) * safeDuration;
        const speakRatio = item.speakWeight / item.totalWeight;
        const startMs = Math.max(startOffsetMs, Math.round(cursor));
        const rawEndMs =
            idx === weights.length - 1
                ? Math.round(endLimit)
                : Math.round(cursor + slotMs * speakRatio);
        const endMs = Math.max(startMs + 20, Math.min(Math.round(endLimit), rawEndMs));
        cursor += slotMs;

        return {
            word: item.token,
            startMs,
            endMs,
        };
    });
}

function boundariesToWordTimings(
    wordBoundaries: WordBoundary[],
    sentenceBoundaries: SentenceBoundary[],
    text: string,
    durationMs: number,
): WordTiming[] {
    const fromWords: WordTiming[] = [];
    for (const boundary of wordBoundaries) {
        const word = boundary.text?.trim();
        if (!word) continue;

        const startMs = Math.max(0, Math.round(boundary.offset / TICKS_PER_MS));
        const duration = Math.max(10, Math.round(boundary.duration / TICKS_PER_MS));
        fromWords.push({
            word,
            startMs,
            endMs: startMs + duration,
        });
    }

    if (fromWords.length > 0) {
        fromWords.sort((a, b) => a.startMs - b.startMs);
        // Ensure monotonic non-decreasing startMs and positive duration
        for (let i = 0; i < fromWords.length; i++) {
            if (i > 0 && fromWords[i].startMs < fromWords[i - 1].startMs) {
                fromWords[i].startMs = fromWords[i - 1].startMs;
            }
            if (fromWords[i].endMs <= fromWords[i].startMs) {
                fromWords[i].endMs = fromWords[i].startMs + 20;
            }
        }
        return fromWords;
    }

    // Fallback 1: distribute words inside each SentenceBoundary if present
    if (sentenceBoundaries.length > 0) {
        const fromSentences: WordTiming[] = [];
        for (const sentence of sentenceBoundaries) {
            const sentenceText = sentence.text?.trim();
            if (!sentenceText) continue;
            const startMs = Math.max(0, Math.round(sentence.offset / TICKS_PER_MS));
            const sentenceDurMs = Math.max(50, Math.round(sentence.duration / TICKS_PER_MS));
            fromSentences.push(...estimateWordTimings(sentenceText, sentenceDurMs, startMs));
        }
        if (fromSentences.length > 0) {
            return fromSentences;
        }
    }

    // Fallback 2: proportional estimation across the whole audio duration
    return estimateWordTimings(text, durationMs, 0);
}

async function probeAudioDurationMs(audioPath: string): Promise<number | null> {
    try {
        const { stdout } = await execFileAsync(
            'ffprobe',
            [
                '-v',
                'error',
                '-show_entries',
                'format=duration',
                '-of',
                'default=noprint_wrappers=1:nokey=1',
                audioPath,
            ],
            { timeout: FFPROBE_TIMEOUT_MS },
        );
        const seconds = Number.parseFloat(stdout.trim());
        if (Number.isFinite(seconds) && seconds > 0) {
            return Math.round(seconds * 1000);
        }
        return null;
    } catch {
        // ffprobe might not be installed in unit-test environments; fall back gracefully
        return null;
    }
}

function isRetryableTtsError(error: unknown): boolean {
    if (error instanceof EdgeTTSError) {
        return error.code !== 'INVALID_OPTION' && error.code !== 'REFUSED';
    }
    return true;
}

/**
 * Synthesizes speech using Microsoft Edge neural TTS into `outDir/narration.mp3`
 * and returns word-level boundary timestamps alongside audio duration.
 */
export async function synthesizeSpeech(
    text: string,
    outDir: string,
    voiceKey?: string,
): Promise<TtsResult> {
    const trimmed = text.trim();
    if (!trimmed) {
        throw new Error('Cannot synthesize empty text.');
    }

    const resolvedVoice = resolveVoice(voiceKey);
    await fs.mkdir(outDir, { recursive: true });

    let lastError: unknown;
    let synthesisResult: Awaited<ReturnType<EdgeTTS['generate']>> | undefined;

    for (let attempt = 1; attempt <= MAX_SYNTHESIS_ATTEMPTS; attempt++) {
        try {
            const tts = new EdgeTTS({ timeout: TTS_TIMEOUT_MS });
            synthesisResult = await tts.generate(trimmed, resolvedVoice.edgeVoice, {
                outputFormat: EDGE_OUTPUT_FORMAT,
                timeout: TTS_TIMEOUT_MS,
            });
            break;
        } catch (err) {
            lastError = err;
            if (attempt >= MAX_SYNTHESIS_ATTEMPTS || !isRetryableTtsError(err)) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
    }

    if (!synthesisResult) {
        const detail = lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(`TTS narration failed (${resolvedVoice.edgeVoice}): ${detail}`);
    }

    if (!synthesisResult.audio || synthesisResult.audio.length === 0) {
        throw new Error('TTS service returned empty audio.');
    }

    const audioPath = path.join(outDir, 'narration.mp3');
    await fs.writeFile(audioPath, synthesisResult.audio);

    const probedMs = await probeAudioDurationMs(audioPath);
    const estimatedMs =
        Number.isFinite(synthesisResult.duration) && synthesisResult.duration > 0
            ? Math.round(synthesisResult.duration * 1000)
            : 0;

    let durationMs = probedMs ?? estimatedMs;
    const words = boundariesToWordTimings(
        synthesisResult.wordBoundaries ?? [],
        synthesisResult.sentenceBoundaries ?? [],
        trimmed,
        durationMs > 0 ? durationMs : 1000,
    );

    const lastWordEndMs = words.length > 0 ? words[words.length - 1].endMs : 0;
    durationMs = Math.max(durationMs, lastWordEndMs, 100);

    return {
        audioPath,
        durationMs,
        words,
        voice: resolvedVoice.id,
    };
}
