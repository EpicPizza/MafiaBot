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
const DIGITS_REGEX = /^\d+$/;
const SNOWFLAKE_REGEX = /^\d{17,20}$/;

const MAX_EDIT_DISTANCE = 3;
const MIN_EDIT_SIMILARITY = 0.65;
const MIN_PREFIX_LENGTH = 2;
const MIN_SUBSTRING_LENGTH = 4;
const NEAR_PERFECT_MIN_LENGTH = 4;
const AMBIGUOUS_SCORE_GAP = 0.10;
const MAX_NUMBER_DIGITS = 8;
const MAX_QUERY_VARIANTS = 16;

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const TEENS = ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

interface NumberToken {
    word: string;
    kind: 'one' | 'oh' | 'teen' | 'ten' | 'hundred' | 'thousand';
    value: number;
}

const NUMBER_TOKENS: NumberToken[] = ([
    ...ONES.map((word, value): NumberToken => ({ word, kind: 'one', value })),
    { word: 'oh', kind: 'oh', value: 0 },
    ...TEENS.map((word, i): NumberToken => ({ word, kind: 'teen', value: 10 + i })),
    ...TENS.slice(2).map((word, i): NumberToken => ({ word, kind: 'ten', value: (i + 2) * 10 })),
    { word: 'hundred', kind: 'hundred', value: 100 },
    { word: 'thousand', kind: 'thousand', value: 1000 },
] satisfies NumberToken[]).sort((a, b) => b.word.length - a.word.length);

function underThousandToWords(n: number): string {
    if (n === 0) return "";
    let out = "";
    if (n >= 100) {
        out += ONES[Math.floor(n / 100)] + "hundred";
        n %= 100;
    }
    if (n >= 20) {
        out += TENS[Math.floor(n / 10)];
        if (n % 10 !== 0) out += ONES[n % 10];
    } else if (n >= 10) {
        out += TEENS[n - 10];
    } else if (n > 0) {
        out += ONES[n];
    }
    return out;
}

function cardinalToWords(n: number): string {
    if (n === 0) return "zero";
    let out = "";
    if (n >= 1000) {
        out += underThousandToWords(Math.floor(n / 1000)) + "thousand";
        n %= 1000;
    }
    out += underThousandToWords(n);
    return out;
}

/**
 * Expands a digit sequence into its common spelled-out English word forms
 * (digit-by-digit, zero/oh variant, cardinal, and 3-/4-digit grouped readings).
 */
export function numberToWordVariants(digits: string): string[] {
    if (!DIGITS_REGEX.test(digits) || digits.length === 0 || digits.length > MAX_NUMBER_DIGITS) {
        return [];
    }

    const variants = new Set<string>();

    // Digit-by-digit ("1516" -> "onefiveonesix")
    variants.add([...digits].map(d => ONES[Number(d)]).join(""));

    // Digit-by-digit with '0' as "oh" ("604" -> "sixohfour")
    if (digits.includes("0") && digits.length >= 2) {
        variants.add([...digits].map(d => d === "0" ? "oh" : ONES[Number(d)]).join(""));
    }

    if (digits === "0" || !digits.startsWith("0")) {
        const value = Number(digits);

        if (value <= 999999) {
            variants.add(cardinalToWords(value));
        }

        // 3-digit grouped reading ("254" -> "twofiftyfour")
        if (digits.length === 3) {
            const first = Number(digits[0]);
            const rest = Number(digits.slice(1));
            if (rest >= 10) {
                variants.add(ONES[first] + cardinalToWords(rest));
            }
        }

        // 4-digit pair reading ("1516" -> "fifteensixteen", "1500" -> "fifteenhundred", "2005" -> "twentyohfive")
        if (digits.length === 4) {
            const hi = Number(digits.slice(0, 2));
            const lo = Number(digits.slice(2));
            const hiWords = cardinalToWords(hi);
            if (lo === 0) {
                variants.add(hiWords + "hundred");
            } else if (lo < 10) {
                variants.add(hiWords + "oh" + ONES[lo]);
                variants.add(hiWords + "zero" + ONES[lo]);
            } else {
                variants.add(hiWords + cardinalToWords(lo));
            }
        }
    }

    return [...variants];
}

/**
 * Expands any digit runs inside a lowercased query into spelled-out word variants.
 * Returns an empty array if the query contains no digits.
 */
export function expandQueryVariants(query: string): string[] {
    if (!/\d/.test(query)) return [];

    const parts = query.split(/(\d+)/).filter(p => p.length > 0);
    let results = [""];

    for (const part of parts) {
        const choices = DIGITS_REGEX.test(part) ? numberToWordVariants(part) : [part];
        if (choices.length === 0) return [];

        const next: string[] = [];
        for (const prefix of results) {
            for (const choice of choices) {
                next.push(prefix + choice);
                if (next.length >= MAX_QUERY_VARIANTS) break;
            }
            if (next.length >= MAX_QUERY_VARIANTS) break;
        }
        results = next;
    }

    return results;
}

/**
 * Parses a nickname made entirely of spelled-out English number words into its digit string
 * (e.g. "onefiveonesix" -> "1516", "fifteensixteen" -> "1516", "sixohfour" -> "604").
 * Returns null if the name is not a pure number-word nickname.
 */
export function wordsToDigits(name: string): string | null {
    const lower = name.toLowerCase();
    if (lower.length === 0) return null;

    const tokens: NumberToken[] = [];
    let pos = 0;

    while (pos < lower.length) {
        let matched: NumberToken | null = null;
        for (const tok of NUMBER_TOKENS) {
            if (lower.startsWith(tok.word, pos)) {
                matched = tok;
                break;
            }
        }
        if (matched === null) return null;
        tokens.push(matched);
        pos += matched.word.length;
    }

    if (tokens.length === 0) return null;
    // Don't treat "oh" / "ohoh" alone without any real number word as 0
    if (tokens.every(t => t.kind === 'oh')) return null;

    const hasScale = tokens.some(t => t.kind === 'hundred' || t.kind === 'thousand');
    if (hasScale) {
        let total = 0;
        let current = 0;
        for (const tok of tokens) {
            if (tok.kind === 'thousand') {
                total += (current === 0 ? 1 : current) * 1000;
                current = 0;
            } else if (tok.kind === 'hundred') {
                current = (current === 0 ? 1 : current) * 100;
            } else {
                current += tok.value;
            }
        }
        return String(total + current);
    }

    let out = "";
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const next = tokens[i + 1];
        if (tok.kind === 'ten' && next && next.kind === 'one' && next.value > 0) {
            out += String(tok.value + next.value);
            i++;
        } else {
            out += String(tok.value);
        }
    }

    return out;
}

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

function evaluateName(query: string, target: string, allowSubstring: boolean = true): NameEvaluation {
    const dist = damerauLevenshtein(query, target);
    const maxLen = Math.max(query.length, target.length);
    const editSim = maxLen === 0 ? 1 : 1 - dist / maxLen;

    const isPrefix = query.length >= MIN_PREFIX_LENGTH && target.startsWith(query);
    const isSubstring = allowSubstring && !isPrefix && query.length >= MIN_SUBSTRING_LENGTH && target.includes(query);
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
    if (mentionMatch) {
        const user = aliveUsers.find(u => u.id === mentionMatch[1]);
        return user ? { status: 'exact', user } : { status: 'none' };
    }

    if (DIGITS_REGEX.test(trimmed)) {
        const user = aliveUsers.find(u => u.id === trimmed);
        if (user) return { status: 'exact', user };

        const deadUser = deadUsers.find(u => u.id === trimmed);
        if (deadUser) return { status: 'none' };

        // Full Discord snowflake IDs (17-20 digits) should never fall through to fuzzy/number matching
        if (SNOWFLAKE_REGEX.test(trimmed)) return { status: 'none' };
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

    // Group aliases by alive and dead player IDs
    const namesByPlayer = new Map<string, string[]>();
    for (const user of aliveUsers) {
        namesByPlayer.set(user.id, [user.nickname.toLowerCase()]);
    }
    const deadNames: string[] = deadUsers.map(u => u.nickname.toLowerCase());
    for (const alias of aliases) {
        const aliasName = alias.nickname.toLowerCase();
        const names = namesByPlayer.get(alias.for);
        if (names) {
            names.push(aliasName);
        } else if (deadIds.has(alias.for)) {
            deadNames.push(aliasName);
        }
    }

    const hasDigits = /\d/.test(q);
    const isPureDigits = DIGITS_REGEX.test(q);
    const queryWordVariants = hasDigits ? expandQueryVariants(q) : [];

    // Exact number-word match (e.g. "1516" -> "onefiveonesix" / "fifteensixteen", "pizza2" -> "pizzatwo")
    if (hasDigits && queryWordVariants.length > 0) {
        const variantSet = new Set(queryWordVariants);
        const exactNumberMatches: User[] = [];

        for (const user of aliveUsers) {
            const names = namesByPlayer.get(user.id) ?? [user.nickname.toLowerCase()];
            const matched = names.some(name =>
                variantSet.has(name) || (isPureDigits && wordsToDigits(name) === q)
            );
            if (matched) exactNumberMatches.push(user);
        }

        if (exactNumberMatches.length === 1) {
            return { status: 'exact', user: exactNumberMatches[0] };
        }
        if (exactNumberMatches.length >= 2) {
            exactNumberMatches.sort((a, b) => a.nickname.localeCompare(b.nickname));
            return { status: 'ambiguous', candidates: exactNumberMatches };
        }

        // If the query is an exact number match for a dead player, don't fuzzy-redirect to an alive player
        const exactDeadNumber = deadNames.some(name =>
            variantSet.has(name) || (isPureDigits && wordsToDigits(name) === q)
        );
        if (exactDeadNumber) {
            return { status: 'none' };
        }
    }

    if (q.length < MIN_PREFIX_LENGTH) {
        return { status: 'none' };
    }

    const evaluations: PlayerEvaluation[] = [];

    for (const user of aliveUsers) {
        const names = namesByPlayer.get(user.id) ?? [user.nickname.toLowerCase()];
        let best: NameEvaluation | null = null;
        let minDist = Infinity;
        let hasPrefix = false;
        let hasNearPerfect = false;

        const record = (evaluation: NameEvaluation) => {
            if (evaluation.dist < minDist) minDist = evaluation.dist;
            if (evaluation.isPrefix) hasPrefix = true;
            if (evaluation.isNearPerfectName) hasNearPerfect = true;
            if (best === null || isBetterEvaluation(evaluation, best)) {
                best = evaluation;
            }
        };

        for (const name of names) {
            record(evaluateName(q, name));

            if (hasDigits) {
                for (const variant of queryWordVariants) {
                    // Require at least 3 chars in raw query before allowing expanded-word substring match
                    record(evaluateName(variant, name, q.length >= 3));
                }

                if (isPureDigits) {
                    const digitForm = wordsToDigits(name);
                    if (digitForm !== null) {
                        record(evaluateName(q, digitForm));
                    }
                }
            }
        }

        if (best !== null) {
            evaluations.push({ user, best, minDist, hasPrefix, hasNearPerfect });
        }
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
