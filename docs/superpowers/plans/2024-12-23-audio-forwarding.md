# Audio Forwarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Forward physical microphone audio through an adjustable delay buffer to VB-CABLE virtual audio device, so chat apps can use the delayed audio as their microphone input.

**Architecture:** A new Python subprocess (`audio_service.py`) handles audio I/O via `sounddevice` (PortAudio/WASAPI). Electron main process manages its lifecycle via the same JSON stdin/stdout protocol used by `softcam_service.py`. The settings panel (`vcam-settings.js`) adds VB-CABLE detection/installation and audio forwarding controls.

**Tech Stack:** Python 3.12 + sounddevice + numpy, Electron IPC, PowerShell for VB-CABLE installation

**Spec:** See CLAUDE.md §3.4 (Audio Delay Forwarding) and §5.2 (Audio Settings UI)

## Global Constraints

- Windows 10/11 x64 only
- Python dependencies install into project `.venv`, never global
- Node dependencies install into project `node_modules`, never global
- VB-CABLE zip already at `resources/audio-sync/VBCABLE_Driver_Pack45.zip` (SHA256 verified)
- Internal audio format: 48000 Hz, Float32, mono
- All IPC between Electron and Python uses JSON lines over stdin/stdout
- `contextIsolation: true` — all renderer↔main communication via preload.js `contextBridge`

## Review Focus

1. **VB-CABLE not installed:** Audio start should fail gracefully with a clear message, not crash — test `start` with no CABLE device present.
2. **Microphone unplugged mid-stream:** sounddevice callback should handle device-lost errors, stop cleanly, and notify Electron — test by simulating a stream error.
3. **Delay change during active forwarding:** Ring buffer read pointer adjustment should not produce audio glitch or index-out-of-bounds — test `set_delay` while streaming.
4. **Zero-length delay:** Buffer should pass audio through with minimal latency, not divide-by-zero or allocate empty array — test `start` with `delay_ms: 0`.
5. **Multiple start/stop cycles:** Resources should be fully released between cycles, no PortAudio handle leaks — test start→stop→start→stop sequence.

---

### Task 1: Python audio_service.py — device enumeration and core protocol

**Files:**
- Create: `src/python/audio_service.py`
- Test: `tests/audio/test_audio_service.py`

**Interfaces:**
- Consumes: `sounddevice` library (pip install)
- Produces: `AudioBridge` class with methods `handle_list_devices() -> dict`, `handle_ping() -> dict`, main loop reading JSON stdin

- [ ] **Step 1: Install sounddevice**

Run: `.venv/Scripts/pip install sounddevice`
Expected: Successfully installed sounddevice

- [ ] **Step 2: Write test for device listing**

```python
# tests/audio/test_audio_service.py
import subprocess, json, sys

def test_list_devices():
    """Send list_devices command, expect JSON with 'inputs' and 'outputs' arrays."""
    proc = subprocess.Popen(
        [sys.executable, 'src/python/audio_service.py'],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, cwd='.'
    )
    # Read startup message
    startup = json.loads(proc.stdout.readline())
    assert startup['status'] == 'started'

    proc.stdin.write(json.dumps({"cmd": "list_devices"}) + "\n")
    proc.stdin.flush()
    response = json.loads(proc.stdout.readline())
    assert response['status'] == 'ok'
    assert 'inputs' in response
    assert 'outputs' in response
    assert isinstance(response['inputs'], list)
    assert isinstance(response['outputs'], list)

    proc.stdin.write(json.dumps({"cmd": "ping"}) + "\n")
    proc.stdin.flush()
    pong = json.loads(proc.stdout.readline())
    assert pong['status'] == 'pong'

    proc.stdin.close()
    proc.wait(timeout=5)
```

- [ ] **Step 3: Run test to verify it fails**

Run: `.venv/Scripts/python -m pytest tests/audio/test_audio_service.py -v`
Expected: FAIL — file not found

- [ ] **Step 4: Implement `AudioBridge` in `src/python/audio_service.py`**

Same structure as `softcam_service.py`: class with `send_response()`, `log()`, `run()` main loop. `handle_list_devices()` calls `sounddevice.query_devices()`, filters into input/output lists, returns `{id, name, channels, sample_rate}` per device. `handle_ping()` returns `{status: "pong"}`. Unknown commands return error.

- [ ] **Step 5: Run test to verify it passes**

Run: `.venv/Scripts/python -m pytest tests/audio/test_audio_service.py::test_list_devices -v`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/python/audio_service.py tests/audio/test_audio_service.py
git commit -m "feat(audio): add audio_service.py with device enumeration"
```

---

### Task 2: Audio forwarding with delay buffer

**Files:**
- Modify: `src/python/audio_service.py`
- Test: `tests/audio/test_audio_service.py` (add tests)

**Interfaces:**
- Consumes: `AudioBridge` from Task 1
- Produces: `handle_start(input_id, output_id, delay_ms)`, `handle_stop()`, `handle_set_delay(delay_ms)`, `handle_set_mute(muted)`, `handle_get_level()` methods on `AudioBridge`

- [ ] **Step 1: Write test for start/stop cycle**

```python
def test_start_stop():
    """Start audio forwarding with default devices, then stop."""
    proc = start_service()  # helper: spawn + read startup line
    # List devices to get valid IDs
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        pytest.skip("No audio devices available")

    input_id = devices['inputs'][0]['id']
    output_id = devices['outputs'][0]['id']

    resp = send_cmd(proc, {"cmd": "start", "input_id": input_id, "output_id": output_id, "delay_ms": 0})
    assert resp['status'] == 'started'

    resp = send_cmd(proc, {"cmd": "stop"})
    assert resp['status'] == 'stopped'

    cleanup(proc)
```

- [ ] **Step 2: Write test for delay change and level reading**

```python
def test_set_delay_and_level():
    proc = start_service()
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        pytest.skip("No audio devices available")

    input_id = devices['inputs'][0]['id']
    output_id = devices['outputs'][0]['id']
    send_cmd(proc, {"cmd": "start", "input_id": input_id, "output_id": output_id, "delay_ms": 500})

    resp = send_cmd(proc, {"cmd": "set_delay", "delay_ms": 1000})
    assert resp['status'] == 'ok'

    resp = send_cmd(proc, {"cmd": "get_level"})
    assert resp['status'] == 'ok'
    assert 'rms' in resp
    assert isinstance(resp['rms'], (int, float))

    resp = send_cmd(proc, {"cmd": "set_mute", "muted": True})
    assert resp['status'] == 'ok'

    send_cmd(proc, {"cmd": "stop"})
    cleanup(proc)
```

- [ ] **Step 3: Write test for zero delay**

```python
def test_zero_delay():
    proc = start_service()
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        pytest.skip("No audio devices available")

    input_id = devices['inputs'][0]['id']
    output_id = devices['outputs'][0]['id']
    resp = send_cmd(proc, {"cmd": "start", "input_id": input_id, "output_id": output_id, "delay_ms": 0})
    assert resp['status'] == 'started'

    send_cmd(proc, {"cmd": "stop"})
    cleanup(proc)
```

- [ ] **Step 4: Run tests to verify they fail**

Run: `.venv/Scripts/python -m pytest tests/audio/test_audio_service.py -v`
Expected: FAIL — start/stop/set_delay not implemented

- [ ] **Step 5: Implement audio forwarding in `audio_service.py`**

Ring buffer: numpy array sized for `max(delay_ms, 1) * sample_rate / 1000` frames. `sounddevice.Stream` with callback that writes input to ring buffer write pointer, reads from read pointer (lagging by delay frames), writes to output. `set_delay` adjusts read pointer offset with crossfade (32ms linear ramp to avoid click). `set_mute` zeros output in callback. `get_level` computes RMS from last input chunk. `stop` closes stream and resets buffer. Sample rate 48000, blocksize 1024, Float32 mono.

- [ ] **Step 6: Run tests to verify they pass**

Run: `.venv/Scripts/python -m pytest tests/audio/test_audio_service.py -v`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add src/python/audio_service.py tests/audio/test_audio_service.py
git commit -m "feat(audio): implement audio forwarding with delay buffer"
```

---

### Task 3: VB-CABLE detection and installation in Electron

**Files:**
- Modify: `src/electron/main.js` — add VB-CABLE IPC handlers and audio process management
- Modify: `src/electron/preload.js` — expose audio and VB-CABLE APIs

**Interfaces:**
- Consumes: `resources/audio-sync/VBCABLE_Driver_Pack45.zip`, audio_service.py from Tasks 1-2
- Produces: IPC channels `vbcable:check`, `vbcable:install`, `audio:send`, `audio:message`

- [ ] **Step 1: Add VB-CABLE check to main.js**

Add `vbcableCheck()` function: runs PowerShell `Get-PnpDevice -FriendlyName '*VB-Audio*' -ErrorAction SilentlyContinue` or checks registry for VB-CABLE driver. Returns `{installed: bool, zipExists: bool}`. Register `ipcMain.handle('vbcable:check', ...)`.

- [ ] **Step 2: Add VB-CABLE install to main.js**

Add `ipcMain.handle('vbcable:install', ...)`: extracts zip to temp dir using Node `child_process` calling PowerShell `Expand-Archive`, then runs `VBCABLE_Setup_x64.exe` with UAC elevation via `Start-Process -Verb RunAs -Wait`. Returns `{ok, msg, needRestart}`.

- [ ] **Step 3: Add audio Python bridge to main.js**

Add `startAudioBridge()` / `sendToAudio()` / `stopAudioBridge()` — same pattern as `startPythonBridge()` / `sendToPython()` / `stopPythonBridge()`. Spawns `.venv/Scripts/python.exe src/python/audio_service.py`. Route stdout messages to `mainWindow.webContents.send('audio-message', msg)`. Register `ipcMain.handle('audio-send', ...)`. Call `startAudioBridge()` in `app.whenReady()`, `stopAudioBridge()` in `window-all-closed`.

- [ ] **Step 4: Extend preload.js**

Add to `contextBridge.exposeInMainWorld('electronAPI', {...})`:
```javascript
sendToAudio: (data) => ipcRenderer.invoke('audio-send', data),
onAudioMessage: (callback) => { ipcRenderer.on('audio-message', (event, data) => callback(data)); },
vbcableCheck: () => ipcRenderer.invoke('vbcable:check'),
vbcableInstall: () => ipcRenderer.invoke('vbcable:install'),
```

- [ ] **Step 5: Manual test — start app, check DevTools console**

Run: `npm start`
Expected: Console shows `[Audio] Audio bridge started` and `{status: 'started'}` from audio subprocess. No errors.

- [ ] **Step 6: Commit**

```bash
git add src/electron/main.js src/electron/preload.js
git commit -m "feat(audio): add VB-CABLE management and audio bridge to Electron"
```

---

### Task 4: Settings panel — VB-CABLE section and audio controls

**Files:**
- Modify: `public/vcam-settings.js` — add VB-CABLE status section and audio forwarding controls

**Interfaces:**
- Consumes: `window.electronAPI.vbcableCheck()`, `.vbcableInstall()`, `.sendToAudio()`, `.onAudioMessage()`
- Produces: GUI sections for VB-CABLE management and audio forwarding

- [ ] **Step 1: Add VB-CABLE section to panel HTML**

Insert after Softcam section in `panel.innerHTML`. Shows install status (tag ok/no), Install button (disabled when already installed), hint about restart.

- [ ] **Step 2: Add Audio Forwarding section to panel HTML**

Insert after VB-CABLE section. Contains: input mic select, output device select, delay slider (range 0–3000, step 100, default 0), volume meter (div bar), mute button, start/stop button.

- [ ] **Step 3: Implement VB-CABLE status check and install handler**

`refreshVbcableStatus()`: calls `electronAPI.vbcableCheck()`, updates tag and button. Install button click: calls `electronAPI.vbcableInstall()`, shows busy state, refreshes status after.

- [ ] **Step 4: Implement audio device loading**

`loadAudioDevices()`: calls `electronAPI.sendToAudio({cmd: 'list_devices'})`, populates input/output selects. Auto-select VB-CABLE for output (match name containing `CABLE`). Restore selections from localStorage.

- [ ] **Step 5: Implement audio control handlers**

Start button: reads selected input/output/delay, sends `{cmd: 'start', ...}`. Stop button: sends `{cmd: 'stop'}`. Delay slider change: sends `{cmd: 'set_delay', delay_ms}`. Mute button: sends `{cmd: 'set_mute', muted}`. `onAudioMessage` callback: updates volume meter on `level` messages, updates status on `started`/`stopped`/`error`.

- [ ] **Step 6: Add CSS for new sections**

Volume meter bar animation, slider styling, consistent with existing panel theme.

- [ ] **Step 7: Manual end-to-end test**

Run: `npm start`, open settings panel, verify:
1. VB-CABLE shows "Not installed" or "Installed"
2. Audio devices listed in dropdowns
3. Start/Stop forwarding works
4. Delay slider adjusts delay
5. Volume meter responds to mic input

- [ ] **Step 8: Commit**

```bash
git add public/vcam-settings.js
git commit -m "feat(audio): add VB-CABLE and audio forwarding controls to settings panel"
```

---

### Task 5: End-to-end integration test

**Files:**
- No new files — integration testing of all components together

**Interfaces:**
- Consumes: All previous tasks

- [ ] **Step 1: Install VB-CABLE via settings panel**

Open app → Settings → VB-CABLE section → Click Install → UAC prompt → Confirm installed → Restart if prompted.

- [ ] **Step 2: Test audio forwarding to VB-CABLE**

Settings → Audio → Select physical mic as input → Select "CABLE Input" as output → Set delay 500ms → Click Start → Speak into mic → Open Windows Sound Settings → Recording → "CABLE Output" should show activity.

- [ ] **Step 3: Test with chat app**

Open WeChat/腾讯会议 → Audio settings → Select "CABLE Output (VB-Audio Virtual Cable)" as microphone → Start a call → Confirm voice is heard by other party with ~500ms delay.

- [ ] **Step 4: Test delay adjustment**

While forwarding is active, change delay slider to 0ms, 1000ms, 2000ms. Confirm audio continues without glitch or dropout.

- [ ] **Step 5: Test mute**

Click mute → Confirm silence on output. Unmute → Confirm audio resumes.

- [ ] **Step 6: Commit integration test notes**

```bash
git add -A
git commit -m "feat(audio): phase 2 audio forwarding complete"
```
