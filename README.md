# Crealika Desktop Music

Generate music on your computer with ACE-Step, YuE2 and Magenta RealTime 3. Enter a style and lyrics (optional with
ACE-Step), choose a model and an approximate duration, then play or download the resulting MP3. Magenta RealTime 3
also adds a bass, drum or other part to a track from the history. The History tab
keeps the tracks on the device, with search and a model filter. Click the title of a track to put its
settings back in the form for another take. The trash button deletes the MP3 from the device.

Local generation works as a guest. Sign in to Crealika ID from the Crealika Desktop launcher
to save MP3s to your personal Crealika Media Library. Uploads happen when you choose
**Save to Media Library**. Crealika Desktop provides the session and a short-lived Media Library
access token to the service backend.

## Install in Crealika Desktop

Requires [Crealika Desktop](https://github.com/CrealikaCom/desktop) 0.1.5 or newer. Install Music
from its card in the launcher. The launcher also installs the engines, the
[acestep.cpp](https://github.com/ServeurpersoCom/acestep.cpp) and
[yue2.cpp](https://github.com/ServeurpersoCom/yue2.cpp) command-line tools and `audiocpp_cli` of
[audio.cpp](https://github.com/0xShug0/audio.cpp) built for Magenta RealTime 3 (engine `magenta`), for Windows x64
and Linux x64 (CPU or Vulkan).

**Create a loop** makes a track that repeats without a seam. ACE-Step and Magenta RealTime 3 synthesize extra audio
for the chosen length; a YuE2 song is cut to whole bars without its quiet start and ending. The join is crossfaded and
encoded with the `mp3-codec` of acestep.cpp, so loops need that engine with every model. A new part for a track is
not a loop.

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

Open **Models** to download or resume a model:

| Model | Main weights | Total download |
| --- | --- | ---: |
| ACE-Step 1.5 Turbo | 2B, Q4_K_M | 3.28 GB |
| ACE-Step 1.5 XL Turbo | 4B, Q4_K_M | 4.82 GB |
| YuE2 3B | 3B, Q8_0 | 4.34 GB |
| Magenta RealTime 3 | Base, Q8_0 | 3.59 GB |

The ACE-Step models share a text encoder, the 0.6B planner and VAE. After the first model is ready,
only the other model's diffusion weights need to be downloaded. The ACE-Step weights are MIT-licensed
and live in `<home>/models/ace-step/`.

YuE2 writes complete songs with vocals from lyrics in English or Chinese. A song ends by itself, at most at the
chosen duration. Its weights live in `<home>/models/yue2/` and have their own
[license](https://github.com/multimodal-art-projection/YuE/blob/main/MODEL_LICENSE): CC BY-NC 4.0 with a permission for
individual creators to publish and sell their songs. Companies need a separate license for commercial use. Music
shows these terms before the download. The weights come from
[YuE2-3B](https://huggingface.co/m-a-p/YuE2-3B) and [YuE2-Vae](https://huggingface.co/m-a-p/YuE2-Vae), converted to GGUF.

Magenta RealTime 3 makes instrumental music from the style, of the chosen duration, or a new part for a track from
the history: choose the track under **Add a part to**, or the note button of a track in History. **Instruments**
picks bass, drums, other instruments or a combination; **Result** saves the track with the new part or the part
alone, as long as the track. The track is decoded with the `mp3-codec` of acestep.cpp and given to the model at
48 kHz; every result is encoded with that codec, so this model needs the acestep.cpp engine too. The weights,
from [google/magenta-realtime-3](https://huggingface.co/google/magenta-realtime-3) converted to GGUF by
[audio.cpp](https://huggingface.co/audio-cpp/Magenta-RealTime-3-GGUF), are CC BY 4.0 with Google's
[terms of use](https://github.com/magenta/magenta-realtime/blob/main/MODEL-MRT3.md#terms-of-use), and live in
`<home>/models/magenta/`.

The catalog pins a Hugging Face revision, size and
SHA-256 for every file. On pause or interruption, partial files stay on disk. If you place
the catalog files there yourself, choose **Download / Resume** to verify them.

MP3s and their settings are written to `<home>/output/music/`; model verification and
per-account publication receipts are stored in `<home>/data/music/`. With ACE-Step, blank lyrics
request an instrumental. A blank seed uses a random seed. The generation settings are
saved with the track, while the selected duration is a target.

## Development and releases

Node.js 22.13+ and no npm dependencies. `npm test` runs the Music backend with a local
test host and Media Library, and exercises checksum verification and resumable downloads.
The launcher runs the service from `crealika-service.json`.

The service release workflow tests a matching `v<version>` tag and produces a launcher
archive, a SHA-256 file and `catalog-entry.json`. The tagged archive contains the Node service and
UI; the engines come from the launcher's engine catalog. To generate the release artifacts
locally from a version tag, run `node scripts/release-archive.js v<version>`.

Update the vendored UI with `node scripts/sync-ui-core.js /path/to/crealika-ui-core`.

## License

Apache License, Version 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
The Crealika name and logo have separate terms in [TRADEMARKS.md](TRADEMARKS.md).
Crealika UI core and the Onest font carry their own notices under `vendor/crealika-ui-core/`.
