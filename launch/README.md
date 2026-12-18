# Signal launch film

The narrated cut runs 84 seconds at 1920 × 1080, 30 fps, with an original stereo score, 14 chapter markers and optional English captions. The music-only cut uses the same picture. Use the 720p cut for sharing.

## Material

- The film uses original animated reconstructions of the product. The app's hero artwork, sample traffic and checkout log come from `monitoring/public/assets` and `monitoring/demo-data.js`.
- The network story follows a simulated polling outage. The values in `drill.json` come from [the local incident replay](http://127.0.0.1:4173/#operations?tab=incidents&minutes=10&device=lab-router-01&replay=2026-12-18T12%3A43%3A45.281373%2B00%3A00). The replay is time limited. The animation uses the captured times and does not need live API access. Correlation suggests the upstream source. The simulator restored replies and Signal confirmed recovery.
- `latency.json` contains the three highest simulated router p95 readings from a ten-minute report. `triage.json` contains tool delegation and model usage totals from a separate local triage session. Fees refer to the local model calls.
- The phone view uses a sample visit transcript with illustrative confidence. The model comparison in `comparison.json` shows a real local test on 12 held-out synthetic cases. Both variants matched 7 cases. The ServiceNow preview depicts a separate developer sandbox. The video does not submit tickets.
- Local Kokoro voice 7 narrates the script in `voice.py`. The music in `score.mjs` uses original synthesis.

## Rebuild locally

Use macOS with Helvetica Neue and Menlo, Node 24, FFmpeg with libx264 and Python with NumPy, SciPy, soundfile, sherpa-onnx and imageio-ffmpeg. The Python environment already available in Field Assist provides those packages. Set `KOKORO` to a compatible local model directory if moving the project. Run from this folder.

```sh
npm ci --ignore-scripts
PYTHON=../../field-assist/.local/voice-lab/.venv/bin/python
export FFMPEG="$("$PYTHON" -c 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())')"
node score.mjs
"$PYTHON" voice.py speak mix
node render.mjs render
"$PYTHON" voice.py finish share
```

To review a particular time, run `node render.mjs still 4 29 40 65`. Files appear in `build/`. Render specific six-second chapters with their zero-based indices, for example `node render.mjs render 5 6 7`, then run the last muxing step again.
