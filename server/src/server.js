// HTTP: the app's API (/api, open to the network the server is on: no login),
// the admin page (/admin, password + session cookie) and Google's OAuth callback.
import http from 'node:http';
import { speechText } from './tts.js';
import { createReadStream, readFileSync } from 'node:fs';
import { createGzip } from 'node:zlib';
import { stat } from 'node:fs/promises';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TOPICS } from './wallpapers.js';
import { wallClock } from './schedule.js';

const source = (name) => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), name), 'utf8');
// The pages are single files. The one script two of them share (which wallpaper a visit gets) is put into each here.
const WALLPICK = `<script>\n${source('wallpick.js')}</script>`;
const page = (name) => Buffer.from(source(name).replace('<!-- wallpick.js -->', () => WALLPICK));
const ADMIN_HTML = page('admin.html');
// Ledger's look (app.css), its sidebar (shell.js) and the theme choice (theme.js), shared by the pages.
const STATIC = {
	'/app.css': { body: Buffer.from(source('static/app.css')), type: 'text/css; charset=utf-8' },
	'/shell.js': { body: Buffer.from(source('static/shell.js')), type: 'text/javascript; charset=utf-8' },
	'/theme.js': { body: Buffer.from(source('static/theme.js')), type: 'text/javascript; charset=utf-8' },
};
const START_HTML = page('start.html');
const READ_HTML = page('read.html');
// Nothing but this server's own pages, scripts and files; never inside another site's frame.
const CSP_REST = "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const PAGE_CSP = `default-src 'self'; ${CSP_REST}`;
const ADMIN_CSP = `default-src 'self'; img-src 'self' https://th.wallhaven.cc; ${CSP_REST}`;
// On every answer: the type is what the server says it is, no framing, and the address is not passed on to other sites.
const SAFE_HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' };
const SESSION_MS = 12 * 60 * 60 * 1000;
// The shortest admin password the admin may choose.
export const MIN_PASSWORD = 4;

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

// Compares hashes, so neither length nor content leaks through timing.
const sameSecret = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function hashPassword(password) {
	const salt = randomBytes(16);
	return `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 32).toString('base64url')}`;
}

export function verifyPassword(password, stored) {
	const [scheme, salt, hash] = String(stored).split('$');
	if (scheme !== 'scrypt' || !salt || !hash) return false;
	const expected = Buffer.from(hash, 'base64url');
	const actual = scryptSync(String(password), Buffer.from(salt, 'base64url'), expected.length || 32);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function parseRefs(text) {
	try {
		const list = JSON.parse(text || '[]');
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

/**
 * One entry as the app sees it. `audio` lists every voice the entry can be
 * heard in; has_audio / audio_bytes / audio_sha256 describe the default voice,
 * for apps from before there was a choice.
 */
export function entryJson(row, audio = [], defaultVoice = '', pinnedVoice = null) {
	const main = audio.find((a) => a.voice === defaultVoice) || audio[0];
	return {
		id: row.id,
		kind: row.kind === 'lesson' ? 'lesson' : 'daily_reading',
		lesson_number: row.lesson_number ?? null,
		title: row.title,
		entry_date: row.entry_date,
		scripture: row.scripture,
		summary: row.summary ?? '',
		body: row.body,
		references: parseRefs(row.refs),
		// Set when this kind of entry is read by a speech API: its voice is the one to play, whatever the listener chose.
		preferred_voice: pinnedVoice && audio.some((a) => a.voice === pinnedVoice) ? pinnedVoice : null,
		// How many characters the voice reads before the body (title, date, reference), for following along.
		speech_offset: row.body ? speechText(row).length - row.body.length : 0,
		has_audio: Boolean(main),
		audio_bytes: main?.bytes ?? 0,
		audio_sha256: main?.sha256 ?? null,
		audio: audio.map((a) => ({ voice: a.voice, bytes: a.bytes, sha256: a.sha256 })),
		source_from: row.source_from,
		source_subject: row.source_subject,
		created_at: row.created_at,
		updated_at: row.updated_at,
		archived: Boolean(row.archived_at),
		deleted: Boolean(row.deleted_at),
	};
}

const COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'none']);

export function annotationJson(row) {
	const out = { id: row.id, entry_id: row.entry_id, start: row.start, end: row.end, color: row.color, comment: row.comment, updated_at: row.updated_at, deleted: Boolean(row.deleted), source: row.source || 'app' };
	if (row.bible_id) Object.assign(out, { bible_id: row.bible_id, book: row.book, chapter: row.chapter });
	return out;
}

/**
 * Checks an annotation sent by the app or the website; returns it cleaned or throws.
 * An entry annotation has an entry_id and character offsets into the entry's body.
 * A Bible annotation has entry_id 0, bible_id, book (0-based) and chapter (1-based),
 * and positions written verse index × 10000 + offset inside that verse's text.
 */
export function parseAnnotation(id, body) {
	const bad = (what) => Object.assign(new Error(`The annotation's ${what} is not valid.`), { status: 400 });
	if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw bad('id');
	const int = (v) => Number.isInteger(v) && v >= 0 && v <= 10_000_000;
	const isBible = body.bible_id != null;
	let bible = { bible_id: null, book: null, chapter: null };
	if (isBible) {
		if (typeof body.bible_id !== 'string' || !/^[a-z0-9]{1,20}$/.test(body.bible_id)) throw bad('bible_id');
		if (!Number.isInteger(body.book) || body.book < 0 || body.book > 200) throw bad('book');
		if (!Number.isInteger(body.chapter) || body.chapter < 1 || body.chapter > 200) throw bad('chapter');
		if (body.entry_id != null && body.entry_id !== 0) throw bad('entry_id');
		bible = { bible_id: body.bible_id, book: body.book, chapter: body.chapter };
	} else if (!Number.isInteger(body.entry_id) || body.entry_id < 1) throw bad('entry_id');
	if (!int(body.start) || !int(body.end) || body.end < body.start) throw bad('range');
	if (!COLORS.has(body.color)) throw bad('color');
	if (typeof body.comment !== 'string' || body.comment.length > 20_000) throw bad('comment');
	const source = body.source === 'web' ? 'web' : 'app';
	// The website's edits are timed by this server; the app's by the phone.
	const time = source === 'web' ? Date.now() : typeof body.updated_at === 'string' ? Date.parse(body.updated_at) : NaN;
	if (Number.isNaN(time)) throw bad('updated_at');
	const base = typeof body.base_updated_at === 'string' && !Number.isNaN(Date.parse(body.base_updated_at)) ? new Date(body.base_updated_at).toISOString() : null;
	return { id, entry_id: isBible ? 0 : body.entry_id, ...bible, start: body.start, end: body.end, color: body.color, comment: body.comment, updated_at: new Date(time).toISOString(), deleted: body.deleted === true ? 1 : 0, source, base };
}

/**
 * Whether an incoming edit replaces the stored one. The app wins every
 * conflict with the website: an app edit always replaces a website edit, and
 * a website edit is refused when the app changed the annotation since the
 * website last saw it. Between two phones (or two browsers) the later edit wins.
 */
export function annotationWins(stored, incoming) {
	if (!stored) return true;
	const storedSource = stored.source || 'app';
	if (incoming.source === 'app') return storedSource === 'web' || incoming.updated_at >= stored.updated_at;
	if (storedSource === 'app') return incoming.base !== null && incoming.base === stored.updated_at;
	return true;
}

/**
 * The visitor's address. In a container the server listens on 127.0.0.1 behind Caddy
 * (deploy/devotion-tls), which puts the visitor's address in X-Forwarded-For, replacing
 * whatever the visitor sent there. So that header counts only on a connection from this
 * machine, and only its last entry; from anywhere else nobody's word is taken for it.
 */
export function clientAddress(req) {
	const direct = req.socket?.remoteAddress || '';
	if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(direct)) return direct;
	const header = req.headers?.['x-forwarded-for'];
	const last = String(Array.isArray(header) ? header[header.length - 1] : header || '').split(',').pop().trim();
	return /^[0-9a-fA-F.:]{2,45}$/.test(last) ? last : direct;
}

/**
 * Who is asking, for counting wrong passwords: the visitor's address (clientAddress;
 * an IPv6 address by its /64, which is what one machine gets).
 */
export function clientKey(address) {
	const a = String(address || '').toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '').replace(/%.*$/, '');
	if (!a.includes(':')) return a;
	const [head, tail = ''] = a.split('::');
	const groups = head ? head.split(':') : [];
	const after = tail ? tail.split(':') : [];
	const full = a.includes('::') ? [...groups, ...Array(Math.max(0, 8 - groups.length - after.length)).fill('0'), ...after] : groups;
	return full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// Wrong passwords from one address: after this many in a row it has to wait, longer each time.
const FREE_GUESSES = 5;
const FIRST_WAIT_MS = 30_000;
const LONGEST_WAIT_MS = 15 * 60_000;

export function createServer({ config, db, settings, gmail, pipeline, tts, updater, voices, bibles, archiver, wallpapers, backups = null, bibleAudio = null, audioDir, log = console, loginDelayMs = 500, clock = () => Date.now() }) {
	const sessions = new Map(); // sid -> expiry
	const guesses = new Map(); // clientKey -> { count, until, seen }
	let lastBackgroundError = null; // shown once by the admin page, then cleared

	const send = (res, status, body, headers = {}) => {
		const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
		res.writeHead(status, {
			'content-type': typeof body === 'string' || Buffer.isBuffer(body) ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
			'cache-control': 'no-store',
			...SAFE_HEADERS,
			...headers,
		});
		res.end(data);
	};

	const readJson = async (req) => {
		if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Send JSON.');
		const chunks = [];
		let size = 0;
		for await (const chunk of req) {
			size += chunk.length;
			if (size > 1_000_000) throw new HttpError(413, 'Too large.');
			chunks.push(chunk);
		}
		if (!size) return {};
		try {
			const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
			return parsed;
		} catch {
			throw new HttpError(400, 'Not valid JSON.');
		}
	};

	// The admin password: fixed by ADMIN_PASSWORD if that is set, otherwise a
	// scrypt hash in the settings. Nobody chooses it in the browser before
	// signing in: the first one is generated on the server (devotion
	// init-admin-password, run by a container's first boot, which puts it in a
	// root-only file), and whoever signs in with a generated one must choose
	// their own before anything else.
	const passwordSet = () => Boolean(config.adminPassword) || settings.get('admin_password_hash') !== '';
	const mustChange = () => !config.adminPassword && settings.get('admin_password_must_change') === '1';
	const passwordOk = (password) => {
		if (typeof password !== 'string') return false;
		if (config.adminPassword) return sameSecret(password, config.adminPassword);
		return verifyPassword(password, settings.get('admin_password_hash'));
	};
	const checkNewPassword = (password) => {
		if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new HttpError(400, `Choose a password of at least ${MIN_PASSWORD} characters.`);
		if (password.length > 200) throw new HttpError(400, 'That password is too long.');
	};
	// Behind an https address (a reverse proxy says so), the cookie is never sent over plain http.
	const cookieFlags = (req) => `HttpOnly; SameSite=Strict; Path=/${String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https' ? '; Secure' : ''}`;
	const startSession = (req, res) => {
		for (const [sid, exp] of sessions) if (exp < Date.now()) sessions.delete(sid);
		const sid = randomBytes(24).toString('base64url');
		sessions.set(sid, Date.now() + SESSION_MS);
		send(res, 200, { ok: true }, { 'set-cookie': `sid=${sid}; ${cookieFlags(req)}; Max-Age=${SESSION_MS / 1000}` });
	};
	// Guessing the password: each wrong one makes the next answer slower, and after five in a row
	// the address waits (30 s, doubling to 15 minutes) before any password of its is looked at again.
	// Checked right before a password is, so sending many guesses at once gains nothing.
	const mayGuess = (req) => {
		const g = guesses.get(clientKey(clientAddress(req)));
		const wait = g ? g.until - clock() : 0;
		if (wait <= 0) return;
		const text = wait > 90_000 ? `${Math.ceil(wait / 60_000)} minutes` : `${Math.ceil(wait / 1000)} seconds`;
		throw Object.assign(new HttpError(429, `Too many wrong passwords from this address. Try again in ${text}.`), { headers: { 'retry-after': String(Math.ceil(wait / 1000)) } });
	};
	const wrongGuess = async (req) => {
		const t = clock();
		// Addresses not heard from for a day are forgotten (and all of them, should the list ever grow absurdly).
		for (const [k, g] of guesses) if (g.until < t && t - g.seen > 86_400_000) guesses.delete(k);
		if (guesses.size > 10_000) guesses.clear();
		const key = clientKey(clientAddress(req));
		const g = guesses.get(key) || { count: 0, until: 0, seen: t };
		g.count++;
		g.seen = t;
		if (g.count >= FREE_GUESSES) g.until = t + Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(g.count - FREE_GUESSES, 10));
		guesses.set(key, g);
		await new Promise((r) => setTimeout(r, Math.min(g.count, 10) * loginDelayMs));
	};
	const rightGuess = (req) => guesses.delete(clientKey(clientAddress(req)));

	const sessionId = (req) => /(?:^|;\s*)sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '')?.[1];
	// Signed in with a generated password: only choosing a new one (and logging out) is allowed.
	const requireAdmin = (req, { whileMustChange = false } = {}) => {
		const sid = sessionId(req);
		const expiry = sid && sessions.get(sid);
		if (!expiry || expiry < Date.now()) {
			if (sid) sessions.delete(sid);
			throw new HttpError(401, 'Log in first.');
		}
		if (!whileMustChange && mustChange()) throw new HttpError(403, 'Choose your own password first.');
	};
	const adminState = async () => ({
		voices: await voices.list(),
		background_error: (() => { const e = lastBackgroundError; lastBackgroundError = null; return e; })(),
		bible_audio: bibleAudio ? await bibleAudio.usage() : null,
		bible_read_all: bibleAudio?.readAllView() ?? null,
		...adminStateSync(),
	});
	const adminStateSync = () => ({
		version: config.version,
		settings: settings.publicView(),
		gmail: { configured: gmail.configured(), connected: gmail.connected(), email: settings.get('google_email'), redirect_uri: gmail.redirectUri() },
		pipeline: { ...pipeline.status, not_ready: pipeline.notReady(), audio_not_ready: tts.notReady(), audio_progress: pipeline.audioProgress },
		// In a Proxmox container this is the container's memory limit.
		resources: (({ cores, memoryMb, usableMb, audioJobs, note }) => ({ cores, memory_mb: memoryMb, usable_mb: usableMb, audio_jobs: audioJobs, note }))(tts.plan()),
		schedule: (() => {
			const tz = settings.get('timezone');
			const fmt = (slot) => {
				const [d, t] = slot.split(' ');
				return `${new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' })} at ${t}`;
			};
			const { day, time } = wallClock(new Date(), tz);
			return { now: fmt(`${day} ${time}`) + (tz ? ` (${tz})` : ''), next: fmt(pipeline.nextCheck()), server_zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
		})(),
		can_install_updates: updater.canInstall(),
		password_fixed: Boolean(config.adminPassword),
		entries: db.prepare(`SELECT id, kind, lesson_number, label_manual, title, entry_date, scripture, source_subject, created_at,
				(SELECT COUNT(*) FROM entry_audio a WHERE a.entry_id = e.id AND a.file IS NOT NULL) AS audio_count,
				(SELECT COALESCE(SUM(bytes), 0) FROM entry_audio a WHERE a.entry_id = e.id AND a.file IS NOT NULL) AS audio_bytes,
				(SELECT error FROM entry_audio a WHERE a.entry_id = e.id AND a.error IS NOT NULL LIMIT 1) AS audio_error
			FROM entries e WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY COALESCE(entry_date, created_at) DESC, id DESC LIMIT 100`).all(),
		voice_count: tts.voiceList().length,
		messages: db.prepare('SELECT * FROM messages ORDER BY processed_at DESC LIMIT 30').all(),
		profiles: db.prepare(`SELECT p.id, p.name, p.created_at, (SELECT COUNT(*) FROM annotations a WHERE a.profile_id = p.id AND a.deleted = 0) AS notes FROM profiles p ORDER BY p.name`).all(),
		bibles: bibles.list(),
		archive: { ...archiver.status, ...archiver.where(), running: archiver.running, waiting: archiver.due().length, archived_total: db.prepare('SELECT COUNT(*) AS n FROM entries WHERE archived_at IS NOT NULL AND deleted_at IS NULL').get().n },
		backup: backups ? backups.view() : null,
		// What reads each kind of text now, and the Bible chapters kept as audio.
		engines: { readings_engine: tts.chosenEngine?.('daily_reading'), lessons_engine: tts.chosenEngine?.('lesson'), bible_engine: tts.chosenEngine?.('bible') },
	});

	const audioRows = db.prepare('SELECT voice, file, bytes, sha256 FROM entry_audio WHERE entry_id = ? AND file IS NOT NULL ORDER BY voice');
	const withAudio = (rows) => {
		const byEntry = new Map();
		for (const a of db.prepare('SELECT entry_id, voice, file, bytes, sha256 FROM entry_audio WHERE file IS NOT NULL ORDER BY voice').all()) {
			if (!byEntry.has(a.entry_id)) byEntry.set(a.entry_id, []);
			byEntry.get(a.entry_id).push(a);
		}
		const def = tts.defaultVoiceId();
		return rows.map((r) => {
			const audio = r.deleted_at || r.archived_at ? [] : byEntry.get(r.id) || [];
			const preferred = tts.preferredVoiceFor ? tts.preferredVoiceFor(r, audio.map((a) => a.voice)) : def;
			return entryJson(r, audio, preferred, tts.pinnedVoiceFor?.(r) ?? null);
		});
	};

	// An MP3, whole or the part a player asks for when it jumps ahead ("Range: bytes=1000-").
	const sendAudio = (req, res, file, size, etag) => {
		const headers = { ...SAFE_HEADERS, 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', etag: `"${etag}"`, 'cache-control': 'private, max-age=31536000, immutable' };
		const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
		if (range && (range[1] || range[2])) {
			let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
			const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
			if (start >= size || start > end) {
				res.writeHead(416, { 'content-range': `bytes */${size}` });
				return res.end();
			}
			res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
			return createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
		}
		res.writeHead(200, { ...headers, 'content-length': size });
		createReadStream(file).on('error', () => res.destroy()).pipe(res);
	};

	const routes = [];
	const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

	// --- The app's API ----------------------------------------------------------
	route('GET', /^\/api\/health$/, (req, res) => send(res, 200, { ok: true, version: config.version }));

	route('GET', /^\/api\/entries$/, (req, res, m, url) => {
		const serverTime = new Date().toISOString();
		const since = url.searchParams.get('since');
		let rows;
		if (since) {
			if (Number.isNaN(Date.parse(since))) throw new HttpError(400, '"since" is not a timestamp.');
			// Changes after `since`, deletions included, so the app can drop them.
			rows = db.prepare('SELECT * FROM entries WHERE updated_at > ? ORDER BY id').all(new Date(since).toISOString());
		} else {
			rows = db.prepare('SELECT * FROM entries WHERE deleted_at IS NULL ORDER BY id').all();
		}
		send(res, 200, { entries: withAudio(rows), server_time: serverTime });
	});

	route('GET', /^\/api\/entries\/(\d+)$/, (req, res, m) => {
		const row = db.prepare('SELECT * FROM entries WHERE id = ? AND deleted_at IS NULL').get(Number(m[1]));
		if (!row) throw new HttpError(404, 'No such entry.');
		send(res, 200, withAudio([row])[0]);
	});

	route('GET', /^\/api\/voices$/, (req, res) => {
		send(res, 200, { voices: tts.allVoices ? tts.allVoices() : tts.voiceList(), default: tts.defaultVoiceId() || null });
	});

	// ?voice=<id> picks the voice; without it, the server's default voice.
	route('GET', /^\/api\/entries\/(\d+)\/audio$/, async (req, res, m, url) => {
		const live = db.prepare('SELECT kind FROM entries WHERE id = ? AND deleted_at IS NULL AND archived_at IS NULL').get(Number(m[1]));
		const rows = live ? audioRows.all(Number(m[1])) : [];
		const wanted = url.searchParams.get('voice');
		const preferred = live && tts.preferredVoiceFor ? tts.preferredVoiceFor(live, rows.map((r) => r.voice)) : tts.defaultVoiceId();
		const row = wanted ? rows.find((r) => r.voice === wanted) : rows.find((r) => r.voice === preferred) || rows[0];
		if (!row) throw new HttpError(404, wanted ? 'This entry has no audio in that voice.' : 'This entry has no audio yet.');
		const file = path.join(audioDir, path.basename(row.file));
		const info = await stat(file).catch(() => null);
		if (!info) throw new HttpError(404, 'The audio file is missing on the server.');
		sendAudio(req, res, file, info.size, row.sha256);
	});

	// Profiles: who is reading. There is no login on the app's side; a profile
	// is just a name that notes and highlights are kept under.
	const profileJson = (p) => ({ id: p.id, name: p.name, created_at: p.created_at });
	const requireProfile = (id) => {
		const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(Number(id));
		if (!profile) throw new HttpError(404, 'No such profile.');
		return profile;
	};

	route('GET', /^\/api\/profiles$/, (req, res) => {
		send(res, 200, { profiles: db.prepare('SELECT * FROM profiles ORDER BY name').all().map(profileJson) });
	});

	route('POST', /^\/api\/profiles$/, async (req, res) => {
		const body = await readJson(req);
		const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
		if (!name) throw new HttpError(400, 'Enter a name.');
		if (name.length > 60) throw new HttpError(400, 'That name is too long.');
		const key = name.toLowerCase();
		const existing = db.prepare('SELECT * FROM profiles WHERE name_key = ?').get(key);
		if (existing) return send(res, 200, { ...profileJson(existing), existing: true });
		if (db.prepare('SELECT COUNT(*) AS n FROM profiles').get().n >= 200) throw new HttpError(400, 'There are too many profiles on this server; remove some on its admin page.');
		const info = db.prepare('INSERT INTO profiles (name, name_key, created_at) VALUES (?, ?, ?)').run(name, key, new Date().toISOString());
		send(res, 201, { ...profileJson(requireProfile(info.lastInsertRowid)), existing: false });
	});

	route('GET', /^\/api\/profiles\/(\d+)\/annotations$/, (req, res, m, url) => {
		const profile = requireProfile(m[1]);
		const serverTime = new Date().toISOString();
		const since = url.searchParams.get('since');
		if (since && Number.isNaN(Date.parse(since))) throw new HttpError(400, '"since" is not a timestamp.');
		const rows = since
			? db.prepare('SELECT * FROM annotations WHERE profile_id = ? AND server_updated_at > ? ORDER BY server_updated_at').all(profile.id, new Date(since).toISOString())
			: db.prepare('SELECT * FROM annotations WHERE profile_id = ? AND deleted = 0 ORDER BY entry_id, bible_id, book, chapter, start').all(profile.id);
		send(res, 200, { annotations: rows.map(annotationJson), server_time: serverTime });
	});

	// The Bible versions a person has downloaded in the app, so the website can offer the same ones.
	route('GET', /^\/api\/profiles\/(\d+)\/bibles$/, (req, res, m) => {
		const profile = requireProfile(m[1]);
		send(res, 200, { bibles: db.prepare('SELECT bible_id FROM profile_bibles WHERE profile_id = ? ORDER BY bible_id').all(profile.id).map((r) => r.bible_id) });
	});

	route('PUT', /^\/api\/profiles\/(\d+)\/bibles$/, async (req, res, m) => {
		const profile = requireProfile(m[1]);
		const body = await readJson(req);
		if (!Array.isArray(body.bibles) || body.bibles.length > 100 || !body.bibles.every((b) => typeof b === 'string' && /^[a-z0-9]{1,20}$/.test(b))) {
			throw new HttpError(400, '"bibles" must be a list of version ids.');
		}
		const ids = [...new Set(body.bibles)];
		db.exec('BEGIN');
		try {
			db.prepare('DELETE FROM profile_bibles WHERE profile_id = ?').run(profile.id);
			const add = db.prepare('INSERT INTO profile_bibles (profile_id, bible_id) VALUES (?, ?)');
			for (const id of ids) add.run(profile.id, id);
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
		send(res, 200, { bibles: ids.sort() });
	});

	route('PUT', /^\/api\/profiles\/(\d+)\/annotations\/([^/]+)$/, async (req, res, m) => {
		const profile = requireProfile(m[1]);
		const incoming = parseAnnotation(m[2], await readJson(req));
		const stored = db.prepare('SELECT * FROM annotations WHERE profile_id = ? AND id = ?').get(profile.id, incoming.id);
		const wins = annotationWins(stored, incoming);
		if (wins) {
			// A website edit always sorts after the edit it replaced, even if the phone's clock runs ahead.
			if (stored && incoming.source === 'web' && incoming.updated_at <= stored.updated_at) incoming.updated_at = new Date(Date.parse(stored.updated_at) + 1).toISOString();
			db.prepare(`INSERT INTO annotations (profile_id, id, entry_id, bible_id, book, chapter, start, end, color, comment, updated_at, deleted, source, server_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(profile_id, id) DO UPDATE SET entry_id = excluded.entry_id, bible_id = excluded.bible_id, book = excluded.book, chapter = excluded.chapter, start = excluded.start, end = excluded.end, color = excluded.color,
					comment = excluded.comment, updated_at = excluded.updated_at, deleted = excluded.deleted, source = excluded.source, server_updated_at = excluded.server_updated_at`)
				.run(profile.id, incoming.id, incoming.entry_id, incoming.bible_id, incoming.book, incoming.chapter, incoming.start, incoming.end, incoming.color, incoming.comment, incoming.updated_at, incoming.deleted, incoming.source, new Date().toISOString());
		} else if (incoming.source === 'web') {
			// The website is told what the app has, and shows that instead.
			return send(res, 409, { error: 'This was changed in the app meanwhile; the app\'s version is kept.', annotation: annotationJson(stored) });
		}
		send(res, 200, annotationJson(db.prepare('SELECT * FROM annotations WHERE profile_id = ? AND id = ?').get(profile.id, incoming.id)));
	});

	// Bible versions stored on this server, for the app to download.
	// "audio" says whether chapters can be listened to (see the audio route below); "audio_premium" names the
	// speech API voice a person may ask for instead of the server's own (see ?voice=premium), when there is one.
	route('GET', /^\/api\/bibles$/, (req, res) => {
		const premium = bibleAudio?.premium() ?? null;
		send(res, 200, { bibles: bibles.installed(), audio: Boolean(bibleAudio?.enabled()), ...(premium ? { audio_premium: premium } : {}) });
	});

	// A chapter read aloud (book from 0, chapter from 1): the MP3 once it exists; until then
	// 202 while it is being made, which the first request starts.
	// When each verse is heard in that MP3 (seconds): { duration, exact, verses: [{ verse, start, end }] }.
	// Also answers 202 while the chapter is being made, and starts it.
	// The server's own voice reads (Piper unless the owner chose otherwise); ?voice=premium asks for the
	// speech API's voice instead, which the app sends only for a person who chose it there.
	route('GET', /^\/api\/bibles\/([a-z0-9]+)\/audio\/(\d{1,3})\/(\d{1,3})\/verses$/, async (req, res, m, url) => {
		if (!bibleAudio) throw new HttpError(404, 'Listening to the Bible is not available on this server.');
		const got = await bibleAudio.get(m[1], Number(m[2]), Number(m[3]), { premium: url.searchParams.get('voice') === 'premium' });
		if (got.state !== 'ready') return send(res, 202, { status: 'making' }, { 'retry-after': '3' });
		send(res, 200, got.info);
	});

	route('GET', /^\/api\/bibles\/([a-z0-9]+)\/audio\/(\d{1,3})\/(\d{1,3})$/, async (req, res, m, url) => {
		if (!bibleAudio) throw new HttpError(404, 'Listening to the Bible is not available on this server.');
		const got = await bibleAudio.get(m[1], Number(m[2]), Number(m[3]), { premium: url.searchParams.get('voice') === 'premium' });
		if (got.state !== 'ready') return send(res, 202, { status: 'making' }, { 'retry-after': '3' });
		sendAudio(req, res, got.file, got.bytes, got.etag);
	});

	route('GET', /^\/api\/bibles\/([a-z0-9]+)$/, async (req, res, m) => {
		const bible = bibles.get(m[1]);
		const info = bible && (await stat(bibles.file(bible.id)).catch(() => null));
		if (!info) throw new HttpError(404, 'This Bible version is not on the server.');
		const headers = { ...SAFE_HEADERS, 'content-type': 'application/json; charset=utf-8', etag: `"${bible.sha256}"`, 'cache-control': 'private, max-age=86400' };
		const stream = createReadStream(bibles.file(bible.id)).on('error', () => res.destroy());
		// Several megabytes of text: compressed when the client can take it.
		if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
			res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
			stream.pipe(createGzip()).pipe(res);
		} else {
			res.writeHead(200, { ...headers, 'content-length': info.size });
			stream.pipe(res);
		}
	});

	// Wallpapers on this server: the phone gets them only from here.
	route('GET', /^\/api\/wallpapers$/, (req, res) => send(res, 200, (({ topics, wallpapers: list }) => ({ topics, wallpapers: list.map(({ topic_name, added_at, ...w }) => w) }))(wallpapers.list())));

	route('GET', /^\/api\/wallpapers\/([A-Za-z0-9]{1,16})(\/thumb)?$/, async (req, res, m) => {
		const row = wallpapers.row(m[1]);
		const [file, type] = m[2] ? [row?.thumb_file, row?.thumb_type] : [row?.file, row?.type];
		const info = file && (await stat(wallpapers.file(file)).catch(() => null));
		if (!info) throw new HttpError(404, 'No such wallpaper on this server.');
		res.writeHead(200, { ...SAFE_HEADERS, 'content-type': type, 'content-length': info.size, etag: `"${row.sha256}${m[2] ? '-t' : ''}"`, 'cache-control': 'private, max-age=86400' });
		createReadStream(wallpapers.file(file)).on('error', () => res.destroy()).pipe(res);
	});

	// --- Admin ------------------------------------------------------------------
	// The start page: read and listen, or sign in to the admin panel.
	route('GET', /^\/$/, (req, res) => send(res, 200, START_HTML, { 'content-security-policy': PAGE_CSP }));
	route('GET', /^\/read\/?$/, (req, res) => send(res, 200, READ_HTML, { 'content-security-policy': PAGE_CSP }));
	route('GET', /^\/admin\/?$/, (req, res) => send(res, 200, ADMIN_HTML, { 'content-security-policy': ADMIN_CSP }));
	route('GET', /^\/(app\.css|shell\.js|theme\.js)$/, (req, res, m) => {
		const f = STATIC['/' + m[1]];
		res.writeHead(200, { ...SAFE_HEADERS, 'content-type': f.type, 'content-length': f.body.length, 'cache-control': 'no-cache' });
		res.end(f.body);
	});

	// Tells the page which form to show before anyone is logged in.
	route('GET', /^\/admin\/api\/session$/, (req, res) => {
		const expiry = sessions.get(sessionId(req));
		send(res, 200, { version: config.version, no_password: !passwordSet(), must_change: mustChange(), min_password: MIN_PASSWORD, logged_in: Boolean(expiry && expiry > Date.now()) });
	});

	route('POST', /^\/admin\/api\/login$/, async (req, res) => {
		const { password } = await readJson(req);
		if (!passwordSet()) throw new HttpError(409, 'This server has no admin password yet. On the Proxmox host run: pct exec <container number> -- devotion reset-admin-password');
		mayGuess(req);
		if (!passwordOk(password)) {
			await wrongGuess(req);
			throw new HttpError(401, 'Wrong password.');
		}
		rightGuess(req);
		startSession(req, res);
	});

	route('POST', /^\/admin\/api\/password$/, async (req, res) => {
		requireAdmin(req, { whileMustChange: true });
		const { current, password } = await readJson(req);
		if (config.adminPassword) throw new HttpError(409, 'The password is fixed by ADMIN_PASSWORD in the server\'s environment and cannot be changed here.');
		mayGuess(req);
		if (!passwordOk(current)) {
			await wrongGuess(req);
			throw new HttpError(403, 'The current password is wrong.');
		}
		rightGuess(req);
		checkNewPassword(password);
		if (mustChange() && password === current) throw new HttpError(400, 'Choose a password of your own, not the generated one.');
		settings.set('admin_password_hash', hashPassword(password));
		settings.set('admin_password_must_change', '');
		// Everyone else is logged out; this browser stays in.
		const mine = sessionId(req);
		for (const sid of sessions.keys()) if (sid !== mine) sessions.delete(sid);
		send(res, 200, { ok: true });
	});

	route('POST', /^\/admin\/api\/logout$/, (req, res) => {
		sessions.delete(sessionId(req));
		send(res, 200, { ok: true }, { 'set-cookie': `sid=; ${cookieFlags(req)}; Max-Age=0` });
	});

	route('GET', /^\/admin\/api\/state$/, async (req, res) => {
		requireAdmin(req);
		send(res, 200, await adminState());
	});

	route('POST', /^\/admin\/api\/settings$/, async (req, res) => {
		requireAdmin(req);
		const premiumBefore = tts.engineState?.() ?? '';
		settings.applyForm(await readJson(req));
		const premiumNow = tts.engineState?.() ?? '';
		if (premiumNow !== premiumBefore) {
			// Entries change voice: apps re-read the entries, and missing audio is made in the background.
			pipeline.touchAll();
			background(pipeline.fillAudio(), 'Audio');
		}
		send(res, 200, await adminState());
	});

	route('POST', /^\/admin\/api\/oauth\/start$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		send(res, 200, { url: gmail.startAuth(), redirect_uri: gmail.redirectUri() });
	});

	// For servers Google can't redirect to: the admin pastes the address their
	// browser ended up on (http://localhost:…/oauth/callback?code=…).
	route('POST', /^\/admin\/api\/oauth\/complete$/, async (req, res) => {
		requireAdmin(req);
		const { url: pasted } = await readJson(req);
		let params;
		try {
			params = new URL(String(pasted).trim()).searchParams;
		} catch {
			throw new HttpError(400, 'Paste the whole address from the browser\'s address bar, starting with http.');
		}
		const email = await gmail.finishAuth(params);
		send(res, 200, { ok: true, email });
	});

	route('POST', /^\/admin\/api\/oauth\/disconnect$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		gmail.disconnect();
		send(res, 200, await adminState());
	});

	// Google's redirect. No session is needed (the browser arrives from another
	// site): the single-use `state` value proves this server started the flow.
	route('GET', /^\/oauth\/callback$/, async (req, res, m, url) => {
		const page = (title, text) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><body style="font:16px system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem"><h1 style="font-size:1.3rem">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p><p><a href="/admin">Back to the admin page</a></p>`;
		try {
			const email = await gmail.finishAuth(url.searchParams);
			pipeline.runOnce().catch(() => {});
			send(res, 200, page('Gmail connected', `The server can now read mail for ${email}.`));
		} catch (err) {
			send(res, 400, page('Gmail was not connected', err.message));
		}
	});

	route('POST', /^\/admin\/api\/run$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		const blocked = pipeline.notReady();
		if (blocked) throw new HttpError(409, blocked);
		// Runs in the background; the page polls the state.
		pipeline.runOnce().catch(() => {});
		send(res, 202, { ok: true });
	});

	route('POST', /^\/admin\/api\/audio\/retry$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		const blocked = tts.notReady();
		if (blocked) throw new HttpError(409, blocked);
		pipeline.fillAudio({ retryFailed: true }).catch((err) => log.error('audio retry:', err.message));
		send(res, 202, { ok: true });
	});

	route('POST', /^\/admin\/api\/entries\/(\d+)\/delete$/, async (req, res, m) => {
		requireAdmin(req);
		await readJson(req);
		if (!(await pipeline.deleteEntry(Number(m[1])))) throw new HttpError(404, 'No such entry.');
		send(res, 200, await adminState());
	});

	// Correct an entry's tab, lesson number, date or title by hand.
	route('POST', /^\/admin\/api\/entries\/(\d+)\/label$/, async (req, res, m) => {
		requireAdmin(req);
		const body = await readJson(req);
		let label = 'auto';
		if (!body.auto) {
			const kind = body.kind;
			if (kind !== 'lesson' && kind !== 'daily_reading') throw new HttpError(400, 'Choose Daily reading or Lesson.');
			const number = body.lesson_number === null || body.lesson_number === '' || body.lesson_number === undefined ? null : Number(body.lesson_number);
			if (number !== null && !(Number.isInteger(number) && number > 0 && number < 10000)) throw new HttpError(400, 'The lesson number must be a whole number.');
			const date = typeof body.entry_date === 'string' && body.entry_date.trim() ? body.entry_date.trim() : null;
			if (date !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)))) throw new HttpError(400, 'The date must be a real date.');
			const title = typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim() : '';
			if (!title || title.length > 200) throw new HttpError(400, 'Enter a title.');
			label = { kind, lesson_number: number, entry_date: date, title };
		}
		if (!pipeline.relabel(Number(m[1]), label)) throw new HttpError(404, 'No such entry.');
		send(res, 200, await adminState());
	});

	route('POST', /^\/admin\/api\/entries\/(\d+)\/audio$/, async (req, res, m) => {
		requireAdmin(req);
		await readJson(req);
		const blocked = tts.notReady();
		if (blocked) throw new HttpError(409, blocked);
		const entry = db.prepare('SELECT * FROM entries WHERE id = ? AND deleted_at IS NULL').get(Number(m[1]));
		if (!entry) throw new HttpError(404, 'No such entry.');
		pipeline.remakeAudio(entry).catch(() => {});
		send(res, 202, { ok: true });
	});

	route('POST', /^\/admin\/api\/messages\/([A-Za-z0-9_-]+)\/retry$/, async (req, res, m) => {
		requireAdmin(req);
		await readJson(req);
		pipeline.retryMessage(m[1]);
		pipeline.runOnce().catch(() => {});
		send(res, 202, { ok: true });
	});

	route('POST', /^\/admin\/api\/profiles\/(\d+)\/delete$/, async (req, res, m) => {
		requireAdmin(req);
		await readJson(req);
		db.prepare('DELETE FROM annotations WHERE profile_id = ?').run(Number(m[1]));
		db.prepare('DELETE FROM profile_bibles WHERE profile_id = ?').run(Number(m[1]));
		db.prepare('DELETE FROM profiles WHERE id = ?').run(Number(m[1]));
		send(res, 200, await adminState());
	});

	// Downloads run in the background; the page polls the state for progress.
	const background = (promise, what) => promise.catch((err) => {
		log.error(`${what}: ${err.message}`);
		lastBackgroundError = `${what}: ${err.message}`;
	});
	// install: download a voice, after which every entry is also made in it.
	// select: make it the default (what new listeners and older apps hear).
	// delete: remove it and every entry's audio in it.
	route('POST', /^\/admin\/api\/voices\/([A-Za-z0-9_-]+)\/(install|select|delete)$/, async (req, res, m) => {
		requireAdmin(req);
		await readJson(req);
		const [, id, action] = m;
		const before = tts.defaultVoiceId();
		if (action === 'delete') {
			await voices.remove(id);
			await pipeline.removeVoiceAudio(id);
		} else if (voices.isInstalled(id)) {
			if (action === 'select') await voices.select(id);
		} else {
			// Downloads run in the background; audio in the new voice follows.
			background(voices[action](id).then(() => {
				if (tts.defaultVoiceId() !== before) pipeline.touchAll();
				return pipeline.fillAudio();
			}), 'Voice download');
		}
		if (tts.defaultVoiceId() !== before) pipeline.touchAll();
		send(res, 202, await adminState());
	});

	route('POST', /^\/admin\/api\/bibles\/([a-z0-9]+)\/(install|delete)$/, async (req, res, m) => {
		requireAdmin(req);
		await readJson(req);
		if (m[2] === 'delete') {
			await bibles.remove(m[1]);
			await bibleAudio?.removeVersion(m[1]);
		} else if (!bibles.list().some((b) => b.id === m[1])) throw new HttpError(404, 'No such Bible version.');
		else background(bibles.install(m[1]), 'Bible download');
		send(res, 202, await adminState());
	});

	route('POST', /^\/admin\/api\/bible-audio\/clear$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		if (bibleAudio) await bibleAudio.clear();
		send(res, 200, await adminState());
	});

	// Reads every chapter of one version ahead of time, with Piper (hours of work; see bibleaudio.js).
	route('POST', /^\/admin\/api\/bible-audio\/read-all$/, async (req, res) => {
		requireAdmin(req);
		const body = await readJson(req);
		if (!bibleAudio) throw new HttpError(404, 'Listening to the Bible is not available on this server.');
		if (typeof body.version !== 'string' || !/^[a-z0-9]{1,20}$/.test(body.version)) throw new HttpError(400, 'Choose a Bible version.');
		bibleAudio.startReadAll(body.version);
		send(res, 202, await adminState());
	});

	route('POST', /^\/admin\/api\/bible-audio\/read-all\/stop$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		bibleAudio?.stopReadAll();
		send(res, 200, await adminState());
	});

	const searchOptions = (b) => ({
		q: typeof b.q === 'string' ? b.q : '',
		kinds: { general: Boolean(b.kinds?.general), anime: Boolean(b.kinds?.anime), people: Boolean(b.kinds?.people) },
		order: ['top', 'latest', 'random'].includes(b.order) ? b.order : 'top',
		portrait: b.portrait !== false,
		page: Number(b.page) || 1,
		seed: typeof b.seed === 'string' ? b.seed : '',
	});
	route('GET', /^\/admin\/api\/wallpapers$/, (req, res) => {
		requireAdmin(req);
		send(res, 200, { catalog: TOPICS, ...wallpapers.list() });
	});
	route('POST', /^\/admin\/api\/wallpapers\/search$/, async (req, res) => {
		requireAdmin(req);
		send(res, 200, await wallpapers.search(searchOptions(await readJson(req))));
	});
	route('POST', /^\/admin\/api\/wallpapers\/add$/, async (req, res) => {
		requireAdmin(req);
		const b = await readJson(req);
		if (Array.isArray(b.ids)) {
			// Several at once: downloaded in the background.
			const ids = b.ids.filter((id) => typeof id === 'string').slice(0, 48);
			background((async () => { for (const id of ids) await wallpapers.add(id, b.topic); })(), 'Wallpaper download');
			return send(res, 202, { ok: true, queued: ids.length });
		}
		send(res, 200, await wallpapers.add(String(b.id || ''), b.topic));
	});
	route('POST', /^\/admin\/api\/wallpapers\/add-top$/, async (req, res) => {
		requireAdmin(req);
		const b = await readJson(req);
		background(wallpapers.addTop(searchOptions(b), b.topic, Number(b.count) || 12).then((r) => {
			if (r.errors.length) throw new Error(`${r.added} added; ${r.errors.length} failed (${r.errors[0]})`);
		}), 'Wallpaper download');
		send(res, 202, { ok: true });
	});
	route('POST', /^\/admin\/api\/wallpapers\/([A-Za-z0-9]{1,16})\/delete$/, async (req, res, m) => {
		requireAdmin(req);
		await readJson(req);
		if (!(await wallpapers.remove(m[1]))) throw new HttpError(404, 'No such wallpaper on this server.');
		send(res, 200, { catalog: TOPICS, ...wallpapers.list() });
	});

	route('POST', /^\/admin\/api\/archive\/run$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		if (!archiver.configured()) throw new HttpError(409, settings.get('archive') === 'on' ? 'Set the NFS export on the Backup tab first.' : 'Switch archiving on and save first.');
		background(archiver.runOnce(), 'Archive');
		send(res, 202, { ok: true });
	});

	const requireBackups = () => {
		if (!backups) throw new HttpError(404, 'Backups are not available on this server.');
		return backups;
	};

	route('POST', /^\/admin\/api\/backup\/test$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		send(res, 200, await requireBackups().test());
	});

	route('POST', /^\/admin\/api\/backup\/run$/, async (req, res) => {
		requireAdmin(req);
		await readJson(req);
		const b = requireBackups();
		if (!b.configured()) throw new HttpError(409, 'Enter and save the backup share first.');
		if (b.running) throw new HttpError(409, 'A backup is already running.');
		background(b.runOnce(), 'Backup');
		send(res, 202, { ok: true });
	});

	route('GET', /^\/admin\/api\/backup\/list$/, async (req, res) => {
		requireAdmin(req);
		send(res, 200, { backups: await requireBackups().list(), keep: requireBackups().keep() });
	});

	// Replaces this server's database with a backup from the share, then restarts.
	route('POST', /^\/admin\/api\/backup\/restore$/, async (req, res) => {
		requireAdmin(req);
		const { name, confirm } = await readJson(req);
		if (confirm !== 'RESTORE') throw new HttpError(400, 'Type RESTORE to confirm.');
		const b = requireBackups();
		const result = await b.restore(String(name || ''));
		send(res, 202, { ...result, restarting: true });
		b.restartSoon();
	});

	route('GET', /^\/admin\/api\/update\/check$/, async (req, res) => {
		requireAdmin(req);
		send(res, 200, await updater.check());
	});

	route('POST', /^\/admin\/api\/update\/install$/, async (req, res) => {
		requireAdmin(req);
		const { tag } = await readJson(req);
		await updater.requestInstall(String(tag || ''));
		send(res, 202, { ok: true });
	});

	// The Updates page: what the root updater last did, and the automatic-updates switch.
	const updateView = async () => ({
		version: config.version, can_install: updater.canInstall(), auto: await updater.autoOn(), last_run: await updater.lastRun(),
		token: await updater.tokenState(), token_set: settings.get('github_token') !== '',
	});
	route('GET', /^\/admin\/api\/update\/status$/, async (req, res) => {
		requireAdmin(req);
		send(res, 200, await updateView());
	});
	// A read-only GitHub token, needed once the repository is private: { token } saves it, { clear: true } removes it.
	route('POST', /^\/admin\/api\/update\/token$/, async (req, res) => {
		requireAdmin(req);
		const { token, clear } = await readJson(req);
		if (clear !== true && (typeof token !== 'string' || token.trim() === '')) throw new HttpError(400, 'Send token, or clear: true.');
		await updater.saveToken(clear === true ? '' : token);
		send(res, 200, await updateView());
	});
	route('POST', /^\/admin\/api\/update\/auto$/, async (req, res) => {
		requireAdmin(req);
		const { on } = await readJson(req);
		if (typeof on !== 'boolean') throw new HttpError(400, 'Send on: true or false.');
		await updater.setAuto(on);
		send(res, 200, await updateView());
	});

	return http.createServer(async (req, res) => {
		let url;
		try {
			url = new URL(req.url, 'http://localhost');
		} catch {
			return send(res, 400, { error: 'Bad request.' });
		}
		try {
			for (const r of routes) {
				const m = r.pattern.exec(url.pathname);
				if (!m) continue;
				if (r.method !== req.method) continue;
				return await r.handler(req, res, m, url);
			}
			throw new HttpError(routes.some((r) => r.pattern.test(url.pathname)) ? 405 : 404, 'Not found.');
		} catch (err) {
			const status = err.status && err.status >= 400 && err.status < 600 ? err.status : err.name === 'GmailError' ? 400 : 500;
			// Errors this server raises on purpose carry a message meant for the person at the page.
			const ours = ['UpdateError', 'ArchiveError', 'VoiceError', 'BibleError', 'GmailError', 'WallpaperError'].includes(err.name) || err instanceof HttpError;
			if (status >= 500 && !ours) log.error(`${req.method} ${url.pathname}:`, err.stack || err.message);
			if (res.headersSent) return res.destroy();
			send(res, status, { error: status === 500 && !ours ? 'Something went wrong on the server; see its log.' : err.message }, err instanceof HttpError && err.headers ? err.headers : {});
		}
	});
}
