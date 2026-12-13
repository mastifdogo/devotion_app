// Backups of the server's database to an NFS export: on a schedule (times
// of day, like the mail check) or from the admin page, keeping the newest
// few. The export is reached with the server's own NFSv4.2 client (nfs.js),
// which mounts nothing, so it works in an unprivileged container.
// The database holds the entries, profiles, highlights and comments, and the
// settings (including the Gmail and API keys), so the backup is everything
// needed to rebuild a server; audio, voices, Bibles and wallpapers are made
// or downloaded again.
//
// Restoring downloads a backup, checks it is a Devotion database, and leaves
// it next to the live one; the server then restarts and swaps it in before
// opening anything (see takePendingRestore).
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createGunzip, createGzip } from 'node:zlib';
import { ArchiveError, folderParts } from './archive.js';
import { now } from './db.js';
import { NF4REG, usedReservedPort, withNfs } from './nfs.js';
import { latestSlot, nextSlot, parseTimes } from './schedule.js';

const NFS = 'backup_nfs_';
// Settings of the SMB backups this server no longer makes (removed at startup).
const OLD_SMB = ['backup_target', 'backup_smb_share', 'backup_smb_folder', 'backup_smb_username', 'backup_smb_password', 'backup_smb_domain'];
const NAME = /^devotion-(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})\.db\.gz$/;
const RESTORE_FILE = 'devotion.db.restore';

/** "devotion-2026-11-16_031500.db.gz" for that moment (UTC). */
export function backupName(date = new Date()) {
	const iso = date.toISOString();
	return `devotion-${iso.slice(0, 10)}_${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}.db.gz`;
}

/** True when the file is an SQLite database with this server's tables and passes its own check. */
export function checkDatabase(file) {
	let db;
	try {
		db = new DatabaseSync(file, { readOnly: true });
		const ok = db.prepare('PRAGMA integrity_check').get();
		if (Object.values(ok)[0] !== 'ok') return 'the database is damaged';
		const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
		for (const t of ['settings', 'entries', 'profiles', 'annotations']) if (!tables.has(t)) return `it has no ${t} table, so it is not a Devotion backup`;
		return null;
	} catch (err) {
		return `it is not a database (${err.message})`;
	} finally {
		db?.close();
	}
}

/**
 * Called at startup before the database is opened: a restore staged by the
 * admin page replaces the live database, which is kept as devotion.db.before-restore.
 * Returns true when it swapped.
 */
export function takePendingRestore(dataDir, log = console) {
	const staged = path.join(dataDir, RESTORE_FILE);
	if (!existsSync(staged)) return false;
	const live = path.join(dataDir, 'devotion.db');
	const old = path.join(dataDir, 'devotion.db.before-restore');
	rmSync(old, { force: true });
	if (existsSync(live)) renameSync(live, old);
	// The old database's write-ahead log belongs to it, not to the restored one.
	for (const ext of ['-wal', '-shm']) {
		if (existsSync(live + ext)) renameSync(live + ext, old + ext);
	}
	renameSync(staged, live);
	log.info?.('restored the database from a backup; the previous one is devotion.db.before-restore');
	return true;
}

export class Backups {
	constructor({ db, settings, dataDir, exit = (code) => process.exit(code), log = console }) {
		Object.assign(this, { db, settings, dataDir, exit, log });
		this.running = false;
		this.status = { last_run: null, last_error: null, last_file: null };
		this.timer = null;
		this.dropOldSmb();
	}

	/**
	 * Backups used to go to an SMB share too. A server that backed up there
	 * forgets those settings (the password included) and says so on the
	 * Backup tab until an NFS export is set.
	 */
	dropOldSmb() {
		const usedSmb = this.settings.get('backup_smb_share') !== '' && this.settings.get('backup_target') !== 'nfs';
		for (const key of OLD_SMB) this.settings.set(key, '');
		if (usedSmb) {
			this.settings.set('backup_old_smb', '1');
			this.log.info?.('backup: backups to an SMB share are no longer made; set an NFS export on the Backup tab');
		}
	}

	configured() {
		return this.settings.get(NFS + 'server') !== '' && this.settings.get(NFS + 'export') !== '';
	}

	times() {
		return parseTimes(this.settings.get('backup_times')) || [];
	}

	keep() {
		return Math.min(365, Math.max(1, Number(this.settings.get('backup_keep')) || 14));
	}

	folder() {
		return folderParts(this.settings.get(NFS + 'folder'));
	}

	/** The export and the ids the files are written as (a Mapall user on the NAS overrides them). */
	nfsTarget() {
		const id = (key) => {
			const n = Number(this.settings.get(NFS + key));
			return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : 990;
		};
		return { server: this.settings.get(NFS + 'server'), export: this.settings.get(NFS + 'export'), uid: id('uid'), gid: id('gid') };
	}

	/** "nas.local:/mnt/tank/backups/devotion", for messages. */
	nfsLabel() {
		const t = this.nfsTarget();
		const rel = this.folder().join('/');
		return `${t.server}:${t.export}${rel ? `${t.export.endsWith('/') ? '' : '/'}${rel}` : ''}`;
	}

	/** Runs fn with a connection to the export; its errors become messages for the admin page. */
	async nfs(fn) {
		try {
			return await withNfs(this.nfsTarget(), fn);
		} catch (err) {
			if (err instanceof ArchiveError) throw err;
			// A server that only takes reserved ports refuses another with "not permitted" or rejected credentials.
			const hint = usedReservedPort() === false && /not permitted|credentials rejected|too weak/.test(err.message)
				? ' The server could only connect from an ordinary port (its service lacks CAP_NET_BIND_SERVICE): update the server, or allow non-root mounts on the NAS.'
				: '';
			throw new ArchiveError(`${this.nfsLabel()}: ${err.message}.${hint}`);
		}
	}

	/** For the admin page. */
	view() {
		const times = this.times();
		const tz = this.settings.get('timezone');
		return {
			...this.status,
			configured: this.configured(),
			// Backed up to an SMB share before those were removed, and no NFS export is set yet.
			smb_dropped: !this.configured() && this.settings.get('backup_old_smb') === '1',
			running: this.running,
			next: this.configured() && times.length ? nextSlot(new Date(), times, tz) : null,
		};
	}

	start() {
		this.timer = setInterval(() => this.tick().catch((err) => this.log.error('backup:', err.message)), 30_000);
		this.timer.unref?.();
	}

	stop() {
		clearInterval(this.timer);
	}

	/** Backs up when a scheduled time has passed since the last scheduled backup. */
	async tick(at = new Date()) {
		const times = this.times();
		if (!this.configured() || !times.length || this.running) return false;
		const slot = latestSlot(at, times, this.settings.get('timezone'));
		const last = this.settings.get('backup_last_slot');
		if (slot === last) return false;
		this.settings.set('backup_last_slot', slot);
		// The first time a schedule is seen it only remembers where it is, so
		// saving the settings at 14:00 does not start a backup for 03:00.
		if (!last) return false;
		await this.runOnce();
		return true;
	}

	/** Checks the export can be reached and written to. */
	async test() {
		if (!this.configured()) throw new ArchiveError('Enter the NFS server and the export path first.', 400);
		const dir = await mkdtemp(path.join(tmpdir(), 'devotion-nfs-test-'));
		try {
			const probe = path.join(dir, 'probe');
			await writeFile(probe, 'ok');
			const free = await this.nfs(async (c) => {
				const fh = await c.mkdirp(this.folder().join('/'));
				await c.upload(fh, '.devotion-write-test', probe);
				await c.remove(fh, '.devotion-write-test');
				return c.freeBytes(fh).catch(() => null);
			});
			const port = usedReservedPort() === false ? ' (connected from an ordinary port, so the NAS has to allow non-root mounts)' : '';
			return { ok: true, folder: `${this.nfsLabel()}${free !== null ? `, ${(free / 1024 ** 3).toFixed(1)} GiB free` : ''}${port}` };
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	/** The backups in a folder of the export, newest first. */
	async listNfs() {
		return this.nfs(async (c) => {
			const fh = await c.walk(this.folder().join('/'));
			if (!fh) return [];
			const found = [];
			for (const e of await c.readdir(fh)) {
				const n = e.attr.type === NF4REG && NAME.exec(e.name);
				if (n) found.push({ name: e.name, bytes: e.attr.size, created_at: `${n[1]}T${n[2]}:${n[3]}:${n[4]}Z` });
			}
			return found.sort((a, b) => b.name.localeCompare(a.name));
		});
	}

	/** Uploads under a temporary name and renames it, so a half-written backup never looks complete. */
	async putNfs(gz, name, size) {
		await this.nfs(async (c) => {
			const fh = await c.mkdirp(this.folder().join('/'));
			const tmp = `.${name}.tmp`;
			await c.removeTree(fh, tmp);
			await c.upload(fh, tmp, gz);
			// A backup started in the same second (by hand, twice) replaces the first.
			await c.removeTree(fh, name);
			await c.rename(fh, tmp, fh, name);
			const got = await c.lookup(fh, name);
			if (!got || got.attr.size !== size) throw new ArchiveError(`The backup did not arrive on ${this.nfsLabel()}.`);
		});
	}

	async list() {
		if (!this.configured()) return [];
		return this.listNfs();
	}

	/** Makes one backup now, then removes the oldest beyond the number to keep. */
	async runOnce() {
		if (!this.configured()) throw new ArchiveError('Enter and save the NFS export first.', 409);
		if (this.running) throw new ArchiveError('A backup is already running.', 409);
		this.running = true;
		const dir = await mkdtemp(path.join(tmpdir(), 'devotion-backup-'));
		try {
			const snapshot = path.join(dir, 'devotion.db');
			// A consistent copy of the live database, safe while the server keeps writing.
			this.db.prepare('VACUUM INTO ?').run(snapshot);
			const name = backupName();
			const gz = path.join(dir, name);
			await streamPipeline(createReadStream(snapshot), createGzip({ level: 6 }), createWriteStream(gz));
			const size = (await stat(gz)).size;
			await this.putNfs(gz, name, size);
			const removed = await this.prune().catch((err) => {
				this.log.error('backup: removing old backups:', err.message);
				return 0;
			});
			this.status = { last_run: now(), last_error: null, last_file: `${this.nfsLabel()}/${name}`, bytes: size, removed };
			this.log.info(`backup: ${name} (${size} bytes) saved to the NFS export`);
			return this.status;
		} catch (err) {
			this.status = { ...this.status, last_run: now(), last_error: err.message };
			this.log.error('backup:', err.message);
			throw err;
		} finally {
			this.running = false;
			await rm(dir, { recursive: true, force: true });
		}
	}

	/** Deletes the oldest backups beyond the number to keep. Only names this server makes are touched. */
	async prune() {
		const all = await this.list();
		const old = all.slice(this.keep());
		if (!old.length) return 0;
		await this.nfs(async (c) => {
			const fh = await c.walk(this.folder().join('/'));
			if (fh) for (const b of old) await c.remove(fh, b.name);
		});
		return old.length;
	}

	/**
	 * Downloads a backup, checks it, stages it for the next start and restarts
	 * the server (systemd starts it again). The current database is kept as
	 * devotion.db.before-restore.
	 */
	async restore(name) {
		if (!NAME.test(String(name))) throw new ArchiveError('That is not the name of a backup.', 400);
		if (!this.configured()) throw new ArchiveError('Enter and save the NFS export first.', 409);
		if (this.running) throw new ArchiveError('A backup is running; try again when it has finished.', 409);
		this.running = true;
		const dir = await mkdtemp(path.join(tmpdir(), 'devotion-restore-'));
		try {
			const gz = path.join(dir, name);
			await this.nfs(async (c) => {
				const fh = await c.walk(this.folder().join('/'));
				const e = fh && (await c.lookup(fh, name));
				if (!e || e.attr.type !== NF4REG) throw new ArchiveError(`${name} is no longer on ${this.nfsLabel()}.`, 404);
				await c.download(e.fh, gz, name);
			});
			const file = path.join(dir, 'devotion.db');
			await streamPipeline(createReadStream(gz), createGunzip(), createWriteStream(file)).catch(() => {
				throw new ArchiveError('The backup file is damaged (it could not be unpacked).', 422);
			});
			const problem = checkDatabase(file);
			if (problem) throw new ArchiveError(`This backup can't be restored: ${problem}.`, 422);
			// Same file system as the live database, so the swap at startup is a rename.
			const staged = path.join(this.dataDir, RESTORE_FILE);
			await streamPipeline(createReadStream(file), createWriteStream(staged, { mode: 0o600 }));
			this.log.info(`backup: ${name} is staged; restarting to restore it`);
			return { ok: true, name };
		} finally {
			this.running = false;
			await rm(dir, { recursive: true, force: true });
		}
	}

	/** Stops the process after the reply is sent; systemd (Restart=on-failure) starts it again. */
	restartSoon() {
		setTimeout(() => this.exit(75), 500).unref?.();
	}
}
