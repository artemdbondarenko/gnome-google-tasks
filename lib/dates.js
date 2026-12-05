// Google Tasks stores only the date part of "due" (as midnight UTC).

import GLib from 'gi://GLib';

export function todayStr(offsetDays = 0) {
    return GLib.DateTime.new_now_local().add_days(offsetDays).format('%Y-%m-%d');
}

/** "2026-12-05T00:00:00.000Z" -> "2026-12-05" */
export function dueToDate(due) {
    return due ? due.slice(0, 10) : '';
}

/** "2026-12-05" -> "2026-12-05T00:00:00.000Z" */
export function dateToDue(date) {
    return date ? `${date}T00:00:00.000Z` : null;
}

export function isValidDate(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
        return false;
    const [y, m, d] = date.split('-').map(Number);
    const dt = GLib.DateTime.new_local(y, m, d, 0, 0, 0);
    return dt !== null && dt.get_month() === m && dt.get_day_of_month() === d;
}

export function isOverdue(date) {
    return !!date && date < todayStr();
}

export function formatDate(date) {
    if (!date)
        return '';
    if (date === todayStr())
        return 'Сегодня';
    if (date === todayStr(1))
        return 'Завтра';
    if (date === todayStr(-1))
        return 'Вчера';
    const [y, m, d] = date.split('-').map(Number);
    const dt = GLib.DateTime.new_local(y, m, d, 0, 0, 0);
    if (!dt)
        return date;
    const sameYear = y === GLib.DateTime.new_now_local().get_year();
    return dt.format(sameYear ? '%-d %b' : '%-d %b %Y');
}

/** "2026-12-05" -> "5 декабря 2026, завтра" (relative word only for close dates) */
export function formatLongDate(date, completed = false) {
    const [y, m, d] = date.split('-').map(Number);
    const dt = GLib.DateTime.new_local(y, m, d, 0, 0, 0);
    if (!dt)
        return date;
    const full = dt.format('%-d %B %Y');
    const relative = {[todayStr()]: 'сегодня', [todayStr(1)]: 'завтра', [todayStr(-1)]: 'вчера'}[date];
    if (relative)
        return `${full}, ${relative}`;
    return !completed && isOverdue(date) ? `${full}, просрочено` : full;
}

export function nowRfc3339() {
    return GLib.DateTime.new_now_utc().format('%Y-%m-%dT%H:%M:%S.000Z');
}
