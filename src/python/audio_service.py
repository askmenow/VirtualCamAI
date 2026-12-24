"""
Audio bridge service - communicates with Electron via stdin/stdout
Protocol: JSON lines (same pattern as softcam_service.py)
"""
import sys
import json
import threading
import queue
import time
from collections import deque
import numpy as np
import sounddevice as sd
import scipy.signal

# Force UTF-8 on Windows
if sys.platform == 'win32':
    try:
        sys.stdin  = open(sys.stdin.fileno(),  mode='r', encoding='utf-8', newline='', closefd=False)
        sys.stdout = open(sys.stdout.fileno(), mode='w', encoding='utf-8', newline='', closefd=False)
    except (AttributeError, OSError, ValueError):
        pass  # no real fileno (e.g. imported under pytest capture)

SAMPLE_RATE = 48000
CHANNELS = 1
BLOCKSIZE = 1024
MAX_DELAY_MS = 5000

# RVC real-time chunking: run inference on 0.512s windows with 0.256s overlap
# and crossfade, hiding the ~90ms per-chunk inference time behind a small
# output cushion. RVC_LATENCY_MS is the deterministic pipeline delay subtracted
# from the user's audio delay so A/V sync stays consistent.
RVC_CHUNK_BLOCKS = 24
RVC_HOP_BLOCKS = 12
RVC_CUSHION_BLOCKS = 8
RVC_LATENCY_MS = (RVC_CHUNK_BLOCKS + RVC_CUSHION_BLOCKS) * BLOCKSIZE * 1000 // SAMPLE_RATE


class RingBuffer:
    """Thread-safe ring buffer for audio delay."""

    def __init__(self, delay_ms, sample_rate=SAMPLE_RATE):
        self.sample_rate = sample_rate
        self.lock = threading.Lock()
        max_frames = int(MAX_DELAY_MS * sample_rate / 1000)
        self.buf = np.zeros(max_frames, dtype=np.float32)
        self.size = max_frames
        self.write_pos = 0
        self.delay_frames = int(delay_ms * sample_rate / 1000)

    def set_delay(self, delay_ms):
        with self.lock:
            self.delay_frames = int(delay_ms * self.sample_rate / 1000)
            self.delay_frames = min(self.delay_frames, self.size - 1)

    def write_and_read(self, data):
        n = len(data)
        out = np.empty(n, dtype=np.float32)
        with self.lock:
            for i in range(n):
                self.buf[self.write_pos] = data[i]
                read_pos = (self.write_pos - self.delay_frames) % self.size
                out[i] = self.buf[read_pos]
                self.write_pos = (self.write_pos + 1) % self.size
        return out


class VoiceProcessor:
    """
    Async voice processing queue.
    Runs in a background thread so the sounddevice callback is never blocked.

    Modes:
      bypass      - passthrough (default)
      pitch       - CPU pitch shift via scipy resampling
      rvc         - RVC model inference (requires rvc_service.py subprocess)
    """

    MAX_Q = 16  # drop frames if worker can't keep up

    def __init__(self):
        self.mode = "bypass"
        self.pitch_semitones = 0.0
        self.rms_mix_rate = 0.2
        self.input_q: queue.Queue = queue.Queue(maxsize=self.MAX_Q)
        self.output_q: queue.Queue = queue.Queue(maxsize=self.MAX_Q * 2)
        self.running = False
        self.thread = None
        self.latency_ms = 0.0
        # RVC bridge: AudioBridge sets writer to push events to Electron main,
        # which forwards them to the rvc_service subprocess and returns the result.
        self.writer = None
        self.rvc_available = False
        self._pending = {}          # request id -> (Event, result dict)
        self._pending_lock = threading.Lock()
        self._next_id = 1
        # RVC chunking state
        self._rvc_inbuf = np.zeros(0, dtype=np.float32)
        self._rvc_pending = deque()
        self._rvc_prev_tail = None
        self._rvc_started = False

    def start(self):
        self.running = True
        self.thread = threading.Thread(target=self._worker, daemon=True)
        self.thread.start()

    def stop(self):
        self.running = False
        if self.thread:
            self.thread.join(timeout=1)

    def push(self, audio: np.ndarray):
        """Called from real-time callback — must not block."""
        try:
            self.input_q.put_nowait(audio.copy())
        except queue.Full:
            pass  # drop frame if worker is too slow

    def pull(self, fallback: np.ndarray) -> np.ndarray:
        """Called from real-time callback — returns processed or fallback."""
        try:
            return self.output_q.get_nowait()
        except queue.Empty:
            if self.mode == "rvc" and self.rvc_available:
                return np.zeros_like(fallback)  # avoid leaking raw audio mid-chunk
            return fallback  # not ready yet, use raw audio

    def _worker(self):
        while self.running:
            try:
                audio = self.input_q.get(timeout=0.05)
            except queue.Empty:
                continue
            t0 = time.perf_counter()
            try:
                processed = self._process(audio)
            except Exception:
                processed = audio
            self.latency_ms = (time.perf_counter() - t0) * 1000
            try:
                self.output_q.put_nowait(processed)
            except queue.Full:
                pass

    def _process(self, audio: np.ndarray) -> np.ndarray:
        if self.mode == "pitch" and self.pitch_semitones != 0:
            return self._pitch_shift(audio, self.pitch_semitones)
        if self.mode == "rvc" and self.rvc_available:
            return self._rvc_process_block(audio)
        return audio

    def _pitch_shift(self, audio: np.ndarray, semitones: float) -> np.ndarray:
        """
        Simple pitch shift via resampling.
        Positive semitones = higher pitch. Changes speed proportionally
        (chipmunk effect), acceptable for voice-change testing.
        shortcut: formant-preserving pitch shift needs phase vocoder, upgrade when RVC unavailable
        """
        ratio = 2 ** (semitones / 12.0)
        n_in = len(audio)
        n_resampled = max(1, int(round(n_in / ratio)))
        resampled = scipy.signal.resample_poly(
            audio,
            up=n_in,
            down=n_resampled,
            padtype='line',
        )
        if len(resampled) < n_in:
            return np.pad(resampled, (0, n_in - len(resampled)))
        return resampled[:n_in].astype(np.float32)

    def _rvc_infer(self, audio: np.ndarray) -> np.ndarray:
        """Send audio to rvc_service (via Electron main) and receive converted audio."""
        import base64
        if self.writer is None:
            return audio
        with self._pending_lock:
            rid = self._next_id
            self._next_id += 1
            ev = threading.Event()
            box = {}
            self._pending[rid] = (ev, box)
        try:
            self.writer(**{
                "event": "rvc_infer",
                "id": rid,
                "data": base64.b64encode(audio.tobytes()).decode(),
                "src_sr": SAMPLE_RATE,
            })
            if not ev.wait(timeout=5.0):
                return audio
            if box.get("status") == "ok" and "data" in box:
                result = np.frombuffer(base64.b64decode(box["data"]), dtype=np.float32)
                if len(result) == len(audio):
                    return result
        finally:
            with self._pending_lock:
                self._pending.pop(rid, None)
        return audio

    def _rvc_process_block(self, audio: np.ndarray) -> np.ndarray:
        """Chunked RVC streaming: accumulate blocks into windows, run inference
        with overlap + crossfade, and emit one block per call."""
        if not self._rvc_started:
            self._rvc_started = True
            zeros = np.zeros(BLOCKSIZE, dtype=np.float32)
            for _ in range(RVC_CUSHION_BLOCKS):
                try:
                    self.output_q.put_nowait(zeros)
                except queue.Full:
                    break

        self._rvc_inbuf = np.concatenate((self._rvc_inbuf, audio))
        chunk_n = RVC_CHUNK_BLOCKS * BLOCKSIZE
        hop_n = RVC_HOP_BLOCKS * BLOCKSIZE
        while len(self._rvc_inbuf) >= chunk_n:
            chunk = self._rvc_inbuf[:chunk_n]
            self._rvc_inbuf = self._rvc_inbuf[hop_n:]
            out = self._rvc_infer(chunk)
            if len(out) != chunk_n:
                out = np.resize(out, chunk_n).astype(np.float32)
            head = out[:hop_n]
            if self._rvc_prev_tail is not None:
                ramp = np.linspace(0.0, 1.0, hop_n, endpoint=False, dtype=np.float32)
                head = head * ramp + self._rvc_prev_tail * (1.0 - ramp)
            self._rvc_prev_tail = out[hop_n:chunk_n].copy()
            for i in range(0, hop_n, BLOCKSIZE):
                self._rvc_pending.append(head[i:i + BLOCKSIZE].astype(np.float32))

        if self._rvc_pending:
            return self._rvc_pending.popleft()
        return np.zeros_like(audio)

    def reset_rvc_state(self):
        self._rvc_inbuf = np.zeros(0, dtype=np.float32)
        self._rvc_pending.clear()
        self._rvc_prev_tail = None
        self._rvc_started = False

    def resolve_rvc_result(self, rid, status, data):
        """Called on the stdin reader thread when Electron main returns an inference result."""
        with self._pending_lock:
            entry = self._pending.get(rid)
        if entry is None:
            return
        ev, box = entry
        box["status"] = status
        if data is not None:
            box["data"] = data
        ev.set()


class AudioBridge:
    def __init__(self):
        self.stream = None
        self.ring_buffer = None
        self.muted = False
        self.rms = 0.0
        self.delay_ms = 0
        self._send_lock = threading.Lock()
        self.voice = VoiceProcessor()
        self.voice.writer = self.send_response
        self.voice.start()

    def log(self, msg):
        print(f"[Audio] {msg}", file=sys.stderr, flush=True)

    def send_response(self, **data):
        # Called from both the worker thread (rvc_infer events) and the stdin loop.
        with self._send_lock:
            print(json.dumps(data), flush=True)

    def handle_list_devices(self):
        devices = sd.query_devices()
        inputs = []
        outputs = []
        for i, dev in enumerate(devices):
            entry = {"id": i, "name": dev["name"],
                     "channels": dev["max_input_channels"] or dev["max_output_channels"],
                     "sample_rate": int(dev["default_samplerate"])}
            if dev["max_input_channels"] > 0:
                entry["channels"] = dev["max_input_channels"]
                inputs.append(entry.copy())
            if dev["max_output_channels"] > 0:
                entry["channels"] = dev["max_output_channels"]
                outputs.append(entry.copy())
        self.send_response(status="ok", inputs=inputs, outputs=outputs)

    def handle_start(self, input_id, output_id, delay_ms):
        try:
            if self.stream is not None:
                self.stream.stop()
                self.stream.close()
                self.stream = None

            self.delay_ms = delay_ms
            self.ring_buffer = RingBuffer(delay_ms)
            self._apply_delay()
            self.muted = False
            self.rms = 0.0

            def callback(indata, outdata, frames, time_info, status):
                if status:
                    self.log(f"Stream status: {status}")
                mono_in = indata[:, 0].copy()
                self.rms = float(np.sqrt(np.mean(mono_in ** 2)))

                # Voice processing (async queue — non-blocking)
                self.voice.push(mono_in)
                processed = self.voice.pull(mono_in)

                delayed = self.ring_buffer.write_and_read(processed)
                if self.muted:
                    outdata[:] = 0.0
                else:
                    for ch in range(outdata.shape[1]):
                        outdata[:, ch] = delayed

            self.stream = sd.Stream(
                samplerate=SAMPLE_RATE,
                blocksize=BLOCKSIZE,
                device=(input_id, output_id),
                channels=(1, None),
                dtype='float32',
                callback=callback,
            )
            self.stream.start()
            self.log(f"Started: input={input_id}, output={output_id}, delay={delay_ms}ms")
            self.send_response(status="started")
        except Exception as e:
            self.log(f"Start failed: {e}")
            self.send_response(status="error", msg=str(e))

    def handle_stop(self):
        try:
            if self.stream is not None:
                self.stream.stop()
                self.stream.close()
                self.stream = None
                self.ring_buffer = None
                self.log("Stopped")
            self.send_response(status="stopped")
        except Exception as e:
            self.log(f"Stop failed: {e}")
            self.send_response(status="error", msg=str(e))

    def _apply_delay(self):
        """Apply user delay minus the RVC chunk pipeline latency when active."""
        if self.ring_buffer is None:
            return
        extra = RVC_LATENCY_MS if (
            self.voice.mode == "rvc" and self.voice.rvc_available
        ) else 0
        self.ring_buffer.set_delay(max(0, self.delay_ms - extra))

    def handle_set_delay(self, delay_ms):
        self.delay_ms = delay_ms
        if self.ring_buffer is not None:
            self._apply_delay()
            self.log(f"Delay set to {delay_ms}ms")
        self.send_response(status="ok")

    def handle_set_mute(self, muted):
        self.muted = bool(muted)
        self.log(f"Mute: {self.muted}")
        self.send_response(status="ok")

    def handle_get_level(self):
        self.send_response(status="ok", rms=round(self.rms, 6))

    def _forward_rvc_params(self):
        """Push current pitch / loudness params to the RVC service when available."""
        if self.voice.rvc_available and self.voice.writer is not None:
            self.voice.writer(event="rvc_set_pitch", semitones=float(self.voice.pitch_semitones))
            self.voice.writer(event="rvc_set_rms_mix", rate=float(self.voice.rms_mix_rate))

    def handle_set_voice_mode(self, mode):
        allowed = {"bypass", "pitch", "rvc"}
        if mode not in allowed:
            self.send_response(status="error", msg=f"Unknown mode: {mode}")
            return
        self.voice.mode = mode
        self.voice.reset_rvc_state()
        self._apply_delay()
        if mode == "rvc":
            self._forward_rvc_params()
        self.log(f"Voice mode: {mode}")
        self.send_response(status="ok", mode=mode)

    def handle_set_pitch(self, semitones):
        self.voice.pitch_semitones = float(semitones)
        if self.voice.rvc_available and self.voice.writer is not None:
            self.voice.writer(event="rvc_set_pitch", semitones=float(semitones))
        self.log(f"Pitch: {semitones:+.1f} semitones")
        self.send_response(status="ok")

    def handle_set_rms_mix(self, rate):
        self.voice.rms_mix_rate = min(1.0, max(0.0, float(rate)))
        if self.voice.rvc_available and self.voice.writer is not None:
            self.voice.writer(event="rvc_set_rms_mix", rate=float(self.voice.rms_mix_rate))
        self.log(f"RMS mix rate: {self.voice.rms_mix_rate:.2f}")
        self.send_response(status="ok")

    def handle_get_voice_status(self):
        self.send_response(
            status="ok",
            mode=self.voice.mode,
            pitch_semitones=self.voice.pitch_semitones,
            rms_mix_rate=self.voice.rms_mix_rate,
            latency_ms=round(self.voice.latency_ms, 1),
            rvc_ready=self.voice.rvc_available,
        )

    def run(self):
        self.log("Audio bridge started")
        self.send_response(status="started")

        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    cmd = json.loads(line)
                    action = cmd.get("cmd")

                    if action == "ping":
                        self.send_response(status="pong")
                    elif action == "list_devices":
                        self.handle_list_devices()
                    elif action == "start":
                        self.handle_start(cmd["input_id"], cmd["output_id"], cmd.get("delay_ms", 0))
                    elif action == "stop":
                        self.handle_stop()
                    elif action == "set_delay":
                        self.handle_set_delay(cmd["delay_ms"])
                    elif action == "set_mute":
                        self.handle_set_mute(cmd["muted"])
                    elif action == "get_level":
                        self.handle_get_level()
                    elif action == "set_voice_mode":
                        self.handle_set_voice_mode(cmd.get("mode", "bypass"))
                    elif action == "set_pitch":
                        self.handle_set_pitch(cmd.get("semitones", 0))
                    elif action == "set_rms_mix_rate":
                        self.handle_set_rms_mix(cmd.get("rate", 0.2))
                    elif action == "get_voice_status":
                        self.handle_get_voice_status()
                    elif action == "rvc_result":
                        self.voice.resolve_rvc_result(cmd.get("id"), cmd.get("status"), cmd.get("data"))
                    elif action == "set_rvc_available":
                        self.voice.rvc_available = bool(cmd.get("available"))
                        self.voice.reset_rvc_state()
                        self._apply_delay()
                        if self.voice.rvc_available and self.voice.mode == "rvc":
                            self._forward_rvc_params()
                    else:
                        self.send_response(status="error", msg=f"Unknown command: {action}")

                except json.JSONDecodeError as e:
                    self.send_response(status="error", msg=f"Invalid JSON: {e}")
                except Exception as e:
                    self.log(f"Command error: {e}")
                    self.send_response(status="error", msg=str(e))

        except KeyboardInterrupt:
            self.log("Interrupted")
        finally:
            self.voice.stop()
            if self.stream is not None:
                self.stream.stop()
                self.stream.close()
            self.log("Audio bridge stopped")


if __name__ == "__main__":
    bridge = AudioBridge()
    bridge.run()
