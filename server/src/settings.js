// Runtime settings: a value saved in the admin page wins, then an environment
// variable of the same name in capitals, then the default.
import { parseTimes, validTimeZone } from './schedule.js';

export const DEFAULTS = {
	public_url: '',
	google_client_id: '',
	google_client_secret: '',
	google_refresh_token: '',
	google_email: '',
	gmail_keywords: '',
	gmail_query: '',
	check_times: '06:00', // one or more times of day
	timezone: '', // IANA name; empty: the server's own
	last_check_slot: '', // the scheduled check last done (managed by the server)
	anthropic_api_key: '',
	claude_model: 'claude-opus-5-5',
	extract_instructions: '',
	tts_provider: 'piper', // piper | openai | none
	tts_rate: 'normal', // slow | normal | fast
	piper_bin: 'piper',
	piper_model: '', // the voice installed with the server
	piper_voice: '', // a voice downloaded from the catalogue; empty = the installed one
	tts_openai_base_url: 'https://api.openai.com/v1',
	tts_openai_key: '',
	tts_openai_model: 'gpt-4o-mini-tts',
	tts_openai_voice: 'alloy',
	// With Piper as the engine: read lessons and/or daily readings with the speech API instead (a premium voice).
	premium_lessons: 'off', // off | on
	premium_readings: 'off', // off | on
	// What reads each kind of text: piper | openai | local | none. Empty: as set up before there was a choice (above).
	readings_engine: '',
	lessons_engine: '',
	bible_engine: '', // piper | local | none; empty: piper (the Bible is read aloud on demand, chapter by chapter)
	// Whether a person may ask in the app for the speech API (internet) to read the Bible to them instead.
	bible_premium: 'on', // on | off
	// The most new chapters the speech API reads in 24 hours (it bills per chapter, and the app needs no login).
	bible_premium_daily: '100',
	// A speech server on the owner's network that speaks OpenAI's /audio/speech API (Kokoro-FastAPI, openedai-speech, LocalAI...).
	tts_local_base_url: '', // http://192.168.1.50:8880/v1
	tts_local_key: '', // most need none
	tts_local_model: 'kokoro',
	tts_local_voice: 'af_heart',
	github_token: '',
	// Entries older than this many days are moved to the SMB share.
	archive_days: '30',
	smb_share: '', // //server/share
	smb_folder: 'Devotion',
	smb_username: '',
	smb_password: '',
	smb_domain: '',
	// Backups of the database to an SMB share (its own share settings) or an NFS export.
	backup_times: '', // times of day; empty: only when started by hand
	backup_keep: '14', // newest backups kept on the share
	backup_target: 'smb', // smb or nfs
	backup_nfs_server: '', // nas.local or an IP address
	backup_nfs_export: '', // the export's path on the server, e.g. /mnt/tank/backups
	backup_nfs_folder: 'devotion',
	backup_nfs_uid: '990', // the ids the files are written as (a Mapall user on the NAS overrides them)
	backup_nfs_gid: '990',
	backup_smb_share: '',
	backup_smb_folder: 'Devotion backups',
	backup_smb_username: '',
	backup_smb_password: '',
	backup_smb_domain: '',
	backup_last_slot: '', // the scheduled backup last done (managed by the server)
};

// Never sent back to the browser; the admin page only learns whether they are set.
export const SECRET_KEYS = new Set(['google_client_secret', 'google_refresh_token', 'anthropic_api_key', 'tts_openai_key', 'github_token', 'smb_password', 'backup_smb_password', 'tts_local_key']);
// Managed by the server itself, not by the settings form.
// piper_bin and piper_model say which program this server runs and with which file: they
// belong to whoever installed it (the environment), never to a request from a browser.
const INTERNAL_KEYS = new Set(['google_refresh_token', 'google_email', 'piper_voice', 'last_check_slot', 'backup_last_slot', 'piper_bin', 'piper_model']);

export class Settings {
	constructor(db, env = process.env) {
		this.db = db;
		this.env = env;
		this.getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
		this.setStmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
		this.delStmt = db.prepare('DELETE FROM settings WHERE key = ?');
	}

	get(key) {
		const row = this.getStmt.get(key);
		if (row) return row.value;
		const fromEnv = this.env[key.toUpperCase()];
		if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
		return DEFAULTS[key] ?? '';
	}

	set(key, value) {
		if (value === null || value === undefined || value === '') this.delStmt.run(key);
		else this.setStmt.run(key, String(value));
	}

	/** What the admin page shows: plain values, and only "is it set" for secrets. */
	publicView() {
		const out = {};
		for (const key of Object.keys(DEFAULTS)) {
			if (key === 'last_check_slot' || key === 'backup_last_slot') continue; // the server's own record, not a setting
			if (SECRET_KEYS.has(key)) out[key + '_set'] = this.get(key) !== '';
			else out[key] = this.get(key);
		}
		return out;
	}

	/** Applies a settings form. A secret left empty keeps its current value. */
	applyForm(form) {
		for (const [key, value] of Object.entries(form)) {
			if (!(key in DEFAULTS) || INTERNAL_KEYS.has(key)) continue;
			if (typeof value !== 'string') continue;
			const v = value.trim();
			if (SECRET_KEYS.has(key) && v === '') continue;
			if (key === 'check_times') {
				const times = parseTimes(v);
				if (times) this.set(key, times.join(', '));
				continue;
			}
			if (key === 'backup_times') {
				const times = v === '' ? [] : parseTimes(v);
				if (times) this.set(key, times.join(', '));
				continue;
			}
			if (key === 'backup_keep' && !/^[1-9]\d{0,2}$/.test(v)) continue;
			if (key === 'backup_target' && !['smb', 'nfs'].includes(v)) continue;
			if (key === 'backup_nfs_server' && v !== '' && !/^[A-Za-z0-9._-]{1,253}$|^[0-9A-Fa-f:.]{2,45}$/.test(v)) continue;
			if (key === 'backup_nfs_export') {
				if (v !== '' && (!v.startsWith('/') || v.length > 1000 || /[\x00-\x1f]/.test(v))) continue;
				this.set(key, v.replace(/(.)\/+$/, '$1'));
				continue;
			}
			if ((key === 'backup_nfs_uid' || key === 'backup_nfs_gid') && !(/^\d{1,10}$/.test(v) && Number(v) <= 0xffffffff)) continue;
			if (key === 'timezone' && !validTimeZone(v)) continue;
			if (key === 'tts_provider' && !['piper', 'openai', 'none'].includes(v)) continue;
			if (['readings_engine', 'lessons_engine'].includes(key) && !['piper', 'openai', 'local', 'none'].includes(v)) continue;
			if (key === 'bible_engine' && !['piper', 'local', 'none'].includes(v)) continue;
			if (key === 'bible_premium' && !['off', 'on'].includes(v)) continue;
			if (key === 'tts_local_base_url' && v !== '' && !/^https?:\/\/[^\s"'<>]+$/i.test(v)) continue;
			if (key === 'tts_openai_base_url' && v !== '' && !/^https?:\/\/[^\s"'<>]+$/i.test(v)) continue;
			if (key === 'bible_premium_daily' && !/^\d{1,5}$/.test(v)) continue;
			if ((key === 'premium_lessons' || key === 'premium_readings') && !['off', 'on'].includes(v)) continue;
			if (key === 'tts_rate' && !['slow', 'normal', 'fast'].includes(v)) continue;
			if (key === 'archive_days' && !/^[1-9]\d{0,3}$/.test(v)) continue;
			// A share is //server/share; anything else would be handed to smbclient as options.
			if ((key === 'smb_share' || key === 'backup_smb_share') && v !== '' && !/^\/\/[A-Za-z0-9._-]+\/[^\/\\"';|&<>`$\n]+$/.test(v.replace(/\\/g, '/'))) continue;
			if (key === 'smb_share' || key === 'backup_smb_share') { this.set(key, v.replace(/\\/g, '/')); continue; }
			this.set(key, v);
		}
	}
}
