// Manual update check against the GitHub repository's releases. Nothing here
// runs on a schedule: GitHub is asked only when an admin presses the button.
import { writeFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export class UpdateError extends Error {
	constructor(message, status = 502) {
		super(message);
		this.name = 'UpdateError';
		this.status = status;
	}
}

export const TAG_RE = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;
/** What a GitHub token looks like (classic ghp_..., fine-grained github_pat_...). */
export const TOKEN_RE = /^[A-Za-z0-9_]{20,255}$/;

/** -1, 0 or 1. A version with a suffix (1.2.0-rc.1) is older than the same without. */
export function compareVersions(a, b) {
	const parse = (v) => {
		const [core, ...pre] = String(v).trim().replace(/^v/, '').split('-');
		return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre.join('-') };
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
		const d = (x.nums[i] || 0) - (y.nums[i] || 0);
		if (d !== 0) return d < 0 ? -1 : 1;
	}
	if (x.pre === y.pre) return 0;
	if (!x.pre) return 1;
	if (!y.pre) return -1;
	return x.pre < y.pre ? -1 : 1;
}

export class Updater {
	constructor({ config, settings, fetchImpl = fetch }) {
		this.config = config;
		this.settings = settings;
		this.fetch = fetchImpl;
	}

	canInstall() {
		return Boolean(this.config.updateConfigDir);
	}

	async check() {
		const { githubRepo, version } = this.config;
		const githubToken = this.settings.get('github_token');
		const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'devotion-server' };
		// The token goes to GitHub's API host only.
		if (githubToken) headers.authorization = `Bearer ${githubToken}`;
		let res;
		try {
			res = await this.fetch(`https://api.github.com/repos/${githubRepo}/releases/latest`, { headers });
		} catch (err) {
			throw new UpdateError(`Could not reach GitHub: ${err.cause?.code || err.message}`);
		}
		if (res.status === 401) throw new UpdateError('GitHub rejected the saved GitHub token. Save a valid one, or clear it if the repository is public.', 401);
		if (res.status === 404) {
			throw new UpdateError(githubToken ? `${githubRepo} has no published release yet.` : `${githubRepo} has no published release yet, or it is a private repository (then save a GitHub token under Updates).`, 404);
		}
		if (res.status === 403 || res.status === 429) {
			const remaining = res.headers.get('x-ratelimit-remaining');
			const reset = Number(res.headers.get('x-ratelimit-reset'));
			if (remaining === '0' && reset) {
				const at = new Date(reset * 1000);
				throw new UpdateError(`GitHub's hourly limit for this address is used up. Try again after ${at.toISOString().slice(11, 16)} UTC${githubToken ? '' : ', or save a GitHub token for a much higher limit'}.`, 429);
			}
			throw new UpdateError(`GitHub refused the request (${res.status}).`);
		}
		if (!res.ok) throw new UpdateError(`GitHub answered ${res.status}.`);
		const release = await res.json();
		const latest = String(release.tag_name || '');
		if (!TAG_RE.test(latest)) throw new UpdateError(`The latest release has an unexpected tag: "${latest}".`);
		return {
			current: version,
			latest: latest.replace(/^v/, ''),
			tag: latest,
			newer: compareVersions(latest, version) > 0,
			notes: release.body || '',
			url: release.html_url || '',
			published_at: release.published_at || null,
			can_install: this.canInstall(),
		};
	}

	/**
	 * Asks the root-owned updater to install the newest release: an empty
	 * run-now file, which devotion-update.path watches. The server names nothing:
	 * the updater takes the repository from a root-owned file and the version
	 * from GitHub, so a server that was broken into can't choose what is
	 * installed. The tag the page shows is checked only to refuse nonsense; the
	 * updater installs whatever is newest (normally that same release).
	 */
	async requestInstall(tag = '') {
		if (!this.canInstall()) throw new UpdateError('This server was not installed from a release, so it cannot update itself. Update the checkout instead.', 400);
		if (tag && !TAG_RE.test(tag)) throw new UpdateError('Not a release tag.', 400);
		await mkdir(this.config.updateConfigDir, { recursive: true });
		await writeFile(path.join(this.config.updateConfigDir, 'run-now'), '', { mode: 0o640 });
	}

	/**
	 * Saves a GitHub token (needed once the repository is private), or ''
	 * to remove it: kept in the settings for the newest release's notes,
	 * and handed to the root updater (a github-token request file, which
	 * devotion-update.path watches), which keeps it where only root can read
	 * it and checks for a new release with it.
	 */
	async saveToken(token) {
		const t = String(token ?? '').trim();
		if (t !== '' && !TOKEN_RE.test(t)) throw new UpdateError("That doesn't look like a GitHub token (github_pat_… or ghp_…). Nothing was saved.", 400);
		this.settings.set('github_token', t);
		if (!this.canInstall()) return;
		await mkdir(this.config.updateConfigDir, { recursive: true });
		const file = path.join(this.config.updateConfigDir, 'github-token');
		await rm(file, { force: true });
		await writeFile(file, (t || 'clear') + '\n', { mode: 0o600, flag: 'wx' });
	}

	/** "pending" until the updater has taken a saved token, then what it last said: "saved", "none", or "" before it has. */
	async tokenState() {
		if (this.canInstall() && (await stat(path.join(this.config.updateConfigDir, 'github-token')).catch(() => null))) return 'pending';
		return (await this.lastRun())?.token || '';
	}

	/** Whether automatic updates are on: the root updater counts only the word "on" in the auto file. */
	async autoOn() {
		if (!this.canInstall()) return false;
		const text = await readFile(path.join(this.config.updateConfigDir, 'auto'), 'utf8').catch(() => '');
		return text.trim() === 'on';
	}

	/** Switches automatic updates on or off (the updater then installs a new release at most once a night). */
	async setAuto(on) {
		if (!this.canInstall()) throw new UpdateError('This server was not installed from a release, so it cannot update itself.', 400);
		await mkdir(this.config.updateConfigDir, { recursive: true });
		const file = path.join(this.config.updateConfigDir, 'auto');
		if (on) await writeFile(file, 'on\n', { mode: 0o640 });
		else await rm(file, { force: true });
	}

	/**
	 * What the root updater last reported (status.json, which it writes and the
	 * server can only read), or null before its first run. Only known fields,
	 * as strings, are passed on to the page.
	 */
	async lastRun() {
		const dir = this.config.updateStatusDir;
		if (!dir) return null;
		let parsed;
		try {
			parsed = JSON.parse(await readFile(path.join(dir, 'status.json'), 'utf8'));
		} catch {
			return null;
		}
		if (!parsed || typeof parsed !== 'object') return null;
		const out = {};
		for (const key of ['state', 'message', 'current', 'latest', 'installed', 'started_at', 'finished_at', 'token']) out[key] = typeof parsed[key] === 'string' ? parsed[key].slice(0, 2000) : '';
		if (!['running', 'ok', 'error'].includes(out.state)) out.state = '';
		if (!['saved', 'none'].includes(out.token)) out.token = '';
		return out;
	}
}
