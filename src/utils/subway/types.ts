export interface WordTiming {
    word: string;
    startMs: number;
    endMs: number;
}

export interface TtsResult {
    audioPath: string;
    durationMs: number;
    words: WordTiming[];
    voice: string;
}

export interface SubwayVoiceOption {
    id: string;
    label: string;
    edgeVoice: string;
}

export interface RenderOptions {
    audioPath: string;
    subtitlePath: string;
    backgroundPath: string;
    outputPath: string;
    durationMs: number;
    maxBytes: number;
    width?: number;
    height?: number;
    fps?: number;
    startOffsetSec?: number;
    musicPath?: string;
    musicVolume?: number;
    musicStartOffsetSec?: number;
}

export interface RenderResult {
    outputPath: string;
    sizeBytes: number;
    durationMs: number;
    width: number;
    height: number;
}

export interface SubwayOptions {
    text: string;
    voice?: string;
    background?: string;
    music?: string;
    musicVolume?: number;
    maxBytes: number;
    maxChars?: number;
    onProgress?: (stage: string) => void | Promise<void>;
}

export interface SanitizeTextOptions {
    maxChars?: number;
}

export interface SanitizeTextResult {
    text: string;
    truncated: boolean;
}

export interface SubtitleOptions {
    width?: number;
    height?: number;
    wordsPerGroup?: number;
    fontName?: string;
}
