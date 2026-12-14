#!/usr/bin/env node
import path from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Settings } from './settings.js';
import { Gmail } from './gmail.js';
import { Extractor } from './extract.js';
import { Tts } from './tts.js';
import { Pipeline } from './pipeline.js';
import { Updater } from './update.js';
import { Voices } from './voices.js';
import { Bibles } from './bibles.js';
import { Archiver } from './archive.js';
import { Wallpapers } from './wallpapers.js';
import { Backups, takePendingRestore } from './backup.js';
import { BibleAudio } from './bibleaudio.js';
import { createServer, hashPassword } from './server.js';
import { randomInt } from 'node:crypto';

// Easy to read off a console and type: no 0/O or 1/l/I.
function generatePassword(length = 14) {
	const letters = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	let out = '';
	for (let i = 0; i < length; i++) out += letters[randomInt(letters.length)];
	return out;
}

const config = loadConfig();
// A backup restored from the admin page is swapped in before anything opens the database.
if (config.dataDir !== ':memory:') takePendingRestore(config.dataDir);
const db = openDb(config.dataDir);
const settings = new Settings(db, config.env);

// Commands for the server's own machine (run as root they switch to the service
// user first; see deploy/devotion-cli.sh). Nobody chooses the first admin
// password in the browser: it is generated here, shown only to whoever runs the
// command, and must be replaced by the admin's own at the first sign-in.
//   devotion init-admin-password    a first password, only if there is none yet:
//                                   prints it, or nothing when one is already set
//   devotion reset-admin-password   a new generated password in place of a forgotten one
const command = process.argv[2];
if (command === 'init-admin-password' || command === 'reset-admin-password') {
	if (config.adminPassword) {
		console.error('The admin password is fixed by ADMIN_PASSWORD in /etc/devotion/devotion.env; change it there.');
		db.close();
		process.exit(1);
	}
	if (command === 'init-admin-password' && settings.get('admin_password_hash') !== '') {
		db.close();
		process.exit(0);
	}
	const password = generatePassword();
	settings.set('admin_password_hash', hashPassword(password));
	settings.set('admin_password_must_change', '1');
	if (command === 'init-admin-password') console.log(password);
	else console.log(`The admin password is now: ${password}\nSign in with it at /admin; you are then asked to choose your own.`);
	db.close();
	process.exit(0);
}
const audioDir = path.join(config.dataDir, 'audio');
const gmail = new Gmail({ settings, port: config.port });
const extractor = new Extractor({ settings });
const voices = new Voices({ settings, dataDir: config.dataDir });
const bibles = new Bibles({ db, dataDir: config.dataDir });
const tts = new Tts({ settings, audioDir, voices });
const wallpapers = new Wallpapers({ db, dataDir: config.dataDir });
const backups = new Backups({ db, settings, dataDir: config.dataDir });
const archiver = new Archiver({ db, settings, audioDir, backups });
const bibleAudio = new BibleAudio({ bibles, tts, settings, dataDir: config.dataDir });
const pipeline = new Pipeline({ db, settings, gmail, extractor, tts, audioDir, archiver });
const updater = new Updater({ config, settings });
const server = createServer({ config, db, settings, gmail, pipeline, tts, updater, voices, bibles, archiver, wallpapers, backups, bibleAudio, audioDir });

pipeline.adoptLegacyAudio();
pipeline.reclassify();

server.listen(config.port, config.host, () => {
	console.log(`devotion-server ${config.version} listening on http://${config.host}:${config.port} (data: ${config.dataDir})`);
	pipeline.start();
	backups.start();
	// The whole Bible was being read when the server stopped: carry on.
	bibleAudio.resumeReadAll();
});

for (const signal of ['SIGTERM', 'SIGINT']) {
	process.on(signal, () => {
		pipeline.stop();
		backups.stop();
		bibleAudio.interruptReadAll();
		server.close(() => {
			db.close();
			process.exit(0);
		});
		server.closeAllConnections?.();
	});
}
