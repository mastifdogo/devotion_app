# Devotion

A small self-hosted server that reads devotional emails from a Gmail inbox,
turns each one into a clean text entry with a short summary (Claude), and
narrates it to an MP3. A companion Android app syncs the entries and keeps
text and audio on the phone for offline reading and listening, with
per-person highlights and notes and downloadable Bible versions.

```
Gmail ──(OAuth, read-only)──▶ server ──▶ Claude: email → entries
                                │    └──▶ voice engine: entry → MP3
                                ▼
                          Android app (syncs, caches, plays)
```

| Folder | What it is |
|---|---|
| `server/` | The server: Node.js, SQLite, one dependency (the Anthropic SDK). API, admin web page, Gmail, extraction, audio, update check. |
| `android/` | The app: Kotlin, Jetpack Compose, Media3. |
| `deploy/` | Installer, systemd units, updater, and the Proxmox LXC template build (`deploy/lxc-template/`). |
| `.github/workflows/` | `ci.yml` (tests and builds on every push), `release.yml` (publishes a release). |

## Set up the server on Proxmox

1. On the Proxmox host, download the template from the
   [LXC template release](https://github.com/mastifdogo/devotion_app/releases/tag/lxc-template).
   The template is rebuilt only now and then; a new container installs the
   newest release by itself on its first start, so it must be able to reach
   github.com.

   With the repository private, the template has no public link: the
   download needs a GitHub token. Make one at
   <https://github.com/settings/personal-access-tokens/new>: a **fine-grained**
   token, *Only select repositories* → `mastifdogo/devotion_app`, *Repository permissions* →
   **Contents: Read-only**, nothing else. The same token goes into the
   container afterwards, so it can update itself. Keep it somewhere safe
   (GitHub shows it once).

   ```bash
   read -rs GITHUB_TOKEN && export GITHUB_TOKEN     # paste the token, then Enter
   curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github.raw" \
     -o pve-template.sh https://api.github.com/repos/mastifdogo/devotion_app/contents/deploy/pve-template.sh
   sh pve-template.sh download
   ```

   It saves `/var/lib/vz/template/cache/debian-13-devotion_amd64.tar.zst` after
   checking it against the release's `SHA256SUMS`. (While the repository is
   still public, `wget` of
   `https://github.com/mastifdogo/devotion_app/releases/download/lxc-template/debian-13-devotion_amd64.tar.zst`
   works too.)
2. *Create CT* from it: **Unprivileged**, **Nesting on** (Options → Features),
   1 GB memory, 8 GB disk. Before starting it, give it the token, so its
   first start can install the newest release from the private repository:

   ```sh
   sh pve-template.sh token <ctid>
   ```

   It writes `/etc/devotion/github-token` inside the container (root-only).
   Without it the container still starts, and the admin page's *Updates*
   says to save a token there. Start it.
3. Install the container's root certificate on your computer and phone
   (see [HTTPS](#https): download `http://<container-address>/ca.crt` and
   compare its fingerprint with the one on the console), then open
   `https://<container-address>/` in a browser. The start page
   offers **Continue to Devotion** (read and listen in the browser) and the
   **admin panel**. The address is shown
   on the container's console, above the login prompt; there is no need to
   log in on the console.
4. Sign in to the admin panel with the password the container made when it
   first started. It is in a file only root can read; on the Proxmox host:

   ```sh
   pct exec <ctid> -- cat /root/devotion-admin-password
   ```

   (The console shows the same line above its login prompt.) The first
   sign-in then asks you to choose your own password, at least 4 characters,
   and the generated one stops working. Nobody can choose the admin password
   from the browser before that, so a new container on the network can't be
   taken over by whoever opens the page first.
5. Everything else is set up in the admin panel, one page per subject in the
   sidebar (Status, Entries, Emails, Gmail, Claude, Audio, App & people,
   Wallpapers, Bibles, Archive, Backup; Settings, Updates, Theme and Log out
   at its foot):

   - **Gmail**: the OAuth client and the keywords (see below).
   - **Reading the emails**: your Anthropic API key.
   - **Audio**: works as installed (the Piper voice runs inside the container).
     Download more voices and every entry is read in each of them; each person
     picks their voice in the app, and the default voice is what they hear
     until they do. There is also a speaking pace, and an OpenAI-compatible
     speech API can be used instead. The Bible is read aloud too, a chapter at
     a time when someone presses Listen: by Piper, unless a person picks the
     speech API as their *Bible voice* in the app's settings (see
     [Listening to the Bible](#listening-to-the-bible)).
   - **Android app**: shows the address to type into the app, and the people
     who have connected.
   - **Bible versions**: which public-domain translations the server stores
     for the app to download.
   - **Archive**: moves older entries to the backup export.
   - **Backup**: copies of the database, at set times, to an NFS export (see
     [Backup](#backup-to-a-nas)).
   - **Settings**: the theme (system, light or dark) and the admin password.
   - **Updates**: what the updater last did, *Check now*, and automatic
     updates (see [Updates](#updates)).

To keep the data on the host instead of inside the container, bind-mount a
directory before the first start and give it to the service user (UID 990 in
the container is 100990 on the host):

```sh
pct set <ctid> -mp0 /path/on/host,mp=/var/lib/devotion
chown 100990:100990 /path/on/host
```

Five wrong passwords in a row from one address and that address has to wait
before it may try again: 30 seconds, then twice as long after each further
wrong one, up to 15 minutes.

Forgot the admin password? On the Proxmox host:

```sh
pct exec <ctid> -- devotion reset-admin-password
```

It prints a new generated password to sign in with; the page then asks you
to choose your own again.

### Connecting Gmail

Google requires your own OAuth client; it takes a few minutes, once.

1. In the [Google Cloud console](https://console.cloud.google.com/) create a
   project, enable the **Gmail API**, and configure the OAuth consent screen
   (External; add your own address as a test user).
2. Create credentials → **OAuth client ID** → type **Web application**. Under
   *Authorized redirect URIs* add the URI the admin page shows in its Gmail
   section (by default `http://localhost:8787/oauth/callback`).
3. Paste the client ID and secret into the admin page, enter your keywords,
   save, and press **Connect Gmail**.
4. Approve access in the tab that opens. Google then sends the browser to
   `http://localhost:8787/…`, which shows an error page unless the server
   runs on your own computer: that is expected. Copy the whole address from
   the address bar into the box on the admin page and press *Finish
   connecting*. (If the server has a public `https` address, enter it under
   *public https address* and the redirect lands on the server directly.)

The server asks for read-only access (`gmail.readonly`) and never changes
anything in the mailbox.

While the Google project's consent screen is in *Testing*, Google expires the
connection after 7 days and the admin page will ask you to reconnect. Press
*Publish app* on the consent screen to make it permanent; for a client only
you use, no review is needed.

### How much of the container it uses

Nothing to configure: the server reads the container's CPU cores and memory
while it runs and fits the audio work to them. The voice engine needs about
220 MB per run, so a 512 MB container makes audio one entry at a time, a
larger one with several cores up to four at once (one core is left for the
pages and the app), and below about 400 MB no audio is made and the Status
tab says why. Resize the container (`pct set <ctid> -memory 2048 -cores 4`)
and the server adjusts by itself, without a restart. The Status tab shows
what it found and what it is doing.

### When the mail is checked

On the **Gmail** tab, *Check for new mail at* takes one or more times of day
(`06:00`, or `06:00, 18:00`), and *Time zone* says whose clock they are on
(the server's own by default; a Proxmox container often runs on UTC, so pick
yours). The tab shows the server's time now and the next check. If the
server was off at a check time, it checks once when it starts again. *Check
mail now* on the Status tab checks straight away.

### Which emails are imported

Only emails that contain at least one of your **keywords** (in the subject,
the sender or the text) are imported; with no keywords set, nothing is read.
The optional *extra Gmail filter* narrows the search further with normal
Gmail search syntax, for example `from:daily@example.org newer_than:30d`.

Each matching email is read once. Claude returns the devotion(s) in it as
entries (title, date, scripture reference, a short summary, full text, and
every Bible reference in the text so the app can link it to the passage).

Sorting into the app's tabs is done by rules, not by Claude, so it comes out
the same every time:

| Subject | Tab | Date | Lesson |
|---|---|---|---|
| `Lesson 11 – Victory After Struggling` | Lessons | the date printed under "Lesson 11" in the email (the Sunday it is taught) | 11 |
| `November 15, 2026 – The struggle is spiritual` | Daily readings | the date in the subject | the lesson named in the reading's heading |
| anything else | Daily readings | the date Claude found, or the day it arrived | none |

A daily reading's scripture is the passage printed under its dated heading.
If one is filed wrong, press **Edit** next to it in the admin page's
*Entries* table to set the tab, lesson number, date or title by hand; the
rules then leave it alone (*Sort automatically* hands it back to them). The
app shows the change on its next refresh.

Claude leaves out the newsletter material around them; an email with no devotion in
it creates nothing. The *Emails read* table shows what happened to each one.

### Archive: keeping only the last month on the server

Older entries go to the same NFS export as the backups (see
[Backup](#backup-to-a-nas)), into an `archive` folder beside them. Set the
export on the **Backup** tab first, then under **Archive** set *Move old
entries to the backup export* to *Yes*. From then on, after each mail check,
entries older than the set number of days (30 by default, counted from when
the email arrived) are copied to
`<backup folder>/archive/<year>/<month>/<date>_<id>_<title>.txt` and `.mp3`
(one MP3 per voice). Each file is written under a temporary name and renamed
when complete, and only when the export lists every file at its full size
does the server drop the text and audio; it keeps the title, date, scripture
reference and summary. Phones keep whatever they had already downloaded.
Until archiving is on and an export is set, nothing is moved or removed.
Removing old backups never touches the `archive` folder.

The archive used to go to an SMB share of its own. A server that had one set
forgets those settings (the password included) when it is updated and keeps
archiving, now to the backup export. Files already on the old share stay
where they are.

### Backup to a NAS

Under **Backup**, enter the NFS export that copies of the database go to.
A backup holds every entry, person, highlight and comment and the settings (with the Gmail connection and API keys, so keep it private);
audio, voices, Bibles and wallpapers are made or downloaded again. Set the
times of day to back up (for example `03:00`) and how many to keep; older ones
are removed. *Back up now* makes one at once, and *Show backups* lists them,
each with a button to restore it (the server then restarts with it, keeping
the database it had as `devotion.db.before-restore`).

The export: the NAS's name or address, the export's path (such as
`/mnt/tank/backups`), a folder inside it, and the user and group ids to
write as (990, the container's `devotion` user, unless the NAS maps every
user to one of its own). The server speaks NFSv4.2 itself over TCP port
2049, so nothing is mounted and it works in an unprivileged container. On
the NAS: turn on NFSv4 (4.2), limit the export to the container's address,
set a *Mapall* user that owns only that dataset, and leave *Allow non-root
mount* off: the server connects from a reserved port, which its systemd
unit allows with `CAP_NET_BIND_SERVICE` and no other capability. A ZFS
snapshot task on the dataset keeps a deleted backup recoverable.

Each backup is uploaded under a temporary name and renamed when complete, so
a half-written one never shows up as a backup. *Test the share* writes and
removes a small file, and says how much space is free.

Backups to an SMB share are no longer offered. A server that made them
forgets those settings (the password included) when it is updated, and the
Backup tab says it is not being backed up until an NFS export is set.

### Reading in a browser

The server's address opens a start page with two choices: **Continue to
Devotion** (`/read`), which shows the Daily readings and Lessons tabs, each
entry's summary and text, and plays its audio in any voice the server has at
the speed you choose; and **Sign in to the admin panel** (`/admin`). The
reader needs no sign-in, like the app.

The reader asks for your name the first time (the same profiles as the app)
and has three tabs: **Daily readings**, **Lessons** and **Bible**. The Bible
tab offers the versions you have downloaded in the app (the app tells the
server), or all of the server's if you have none yet; verse references in a
reading are links that open it at the passage. On a desktop the page uses
the whole width: the list, then the reading and the Bible side by side,
each in its own window that scrolls on its own; drag the divider between
them to share the width (double-click it to even them out) and close
either with its ×. On a phone, one at a time. The ⚙ icon opens a settings
page: your profile, the theme, a wallpaper from the server, the window
opacity, and how much darker list items are than the window. The house icon goes back to the start page.

The wallpaper works as in the app. *Keep my wallpaper* stays with the one
you chose; *A new wallpaper each time* picks another whenever the website is
opened (the start page or the reader), from all topics or the one you
choose, never the same twice in a row, and of a picture wider than the
window a different part each time. *Prefer dark wallpapers in the evening*
takes only dark ones between the two times you set (19:00 to 07:00 unless
changed), when the server has any. These choices are kept in the browser.

**Autoplay** works here as in the app (see [The Android app](#the-android-app)):
when a reading or lesson has been heard to the end, the latest unread daily
reading opens and plays, then the latest unread lesson, then the Bible from
the chapter autoplay reached. A reading counts as read once it was heard or
scrolled to the end. What is read and the place in the Bible are kept in the
browser, per profile, separately from the app's. Settings has the switch and
shows the place, with *Start over*. Some browsers (Safari on a phone above
all) will not start audio by themselves: the next item then opens with its
player waiting to be pressed.

### Wallpapers

Under **Wallpapers**, pick a topic (Nature, Mountains, Ocean, … or your own
words), which kinds (General, Anime, People), the order and whether only
phone-shaped images should show, then *Search Wallhaven*. Tap the ones you
like and press *Add selected* (or *Add the top 12* for the whole first page):
the server downloads them from [wallhaven.cc](https://wallhaven.cc), and the
app's Wallpapers screen shows them by topic. Only safe-for-work images are
ever searched, without a Wallhaven account. The phone never contacts
Wallhaven: it streams wallpapers from this server while it can reach it,
and keeps only the one it uses as the app's background.

### Bible versions

Under **Bible versions**, *Add* downloads a translation to the server; the
app can then download it for offline reading. The list holds public-domain
translations only (King James, American Standard, Young's Literal, Bible in
Basic English, Webster, Geneva, American King James, and the Spanish
Reina-Valera 1909); modern copyrighted translations are not included. Texts
come from [scrollmapper/bible_databases](https://github.com/scrollmapper/bible_databases)
at a fixed commit and are checked against a pinned checksum.

The app carries the King James Version itself
(`android/app/src/main/assets/bibles/kjv.json`, written from that same
download by `node server/scripts/app-bible.js`). The server does not need it
for reading; it downloads it by itself the first time someone listens to a
King James chapter.

### Listening to the Bible

In the app and on the website a chapter has **Listen**. The server reads the
chapter the first time anyone asks for it (a moment with Piper, longer on a
small container) and keeps the audio; the app keeps what it has played, up to
about 300 MB.

- **Piper reads the Bible by default**, in the server's default voice, as soon
  as the server has a Piper voice (the template comes with one). Under
  **Audio** the owner can hand it to a local speech server or switch it off.
- **The speech API (OpenAI's, or one like it) never reads the Bible on its
  own.** When it has a key, each person can choose it in the app under
  *Settings → Bible voice*; only the chapters that person then listens to are
  sent to it. *In the app, a person may pick the speech API to read the Bible*
  under **Audio** takes the choice away. The website always uses the server's
  own voice. Because the service bills for every chapter and the app has no
  login, it reads at most 100 new chapters in 24 hours (*The most new
  chapters the speech API reads in a day*, under **Audio**); chapters it has
  read before, and the server's own voice, are not limited.
- **Read the whole Bible with Piper** (under **Audio**): pick a version and
  press *Read it all now*, and the server reads every chapter ahead of time, in
  the voice the Bible is read in, so nobody waits for a chapter. That is many
  hours of work (days on a small container) and roughly 2 GB of disk for a
  whole Bible. It shows how far it is, carries on after a restart, skips
  chapters it already has, and can be stopped at any time.
- While a chapter plays, **Follow** keeps the verse being read in the middle
  of the screen, and a verse's number starts the reading from that verse.
  While nothing plays, **Auto scroll** moves the chapter up at a steady pace
  (− and + change it), which also works where the Bible is not read aloud.
  Scrolling by hand lets go; the button takes hold again.

## The Android app

Install the APK from the release page and type in the server's address (just
the IP address is enough). The app tries HTTPS first and falls back to
`http://<address>:8787` for a server from before HTTPS, so an address saved
in an older version keeps working after the server moves (with its notes,
progress and audio). It trusts the server's certificate once the server's
root certificate is installed on the phone ([HTTPS](#https)); until then it
says how. There is no password or token: the app asks each
new person for their name and keeps their highlights and notes under that
profile, on the server, so they follow the person to another device. Because
there is no login, anyone on the network who knows the address can read the
entries and pick any profile: keep the server on your home network and don't
forward its port to the internet.

In an entry, tap a sentence to highlight it or attach a comment. The player
has a speed setting; Settings also has the theme (system, light, dark), the
profile, and **Check for updates**. The Bible screen opens the entry's
scripture reference; the King James Version comes with the app, so the Bible
works before the app has ever reached a server, and other versions are
downloaded from the server. The app syncs on start and on refresh and works
offline with what it has.

**Autoplay** (Settings → Playback speed, on by default): when a reading or
lesson has been heard to the end, the app plays the latest unread daily
reading; when all daily readings are read, the latest unread lesson; and when
those are read too, the Bible, one chapter after another in the version the
Bible tab was last open in. The app remembers the chapter autoplay reached
(per person, on the phone), so listening this way works through the whole
Bible; a chapter stopped part-way is taken up again at the verse it was in.
Chapters played by hand in the Bible tab do not move that place. Settings
shows it, with *Start over*.

## HTTPS

The server is reached only over HTTPS, the same set-up as DMS and Ledger.
Inside the container, Caddy listens on ports 80 and 443 and passes requests
to the server, which listens on `127.0.0.1:8787` and nowhere else. Its
certificate comes from a certificate authority (CA) that Caddy creates **in
your container, at its first start** (or, in a container from before HTTPS,
when the update that brings it is installed). No two containers share one,
the template has none, and nothing outside your network is involved.

Each device (computer, phone) trusts this CA's root once:

1. **Read the fingerprint on the console.** It is shown above the login
   prompt and in the login message, and `devotion-tls fingerprint` prints it
   (`pct exec <ctid> -- devotion-tls fingerprint` from the Proxmox host).
   It looks like `3B:9F:…:A1`.
2. **Download the root** over plain http, on purpose:
   `http://<container-address>/ca.crt`. It is the only thing served without
   HTTPS; it is a certificate, not a key.
3. **Compare, then install it as a trusted root:**
   - **Android** (the app and Chrome): Settings → Security → Encryption &
     credentials → Install a certificate → CA certificate, and pick the file.
     Trusted credentials → User shows its fingerprint. Android then shows
     "network may be monitored": that is the normal result of adding a CA.
   - **Windows**: `certutil -hashfile devotion-root.crt SHA256`, then
     double-click → Install Certificate → Local Machine → Trusted Root
     Certification Authorities.
   - **macOS**: `openssl x509 -in devotion-root.crt -noout -fingerprint -sha256`, then
     `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain devotion-root.crt`.
   - **iPhone**: open the address in Safari, install the profile (Settings →
     General → VPN & Device Management), then switch on full trust for it
     under Settings → General → About → Certificate Trust Settings.
   - **Firefox** keeps its own list: Settings → Privacy & Security →
     Certificates → View Certificates → Authorities → Import.

> This root can sign a certificate for any name, not only this server's.
> Its key lives in the container
> (`/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.key`):
> keep the container to yourself, and remove the root from a device when you
> stop using Devotion.

**Names.** A certificate is valid only for the names it lists: first start
lists the container's hostname, `<hostname>.lan` and its IP addresses, and an
address it gets later (a new DHCP lease, Tailscale) is added when Caddy next
starts. By hand: `devotion-tls names`, `devotion-tls add-name NAME`,
`devotion-tls remove-name NAME`. They are kept in `TLS_NAMES` in
`/etc/devotion/devotion.env`; `/etc/caddy/devotion/Caddyfile` is rewritten
from them (never edit it by hand).

**Renewals** are Caddy's: the root lasts 10 years, the certificates devices
see 12 hours, renewed by themselves. The container's clock must be right.

**Backups never hold the CA's key**, so a container rebuilt from the template
has a new root that every device trusts again. Browsers that visited the old
one refuse (not just warn) for 30 days until it is (HSTS).

**`bind: permission denied`** in `journalctl -u caddy`: the container needs
nesting (`pct set <ctid> --features nesting=1`, then reboot it).

**The update that brings HTTPS** installs Caddy (the Caddy project's own package, pinned to 2.11.9; if that fails,
nothing changes and the old version keeps running), creates the CA and moves
the server behind it: `http://<address>:8787/` stops answering. Update the
Android app first (it then finds the server either way), and install the root
on each device.

## Updates

- **Server**: admin page → *Updates* → *Check now*. The
  server itself runs unprivileged and installs nothing: it writes an empty
  request file (`/var/lib/devotion/update-config/run-now`), and a root-owned
  updater in the container (`devotion-update`, started by
  `devotion-update.path`) does the rest. It finds the newest release through
  github.com's `releases/latest` redirect (no API call, so no hourly limit),
  or GitHub's API with the token saved under *Updates* (a private repository),
  downloads it with `SHA256SUMS` into a root-only cache and checks it, copies
  the database aside, installs the release with its own installer, and checks
  that the server answers within a minute; if it doesn't, the release before
  and the database copy are put back. It writes what happened to
  `/var/lib/devotion/update-status/status.json`; the log is
  `journalctl -u devotion-update`. Releases come from the repository named in
  `/etc/devotion/update-repo` (root's; set `DEVOTION_UPDATE_REPO=owner/name`
  when running `deploy/install.sh` for a fork). To install one particular
  release, also an older one, run `devotion-update v1.2.3` as root in the
  container.
- **Automatic updates**: off. `devotion-update.timer` starts the updater every
  night (and five minutes after boot), and it installs a new release only if
  `/var/lib/devotion/update-config/auto` holds the word `on`, at most once in
  20 hours. Switch it on with *Install new releases automatically* on the
  admin page's *Updates*.
- **New container**: first boot asks the updater for the newest release, so a
  container made from an older template catches up on its own.
- **App**: Settings → *Check for updates* → *Download and install*. The
  download is opened only if it is this app (Android then checks that it is
  signed with the same key).

**A private repository** needs a read-only GitHub token: a fine-grained token
with *Contents: Read-only* on this repository only. Save it on the admin page's
*Updates* → *GitHub token*. The server keeps it for *See the newest release*
(release notes) and hands it to the updater, which keeps it in
`/etc/devotion/github-token` (root, 0600), finds and downloads releases through
GitHub's API with it (the token goes to `api.github.com` only), and checks for a
new release straight away. *Remove* forgets it. Without a token the updater uses
github.com's public links, as before. The Android app needs the same token in
its own Settings → *GitHub token* to check for and download new APKs from a
private repository.

### Publishing a release

Push the work to `main`, wait for CI (it builds the template on every push),
then run the *Release* workflow on `main` with the tag:

```sh
gh api -X POST repos/mastifdogo/devotion_app/actions/workflows/release.yml/dispatches \
  -f ref=main -f 'inputs[tag]=v1.2.3'
```

(or Actions → Release → Run workflow). Where neither a tag push nor a
dispatch is possible, push a branch named after the release, pointing at a
commit on `main`: `git push origin origin/main:refs/heads/release/v1.2.3`
(`release-template/v1.2.3` to rebuild the template too). The workflow
creates the tag and the release and deletes the branch.

It publishes the server tarball, the APK and `SHA256SUMS`. A release that
raises the middle number (v0.5.3 → v0.6.0) also rebuilds the Proxmox
template into the fixed `lxc-template` release
(`debian-13-devotion_amd64.tar.zst`, never marked latest); fixes don't. Tick
*Rebuild the LXC template* for a fix that changes the image itself. A re-run
with the same tag replaces the assets.

Android only installs an update over an app signed with the same key. Create
a keystore once and store it as repository secrets (names are listed at the
top of `.github/workflows/release.yml`):

```sh
keytool -genkeypair -v -keystore release.jks -alias devotion -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 release.jks   # → ANDROID_KEYSTORE_BASE64
```

Without the secrets the APK is signed with a throwaway key and each new
version needs the old one uninstalled first.

## Development

```sh
cd server && npm ci
npm test                                  # no network or keys needed
DATA_DIR=./data node src/main.js          # http://localhost:8787/
```

```sh
cd android && ./gradlew assembleDebug     # needs the Android SDK
```

```sh
make release VERSION=v0.0.0-dev           # dist/devotion-…-linux-amd64.tar.gz
sudo deploy/lxc-template/build-lxc-template.sh --release dist/devotion-v0.0.0-dev-linux-amd64.tar.gz
python3 deploy/lxc-template/check-template.py dist/debian-13-devotion_v0.0.0-dev_amd64.tar.zst
```

### The app's API

No authentication; meant for a home network.

| | |
|---|---|
| `GET /api/health` | `{"ok":true,"version":"…"}` |
| `GET /api/entries` | All entries, with `server_time`. Archived ones have `"archived":true` and no body or audio. |
| `GET /api/entries?since=<server_time>` | Entries changed since then; deleted ones come back with `"deleted":true`. |
| `GET /api/entries/<id>/audio` | The MP3. |
| `GET` / `POST /api/profiles` | List people; create one from `{"name":"…"}` (an existing name returns that profile). |
| `GET /api/profiles/<id>/annotations[?since=]` | That person's highlights and notes. |
| `PUT /api/profiles/<id>/annotations/<uuid>` | Save one; the later `updated_at` wins. Delete with `"deleted":true`. |
| `GET` / `PUT /api/profiles/<id>/bibles` | The Bible versions that person has downloaded in the app (`{"bibles":["kjv"]}`; PUT replaces the list). |
| `GET /api/bibles`, `GET /api/bibles/<id>` | Bible versions on the server (with `audio`: whether chapters are read aloud, and `audio_premium`: the speech API voice a person may ask for), and one version's text. |
| `GET /api/bibles/<id>/audio/<book>/<chapter>` | The chapter's MP3 (book from 0, chapter from 1), or `202` while it is being made. `?voice=premium` asks for the speech API's voice instead of the server's own. |
| `GET /api/bibles/<id>/audio/<book>/<chapter>/verses` | When each verse is heard in that MP3: `{"duration":…,"exact":…,"verses":[{"verse":1,"start":0,"end":5.4}]}`; also `202` while it is being made. |
| `GET /api/wallpapers`, `/api/wallpapers/<id>`, `/api/wallpapers/<id>/thumb` | Wallpapers on the server by topic, a full image, a thumbnail. |

### Server settings

Everything is set on the admin page and stored in the database. The
environment (`/etc/devotion/devotion.env` in the container) only holds
`PORT`, `DATA_DIR`, `GITHUB_REPO`, the Piper paths, and optionally
`ADMIN_PASSWORD` to fix the password instead (then it can only be changed
there). Without it the first password is generated on the server
(`devotion init-admin-password`, which first boot and `deploy/install.sh`
run, writing it to `/root/devotion-admin-password`) and replaced by the
admin's own at the first sign-in.
