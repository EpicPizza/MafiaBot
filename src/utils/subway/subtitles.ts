import fs from 'node:fs/promises';
import path from 'node:path';
import type { SubtitleOptions, WordTiming } from './types';

const DEFAULT_WIDTH = 540;
const DEFAULT_HEIGHT = 960;
const DEFAULT_WORDS_PER_GROUP = 3;
const DEFAULT_FONT_NAME = 'DejaVu Sans';

const MAX_GROUP_CHARS = 18;
const NATURAL_PAUSE_GAP_MS = 220;
const GROUP_TAIL_HOLD_MS = 120;

// ASS colors use &HAABBGGRR (style) and &HBBGGRR& (inline override tags)
const COLOR_WHITE_STYLE = '&H00FFFFFF';
const COLOR_YELLOW_STYLE = '&H0000E6FF'; // #FFE600 (bright TikTok yellow)
const COLOR_OUTLINE_STYLE = '&H00000000'; // solid black
const COLOR_SHADOW_STYLE = '&H80000000'; // subtle 50% black drop shadow

const COLOR_WHITE_TAG = '&HFFFFFF&';
const COLOR_YELLOW_TAG = '&H00E6FF&';

/**
 * Escapes user-provided text for safe inclusion inside an ASS Dialogue line.
 * - Replaces newlines with spaces so Dialogue line structure cannot break.
 * - Inserts a word joiner (U+2060) after backslashes so \n, \N, \h are never
 *   interpreted as ASS control escapes while preserving visible backslashes.
 * - Replaces curly braces with parentheses because libass parses ASCII `{` as
 *   an override tag opener even when preceded by a backslash, and parentheses
 *   render cleanly in minimal Linux fonts like DejaVu Sans without tofu glyphs.
 */
export function escapeAssText(raw: string): string {
    return raw
        .replace(/\r\n?|\n/g, ' ')
        .replace(/\\/g, '\\\u2060')
        .replace(/\{/g, '(')
        .replace(/\}/g, ')')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Formats milliseconds into ASS timestamp format: `H:MM:SS.cc` (centiseconds).
 */
export function formatAssTimestamp(ms: number): string {
    const totalCs = Math.max(0, Math.round(ms / 10));
    const cs = totalCs % 100;
    const totalSec = Math.floor(totalCs / 100);
    const sec = totalSec % 60;
    const totalMin = Math.floor(totalSec / 60);
    const min = totalMin % 60;
    const hours = Math.floor(totalMin / 60);

    return `${hours}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function sanitizeFontName(fontName: string): string {
    const cleaned = fontName.replace(/[,\r\n]/g, '').trim();
    return cleaned || DEFAULT_FONT_NAME;
}

function normalizeWords(words: WordTiming[]): WordTiming[] {
    const normalized: WordTiming[] = [];
    for (const entry of words) {
        const cleanedWord = entry.word?.replace(/\r\n?|\n/g, ' ').trim();
        if (!cleanedWord) continue;

        const startMs = Number.isFinite(entry.startMs) ? Math.max(0, Math.round(entry.startMs)) : 0;
        const rawEndMs = Number.isFinite(entry.endMs) ? Math.round(entry.endMs) : startMs + 100;
        const endMs = Math.max(startMs + 20, rawEndMs);

        normalized.push({ word: cleanedWord, startMs, endMs });
    }

    normalized.sort((a, b) => a.startMs - b.startMs);
    return normalized;
}

function endsWithPausePunctuation(word: string): boolean {
    return /[.!?,;:—–…]["')\]”’]*$/.test(word);
}

function groupWords(words: WordTiming[], wordsPerGroup: number): WordTiming[][] {
    const groups: WordTiming[][] = [];
    let current: WordTiming[] = [];
    let currentCharCount = 0;

    for (const word of words) {
        if (current.length === 0) {
            current.push(word);
            currentCharCount = word.word.length;
            continue;
        }

        const prev = current[current.length - 1];
        const gapMs = word.startMs - prev.endMs;
        const projectedChars = currentCharCount + 1 + word.word.length;

        const shouldBreak =
            current.length >= wordsPerGroup ||
            projectedChars > MAX_GROUP_CHARS ||
            gapMs >= NATURAL_PAUSE_GAP_MS ||
            endsWithPausePunctuation(prev.word);

        if (shouldBreak) {
            groups.push(current);
            current = [word];
            currentCharCount = word.word.length;
        } else {
            current.push(word);
            currentCharCount = projectedChars;
        }
    }

    if (current.length > 0) {
        groups.push(current);
    }

    return groups;
}

function buildHighlightedLine(
    escapedWords: string[],
    activeIndex: number,
    isFirstInGroup: boolean,
    targetScale: number,
): string {
    let prefix = '';
    if (isFirstInGroup) {
        const startScale = Math.max(40, Math.round(targetScale * 0.88));
        const peakScale = Math.round(targetScale * 1.05);
        prefix = `{\\fscx${startScale}\\fscy${startScale}\\t(0,75,\\fscx${peakScale}\\fscy${peakScale})\\t(75,140,\\fscx${targetScale}\\fscy${targetScale})}`;
    } else if (targetScale !== 100) {
        prefix = `{\\fscx${targetScale}\\fscy${targetScale}}`;
    }

    const parts: string[] = [];
    let currentColor: 'white' | 'yellow' | null = null;

    for (let i = 0; i < escapedWords.length; i++) {
        const desiredColor = i === activeIndex ? 'yellow' : 'white';
        const wordText = escapedWords[i];
        const spacer = i > 0 ? ' ' : '';

        if (desiredColor !== currentColor) {
            const tag = desiredColor === 'yellow' ? COLOR_YELLOW_TAG : COLOR_WHITE_TAG;
            parts.push(`${spacer}{\\c${tag}}${wordText}`);
            currentColor = desiredColor;
        } else {
            parts.push(`${spacer}${wordText}`);
        }
    }

    return `${prefix}${parts.join('')}`;
}

/**
 * Generates an authentic vertical 9:16 TikTok/Reddit-style ASS subtitle file
 * with 1-3 word chunks, active-word bright yellow highlight, thick black
 * outline, drop shadow, and subtle pop-in animation.
 */
export async function generateAssSubtitles(
    words: WordTiming[],
    outputPath: string,
    options?: SubtitleOptions,
): Promise<string> {
    const width = Math.max(100, Math.round(options?.width ?? DEFAULT_WIDTH));
    const height = Math.max(100, Math.round(options?.height ?? DEFAULT_HEIGHT));
    const wordsPerGroup = Math.min(5, Math.max(1, Math.round(options?.wordsPerGroup ?? DEFAULT_WORDS_PER_GROUP)));
    const fontName = sanitizeFontName(options?.fontName ?? DEFAULT_FONT_NAME);

    const scale = width / DEFAULT_WIDTH;
    const fontSize = Math.max(18, Math.round(44 * scale));
    const outline = Math.max(2, Math.round(5 * scale));
    const shadow = Math.max(1, Math.round(3 * scale));
    const marginH = Math.max(16, Math.round(36 * scale));
    const marginV = Math.max(20, Math.round(40 * scale));

    const headerLines = [
        '[Script Info]',
        'Title: Subway Surfers Narration Captions',
        'ScriptType: v4.00+',
        `PlayResX: ${width}`,
        `PlayResY: ${height}`,
        'WrapStyle: 2',
        'ScaledBorderAndShadow: yes',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        `Style: Default,${fontName},${fontSize},${COLOR_WHITE_STYLE},${COLOR_YELLOW_STYLE},${COLOR_OUTLINE_STYLE},${COLOR_SHADOW_STYLE},-1,0,0,0,100,100,0,0,1,${outline},${shadow},5,${marginH},${marginH},${marginV},1`,
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ];

    const normalized = normalizeWords(words);
    const groups = groupWords(normalized, wordsPerGroup);
    const dialogueLines: string[] = [];

    let previousEndMs = 0;

    for (let g = 0; g < groups.length; g++) {
        const items = groups[g]
            .map((w) => ({ ...w, escaped: escapeAssText(w.word) }))
            .filter((w) => w.escaped.length > 0);
        if (items.length === 0) continue;

        const nextGroupStartMs = g + 1 < groups.length ? groups[g + 1][0].startMs : Number.POSITIVE_INFINITY;
        const escapedWords = items.map((w) => w.escaped);

        const totalChars = escapedWords.join(' ').length;
        const targetScale =
            totalChars > MAX_GROUP_CHARS
                ? Math.max(55, Math.round((MAX_GROUP_CHARS / totalChars) * 100))
                : 100;

        for (let i = 0; i < items.length; i++) {
            const word = items[i];
            const isLastInGroup = i === items.length - 1;

            const startMs = Math.max(previousEndMs, word.startMs);
            let endMs: number;

            if (!isLastInGroup) {
                // Hold until next word starts so the group stays flicker-free on screen
                const nextWordStartMs = items[i + 1].startMs;
                endMs = nextWordStartMs > startMs ? nextWordStartMs : Math.max(startMs + 10, word.endMs);
            } else {
                const heldEnd = word.endMs + GROUP_TAIL_HOLD_MS;
                endMs = Math.min(heldEnd, nextGroupStartMs);
                if (endMs <= startMs) {
                    endMs = Math.max(word.endMs, startMs + 10);
                }
            }

            // Ensure at least 1 centisecond (10ms) duration after ASS rounding
            const startCs = Math.round(startMs / 10);
            const endCs = Math.max(startCs + 1, Math.round(endMs / 10));
            const finalStartMs = startCs * 10;
            const finalEndMs = endCs * 10;
            previousEndMs = finalEndMs;

            const textPayload = buildHighlightedLine(escapedWords, i, i === 0, targetScale);
            dialogueLines.push(
                `Dialogue: 0,${formatAssTimestamp(finalStartMs)},${formatAssTimestamp(finalEndMs)},Default,,0,0,0,,${textPayload}`,
            );
        }
    }

    const content = [...headerLines, ...dialogueLines, ''].join('\n');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, content, 'utf8');
    return outputPath;
}
