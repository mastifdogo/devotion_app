// Backups to an NFS export (NFSv4.2), against the fake NFS server in fake-nfs.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startFakeNfs } from './fake-nfs.js';
import { withNfs } from '../src/nfs.js';
import { openDb, now } from '../src/db.js';
import { Settings } from '../src/settings.js';
import { Backups, takePendingRestore } from '../src/backup.js';

const quiet = { info() {}, error() {} };

async function setup(t, { minor, secure } = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), 'devotion-nfs-'));
	const exp = path.join(dir, 'server', 'mnt', 'tank', 'backups');
	const data = path.join(dir, 'data');
	mkdirSync(exp, { recursive: true });
	const srv = await startFakeNfs(path.join(dir, 'server'), { minor, secure });
	const prev = { port: process.env.DEVOTION_NFS_PORT, resv: process.env.DEVOTION_NFS_RESERVED_PORT };
	process.env.DEVOTION_NFS_PORT = String(srv.port);
	const db = openDb(data);
	const settings = new Settings(db, {});
	const exits = [];
	const backups = new Backups({ db, settings, dataDir: data, exit: (c) => exits.push(c), log: quiet });
	t.after(async () => {
		for (const [k, v] of [['DEVOTION_NFS_PORT', prev.port], ['DEVOTION_NFS_RESERVED_PORT', prev.resv]]) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		try { db.close(); } catch {}
		await srv.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const useNfs = (extra = {}) => settings.applyForm({ backup_target: 'nfs', backup_nfs_server: '127.0.0.1', backup_nfs_export: '/mnt/tank/backups', backup_nfs_folder: 'devotion/nightly', backup_nfs_uid: '3000', backup_nfs_gid: '3001', ...extra });
	return { dir, exp, data, db, settings, srv, backups, exits, useNfs };
}

test('NFS: settings are checked', async (t) => {
	const { settings, backups, useNfs } = await setup(t);
	assert.equal(backups.target(), 'smb');
	useNfs({ backup_nfs_export: '/mnt/tank/backups/' });
	assert.equal(backups.target(), 'nfs');
	assert.equal(settings.get('backup_nfs_export'), '/mnt/tank/backups');
	assert.equal(backups.nfsLabel(), '127.0.0.1:/mnt/tank/backups/devotion/nightly');
	assert.deepEqual(backups.nfsTarget(), { server: '127.0.0.1', export: '/mnt/tank/backups', uid: 3000, gid: 3001 });
	assert.equal(backups.configured(), true);
	// Bad values are not saved; the good ones stay.
	settings.applyForm({ backup_target: 'ftp', backup_nfs_server: 'bad host!', backup_nfs_export: 'tank/backups', backup_nfs_uid: '-1', backup_nfs_gid: '1.5' });
	assert.equal(settings.get('backup_target'), 'nfs');
	assert.equal(settings.get('backup_nfs_server'), '127.0.0.1');
	assert.equal(settings.get('backup_nfs_export'), '/mnt/tank/backups');
	assert.equal(settings.get('backup_nfs_uid'), '3000');
	assert.equal(settings.get('backup_nfs_gid'), '3001');
	// The folder can't climb out of the export.
	settings.applyForm({ backup_nfs_folder: '../../etc' });
	assert.equal(backups.nfsLabel(), '127.0.0.1:/mnt/tank/backups/etc');
	// Back to SMB: the SMB settings are used again.
	settings.applyForm({ backup_target: 'smb' });
	assert.equal(backups.configured(), false);
	settings.applyForm({ backup_target: 'nfs', backup_nfs_server: '' });
	assert.equal(backups.configured(), false);
	await assert.rejects(backups.test(), /NFS server and the export path first/);
});

test('NFS: tests the export, backs up, keeps the newest, and restores', async (t) => {
	const { exp, data, db, srv, backups, exits, useNfs } = await setup(t);
	useNfs({ backup_keep: '2' });
	const r = await backups.test();
	assert.equal(r.ok, true);
	assert.match(r.folder, /^127\.0\.0\.1:\/mnt\/tank\/backups\/devotion\/nightly, [\d.]+ GiB free/);
	const folder = path.join(exp, 'devotion', 'nightly');
	assert.deepEqual(readdirSync(folder), []); // the probe is gone
	assert.ok(srv.uids.includes(3000));
	assert.deepEqual(await backups.list(), []);

	db.prepare('INSERT INTO profiles (name, name_key, created_at) VALUES (?, ?, ?)').run('Maria', 'maria', now());
	const first = await backups.runOnce();
	assert.match(first.last_file, /^127\.0\.0\.1:\/mnt\/tank\/backups\/devotion\/nightly\/devotion-\d{4}-\d{2}-\d{2}_\d{6}\.db\.gz$/);
	assert.deepEqual(readdirSync(folder).filter((n) => n.startsWith('.')), []); // no temporary file left

	// Old ones beyond "keep" are removed, newest kept; other files are left alone.
	writeFileSync(path.join(folder, 'devotion-2020-01-01_000000.db.gz'), 'old');
	writeFileSync(path.join(folder, 'devotion-2020-01-02_000000.db.gz'), 'old');
	writeFileSync(path.join(folder, 'readme.txt'), 'mine');
	await new Promise((res) => setTimeout(res, 1100)); // a new name (names have seconds)
	db.prepare('INSERT INTO profiles (name, name_key, created_at) VALUES (?, ?, ?)').run('Sam', 'sam', now());
	const second = await backups.runOnce();
	assert.equal(second.removed, 2);
	assert.equal(readdirSync(folder).length, 3);
	assert.ok(existsSync(path.join(folder, 'readme.txt')));
	const list = await backups.list();
	assert.equal(list.length, 2);
	assert.ok(list[0].name > list[1].name);
	assert.ok(list[0].bytes > 0);

	await assert.rejects(backups.restore('devotion-2019-01-01_000000.db.gz'), /no longer on/);
	writeFileSync(path.join(folder, 'devotion-2019-02-02_000000.db.gz'), 'not gzip');
	await assert.rejects(backups.restore('devotion-2019-02-02_000000.db.gz'), /damaged/);
	const older = list[1].name;
	assert.deepEqual(await backups.restore(older), { ok: true, name: older });
	backups.restartSoon();
	await new Promise((res) => setTimeout(res, 600));
	assert.deepEqual(exits, [75]);
	db.close();
	assert.equal(takePendingRestore(data, quiet), true);
	const restored = openDb(data);
	assert.deepEqual(restored.prepare('SELECT name FROM profiles ORDER BY name').all().map((x) => x.name), ['Maria']);
	restored.close();
	// Every session was ended.
	assert.ok(srv.sessions.created >= 5);
	assert.equal(srv.sessions.destroyed, srv.sessions.created);
});

test('NFS: large files, folders and paging', async (t) => {
	const { exp, dir } = await setup(t);
	const big = Buffer.alloc(50_000);
	for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 251;
	const src = path.join(dir, 'big.bin');
	writeFileSync(src, big);
	await withNfs({ server: '127.0.0.1', export: '/mnt/tank/backups', uid: 1, gid: 1 }, async (c) => {
		const d = await c.mkdirp('devotion/nightly');
		await c.upload(d, 'a.bin', src);
		await c.upload(d, 'a.bin', src); // replaces rather than grows
		for (let i = 0; i < 6; i++) await c.upload(d, `note-${i}.txt`, src);
		assert.equal((await c.readdir(d)).length, 7);
		const back = path.join(dir, 'back.bin');
		await c.download((await c.lookup(d, 'a.bin')).fh, back, 'a.bin');
		assert.deepEqual(readFileSync(back), big);
		await c.removeTree(d, 'missing'); // nothing to do
	});
	assert.deepEqual(readFileSync(path.join(exp, 'devotion/nightly/a.bin')), big);
});

test('NFS: a wrong export, a server without NFS 4.2, and no server', async (t) => {
	const a = await setup(t);
	a.useNfs({ backup_nfs_export: '/mnt/nope' });
	await assert.rejects(a.backups.test(), /no export \/mnt\/nope on the server/);
	const b = await setup(t, { minor: 1 });
	b.useNfs();
	await assert.rejects(b.backups.test(), /doesn't offer NFS 4\.2/);
	const c = await setup(t);
	c.useNfs();
	process.env.DEVOTION_NFS_PORT = '1'; // nothing listens on port 1
	await assert.rejects(c.backups.test(), /refused the connection/);
});

// Whether this test run may open reserved ports (root, or CAP_NET_BIND_SERVICE).
function canBindReserved() {
	return new Promise((resolve) => {
		const srv = net.createServer();
		srv.once('error', () => resolve(false));
		srv.listen(0, '127.0.0.1', () => {
			const c = net.connect({ host: '127.0.0.1', port: srv.address().port, localPort: 1000 + Math.floor(Math.random() * 23) });
			c.once('connect', () => (c.destroy(), srv.close(), resolve(true)));
			c.once('error', (e) => (srv.close(), resolve(e.code === 'EADDRINUSE')));
		});
	});
}

test('NFS: connects from a reserved port, as servers expect', async (t) => {
	const { srv, backups, useNfs } = await setup(t, { secure: true });
	useNfs();
	if (!(await canBindReserved())) {
		await assert.rejects(backups.test(), /not permitted.*CAP_NET_BIND_SERVICE/);
		return;
	}
	const r = await backups.test();
	assert.doesNotMatch(r.folder, /ordinary port/);
	assert.ok(srv.ports.length > 0 && srv.ports.every((p) => p >= 665 && p <= 1023), String(srv.ports));
});

test('NFS: without a reserved port', async (t) => {
	const a = await setup(t, { secure: true });
	a.useNfs();
	process.env.DEVOTION_NFS_RESERVED_PORT = '0';
	await assert.rejects(a.backups.test(), /not permitted.*allow non-root mounts on the NAS/);
	assert.ok(a.srv.ports.every((p) => p >= 1024));
	// A server that allows non-root mounts takes it, and the test says so.
	const b = await setup(t);
	b.useNfs();
	process.env.DEVOTION_NFS_RESERVED_PORT = '0';
	const r = await b.backups.test();
	assert.match(r.folder, /ordinary port.*non-root mounts/);
});
