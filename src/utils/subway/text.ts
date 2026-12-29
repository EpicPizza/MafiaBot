import type { SanitizeTextOptions, SanitizeTextResult } from './types';

export const DEFAULT_MAX_CHARS = 1800;

const EMPTY_TEXT_ERROR = 'Message has no speakable text to narrate.';

/**
 * Cleans Discord markdown, custom/Unicode emojis, URLs, mentions, and excessive
 * whitespace into clean narration text suitable for TTS synthesis, truncating
 * cleanly at sentence or word boundaries when exceeding `maxChars`.
 */
export function sanitizeMessageText(
    raw: string,
    options?: SanitizeTextOptions,
): SanitizeTextResult {
    const requestedMax = options?.maxChars ?? DEFAULT_MAX_CHARS;
    if (!Number.isFinite(requestedMax) || requestedMax < 1) {
        throw new Error('maxChars must be a positive number.');
    }
    const maxChars = Math.floor(requestedMax);

    if (typeof raw !== 'string') {
        throw new Error(EMPTY_TEXT_ERROR);
    }

    let text = raw
        // Normalize line endings
        .replace(/\r\n?/g, '\n')
        // Strip zero-width and BOM characters
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        // Strip non-printable control characters (keep newline and tab)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

    // Remove fenced code block delimiters (keep inner text if present)
    text = text.replace(/```[a-zA-Z0-9_+-]*\n?/g, ' ');
    text = text.replace(/```/g, ' ');

    // Remove inline code backticks while preserving content
    text = text.replace(/`+([^`\n]+?)`+/g, '$1');
    text = text.replace(/`/g, '');

    // Convert Discord markdown links [label](https://...) -> label (before bare URL stripping)
    text = text.replace(/\[([^\]]+)\]\(<?https?:\/\/[^)\s>]+>?\)/gi, '$1');

    // Remove Discord custom emojis: <:name:123456> and <a:name:123456>
    text = text.replace(/<a?:[a-zA-Z0-9_]+:\d+>/g, ' ');

    // Convert Discord slash-command mentions </name:123456> -> name
    text = text.replace(/<\/([a-zA-Z0-9 _-]+):\d+>/g, '$1');

    // Remove raw Discord mentions / timestamps if content wasn't pre-cleaned
    text = text.replace(/<@[!&]?\d+>/g, ' ');
    text = text.replace(/<#\d+>/g, ' ');
    text = text.replace(/<t:\d+(?::[tTdDfFR])?>/g, ' ');

    // Strip bare URLs (including angle-bracket suppressed embeds <https://...>)
    text = text.replace(/<?https?:\/\/[^\s<>()]+>?/gi, ' ');
    text = text.replace(/\bwww\.[^\s<>()]+/gi, ' ');

    // Strip Unicode pictographic emojis, flags, skin-tone modifiers, and variation selectors
    text = text.replace(
        /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\uFE0E\uFE0F\u20E3]/gu,
        ' ',
    );

    // Strip Discord spoilers ||text|| -> text
    text = text.replace(/\|\|([\s\S]*?)\|\|/g, '$1');
    text = text.replace(/\|\|/g, '');

    // Process line-level Discord markdown: headings, subtext (-#), blockquotes, list bullets
    const lines = text.split('\n').map((line) => {
        let cleanedLine = line;
        // Multiline/single blockquotes (>, >>, >>>)
        cleanedLine = cleanedLine.replace(/^\s*>{1,3}\s?/, '');
        // Headings (# .. ######) and Discord subtext (-#)
        cleanedLine = cleanedLine.replace(/^\s*(?:#{1,6}|-#)\s+/, '');
        // Unordered list bullets (-, *, •)
        cleanedLine = cleanedLine.replace(/^\s*[-*•]\s+/, '');
        return cleanedLine.trim();
    });

    // Rejoin lines: add a period at paragraph breaks when previous line lacks terminal punctuation
    const joinedParts: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const current = lines[i];
        if (!current) {
            if (joinedParts.length > 0) {
                const prev = joinedParts[joinedParts.length - 1];
                if (/[A-Za-z0-9)"'\]”’]$/.test(prev)) {
                    joinedParts[joinedParts.length - 1] = `${prev}.`;
                }
            }
            continue;
        }
        joinedParts.push(current);
    }
    text = joinedParts.join(' ');

    // Strip Discord inline markdown formatting iteratively to handle nested styles
    for (let pass = 0; pass < 3; pass++) {
        const before = text;
        text = text
            .replace(/\*\*\*([^\s*](?:[^*]*?[^\s*])?)\*\*\*/g, '$1')
            .replace(/___([^\s_](?:[^_]*?[^\s_])?)___/g, '$1')
            .replace(/\*\*([^\s*](?:[^*]*?[^\s*])?)\*\*/g, '$1')
            .replace(/__([^\s_](?:[^_]*?[^\s_])?)__/g, '$1')
            .replace(/~~([^\s~](?:[^~]*?[^\s~])?)~~/g, '$1')
            .replace(/(?<!\w)\*([^\s*](?:[^*]*?[^\s*])?)\*(?!\w)/g, '$1')
            .replace(/(?<!\w)_([^\s_](?:[^_]*?[^\s_])?)_(?!\w)/g, '$1');
        if (text === before) break;
    }

    // Unescape markdown-escaped punctuation
    text = text.replace(/\\([*_~`|>#\\[\]()-])/g, '$1');

    // Clean up empty brackets/parentheses left behind by stripped URLs or emojis
    text = text.replace(/\(\s*\)|\[\s*\]/g, ' ');

    // Collapse all whitespace into single spaces
    text = text.replace(/\s+/g, ' ').trim();

    // Ensure there is actually speakable alphanumeric/letter content
    if (!text || !/[\p{L}\p{N}]/u.test(text)) {
        throw new Error(EMPTY_TEXT_ERROR);
    }

    if (text.length <= maxChars) {
        return { text, truncated: false };
    }

    return {
        text: truncateCleanly(text, maxChars),
        truncated: true,
    };
}

function truncateCleanly(text: string, maxChars: number): string {
    const slice = text.slice(0, maxChars);

    // 1. Prefer cutting at a sentence boundary in the latter 40% of the budget
    const minSentencePos = Math.floor(maxChars * 0.6);
    const sentenceMatches = [...slice.matchAll(/[.!?]["')\]”’]*(?=\s|$)/g)];
    for (let i = sentenceMatches.length - 1; i >= 0; i--) {
        const match = sentenceMatches[i];
        if (match.index !== undefined) {
            const end = match.index + match[0].length;
            if (end >= minSentencePos) {
                return slice.slice(0, end).trim();
            }
        }
    }

    // 2. Fall back to a word boundary (reserving room for ellipsis when possible)
    const ellipsis = maxChars >= 4 ? '...' : '';
    const budget = maxChars - ellipsis.length;
    const candidate = text.slice(0, budget);
    const lastSpace = candidate.lastIndexOf(' ');

    let cut =
        lastSpace >= Math.floor(budget * 0.5)
            ? candidate.slice(0, lastSpace)
            : candidate;

    // Strip dangling trailing punctuation before adding ellipsis
    cut = cut.replace(/[\s,;:—–-]+$/u, '').trim();
    if (!cut) {
        cut = text.slice(0, maxChars).trim();
        return cut;
    }

    if (/[.!?]["')\]”’]*$/.test(cut)) {
        return cut;
    }

    return `${cut}${ellipsis}`;
}
