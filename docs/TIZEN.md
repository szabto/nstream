# nStream on a Samsung TV (Tizen)

This packages the same web UI as a Tizen `.wgt` app that runs locally on the TV and talks to
the nCore Streamer server on your Mac over your home network. You only need to do this setup
once per TV.

## 1. Put the TV into Developer Mode

1. On the TV, open **Apps**.
2. Using the remote, enter `12345` (just type the digits — no on-screen prompt appears).
3. A "Developer mode" dialog opens. Turn it **On**.
4. Enter your Mac's IP address as the **Host PC IP** (find it with `ipconfig getifaddr en0` on
   the Mac, or check your router's device list).
5. Restart the TV when prompted.
6. After restart, open **Apps** again to confirm Developer mode is on — the TV's IP address is
   shown there; note it down, you'll need it below.

Tip: give the Mac a static IP or a DHCP reservation in your router so this host IP (and the
server address you'll enter in the app) don't change later. The app also only stores the Mac's
address in the TV's `localStorage` once you set it, via Settings → "Server address" inside the
app, so you'd otherwise need to update it there again if your Mac's IP changes.

## 2. Install the Tizen command-line tools

1. Download **Tizen Studio** (the command-line tools are enough — you don't need the IDE) from
   https://developer.tizen.org/development/tizen-studio/download
2. Run the installer and, in the package manager it opens, install the **TV Extension**
   (Extension SDK → TV Extensions) in addition to the base packages.
3. Add the tools to your shell's `PATH`, e.g. in `~/.zshrc`:
   ```sh
   export PATH="$HOME/tizen-studio/tools/ide/bin:$HOME/tizen-studio/tools:$PATH"
   ```
4. Open a new terminal and confirm both tools are found:
   ```sh
   tizen version
   sdb version
   ```

## 3. Create a Samsung certificate

Samsung TVs only install `.wgt` packages signed with a Samsung certificate, which is tied to
your TV's **DUID**.

1. Find the DUID: on the TV, open **Apps → Developer mode** (or, from the Mac, after `sdb
   connect <tv-ip>`, run `sdb shell 0 deviceinfo` — look for `the duid`).
2. In Tizen Studio, open **Tools → Certificate Manager**.
3. Choose **Samsung** → **Create a new certificate** (or "Samsung Certificate Extension" if
   prompted to install it first).
4. Sign in with (or create) a Samsung account when asked.
5. Add the TV's DUID to the certificate's **Device list** (Device Manager tab) — without this,
   installation fails even with a valid signature.
6. Give the certificate profile a name, e.g. `nstream`. This is what you pass as the second
   argument to `scripts/tizen-install.sh`.

## 4. Build, package and install

From the project root on your Mac:

```sh
scripts/tizen-install.sh <tv-ip> [cert-profile]
```

- `<tv-ip>` — the TV's IP address (same one noted in step 1).
- `[cert-profile]` — the certificate profile name from step 3 (defaults to `nstream`).

This runs `npm run tizen:build` (a Vite build with relative `./assets/...` paths into
`dist-tizen/`, since the app loads from `file://` rather than from the Mac's HTTP server),
packages it as a signed `.wgt`, connects to the TV over `sdb`, and installs it.

You can run `npm run tizen:build` on its own any time to just produce `dist-tizen/` without
packaging or installing (useful for inspecting the output, e.g. confirming
`dist-tizen/index.html` only references relative asset paths).

## 5. First launch: point the app at your Mac

The first time nStream runs on the TV, it won't know your Mac's address yet (the browser build
assumes it's being served by that same Mac, but the TV app isn't) — it shows a **Server
address** screen. Enter the server's local address (your Mac, or the NAS running the Docker
image), e.g. `http://192.168.1.20:8080`, and press
**Connect**. The app checks `GET <address>/api/health` before saving; if that fails, check:

- The Mac server is running (`npm start` from the project root, or however you normally run it).
- The address is reachable from the TV's network (same LAN/VLAN, no firewall blocking the port).
- You used `http://`, not `https://` — the server doesn't have a TLS certificate.

Once set, this is remembered on the TV (it's a plain hostname/port, no credentials); change it
later from **Settings → Server address** in the app (or the **Server address** button on the
Setup screen). If the saved address stops answering at launch (server moved or off), the app
shows the Server address screen again with a "Can't reach …" note, prefilled with the old
address.

## Remote control

- **Arrow keys**: move focus between rows, cards, buttons and panel items.
- **Play/Pause, Play, Pause, Stop, Rewind, Fast-forward**: standard media key behaviour during
  playback. Stop returns to the movie page.
- **Red** (Color F0): opens Audio & Subtitles during playback.
- **Green** (Color F1): opens the Quality picker during playback.
- **Return/Back**: closes an open panel first; otherwise goes back a page; on the Home screen,
  exits the app.

## Troubleshooting

- **"tizen"/"sdb" not on PATH"** — re-check step 2; `scripts/tizen-install.sh` also looks for
  them under `~/tizen-studio/tools/` by default if they aren't on PATH, so this usually means
  Tizen Studio isn't installed there either.
- **Install fails with `[118, -4] Load archive info fail`** — the Tizen `package` attribute in
  `tizen/config.xml` (`tizen:application package="..."`) must be *exactly* 10 alphanumeric
  characters; Samsung's installer silently rejects any other length. This is already the case
  in the committed `tizen/config.xml` — only relevant if you change it.
- **`tizen package` fails to sign** — the certificate profile name must match exactly what you
  named it in Certificate Manager; list profiles with `tizen security-profiles list`.
- **`sdb connect` succeeds but `tizen install` can't find the device** — run `sdb devices` and
  make sure the TV shows as `device` (not `offline`); Developer mode may need to be re-enabled
  after a TV software update.
- **App installs but shows "Server address" every launch** — the TV's Developer mode "Install
  path" sometimes reinstalls into a fresh app-data sandbox; this is expected after each
  `tizen install`, just re-enter the address once.
- **"Could not reach that address" on Server address, or API calls silently fail with 421
  `bad_host`** — every request must arrive with a `Host` header the server recognises: this
  machine's `localhost`/`127.0.0.1`/`::1`, its own hostname (and `<hostname>.local`), or one of
  its actual LAN IP addresses — this stops "DNS rebinding" (a hostile domain pointed at this
  Mac's IP tricking a browser into treating it as same-origin). If you reach the server through
  some other hostname (a reverse proxy, a custom local DNS entry like `nstream.lan`, etc.), add
  it to the optional `ALLOWED_HOSTS` environment variable (comma-separated), e.g.
  `ALLOWED_HOSTS=nstream.lan npm start`. Using a plain IP or `http://<mac-ip>:<port>` as the
  Server address (as this doc recommends) never needs this.
- **API calls silently fail with 403 `forbidden_origin`** — once the Host check above passes,
  state-changing requests (login, settings, starting playback, etc.) are further only accepted
  with no `Origin` header, a same-origin `Origin`, or one listed in the optional
  `ALLOWED_ORIGINS` environment variable (comma-separated), as a defence against other websites'
  pages making requests to your local server. Real Tizen TVs tested so far send no `Origin`
  header at all, so this shouldn't normally come up — but if a future TV firmware starts sending
  one and it gets rejected, set `ALLOWED_ORIGINS` to match, e.g.
  `ALLOWED_ORIGINS=http://my-tv-origin.example npm start`.
- **Playback stalls / "No peers yet"** — this is unrelated to Tizen packaging; the same cause as
  on the browser (torrent has no seeders right now).
