// Helpers for matching task list names.

const LEADING_EMOJI = /^((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\uFE0F|\u200D|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator})*)\s*/u;

/** "🔥 Важное" -> {emoji: "🔥", name: "Важное"} */
export function splitEmoji(title) {
    const m = (title ?? '').match(LEADING_EMOJI);
    return m ? {emoji: m[1], name: title.slice(m[0].length)} : {emoji: '', name: title ?? ''};
}

/** "🔥 Срочная " -> "срочная" */
export function normalizeListName(title) {
    return splitEmoji(title).name.trim().toLowerCase();
}

/** Drops Russian/English word endings so "Срочная", "Срочные", "срочное" all give "срочн". */
export function stemListName(title) {
    return normalizeListName(title).replace(/[аяоеёыиуюьйэ]+$|(?:es|s)$/u, '');
}
