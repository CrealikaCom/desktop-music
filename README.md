# Crealika Desktop Music

Generate music on your computer with ACE-Step. Enter a style and optional lyrics, choose a
model and an approximate duration, then play or download the resulting MP3. The History tab
keeps playable tracks and their settings on the device, with search and a model filter.

Local generation works as a guest. Sign in to Crealika ID from the Crealika Desktop launcher
to save MP3s to your personal Crealika Media Library. Uploads happen when you choose
**Save to Media Library**. Crealika Desktop provides the session and a short-lived Media Library
access token to the service backend.

## Install in Crealika Desktop

Requires [Crealika Desktop](https://github.com/CrealikaCom/desktop). To install a checkout, add
the Music entry to the `services` array in `<home>/config/catalog.json`. The default home
directory is `~/Crealika`.

```json
{
  "services": [
    { "id": "music", "source": { "type": "dir", "path": "/absolute/path/to/crealika-desktop-music" } }
  ]
}
```

Restart the launcher if it is open. Install Music from its card, then open it. Use **Reinstall**
to pick up source changes. The service also supports the launcher's archive source with a
`file:` URL and the archive's SHA-256.

### Install the engine

Music starts the native [acestep.cpp](https://github.com/ServeurpersoCom/acestep.cpp) command-line
tools locally. Install `ace-lm` and `ace-synth` and their runtime libraries together in
`<home>/engines/ace-step/`. Executables installed on the system PATH also work. On Windows
the filenames are `ace-lm.exe` and `ace-synth.exe`.

For a source build, see the upstream build prerequisites for your operating system and
accelerator. The following commands build the tested engine revision with its default backends.
To choose GPU support, configure CMake with the appropriate upstream option for CUDA, Vulkan,
or Metal.

```sh
git clone https://github.com/ServeurpersoCom/acestep.cpp.git
cd acestep.cpp
git checkout 973517be024ff8b6bbd50e0adc9e308ab2ed71b3
git submodule update --init --recursive
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_BUILD_RPATH_USE_ORIGIN=ON
cmake --build build --config Release --target ace-lm ace-synth
```

Use the executables and libraries from the build directory (typically `build/Release/` with
Visual Studio). On Linux, if the executables require shared libraries outside the build
directory, install those runtime dependencies as well.

Regular tracks need only ACE-Step. To enable **Create a loop**, also put
[FFmpeg](https://ffmpeg.org/download.html) with the `libmp3lame` encoder on PATH or in the
engine directory. The service synthesizes extra audio, crossfades the join in PCM and encodes
the resulting loop as MP3.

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
UI. Set up the native engine on the computer as described above. To generate the release artifacts
locally from a version tag, run `node scripts/release-archive.js v<version>`.

Update the vendored UI with `node scripts/sync-ui-core.js /path/to/crealika-ui-core`.

## License

Apache License, Version 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
The Crealika name and logo have separate terms in [TRADEMARKS.md](TRADEMARKS.md).
Crealika UI core and the Onest font carry their own notices under `vendor/crealika-ui-core/`.
