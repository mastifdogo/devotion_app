package com.mastifdogo.devotion.logic

import com.mastifdogo.devotion.data.Entry
import com.mastifdogo.devotion.data.sortedNewestFirst

/** A daily time window given as minutes after midnight; it may run past midnight (21:00–07:00). */
object TimeWindow {
    /** True when [nowMinutes] is in [from, until); from == until is an empty window. */
    fun contains(nowMinutes: Int, fromMinutes: Int, untilMinutes: Int): Boolean {
        val now = Math.floorMod(nowMinutes, 24 * 60)
        val from = Math.floorMod(fromMinutes, 24 * 60)
        val until = Math.floorMod(untilMinutes, 24 * 60)
        return when {
            from == until -> false
            from < until -> now in from until until
            else -> now >= from || now < until
        }
    }
}

/** What the reminder check should do right now. */
sealed class ReminderDecision {
    /** Post (or refresh) the reminder for this entry. */
    data class Notify(val entryId: Long, val title: String) : ReminderDecision()
    /** Nothing to remind about: remove a reminder that is showing. */
    data object Cancel : ReminderDecision()
    /** Quiet hours: post nothing now, and leave things as they are. */
    data object Quiet : ReminderDecision()
}

/** Pure rules for read tracking and the "today's reading is waiting" reminder. */
object ReminderLogic {
    const val DEFAULT_QUIET_FROM = 21 * 60
    const val DEFAULT_QUIET_UNTIL = 7 * 60
    /** The reminder asks the server for new readings at most this often. */
    const val CHECK_INTERVAL_MILLIS = 30 * 60_000L

    /**
     * The latest reading: the newest by the lists' order (entry_date, falling back to created_at)
     * of the Daily readings tab, not archived or deleted. Lessons do not count, so a newer lesson
     * (read or not) never stands in for the daily reading. Null when there is none.
     */
    fun latestEntry(entries: List<Entry>): Entry? =
        entries.filter { !it.archived && !it.deleted && EntryKinds.kindOf(it) != EntryKinds.LESSON }
            .sortedNewestFirst().firstOrNull()

    /**
     * Should a reminder fire now? Off, no readings or the latest one read -> Cancel; unread but in
     * the quiet hours -> Quiet; otherwise Notify.
     */
    fun decide(
        enabled: Boolean,
        entries: List<Entry>,
        readIds: Set<Long>,
        nowMinutes: Int,
        quietFrom: Int,
        quietUntil: Int,
    ): ReminderDecision {
        if (!enabled) return ReminderDecision.Cancel
        val latest = latestEntry(entries) ?: return ReminderDecision.Cancel
        if (latest.id in readIds) return ReminderDecision.Cancel
        if (TimeWindow.contains(nowMinutes, quietFrom, quietUntil)) return ReminderDecision.Quiet
        return ReminderDecision.Notify(latest.id, latest.title.trim().ifEmpty { "Devotion" })
    }

    /**
     * Should the reminder check ask the server for new readings now? The reminder only knows the
     * readings on the phone, so once the latest one is read (or there is none) somebody has to
     * fetch tomorrow's, also when "Sync automatically" does nothing in the background. True when
     * reminders are on, automatic sync is not Off ([automaticSync]), it is not quiet hours, there
     * is nothing to remind about, and the last sync or check ([lastCheckMillis]) is at least
     * [CHECK_INTERVAL_MILLIS] ago (or in the future: the clock was changed).
     */
    fun shouldCheckServer(
        enabled: Boolean,
        automaticSync: Boolean,
        entries: List<Entry>,
        readIds: Set<Long>,
        nowMinutes: Int,
        quietFrom: Int,
        quietUntil: Int,
        nowMillis: Long,
        lastCheckMillis: Long,
    ): Boolean {
        if (!enabled || !automaticSync) return false
        if (TimeWindow.contains(nowMinutes, quietFrom, quietUntil)) return false
        val latest = latestEntry(entries)
        if (latest != null && latest.id !in readIds) return false
        return lastCheckMillis > nowMillis || nowMillis - lastCheckMillis >= CHECK_INTERVAL_MILLIS
    }

    /** "Today's reading is waiting: The Good Shepherd". */
    fun notificationText(title: String): String = "Today's reading is waiting: $title"

    /**
     * True when a screen scrolled to [value] of [maxValue] is at its bottom (within [slopPx]);
     * a text that fits without scrolling (maxValue 0) is at the bottom. [maxValue] is
     * Int.MAX_VALUE until the content has been measured, which never counts.
     */
    fun isAtBottom(value: Int, maxValue: Int, slopPx: Int): Boolean =
        maxValue != Int.MAX_VALUE && value >= maxValue - slopPx.coerceAtLeast(0)
}
