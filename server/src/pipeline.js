// The loop that does the work: find new emails, extract entries, make audio.
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { now } from './db.js';
import { speechText } from './tts.js';
import { applySubject, classifySubject, lessonDate } from './classify.js';
import { latestSlot, nextSlot, parseTimes } from './schedule.js';

const MAX_EMAIL_CHARS = 600_000; // far beyond any real devotion; refuse rather than truncate
const MAX_ATTEMPTS = 5;

/** The admin's keywords: one per line (commas also separate), without duplicates. */
export function parseKeywords(raw) {
	const seen = new Set();
	const out = [];
	for (const piece of String(raw || '').split(/[\n,]+/)) {
		// Quotes and braces would change the meaning of the Gmail search.
		const word = piece.replace(/["{}()]/g, ' ').replace(/\s+/g, ' ').trim();
		if (!word || seen.has(word.toLowerCase())) continue;
		seen.add(word.toLowerCase());
		out.push(word);
	}
	return out;
}

/** A Gmail search for mail holding any of the keywords, narrowed by the optional extra filter. */
export function buildQuery(keywords, filter) {
	const any = `{${keywords.map((k) => `"${k}"`).join(' ')}}`;
	return [String(filter || '').trim(), any].filter(Boolean).join(' ');
}

/** The first keyword that really appears in the email (subject, sender or text), or null. */
export function matchKeyword(message, keywords) {
	const hay = `${message.subject || ''}\n${message.from || ''}\n${message.text || ''}`.toLowerCase().replace(/\s+/g, ' ');
	return keywords.find((k) => hay.includes(k.toLowerCase())) ?? null;
}

export class Pipeline {
	constructor({ db, settings, gmail, extractor, tts, audioDir, archiver = null, log = console }) {
		Object.assign(this, { db, settings, gmail, extractor, tts, audioDir, archiver, log });
		this.running = false;
		this.timer = null;
		this.status = { last_run: null, last_error: null, last_result: null, running: false };
		// What the audio work is doing, for the admin page: { done, total } while it runs.
		this.audioProgress = null;
	}

	times() {
		return parseTimes(this.settings.get('check_times')) || ['06:00'];
	}

	/** The next scheduled check, "YYYY-MM-DD HH:MM" in the chosen time zone, for the admin page. */
	nextCheck(now = new Date()) {
		return nextSlot(now, this.times(), this.settings.get('timezone'));
	}

	/**
	 * Checks the mail at the set times of day. Looks every 30 seconds whether a
	 * scheduled time has passed since the last check; at startup that also
	 * catches up a check missed while the server was off.
	 */
	async tick(now = new Date()) {
		const slot = latestSlot(now, this.times(), this.settings.get('timezone'));
		if (slot === this.settings.get('last_check_slot') || this.running) return false;
		this.settings.set('last_check_slot', slot);
		await this.runOnce().catch(() => {});
		return true;
	}

	start() {
		const loop = () => {
			this.tick().catch((err) => this.log.error('schedule:', err.message));
			this.timer = setTimeout(loop, 30 * 1000);
			this.timer.unref?.();
		};
		this.timer = setTimeout(loop, 5000);
		this.timer.unref?.();
	}

	stop() {
		clearTimeout(this.timer);
	}

	/** Why a run can't do anything yet, or null. Shown in the admin page. */
	notReady() {
		if (!this.gmail.connected()) return 'Gmail is not connected.';
		if (!parseKeywords(this.settings.get('gmail_keywords')).length) return 'No keywords are set, so the server does not know which emails to import.';
		if (!this.extractor.configured()) return 'No Anthropic API key is set.';
		return null;
	}

	async runOnce() {
		if (this.running) return { skipped: 'already running' };
		const blocked = this.notReady();
		if (blocked) {
			this.status = { ...this.status, last_run: now(), last_error: blocked, running: false };
			return { skipped: blocked };
		}
		this.running = true;
		this.status.running = true;
		const result = { found: 0, processed: 0, entries: 0, errors: 0, audio: 0 };
		try {
			const keywords = parseKeywords(this.settings.get('gmail_keywords'));
			const ids = await this.gmail.listMessageIds(buildQuery(keywords, this.settings.get('gmail_query')));
			result.found = ids.length;
			const seen = this.db.prepare('SELECT status, attempts FROM messages WHERE gmail_id = ?');
			// Oldest first, so entries are created in the order the emails arrived.
			for (const id of ids.reverse()) {
				const row = seen.get(id);
				if (row && (row.status !== 'error' || row.attempts >= MAX_ATTEMPTS)) continue;
				const ok = await this.processMessage(id, row?.attempts || 0, keywords);
				result.processed++;
				if (!ok) result.errors++;
			}
			result.audio = await this.fillAudio();
			// Last, and never a reason for the mail run to fail: an unreachable
			// export is reported in the archive's own status.
			if (this.archiver) await this.archiver.runOnce().catch(() => {});
			result.entries = this.db.prepare('SELECT COUNT(*) AS n FROM entries WHERE deleted_at IS NULL').get().n;
			this.status = { last_run: now(), last_error: null, last_result: result, running: false };
			return result;
		} catch (err) {
			this.log.error('run failed:', err.message);
			this.status = { last_run: now(), last_error: err.message, last_result: result, running: false };
			throw err;
		} finally {
			this.running = false;
			this.status.running = false;
		}
	}

	async processMessage(id, attempts, keywords) {
		const record = this.db.prepare(`INSERT INTO messages (gmail_id, subject, sender, received_at, status, error, attempts, processed_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(gmail_id) DO UPDATE SET subject = excluded.subject, sender = excluded.sender, received_at = excluded.received_at,
				status = excluded.status, error = excluded.error, attempts = excluded.attempts, processed_at = excluded.processed_at`);
		let message = { subject: null, from: null, date: null };
		try {
			message = await this.gmail.getMessage(id);
			if (!message.text) {
				record.run(id, message.subject, message.from, message.date, 'skipped', 'The email has no text.', attempts + 1, now());
				return true;
			}
			// Gmail's search is loose (it matches word variants and attachments), so
			// the keyword is checked again here before the email is imported.
			if (!matchKeyword(message, keywords)) {
				record.run(id, message.subject, message.from, message.date, 'skipped', 'None of the keywords appear in this email.', attempts + 1, now());
				return true;
			}
			if (message.text.length > MAX_EMAIL_CHARS) throw Object.assign(new Error(`The email is too long (${message.text.length} characters).`), { retryable: false });
			const entries = applySubject(await this.extractor.extract(message), message);
			const insert = this.db.prepare(`INSERT INTO entries (gmail_id, position, kind, lesson_number, title, entry_date, auto_date, scripture, summary, body, refs, source_from, source_subject, received_at, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
			this.db.exec('BEGIN');
			try {
				// A retry after a half-finished attempt must not leave duplicates.
				this.db.prepare('UPDATE entries SET deleted_at = ?, updated_at = ? WHERE gmail_id = ? AND deleted_at IS NULL').run(now(), now(), id);
				entries.forEach((e, i) => {
					const t = now();
					const date = e.entry_date || (message.date ? message.date.slice(0, 10) : null);
					// auto_date keeps the date the rules found, for "Sort automatically" after a correction by hand.
					insert.run(id, i, e.kind || 'daily_reading', e.lesson_number ?? null, e.title, date, date, e.scripture, e.summary, e.body, JSON.stringify(e.references || []), message.from, message.subject, message.date, t, t);
				});
				record.run(id, message.subject, message.from, message.date, entries.length ? 'done' : 'skipped', entries.length ? null : 'No devotion found in this email.', attempts + 1, now());
				this.db.exec('COMMIT');
			} catch (err) {
				this.db.exec('ROLLBACK');
				throw err;
			}
			this.log.info(`email ${id}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`);
			return true;
		} catch (err) {
			if (err.needsReconnect) throw err; // nothing else will work either; stop the run
			// A failure that retrying can't fix uses up the attempts at once.
			const nextAttempts = err.retryable === false ? MAX_ATTEMPTS : attempts + 1;
			record.run(id, message.subject, message.from, message.date, 'error', err.message, nextAttempts, now());
			this.log.error(`email ${id}: ${err.message}`);
			return false;
		}
	}

	/**
	 * Sorts entries made before the server read lessons and daily readings
	 * from the subject. Runs at startup; changes only what the subject makes
	 * certain, and marks changed entries so the app picks them up.
	 */
	reclassify() {
		const rows = this.db.prepare('SELECT id, kind, lesson_number, title, entry_date, auto_date, body, source_subject FROM entries WHERE deleted_at IS NULL AND source_subject IS NOT NULL AND label_manual = 0').all();
		const update = this.db.prepare('UPDATE entries SET kind = ?, lesson_number = ?, entry_date = ?, title = ?, updated_at = ? WHERE id = ?');
		let changed = 0;
		for (const row of rows) {
			const known = classifySubject(row.source_subject);
			if (!known) continue;
			let { lesson_number: number, entry_date: date } = row;
			if (known.kind === 'lesson') {
				number = known.lesson_number;
				date = lessonDate(row.body, number) || row.auto_date || date;
			} else {
				date = known.entry_date;
			}
			const title = known.title || row.title;
			if (row.kind === known.kind && row.lesson_number === number && row.entry_date === date && row.title === title) continue;
			update.run(known.kind, number ?? null, date, title, now(), row.id);
			changed++;
		}
		if (changed) this.log.info(`sorted ${changed} earlier entr${changed === 1 ? 'y' : 'ies'} into lessons and daily readings`);
		return changed;
	}

	/**
	 * A correction made by hand on the admin page. It sticks: sorting by rule
	 * never changes this entry again, until it is handed back to the rules.
	 */
	relabel(id, label) {
		const entry = this.db.prepare('SELECT id FROM entries WHERE id = ? AND deleted_at IS NULL').get(id);
		if (!entry) return false;
		if (label === 'auto') {
			this.db.prepare('UPDATE entries SET label_manual = 0 WHERE id = ?').run(id);
			this.reclassify();
			return true;
		}
		this.db.prepare('UPDATE entries SET kind = ?, lesson_number = ?, entry_date = ?, title = ?, label_manual = 1, updated_at = ? WHERE id = ?')
			.run(label.kind, label.lesson_number, label.entry_date, label.title, now(), id);
		return true;
	}

	/** Gives audio from before voices were tracked the voice it was made in. */
	adoptLegacyAudio() {
		const voice = this.tts.defaultVoiceId();
		if (!voice) return;
		this.db.prepare("UPDATE OR IGNORE entry_audio SET voice = ? WHERE voice = ''").run(voice);
	}

	/**
	 * Makes the audio each live entry is missing, in every voice on the server.
	 * Only one of these runs at a time; a call while one runs makes it go round
	 * again, so a voice added meanwhile is not missed. Returns how many files were made.
	 */
	async fillAudio({ retryFailed = false } = {}) {
		if (this.audioBusy) {
			this.audioAgain = true;
			this.audioRetry ||= retryFailed;
			return 0;
		}
		this.audioBusy = true;
		let made = 0;
		try {
			do {
				this.audioAgain = false;
				const retry = retryFailed || this.audioRetry;
				this.audioRetry = false;
				made += await this.fillAudioOnce(retry);
			} while (this.audioAgain);
		} finally {
			this.audioBusy = false;
		}
		return made;
	}

	async fillAudioOnce(retryFailed) {
		if (this.tts.notReady()) return 0;
		this.adoptLegacyAudio();
		const entries = this.db.prepare('SELECT * FROM entries WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY id').all();
		const have = this.db.prepare('SELECT file, error FROM entry_audio WHERE entry_id = ? AND voice = ?');
		let made = 0;
		// Voice by voice, so every entry is listenable in the default voice first.
		// Lessons may be read by the premium voice only (see Tts.voicesFor).
		const voicesFor = (entry) => this.tts.voicesFor?.(entry) ?? this.tts.voiceList();
		const def = this.tts.defaultVoiceId();
		const todo = [];
		for (const first of [true, false]) {
			for (const entry of entries) {
				for (const voice of voicesFor(entry)) {
					const isFirst = voice.id === def || voice.lessons_only === true;
					if (isFirst !== first) continue;
					const row = have.get(entry.id, voice.id);
					if (row?.file || (row?.error && !retryFailed)) continue;
					todo.push([entry, voice.id]);
				}
			}
		}
		this.audioProgress = todo.length ? { done: 0, total: todo.length } : null;
		try {
			// As many at once as the machine has room for (the speech engine enforces the limit too).
			let next = 0;
			const worker = async () => {
				while (next < todo.length) {
					const [entry, voiceId] = todo[next++];
					if (await this.makeAudio(entry, voiceId)) made++;
					this.audioProgress.done++;
				}
			};
			await Promise.all(Array.from({ length: Math.min(this.tts.jobs?.() ?? 1, todo.length) }, worker));
		} finally {
			this.audioProgress = null;
		}
		return made;
	}

	/** Makes (or remakes) one entry's audio in one voice. */
	async makeAudio(entry, voiceId = this.tts.defaultVoiceId()) {
		const old = this.db.prepare('SELECT file FROM entry_audio WHERE entry_id = ? AND voice = ?').get(entry.id, voiceId);
		try {
			// A new file name each time, so a cached copy is never mistaken for the new audio.
			const safeVoice = voiceId.replace(/[^A-Za-z0-9_-]/g, '_');
			const audio = await this.tts.synthesize(`${entry.id}-${safeVoice}-${Date.now().toString(36)}`, speechText(entry), voiceId);
			// The entry may have been archived or deleted while this ran.
			const live = this.db.prepare('SELECT 1 FROM entries WHERE id = ? AND deleted_at IS NULL AND archived_at IS NULL').get(entry.id);
			if (!live) {
				await rm(path.join(this.audioDir, audio.file), { force: true });
				return false;
			}
			this.db.prepare(`INSERT INTO entry_audio (entry_id, voice, file, bytes, sha256, error, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)
				ON CONFLICT(entry_id, voice) DO UPDATE SET file = excluded.file, bytes = excluded.bytes, sha256 = excluded.sha256, error = NULL, created_at = excluded.created_at`)
				.run(entry.id, voiceId, audio.file, audio.bytes, audio.sha256, now());
			if (old?.file) await rm(path.join(this.audioDir, old.file), { force: true });
			this.touch(entry.id);
			return true;
		} catch (err) {
			this.log.error(`audio for entry ${entry.id} (${voiceId}): ${err.message}`);
			this.db.prepare(`INSERT INTO entry_audio (entry_id, voice, file, bytes, sha256, error, created_at) VALUES (?, ?, NULL, NULL, NULL, ?, ?)
				ON CONFLICT(entry_id, voice) DO UPDATE SET error = excluded.error`).run(entry.id, voiceId, err.message, now());
			return false;
		}
	}

	/** Remakes one entry's audio in every voice (after a change of pace, say). */
	async remakeAudio(entry) {
		let made = 0;
		for (const voice of this.tts.voicesFor?.(entry) ?? this.tts.voiceList()) if (await this.makeAudio(entry, voice.id)) made++;
		return made;
	}

	/** Drops a voice's audio from every entry, after the voice was removed. */
	async removeVoiceAudio(voiceId) {
		const rows = this.db.prepare('SELECT entry_id, file FROM entry_audio WHERE voice = ?').all(voiceId);
		for (const row of rows) if (row.file) await rm(path.join(this.audioDir, row.file), { force: true });
		this.db.prepare('DELETE FROM entry_audio WHERE voice = ?').run(voiceId);
		for (const row of rows) this.touch(row.entry_id);
		return rows.length;
	}

	/** Removes all of an entry's audio files and records. */
	async dropAudio(entryId) {
		for (const row of this.db.prepare('SELECT file FROM entry_audio WHERE entry_id = ?').all(entryId)) {
			if (row.file) await rm(path.join(this.audioDir, row.file), { force: true });
		}
		this.db.prepare('DELETE FROM entry_audio WHERE entry_id = ?').run(entryId);
	}

	/** Marks an entry changed, so the app's next sync picks it up. */
	touch(entryId) {
		this.db.prepare('UPDATE entries SET updated_at = ? WHERE id = ?').run(now(), entryId);
	}

	/** When the default voice changes, older apps (which only know one audio file) re-download. */
	touchAll() {
		this.db.prepare('UPDATE entries SET updated_at = ? WHERE deleted_at IS NULL').run(now());
	}

	async deleteEntry(id) {
		const entry = this.db.prepare('SELECT * FROM entries WHERE id = ? AND deleted_at IS NULL').get(id);
		if (!entry) return false;
		await this.dropAudio(id);
		// Kept as a tombstone so the app removes its cached copy on the next sync.
		this.db.prepare("UPDATE entries SET deleted_at = ?, updated_at = ?, body = '', refs = NULL WHERE id = ?").run(now(), now(), id);
		return true;
	}

	/** Forgets an email so the next run reads it again. */
	retryMessage(gmailId) {
		return this.db.prepare('DELETE FROM messages WHERE gmail_id = ?').run(gmailId).changes > 0;
	}
}
