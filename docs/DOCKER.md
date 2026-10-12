# nStream on a NAS (Docker + NVIDIA NVENC)

This runs the nCore Streamer server in a Docker container on a Linux NAS with an NVIDIA GPU
(written for a Quadro P1000). The GPU decodes (NVDEC), scales and tone-maps (CUDA) and encodes
(NVENC) whenever a video has to be transcoded; files the TV or browser can play as they are
are still sent directly or just repackaged, with no encoding at all.

The image works without a GPU too: it then transcodes on the CPU (libx264), which is much
slower but is fine for SD content or for testing.

## What's in the image

| Piece | Choice | Why |
|---|---|---|
| Base | `nvidia/cuda:12.9.1-base-ubuntu24.04` | Sets up the NVIDIA Container Toolkit environment and is about 100 MB. The NVENC/NVDEC/CUDA driver libraries are mounted from the host at runtime. The multi-GB `runtime` image would add cuBLAS/NPP, which nothing here uses. |
| ffmpeg | `jellyfin-ffmpeg7` (FFmpeg 7.1) from Jellyfin's official apt repo | Built with `--enable-nvenc --enable-cuda --enable-cuvid` and ships `scale_cuda` plus Jellyfin's **`tonemap_cuda`**, which does HDR→SDR on the GPU. Stock FFmpeg and BtbN builds have no CUDA tone-mapper. It also includes `zscale`/`tonemap` (the CPU fallback), libx264, and OpenCL/Vulkan. It's the same build Jellyfin uses on millions of NVIDIA boxes, and it's available for amd64 and arm64. |
| Node | Node 25 (official binary copied from `node:25-bookworm`) | The server runs TypeScript directly (`node src/main.ts`). |
| User | `nstream` (uid 1000), not root | The data volume must be writable by uid 1000 (see below). |

At startup the server picks the encoder (`ENCODER` = `nvenc` / `cpu` / `auto`). For NVENC it
first runs a 0.2-second test encode. If that fails (no GPU passed through, wrong driver), it
logs a warning and **falls back to the CPU** instead of failing every playback. It also checks
`ffmpeg -filters`: if `tonemap_cuda` is missing, HDR is tone-mapped on the CPU (`zscale` +
`tonemap`).

## 1. NVIDIA driver on the NAS

The P1000 is a Pascal card. **Driver branch 580 is the last one that supports Pascal**, so
install a 580.x driver (newer branches drop the card). Use your distribution's packages or
NVIDIA's `.run` installer. On Debian/Ubuntu, for example:

```sh
sudo apt install nvidia-driver-580     # Ubuntu; on Debian: nvidia-driver from non-free
sudo reboot
nvidia-smi                             # must list "Quadro P1000" and a 580.x driver
```

## 2. Docker + NVIDIA Container Toolkit

Install Docker Engine with the compose plugin (https://docs.docker.com/engine/install/), then
the NVIDIA Container Toolkit
(https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html):

```sh
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
  | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
  | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
  | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
sudo apt update && sudo apt install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

Check that a container can see the GPU:

```sh
docker run --rm --gpus all nvidia/cuda:12.9.1-base-ubuntu24.04 nvidia-smi
```

## 3. Get the code and build the image

```sh
git clone <this repo> nstream && cd nstream
docker compose build          # or: docker buildx build --platform linux/amd64 -t nstream:latest --load .
```

You can also build on another machine and copy the image over:

```sh
docker buildx build --platform linux/amd64 -t nstream:latest --load .
docker save nstream:latest | gzip > nstream.tar.gz
# on the NAS:
gunzip -c nstream.tar.gz | docker load
```

Building on an Apple Silicon Mac uses emulation and takes several minutes.

## 4. Secret key and data directory

The nCore password is stored in `data/secrets.enc`, encrypted with AES-256-GCM. The key is
**not** stored in the data directory. It comes from the `SECRET_KEY` environment variable, or
from a Docker secret mounted at `/run/secrets/nstream_key`. Without a key the server refuses to
start and says so in the log.

```sh
echo "SECRET_KEY=$(openssl rand -hex 32)" > .env
chmod 600 .env
mkdir -p data && sudo chown 1000:1000 data     # the container runs as uid 1000
```

Keep `.env` safe. If you lose the key, the server can't decrypt `secrets.enc`. Fix it by
deleting `data/secrets.enc` and entering the nCore password again in the app.

Optional settings in `.env`:

- `ALLOWED_HOSTS=nas.lan,nstream.home`: extra host names you use to reach the server. The NAS's
  own IP addresses and hostname are always accepted (see "Networking" below).
- `TZ=Europe/Budapest`

To use a Docker secret instead of an environment variable, put the key in a file. Then remove
`SECRET_KEY` from `docker-compose.yml` and add:

```yaml
    secrets: [nstream_key]
secrets:
  nstream_key:
    file: ./nstream_key   # contents: the hex key
```

## 5. Start it

```sh
docker compose up -d
docker compose logs -f
```

Look for a log line like
`"encoder":{"encoder":"nvenc","cudaTonemap":true,"zscale":true} ... transcode encoder / secret store`.
If it says `"encoder":"cpu"`, a warning just below it explains why NVENC wasn't usable.

`docker ps` should show the container as `healthy` within about 30 s. You can also check it
directly: `curl http://127.0.0.1:8080/api/health` → `{"ok":true}`.

## 6. First-run setup

1. In a browser, open `http://<nas-ip>:8080`.
2. Enter your nCore username and password and your TMDB API key, as on the Mac. The password goes
   into `data/secrets.enc`.
3. Library, progress, cache and settings live in `data/app.db`. Downloads live in `data/torrents`.

Moving from the Mac: copy the Mac's `data/app.db` (and `data/torrents` if you want to keep
the cache) into the NAS's `data/` while the container is stopped. The password is **not** in
`app.db` (it was in the macOS Keychain), so enter it once in Settings.

## 7. Point the TV at the NAS

In the TV app (see `docs/TIZEN.md`), open **Settings → Server address** and enter
`http://<nas-ip>:8080`. Give the NAS a DHCP reservation so the address doesn't change.

## Networking

The compose file uses `network_mode: host`, which means:

- The server's Host-header allowlist (DNS-rebinding protection) is built from
  `os.networkInterfaces()` and the hostname. With host networking those are the **NAS's** own
  addresses, so `http://<nas-ip>:8080` works without extra settings.
- BitTorrent peers can connect to the client without port mapping.

With **bridge** networking (`ports: ["8080:8080"]`), the container sees only its internal
172.x address. Every Host you use (the NAS IP, its DNS name) then has to be listed in
`ALLOWED_HOSTS`, or requests are rejected with `421 bad_host`. Incoming peer connections
would also need port mappings. Use host networking unless you have a reason not to.

## Quadro P1000 notes

- **NVENC**: H.264 and HEVC, 8-bit and 10-bit. The app encodes H.264 (`h264_nvenc -preset p4 -tune ll -rc vbr`,
  keyframes forced as IDR every 6 s for the HLS segments). There is **no concurrent-session limit**
  on Quadro cards (GeForce cards have one). The app runs one playback at a time anyway.
- **NVDEC**: H.264 8-bit 4:2:0, HEVC 4:2:0 8/10/12-bit (HDR10, Dolby Vision 8.1 base layer), VP9,
  MPEG-2, VC-1. **No AV1**, and no 10-bit H.264 (Hi10P). Those formats are decoded on the CPU and
  still encoded with NVENC.
- **HDR→SDR**: `tonemap_cuda` (bt2390) runs on the GPU. A 4K HDR10 → 1080p SDR transcode is well
  within what the P1000 can do in real time.
- 4 GB VRAM is plenty for one 4K decode + scale + encode.

## Environment variables

| Variable | Default (image) | Meaning |
|---|---|---|
| `ENCODER` | `auto` (`nvenc` in compose) | `nvenc`, `cpu`, `videotoolbox` (macOS only) or `auto` |
| `SECRET_KEY` | (none) | 32-byte key, hex (64 chars) or base64. Alternative: `/run/secrets/nstream_key` |
| `SECRET_STORE` | (none) | On macOS, `file` uses the encrypted file instead of the Keychain |
| `ALLOWED_HOSTS` | (none) | Extra accepted Host names, comma separated |
| `ALLOWED_ORIGINS` | (none) | Extra accepted Origins for POST/PUT/DELETE |
| `DATA_DIR` | `/data` | Database, downloads, HLS output, `secrets.enc` |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Listen address |

## Troubleshooting

- **`nStream cannot start: No key for the encrypted secret store`**: `SECRET_KEY` is not set
  (check `.env`) and no Docker secret is mounted.
- **`Cannot decrypt /data/secrets.enc: wrong SECRET_KEY`**: the key changed. Restore the old key,
  or delete `data/secrets.enc` and enter the nCore password again.
- **`EACCES` on `/data/...`**: the host `data/` directory isn't writable by uid 1000. Run
  `sudo chown -R 1000:1000 data`, or build with `--build-arg APP_UID=<your uid>`.
- **Log says `"encoder":"cpu"` with a warning about the NVENC test encode**:
  - `docker compose exec nstream nvidia-smi` must work. If it doesn't, the toolkit isn't set up
    (step 2) or the `deploy.resources.reservations.devices` block was removed.
  - `Cannot load libnvidia-encode.so.1` means the `video` driver capability is missing. Keep
    `capabilities: [gpu, video, compute, utility]`.
  - `Driver does not support the required nvenc API version` means the driver is too old for
    this FFmpeg's NVENC SDK. Install the 580 branch.
- **HDR looks washed out**: the log shows `"cudaTonemap":false,"zscale":false`, so this ffmpeg
  build has no tone-mapper. Rebuild the image without changing `JELLYFIN_FFMPEG_VERSION`.
- **`421 bad_host`**: you're using a host name or address the server doesn't know about. Add it
  to `ALLOWED_HOSTS`, or use host networking.
- **Check what the image's ffmpeg supports:**
  ```sh
  docker compose exec nstream ffmpeg -hide_banner -encoders | grep nvenc
  docker compose exec nstream ffmpeg -hide_banner -filters | grep -E 'scale_cuda|tonemap_cuda|zscale'
  ```
- **Run without a GPU** (testing): `docker run --rm -p 8080:8080 -e ENCODER=cpu -e SECRET_KEY=$(openssl rand -hex 32) -e ALLOWED_HOSTS=<your-ip> -v $PWD/data:/data nstream:latest`.
