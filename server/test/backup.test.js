// Backups of the database: names, checking a downloaded database, swapping a
// restored one in, the schedule, and forgetting the SMB backups of earlier
// versions. Backing up to an NFS export itself is in nfs.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Settings } from '../src/settings.js';
import { Backups, backupName, checkDatabase } from '../src/backup.js';

const quiet = { info() {}, error() {} };

function setup(t, before = () => {}) {
	const dir = mkdtempSync(path.join(tmpdir(), 'devotion-backup-test-'));
	const data = path.join(dir, 'data');
	const db = openDb(data);
	t.after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
	const settings = new Settings(db, {});
	before(settings);
	const backups = new Backups({ db, settings, dataDir: data, log: quiet });
	return { dir, data, db, settings, backups };
}

test('backup names, and checking a database', (t) => {
	assert.equal(backupName(new Date('2026-11-16T03:04:05.678Z')), 'devotion-2026-11-16_030405.db.gz');
	const { dir, data } = setup(t);
	assert.equal(checkDatabase(path.join(data, 'devotion.db')), null);
	writeFileSync(path.join(dir, 'junk'), 'hello');
	assert.match(checkDatabase(path.join(dir, 'junk')), /not a database|damaged/);
});

test('nothing set up: no backup, and the page says so', async (t) => {
	const { backups } = setup(t);
	assert.equal(backups.configured(), false);
	assert.deepEqual(await backups.list(), []);
	await assert.rejects(backups.runOnce(), /NFS export first/);
	await assert.rejects(backups.restore('devotion-2026-11-16_030405.db.gz'), /NFS export first/);
	await assert.rejects(backups.restore('../../etc/passwd'), /not the name of a backup/);
	assert.equal(backups.view().configured, false);
	assert.equal(backups.view().smb_dropped, false);
});

test('a server that backed up to an SMB share forgets it and says so', (t) => {
	const old = { backup_smb_share: '//nas/backups', backup_smb_folder: 'Devotion backups', backup_smb_username: 'me', backup_smb_password: 'pw', backup_smb_domain: 'HOME', backup_times: '03:00', backup_keep: '5' };
	const { db, settings, backups } = setup(t, (s) => { for (const [k, v] of Object.entries(old)) s.set(k, v); });
	const left = db.prepare("SELECT key FROM settings WHERE key LIKE 'backup_smb_%' OR key = 'backup_target'").all();
	assert.deepEqual(left, []); // the password included
	assert.equal(backups.configured(), false);
	assert.equal(backups.view().smb_dropped, true);
	// The schedule and the number to keep stay.
	assert.equal(settings.get('backup_times'), '03:00');
	assert.equal(settings.get('backup_keep'), '5');
	// The form can't bring them back.
	settings.applyForm({ backup_smb_share: '//nas/x', backup_target: 'smb' });
	assert.equal(settings.get('backup_smb_share'), '');
	assert.equal(settings.publicView().backup_smb_password_set, undefined);
	// Once an export is set, the note goes.
	settings.applyForm({ backup_nfs_server: 'nas.local', backup_nfs_export: '/mnt/tank/backups' });
	assert.equal(backups.view().smb_dropped, false);
});

test('a server that already backed up to NFS keeps it, with no note', (t) => {
	const { settings, backups } = setup(t, (s) => {
		s.set('backup_target', 'nfs'); s.set('backup_smb_share', '//nas/old');
		s.set('backup_nfs_server', 'nas.local'); s.set('backup_nfs_export', '/mnt/tank/backups');
	});
	assert.equal(backups.configured(), true);
	assert.equal(backups.view().smb_dropped, false);
	assert.equal(settings.get('backup_smb_share'), '');
});

test('scheduled backups run at the set times, not when the schedule is first saved', async (t) => {
	const { settings, backups } = setup(t);
	settings.applyForm({ backup_nfs_server: 'nas.local', backup_nfs_export: '/mnt/tank/backups', backup_times: '3:00', timezone: 'UTC' });
	// No NAS here: only whether a backup is started is checked.
	const started = [];
	backups.runOnce = async () => { started.push(1); backups.status.last_file = 'x'; };
	assert.equal(settings.get('backup_times'), '03:00');
	assert.equal(await backups.tick(new Date('2026-11-16T14:00:00Z')), false); // only remembers where it is
	assert.equal(await backups.tick(new Date('2026-11-16T20:00:00Z')), false);
	assert.equal(await backups.tick(new Date('2026-11-17T03:00:30Z')), true);
	assert.equal(await backups.tick(new Date('2026-11-17T03:01:00Z')), false);
	assert.equal(started.length, 1);
	assert.ok(backups.view().last_file);
	settings.applyForm({ backup_times: '' });
	assert.equal(settings.get('backup_times'), '');
	assert.equal(await backups.tick(new Date('2026-11-18T03:00:30Z')), false);
	settings.applyForm({ backup_times: 'nonsense', backup_keep: '0' });
	assert.equal(settings.get('backup_times'), '');
	assert.equal(settings.get('backup_keep'), '14');
});
