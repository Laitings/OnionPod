# OnionPod

OnionPod is a podcast player for Android and the web. Search the Apple podcast directory, open a public HTTPS RSS or Atom feed, follow shows, and build a listening queue. The player supports seeking, speed changes, and resuming episodes. The library, queue, and listening progress are saved locally.

## Web

Install Node.js 22.13 or later. From the repository root:

```sh
node server.mjs
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). No npm install or API credentials are required for local browsing. Run `node --test` for the web, feed relay, and account sync checks.

The Node server retrieves directory results and public feeds because browsers cannot read every publisher's feed directly. Audio streams directly from the publisher. The server binds to loopback by default. Use a Node host with HTTPS and request limits when deploying the web app.

## Private sync staging on Synology

Use the existing Container Manager project and keep the `OnionPod Private` reverse-proxy profile in place during testing. The Node container's host port should stay bound to `127.0.0.1:4173`. The app reads these environment variables:

- `DATA_DIR=/data` enables sync and protects the web search and feed relay with sign-in. Back up the persistent directory with a SQLite-aware backup or stop the container before copying it. Sessions and sync state are stored in `onionpod.sqlite3`.
- `PUBLIC_ORIGIN=https://podcasts.example.com` sets the browser origin allowed to sign in and exchange data. Set it to your actual HTTPS address without a trailing slash or path. Pass the same origin with `-PonionpodSyncOrigin=https://podcasts.example.com` when building the Android app.

After deploying the code to private staging, provision the single owner account inside the running container. Substitute the service name from `docker compose -f /volume1/docker/onionpod/compose.yaml config --services`:

```sh
docker compose -f /volume1/docker/onionpod/compose.yaml exec SERVICE node sync-admin.mjs
```

Save the generated password in a password manager. Using `node sync-admin.mjs --rotate` replaces the password and revokes all sessions without deleting follows or progress. The app has no public account registration.

Open **Sync** on the web and Android and sign in with the same password. The first sign-in imports existing follows and listening positions. Both apps keep local changes and retry when they can reach the server. Android also uploads playback checkpoints while its playback service runs. The latest dated update wins, so a recent rewind or unfollow is preserved. The queue syncs too: the most recently changed queue replaces the other, except on the first sync, which combines them. Android sends queue changes made while it was closed when you next open it. Download files and new episode badge counts stay on each device. Update the sync server before the apps, because an older server rejects queue data and pauses sync. Bookmarks sync the same way: they are shared by the web and Android, deleting one removes it on both devices, and bookmarks made before signing in are shared at the first sync. An older server rejects bookmark data and pauses sync, so update the server first.

**Continue Listening** on Discover resumes your most recent unfinished episode. With sync enabled, it includes playback from the other device. Tap the × on a card to remove it from the list on both devices; your position is kept, and the episode returns if you play it again. Update the sync server before the Android app when upgrading, because an older server rejects removals and pauses sync. Existing listening positions are kept when the server adds episode metadata to its database.

**Suggested for you** on Discover compares words in the descriptions and recent episode titles of up to ten followed shows (most recently played first) with shows found by searching the directory for those words. Each card names the followed show it resembles. The matching runs on the device, filters English and Norwegian filler words, and is refreshed daily or when your follows change. The first run reads several dozen feeds, so it can take a while and use noticeable mobile data.

Episodes played to within 30 seconds of the end are tinted blue and marked **Listened**. Use **Hide listened** on a podcast page to leave them out; the choice is saved per device. The circled check on an episode marks it listened or not listened by hand and syncs like other progress. Seeking back to the very start of an episode also records it as listened.

On a podcast page, the − / + button beside **About the podcast** hides or shows the description. The choice is saved per device and applies to every podcast.

**Sleep timer** (moon, in the player) pauses after 15 to 60 minutes or at the end of the episode.

Each podcast page sets its own **speed** and **intro skip**, saved per device. Changing speed in the player also changes it for the playing podcast; **Default for others** on any podcast page sets the speed for podcasts without their own. The intro is skipped when an episode starts from the beginning.

Podcast pages can **search** episode titles and notes and switch between **newest** and **oldest first**.

On Android, the bell beside a followed podcast's cover turns on notifications for that podcast only; the switch in Settings turns all alerts on or off. A system job checks about every four hours when there is a network, so alerts are not immediate, and Android may delay them further to save battery.

**Inbox** shows new episodes from followed podcasts, newest first, and its tab shows how many are waiting. The first feed check establishes a baseline. Play or dismiss an episode to clear it, or use **Delete all** to empty the inbox. With sync signed in, the web and Android share one inbox. The server must run this version before devices with it can sync. Opening the podcast clears its badge and keeps the episode in the inbox.

Podcast pages show **Upcoming** when the feed lists a future release. Future-dated episodes become eligible for the episode list and new episode counts on feed checks after their release time. When the feed gives no upcoming date, a consistent recent daily, weekday, weekly, or every-other-week schedule may appear as an estimate.

Tap the heart on an episode card to save it under **Library → Favorites**. Favorites are saved on the device where you add them.

Before making the site reachable from mobile data, verify that a signed-out request to `/api/search?q=podcast` and `/api/feed?url=https://example.com/feed.xml` receives HTTP 401 from OnionPod on an allowed network. In private staging, test follow and unfollow in both directions, then pause an episode on Android and resume it on the web. Verify Movie Tracker still works. Repeat the phone test over mobile data after the NAS access profile is deliberately opened.

## Android

Open the repository root in Android Studio. Install Android SDK Platform 37 and Build Tools 36.0.0. Use Android Studio's bundled JDK or JDK 17 or later for Gradle. Run `android-app` on an Android 7.0 (API 24) or newer device or emulator with an updated Android System WebView.

With `JAVA_HOME` and `ANDROID_HOME` configured, build and lint from the root:

```powershell
.\gradlew.bat :android-app:assembleDebug :android-app:lintDebug
```

On macOS or Linux use `./gradlew` in place of `.\gradlew.bat`. The debug APK is at `android-app/build/outputs/apk/debug/android-app-debug.apk`.

Android packages the shared interface locally and accesses feeds directly. Media3 runs playback in a service and exposes Android media controls. When an episode finishes, the service starts the next queued episode even if the app is in the background or the screen is locked. Downloaded episodes play from their local file. Download episodes from their episode lists and play completed downloads from the Downloads tab.

Tap the artwork or title in the Android mini player to open a full-screen player. Tap the large artwork to open the podcast’s page. Use the arrow at the top or the Back button to close the player.

When Android pauses playback after an audio output disconnects, OnionPod rewinds by 15 seconds so you hear that part again when you press Play. After a phone or internet call, playback resumes 5 seconds earlier. Both amounts can be changed or turned off in Settings. Alerts that temporarily take audio focus resume playback at the same position when the alert releases focus.

The cog in the top bar opens Settings. On both platforms it sets the default playback speed and the skip back and skip forward lengths. A speed chosen on a podcast's page, or with the player's speed control while that podcast plays, still overrides the default. On Android, Settings also holds the rewind after a disconnect or call, new episode notifications, and device sync, which replaces the Sync button in the top bar. Settings are stored on each device and do not sync.

## Project layout

- `web/` contains the shared HTML, CSS, and JavaScript. It has no framework or build step.
- `server.mjs` serves the web interface and relays directory and feed requests.
- `android-app/` packages the interface in a WebView and handles native playback and downloads.

The shared interface keeps product behavior consistent. Native Android code keeps playback independent of the screen for an active episode and uses the system download manager. See [AGENTS.md](AGENTS.md) for contributor guidance.
