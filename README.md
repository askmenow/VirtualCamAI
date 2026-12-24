# VirtualCam AI

English | [简体中文](README_CN.md)

A local AI virtual-persona audio/video client for Windows. It takes your physical camera feed, converts it in real time into a chosen virtual character via **Vidu S2 Editing**, and outputs the result through a **Softcam virtual camera** and a **VB-CABLE virtual audio device** — so WeChat, Tencent Meeting, Zoom, Discord, and similar apps can use the virtual persona's audio/video directly.

> This project started as a modification of the official [`node-quickstart`](https://github.com/shengshu-ai/vidu-s-api/tree/main/examples/node-quickstart) example from [shengshu-ai/vidu-s-api](https://github.com/shengshu-ai/vidu-s-api), extended into a full Electron desktop client with virtual camera/microphone output and optional RVC voice conversion.

> **Platform:** Windows 10 / 11 x64
> **Status:** Phase 4 — RVC voice conversion implemented and working (basic real-time testing passed)

🚧 **Early-stage project — contributions welcome!** Several features (RVC model preview, Vidu-related parameters, and more) are incomplete or missing. Issues, PRs, and ideas are all appreciated — see [Contributing](#contributing) below.

---

## Feature Overview

| Feature | Status |
|---|---|
| Local camera → Vidu S2 Editing real-time persona replacement | ✅ |
| Softcam virtual camera output (verified on WeChat / Tencent Meeting) | ✅ |
| VB-CABLE virtual audio device + audio delay compensation | ✅ |
| Automatic video latency measurement (wave-to-measure) | ✅ |
| Bypass test mode (verify A/V sync without a Vidu session) | ✅ |
| Pitch shifting (CPU, works out of the box) | ✅ |
| RVC AI voice conversion (GPU, requires a `.pth` model) | ✅ Implemented (basic test passed) |
| RVC voice tuning (pitch semitones, loudness matching) | ✅ |
| RVC model preview (TTS → RVC playback) | ⚠️ Known issue — hangs on "generating" (fix pending) |
| Installer / auto-start | ⬜ Planned |

---

## Architecture

```
Physical camera
    │
    ▼
AliRTC publish ──→ Vidu S2 Editing (cloud AI) ──→ AliRTC subscribe
                                                        │
                                                        ▼
                                               Canvas frame capture
                                                        │
                                                        ▼
                                               Python Softcam bridge
                                                        │
                                                        ▼
                                               Softcam virtual camera
                                                        │
                                           WeChat / Tencent Meeting / Zoom

Physical mic → Python audio service → [optional: RVC conversion] → delay buffer → VB-CABLE → chat app
```

**Core components:**

| Component | Technology |
|---|---|
| Desktop framework | Electron 28 |
| Frontend | Plain HTML/CSS/JS (reuses the official Vidu demo) |
| Video AI | Vidu S2 Editing API + AliRTC 7.1.9 |
| Virtual camera | [Softcam](https://github.com/tshino/softcam) DLL + Python ctypes |
| Audio capture | PortAudio (sounddevice) |
| Virtual audio device | VB-Audio Virtual Cable |
| AI voice conversion | RVC v2 (torch + HuBERT + pyworld) |

---

## Getting Started

### Prerequisites

- Windows 10 / 11 x64
- Node.js 20+
- Python 3.12
- A Vidu API key ([apply here](https://platform.vidu.cn))
- An NVIDIA GPU (optional, only for RVC voice conversion, requires CUDA 12.1)

### Installation

```bash
# 1. Clone the repo
git clone https://github.com/askmenow/VirtualCamAI.git
cd VirtualCamAI

# 2. Install Node dependencies
npm install

# 3. Create a Python virtual environment and install dependencies
python -m venv .venv
.venv\Scripts\pip install numpy sounddevice scipy soundfile opencv-python

# 4. (Optional) install RVC voice-conversion dependencies
.venv\Scripts\pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu121
.venv\Scripts\pip install praat-parselmouth pyworld safetensors

# 5. Configure your API key (pick one)
# Option A: configure it in the settings UI after launch (recommended)
# Option B: copy the .env file
copy .env.example .env
# edit .env and set VIDU_API_KEY=vda_...

# 6. Launch
npm start
```

### Registering the virtual camera

The Softcam DLL must be registered with administrator privileges on first use:

1. Launch the app and open the **Settings** tab (top right)
2. Under **Video → Softcam virtual camera**, click **Register**
3. Approve the UAC prompt

### Installing VB-CABLE

1. Settings → Audio → VB-CABLE virtual audio device → **Install VB-CABLE**
2. Restart your computer after installation
3. In WeChat / Tencent Meeting's audio settings, select `CABLE Output` as the microphone

---

## Project Structure

```
VirtualCamAI/
├── src/
│   ├── electron/          # Electron main process
│   │   ├── main.js        # App entry point, child-process management, IPC
│   │   └── preload.js     # Renderer-process API bridge
│   ├── python/
│   │   ├── softcam_service.py   # Softcam virtual camera bridge
│   │   ├── audio_service.py     # Audio capture, delay buffer, voice-conversion queue
│   │   ├── rvc_service.py       # RVC AI voice-conversion inference service
│   │   └── rvc_models.py        # RVC v2 VITS synthesizer (pure PyTorch port)
│   └── server/
│       └── server.js      # Vidu API proxy server
├── public/                # Frontend pages
│   ├── editing.html       # Main UI
│   ├── app.js             # Vidu RTC logic + Softcam frame capture
│   ├── vcam-settings.js   # Settings panel logic
│   └── styles.css
├── resources/
│   ├── softcam/           # Softcam DLL (x64 / x86)
│   ├── audio-sync/        # VB-CABLE driver package
│   └── presets/           # Reference-image presets (by scenario)
│       ├── virtual_tryon/
│       ├── subject_replacement/
│       ├── style_transfer/
│       └── background_replacement/
└── tests/
    └── audio/             # Audio service unit tests
```

---

## RVC Voice Conversion

### Model files

Place the following files under `resources/rvc/models/`:

| File | Description | Source |
|---|---|---|
| `hubert_base.pt` | HuBERT feature extractor (general-purpose) | [Download](https://huggingface.co/lj1995/VoiceBenefactor/resolve/main/hubert_base.pt) |
| `*.pth` | Voice model (one per voice) | RVC community / self-trained |

On first load, `hubert_base.pt` is automatically converted to a cached `.safetensors` file, so later loads skip pickle deserialization entirely.

### Usage

1. Settings → Audio → Voice Conversion → set mode to **RVC model conversion**
2. Select a `.pth` model file
3. Click **Start RVC service** (the first HuBERT load takes about 10 seconds)
4. Optional RVC controls:
   - **Pitch** (-12 to +12 semitones) — shifts output pitch (e.g. +12 when converting a male voice with a female model)
   - **Loudness matching** (`rms_mix_rate`, 0–1, default 0.2) — 0 matches input loudness, 1 keeps model output loudness
   - **Preview text** — reads custom text with the selected model (TTS → RVC → local playback). ⚠️ Known issue: clicking Preview hangs at "generating" for now

Audio is processed in 0.5 s chunks with overlap crossfade; the chunk pipeline latency is subtracted from the audio delay automatically so A/V sync stays consistent.

---

## Audio/Video Sync

Vidu's cloud processing introduces roughly 1–1.5 seconds of video latency; audio needs an equivalent compensation delay:

1. Create and connect a Vidu session
2. Settings → Audio → Audio Forwarding → click **📏 Measure video latency**
3. Wave clearly in front of the camera
4. Once measured, click **Apply to audio delay**

---

## Known Limitations

- Vidu S2 Editing does not support stacking multiple edit scenarios at once (e.g. subject replacement + background replacement)
- RVC voice conversion works in basic real-time testing, but has not been tested broadly across models/devices
- RVC model preview (TTS → RVC playback) currently hangs at "generating" after clicking Preview — fix pending
- Windows 10 / 11 x64 only

---

## Contributing

This project is still in active, early-stage development, and contributions of all kinds are welcome:

- 🐛 **Bug reports** — open an issue with repro steps and your environment (Windows version, GPU, Node/Python versions)
- 💡 **Feature ideas / discussion** — open an issue before starting large changes, so we can align on approach
- 🔧 **Pull requests** — especially welcome for:
  - Testing the RVC voice conversion pipeline across different models, and fixing the RVC model preview issue (see [Known Limitations](#known-limitations))
  - Packaging / installer / auto-start (Phase 5, not started)
  - Cross-device compatibility testing (different cameras, mics, GPUs)
  - Documentation and translations
- ✅ Before submitting a PR: run the existing tests under `tests/`, and keep changes focused — small, reviewable PRs are easier to merge than large ones.

No CLA or formal process yet — just open an issue or PR and we'll go from there.

---

## License

- This project's code: MIT
- Softcam: MIT ([tshino/softcam](https://github.com/tshino/softcam))
- VB-CABLE: donationware ([vb-audio.com](https://vb-audio.com/Cable/))
- Vidu API: subject to the [Vidu Terms of Service](https://www.vidu.cn/terms)

---

## About This Project

All code in this repository was generated by [Claude](https://claude.ai) (Anthropic AI). The project is maintained by a human author who directed the development through conversation. If you find bugs or unexpected behavior — especially in untested areas like the RVC pipeline — contributions and bug reports are very welcome.

---

## Acknowledgements

Thanks to [@qianyubtc](https://github.com/qianyubtc) — I saw his project, thought it looked great, and built a similar one, adding RVC voice conversion.
