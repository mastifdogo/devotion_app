// Keeps the server small: entries older than the configured number of days
// are written to the backup export (a text file and the MP3s, in an archive
// folder next to the backups) and then reduced on the server to their title,
// date and summary.
//
// The export is the one set on the Backup tab and is reached the same way,
// with the server's own NFS client (nfs.js), so nothing is mounted.
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { now } from './db.js';

export class ArchiveError extends Error {
	constructor(message, status = 502) {
		super(message);
		this.name = 'ArchiveError';
		this.status = status;
	}
}

/** A name that is safe as one path component on any NAS. */
export function safeName(text, max = 60) {
	const cleaned = String(text).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ._-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|[. ]+$/g, '');
	return cleaned.slice(0, max).trim() || 'untitled';
}

/** The folder setting as path components, each made safe. */
export function folderParts(folder) {
	return String(folder || '').split(/[\\/]+/).map((p) => p.trim()).filter((p) => p && p !== '.' && p !== '..').map((p) => safeName(p));
}

export function entryText(entry) {
	const head = [entry.kind === 'lesson' && entry.lesson_number ? `Lesson ${entry.lesson_number}: ${entry.title}` : entry.title, entry.entry_date, entry.scripture].filter(Boolean).join('\n');
	const source = [entry.source_subject && `Email: ${entry.source_subject}`, entry.source_from && `From: ${entry.source_from}`, entry.received_at && `Received: ${entry.received_at}`].filter(Boolean).join('\n');
	return [head, entry.summary && `Summary: ${entry.summary}`, entry.body, source].filter(Boolean).join('\n\n') + '\n';
}

// The folder under the backups' folder that archived entries go to.
export const ARCHIVE_FOLDER = 'archive';
// Settings of the SMB share the archive used to go to (removed at startup).
const OLD_SMB = ['smb_share', 'smb_folder', 'smb_username', 'smb_password', 'smb_domain'];

export class Archiver {
	constructor({ db, settings, audioDir, backups, log = console }) {
		Object.assign(this, { db, settings, audioDir, backups, log });
		this.running = false;
		this.status = { last_run: null, last_error: null, archived: 0 };
		this.dropOldSmb();
	}

	/**
	 * The archive used to go to an SMB share of its own. A server that had one
	 * set forgets it (the password included) and keeps archiving, now to the
	 * backup export.
	 */
	dropOldSmb() {
		const usedSmb = this.settings.get('smb_share') !== '';
		for (const key of OLD_SMB) this.settings.set(key, '');
		if (usedSmb) {
			this.settings.set('archive', 'on');
			this.log.info?.('archive: the SMB share is no longer used; old entries now go to the backup export');
		}
	}

	/** Switched on, and there is a backup export to write to. */
	configured() {
		return this.settings.get('archive') === 'on' && Boolean(this.backups?.configured());
	}

	/** For the admin page: whether it is on, whether it can run, and where entries go. */
	where() {
		const on = this.settings.get('archive') === 'on';
		const exportSet = Boolean(this.backups?.configured());
		return { on, export_set: exportSet, configured: on && exportSet, folder: exportSet ? `${this.backups.nfsLabel().replace(/\/$/, '')}/${ARCHIVE_FOLDER}` : null };
	}

	days() {
		return Math.max(1, Number(this.settings.get('archive_days')) || 30);
	}

	/** The archive's folder in the export, as path components. */
	folder() {
		return [...this.backups.folder(), ARCHIVE_FOLDER];
	}

	due() {
		const cutoff = new Date(Date.now() - this.days() * 86400000).toISOString();
		return this.db.prepare('SELECT * FROM entries WHERE deleted_at IS NULL AND archived_at IS NULL AND COALESCE(received_at, created_at) < ? ORDER BY id').all(cutoff);
	}

	/** Archives every entry that is due. Returns how many were moved. */
	async runOnce() {
		if (!this.configured() || this.running) return 0;
		const due = this.due();
		if (!due.length) {
			this.status = { last_run: now(), last_error: null, archived: 0 };
			return 0;
		}
		this.running = true;
		let moved = 0;
		try {
			// One connection for the whole run.
			await this.backups.nfs(async (c) => {
				for (const entry of due) {
					await this.archiveEntry(c, entry);
					moved++;
				}
			});
			this.status = { last_run: now(), last_error: null, archived: moved };
			return moved;
		} catch (err) {
			this.log.error('archive:', err.message);
			this.status = { last_run: now(), last_error: err.message, archived: moved };
			throw err;
		} finally {
			this.running = false;
		}
	}

	/** Writes one entry to the export and, once every file is there in full, strips it on the server. */
	async archiveEntry(c, entry) {
		const date = (entry.received_at || entry.created_at).slice(0, 10);
		const parts = [...this.folder(), date.slice(0, 4), date.slice(5, 7)];
		const rel = parts.join('/');
		const label = entry.kind === 'lesson' && entry.lesson_number ? `Lesson ${entry.lesson_number} ${entry.title}` : entry.title;
		const base = `${date}_${entry.id}_${safeName(label, 50).replace(/ /g, '-')}`;
		const dir = await mkdtemp(path.join(tmpdir(), 'devotion-archive-'));
		try {
			const text = path.join(dir, 'entry.txt');
			await writeFile(text, entryText(entry));
			const files = [{ local: text, remote: `${base}.txt`, size: (await stat(text)).size }];
			// Every voice the entry was made in, named after the voice.
			const audio = this.db.prepare('SELECT voice, file FROM entry_audio WHERE entry_id = ? AND file IS NOT NULL ORDER BY voice').all(entry.id);
			for (const a of audio) {
				const local = path.join(this.audioDir, path.basename(a.file));
				const info = await stat(local).catch(() => null);
				if (info) files.push({ local, remote: `${base}_${safeName(a.voice || 'audio', 40).replace(/ /g, '-')}.mp3`, size: info.size });
			}
			const fh = await c.mkdirp(rel);
			for (const f of files) {
				// Under a temporary name first, so a half-written file never looks complete.
				const tmp = `.${f.remote}.tmp`;
				await c.removeTree(fh, tmp);
				await c.upload(fh, tmp, f.local);
				await c.removeTree(fh, f.remote);
				await c.rename(fh, tmp, fh, f.remote);
			}
			// Nothing is removed from the server until the export lists each file at its full size.
			for (const f of files) {
				const got = await c.lookup(fh, f.remote);
				if (!got || got.attr.size !== f.size) throw new ArchiveError(`Could not archive "${entry.title}": ${f.remote} did not arrive in full.`);
			}
			for (const a of audio) await rm(path.join(this.audioDir, path.basename(a.file)), { force: true });
			this.db.prepare('DELETE FROM entry_audio WHERE entry_id = ?').run(entry.id);
			const t = now();
			this.db.prepare("UPDATE entries SET body = '', archived_at = ?, archive_path = ?, updated_at = ? WHERE id = ?")
				.run(t, `${rel}/${base}.txt`, t, entry.id);
			this.log.info(`archived entry ${entry.id} to ${rel}/${base}`);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
}
