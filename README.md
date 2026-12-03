# Crealika Desktop Music

Generate music on your computer with ACE-Step. Enter a style and optional lyrics, choose a
model and an approximate duration, then play or download the resulting MP3. The History tab
keeps playable tracks and their settings on the device, with search and a model filter.

Local generation works as a guest. Sign in to Crealika ID from the Crealika Desktop launcher
to save MP3s to your personal Crealika Media Library. Uploads happen when you choose
**Save to Media Library**. Crealika Desktop provides the session and a short-lived Media Library
access token to the service backend.

## Install in Crealika Desktop

Requires [Crealika Desktop](https://github.com/CrealikaCom/desktop) 0.1.3 or newer. Install Music
from its card in the launcher. The launcher also installs the engine, the
[acestep.cpp](https://github.com/ServeurpersoCom/acestep.cpp) command-line tools, for Windows x64 and
Linux x64 (CPU or Vulkan).

Regular tracks need nothing else. To enable **Create a loop**, put
[FFmpeg](https://ffmpeg.org/download.html) with the `libmp3lame` encoder on PATH. The service
synthesizes extra audio, crossfades the join in PCM and encodes the resulting loop as MP3.

To install a checkout instead of the release, add it to `<home>/config/catalog.json` (the default
home is `~/Crealika`) and restart the launcher:

```json
{
  "services": [
    { "id": "music", "source": { "type": "dir", "path": "/absolute/path/to/desktop-music" } }
  ]
}
```

### Download models

Open **Models** to download or resume either option:

| Model | Diffusion weights | Total with shared files |
| --- | --- | ---: |
| ACE-Step 1.5 Turbo | 2B, Q4_K_M | 3.28 GB |
| ACE-Step 1.5 XL Turbo | 4B, Q4_K_M | 4.82 GB |

Both models share a text encoder, the 0.6B planner and VAE. After the first model is ready,
only the other model's diffusion weights need to be downloaded. The weights are MIT-licensed
and live in `<home>/models/ace-step/`. The catalog pins a Hugging Face revision, size and
SHA-256 for every file. On pause or interruption, partial files stay on disk. If you place
the catalog files there yourself, choose **Download / Resume** to verify them.

MP3s and their settings are written to `<home>/output/music/`; model verification and
per-account publication receipts are stored in `<home>/data/music/`. Blank lyrics request
an instrumental. A blank seed uses a random seed. The generation settings are
saved with the track, while the selected duration is a target.

## Development and releases

Node.js 22.13+ and no npm dependencies. `npm test` runs the Music backend with a local
test host and Media Library, and exercises checksum verification and resumable downloads.
The launcher runs the service from `crealika-service.json`.

The service release workflow tests a matching `v<version>` tag and produces a launcher
archive, a SHA-256 file and `catalog-entry.json`. The tagged archive contains the Node service and
UI; the engine comes from the launcher's engine catalog. To generate the release artifacts
locally from a version tag, run `node scripts/release-archive.js v<version>`.

Update the vendored UI with `node scripts/sync-ui-core.js /path/to/crealika-ui-core`.

## License

Apache License, Version 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
The Crealika name and logo have separate terms in [TRADEMARKS.md](TRADEMARKS.md).
Crealika UI core and the Onest font carry their own notices under `vendor/crealika-ui-core/`.
