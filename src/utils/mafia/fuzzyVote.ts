import type { ReservedAlias, User } from "./user";

export type VoteMatchResult =
    | { status: 'exact'; user: User }
    | { status: 'near_perfect'; user: User }
    | { status: 'fuzzy'; user: User }
    | { status: 'ambiguous'; candidates: User[] }
    | { status: 'none' };

interface NameEvaluation {
    dist: number;
    maxLen: number;
    editSim: number;
    isPrefix: boolean;
    isSubstring: boolean;
    isEditMatch: boolean;
    isNearPerfectName: boolean;
    isMatch: boolean;
    score: number;
}

interface PlayerEvaluation {
    user: User;
    best: NameEvaluation;
    minDist: number;
    hasPrefix: boolean;
    hasNearPerfect: boolean;
}

const MENTION_REGEX = /^<@!?(\d+)>$/;
const SNOWFLAKE_REGEX = /^\d+$/;

const MAX_EDIT_DISTANCE = 3;
const MIN_EDIT_SIMILARITY = 0.65;
const MIN_PREFIX_LENGTH = 2;
const MIN_SUBSTRING_LENGTH = 4;
const NEAR_PERFECT_MIN_LENGTH = 4;
const AMBIGUOUS_SCORE_GAP = 0.10;

/**
 * Optimal String Alignment (restricted Damerau-Levenshtein) distance.
 * Counts insertions, deletions, substitutions, and adjacent transpositions as cost 1.
 */
export function damerauLevenshtein(a: string, b: string): number {
    const m = a.length;
    const n = b.length;

    if (m === 0) return n;
    if (n === 0) return m;

    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;

    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            let best = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + cost
            );

            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                best = Math.min(best, dp[i - 2][j - 2] + 1);
            }

            dp[i][j] = best;
        }
    }

    return dp[m][n];
}

function evaluateName(query: string, target: string): NameEvaluation {
    const dist = damerauLevenshtein(query, target);
    const maxLen = Math.max(query.length, target.length);
    const editSim = maxLen === 0 ? 1 : 1 - dist / maxLen;

    const isPrefix = query.length >= MIN_PREFIX_LENGTH && target.startsWith(query);
    const isSubstring = !isPrefix && query.length >= MIN_SUBSTRING_LENGTH && target.includes(query);
    const isEditMatch = query.length >= MIN_PREFIX_LENGTH && dist <= MAX_EDIT_DISTANCE && editSim >= MIN_EDIT_SIMILARITY;
    const isNearPerfectName = dist === 1 && maxLen >= NEAR_PERFECT_MIN_LENGTH;

    const isMatch = isEditMatch || isPrefix || isSubstring;

    const editScore = isEditMatch ? editSim : 0;
    const prefixScore = isPrefix ? 0.72 + 0.15 * (query.length / target.length) : 0;
    const subScore = isSubstring ? 0.60 + 0.15 * (query.length / target.length) : 0;
    const score = Math.max(editScore, prefixScore, subScore);

    return {
        dist,
        maxLen,
        editSim,
        isPrefix,
        isSubstring,
        isEditMatch,
        isNearPerfectName,
        isMatch,
        score,
    };
}

function isBetterEvaluation(a: NameEvaluation, b: NameEvaluation): boolean {
    if (a.isMatch !== b.isMatch) return a.isMatch;
    if (a.score !== b.score) return a.score > b.score;
    if (a.dist !== b.dist) return a.dist < b.dist;
    if (a.isPrefix !== b.isPrefix) return a.isPrefix;
    return false;
}

/**
 * Resolves a raw mention, user ID, or exact nickname against alive/dead players
 * without needing to fetch aliases from Firestore.
 * Returns null if no direct resolution was found and alias/fuzzy matching should run.
 */
export function matchDirectVoteTarget(
    rawQuery: string,
    aliveUsers: User[],
    deadUsers: User[]
): { status: 'exact'; user: User } | { status: 'none' } | null {
    const trimmed = rawQuery.trim();
    if (trimmed.length === 0) return { status: 'none' };

    const mentionMatch = MENTION_REGEX.exec(trimmed);
    const id = mentionMatch ? mentionMatch[1] : (SNOWFLAKE_REGEX.test(trimmed) ? trimmed : null);

    if (id !== null) {
        const user = aliveUsers.find(u => u.id === id);
        return user ? { status: 'exact', user } : { status: 'none' };
    }

    const q = trimmed.toLowerCase();

    const exactAlive = aliveUsers.find(u => u.nickname.toLowerCase() === q);
    if (exactAlive) return { status: 'exact', user: exactAlive };

    const exactDead = deadUsers.find(u => u.nickname.toLowerCase() === q);
    if (exactDead) return { status: 'none' };

    return null;
}

export function matchVoteTarget(
    rawQuery: string,
    aliveUsers: User[],
    deadUsers: User[] = [],
    aliases: ReservedAlias[] = []
): VoteMatchResult {
    const direct = matchDirectVoteTarget(rawQuery, aliveUsers, deadUsers);
    if (direct !== null) return direct;

    const q = rawQuery.trim().toLowerCase();
    const aliveById = new Map(aliveUsers.map(u => [u.id, u]));
    const deadIds = new Set(deadUsers.map(u => u.id));

    // Exact alias matches (alive wins; dead exact alias prevents silently redirecting to another player)
    for (const alias of aliases) {
        const aliasName = alias.nickname.toLowerCase();
        if (aliasName === q) {
            const aliveUser = aliveById.get(alias.for);
            if (aliveUser) return { status: 'exact', user: aliveUser };
            if (deadIds.has(alias.for)) return { status: 'none' };
        }
    }

    if (q.length < MIN_PREFIX_LENGTH) {
        return { status: 'none' };
    }

    // Group aliases by alive player ID so nickname + aliases for the same player never conflict
    const namesByPlayer = new Map<string, string[]>();
    for (const user of aliveUsers) {
        namesByPlayer.set(user.id, [user.nickname.toLowerCase()]);
    }
    for (const alias of aliases) {
        const names = namesByPlayer.get(alias.for);
        if (names) {
            names.push(alias.nickname.toLowerCase());
        }
    }

    const evaluations: PlayerEvaluation[] = [];

    for (const user of aliveUsers) {
        const names = namesByPlayer.get(user.id) ?? [user.nickname.toLowerCase()];
        let best = evaluateName(q, names[0]);
        let minDist = best.dist;
        let hasPrefix = best.isPrefix;
        let hasNearPerfect = best.isNearPerfectName;

        for (let i = 1; i < names.length; i++) {
            const evaluation = evaluateName(q, names[i]);
            if (evaluation.dist < minDist) minDist = evaluation.dist;
            if (evaluation.isPrefix) hasPrefix = true;
            if (evaluation.isNearPerfectName) hasNearPerfect = true;
            if (isBetterEvaluation(evaluation, best)) {
                best = evaluation;
            }
        }

        evaluations.push({ user, best, minDist, hasPrefix, hasNearPerfect });
    }

    const matches = evaluations.filter(e => e.best.isMatch);
    if (matches.length === 0) {
        return { status: 'none' };
    }

    matches.sort((a, b) => {
        if (b.best.score !== a.best.score) return b.best.score - a.best.score;
        if (a.minDist !== b.minDist) return a.minDist - b.minDist;
        if (a.hasPrefix !== b.hasPrefix) return a.hasPrefix ? -1 : 1;
        return a.user.nickname.localeCompare(b.user.nickname);
    });

    // Guard against 2+ near matches with no exact match:
    // 1. Multiple players within edit distance 1 (e.g. Alex/Alec on "alev", Jon/John on "joh")
    // 2. Multiple players matching as prefix (e.g. Matthew/Matthias on "matt")
    // 3. A near-perfect (dist 1, len >= 4) match competing with a prefix match (e.g. Alex/Alexander on "alexa")
    const dist1Matches = matches.filter(m => m.minDist === 1);
    const prefixMatches = matches.filter(m => m.hasPrefix);
    const nearPerfectOrPrefix = matches.filter(m => m.hasNearPerfect || m.hasPrefix);

    if (dist1Matches.length >= 2 || prefixMatches.length >= 2 || nearPerfectOrPrefix.length >= 2) {
        const ambiguousSet = new Set<string>();
        const candidates: User[] = [];

        for (const m of matches) {
            const include =
                (dist1Matches.length >= 2 && m.minDist === 1) ||
                (prefixMatches.length >= 2 && m.hasPrefix) ||
                (nearPerfectOrPrefix.length >= 2 && (m.hasNearPerfect || m.hasPrefix));

            if (include && !ambiguousSet.has(m.user.id)) {
                ambiguousSet.add(m.user.id);
                candidates.push(m.user);
            }
        }

        return { status: 'ambiguous', candidates };
    }

    // Also guard against closely-scored non-exact matches (e.g. two dist-2 or substring matches)
    const [best, second] = matches;
    if (second && best.best.score - second.best.score < AMBIGUOUS_SCORE_GAP) {
        const tied = matches.filter(m => best.best.score - m.best.score < AMBIGUOUS_SCORE_GAP);
        return { status: 'ambiguous', candidates: tied.map(m => m.user) };
    }

    // Only stay silent (near_perfect) if single 1-edit typo on a 4+ char name AND no other player is close
    const hasNearbyCompetitor = evaluations.some(
        e => e.user.id !== best.user.id && (e.best.isMatch || e.minDist <= 2)
    );

    const isNearPerfect = best.hasNearPerfect && !hasNearbyCompetitor;

    return {
        status: isNearPerfect ? 'near_perfect' : 'fuzzy',
        user: best.user,
    };
}

export function formatAmbiguousCandidates(candidates: User[]): string {
    const names = candidates.map(c => c.nickname);
    if (names.length <= 1) return names[0] ?? "";
    if (names.length === 2) return `${names[0]} or ${names[1]}`;
    return `${names.slice(0, -1).join(", ")}, or ${names[names.length - 1]}`;
}
