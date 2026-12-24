"""
RVC Voice Changer Service - runs with main .venv (torch+CUDA installed)
Communicates with audio_service.py via stdin/stdout JSON+base64 protocol.

Implements:
  - Fairseq-free HuBERT feature extraction (custom weights loader)
  - F0 pitch extraction (pyworld / parselmouth)
  - RVC v2 synthesizer inference
  - Pitch shifting
"""
import sys
import json
import base64
import os
import pickle
import time
import tempfile
import shutil
import subprocess
import threading
import numpy as np

# Force UTF-8 on Windows (default is GBK on Chinese locale)
if sys.platform == 'win32':
    try:
        sys.stdin  = open(sys.stdin.fileno(),  mode='r', encoding='utf-8', newline='', closefd=False)
        sys.stdout = open(sys.stdout.fileno(), mode='w', encoding='utf-8', newline='', closefd=False)
    except (AttributeError, OSError, ValueError):
        pass  # no real fileno (e.g. imported under pytest capture)

# ── Dependency flags ──────────────────────────────────────────────────────────
TORCH_OK = False
PYWORLD_OK = False
PARSELMOUTH_OK = False


def log(msg):
    print(f"[RVC] {msg}", file=sys.stderr, flush=True)


_log_times = {}


def log_throttled(key, msg, interval=2.0):
    """Rate-limit per-block logs (~47 calls/s would flood the console)."""
    now = time.time()
    if now - _log_times.get(key, 0.0) < interval:
        return
    _log_times[key] = now
    log(msg)


_send_lock = threading.Lock()


def send(status, **kwargs):
    line = json.dumps({"status": status, **kwargs})
    with _send_lock:
        print(line, flush=True)


def _check_deps():
    global TORCH_OK, PYWORLD_OK, PARSELMOUTH_OK
    try:
        import torch
        TORCH_OK = True
        log(f"torch {torch.__version__}, CUDA: {torch.cuda.is_available()}")
    except ImportError as e:
        log(f"torch not available: {e}")
    try:
        import pyworld  # noqa: F401
        PYWORLD_OK = True
    except ImportError:
        log("pyworld not available")
    try:
        import parselmouth  # noqa: F401
        PARSELMOUTH_OK = True
    except ImportError:
        log("parselmouth not available")


# ── Fairseq-free checkpoint loader ───────────────────────────────────────────

def _load_fairseq_state_dict(path):
    """
    Load a fairseq HuBERT checkpoint and return its model state_dict.

    Security strategy:
      - If a sibling .safetensors cache exists, load from that (no pickle at all).
      - Otherwise load the .pt once with a strict-allowlist unpickler that blocks
        every non-torch, non-collection class not in ALLOWED; fairseq/omegaconf/hydra
        classes are replaced with a harmless proxy. After extraction the tensors are
        immediately written to a .safetensors cache so this pickle path is never
        reached again.
      - 'weights_only=False' is required for fairseq format; we compensate with the
        allowlist. The file is always validated to reside inside resources/rvc/models/.
    """
    import torch
    import torch.serialization as ts
    import os

    # Path validation — must be inside resources/rvc/models/
    models_dir = os.path.realpath(os.path.join(
        os.path.dirname(__file__), '..', '..', 'resources', 'rvc', 'models'
    ))
    real_path = os.path.realpath(path)
    if not real_path.startswith(models_dir + os.sep) and real_path != models_dir:
        raise ValueError(f"Model path outside allowed directory: {path}")

    # Fast path: use safetensors cache if available
    cache_path = real_path + '.safetensors'
    if os.path.exists(cache_path):
        log(f"Loading HuBERT from safetensors cache: {cache_path}")
        from safetensors.torch import load_file
        return load_file(cache_path)

    log("First-time HuBERT load: extracting weights via allowlist unpickler...")

    class _FProxy:
        """Absorbs any fairseq/omegaconf/hydra object without executing code."""
        def __init__(self, *a, **k): pass
        def __setstate__(self, s):
            if isinstance(s, dict): self.__dict__.update(s)

    # Strict allowlist: only these modules/names may be instantiated
    _ALLOW_EXACT = {
        'collections': {'OrderedDict'},
        'torch._utils': {'_rebuild_tensor_v2'},
        '_codecs': {'encode'},
        'builtins': {'set', 'frozenset', 'dict', 'list', 'tuple',
                     'float', 'int', 'bytes', 'bytearray', 'str', 'bool',
                     'slice', 'complex', 'range', 'type', 'None',
                     'True', 'False'},
    }
    _ALLOW_PREFIX = ('torch.',)   # all torch internals (storage types, etc.)
    _BLOCK_PREFIX = ('fairseq.', 'omegaconf.', 'hydra.')

    class _SafeUnpickler(pickle.Unpickler):
        def find_class(self, mod, name):
            if any(mod.startswith(p) or mod == p.rstrip('.') for p in _BLOCK_PREFIX):
                return _FProxy
            if mod in _ALLOW_EXACT and name in _ALLOW_EXACT[mod]:
                return super().find_class(mod, name)
            if any(mod.startswith(p) for p in _ALLOW_PREFIX):
                return super().find_class(mod, name)
            raise pickle.UnpicklingError(f"Blocked class: {mod}.{name}")

    orig_pkl = ts.pickle

    class _PatchedPickle:
        Unpickler = _SafeUnpickler
        def __getattr__(self, name):
            return getattr(orig_pkl, name)

    ts.pickle = _PatchedPickle()
    try:
        ckpt = torch.load(real_path, map_location='cpu', weights_only=False)
    finally:
        ts.pickle = orig_pkl

    state_dict = ckpt['model']  # OrderedDict[str, Tensor]

    # Cache as safetensors so pickle is never needed again
    try:
        from safetensors.torch import save_file
        # safetensors requires string keys and plain tensors
        st_dict = {k: v.contiguous() for k, v in state_dict.items()
                   if isinstance(v, torch.Tensor)}
        save_file(st_dict, cache_path)
        log(f"Saved safetensors cache: {cache_path}")
    except Exception as e:
        log(f"Warning: could not save safetensors cache: {e}")

    return state_dict


# ── HuBERT pure-PyTorch model ─────────────────────────────────────────────────

def _build_hubert(state_dict):
    """
    Build a pure-PyTorch HuBERT-base model and load weights from a fairseq state_dict.
    Only the feature_extractor, feature_projection, and transformer encoder are needed.
    Returns a callable model(waveform: Tensor[B,T]) → hidden_states: Tensor[B,T',768]
    """
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    # ── CNN feature extractor ──────────────────────────────────────────────────
    # 7 conv layers matching fairseq HuBERT base config:
    # [(512, 10, 5)] + [(512, 3, 2)] * 4 + [(512, 2, 2)] * 2
    conv_cfg = [
        (512, 10, 5),
        (512, 3, 2), (512, 3, 2), (512, 3, 2), (512, 3, 2),
        (512, 2, 2), (512, 2, 2),
    ]

    class ConvBlock(nn.Module):
        def __init__(self, in_c, out_c, k, s, layer_id):
            super().__init__()
            self.conv = nn.Conv1d(in_c, out_c, k, stride=s, bias=False)
            if layer_id == 0:
                self.norm = nn.GroupNorm(out_c, out_c)
            else:
                self.norm = None

        def forward(self, x):
            x = self.conv(x)
            if self.norm is not None:
                x = self.norm(x)
            return F.gelu(x)

    class FeatureExtractor(nn.Module):
        def __init__(self):
            super().__init__()
            layers = []
            in_c = 1
            for i, (out_c, k, s) in enumerate(conv_cfg):
                layers.append(ConvBlock(in_c, out_c, k, s, i))
                in_c = out_c
            self.conv_layers = nn.ModuleList(layers)

        def forward(self, x):
            # x: [B, T]
            x = x.unsqueeze(1)  # [B,1,T]
            for layer in self.conv_layers:
                x = layer(x)
            return x.transpose(1, 2)  # [B, T', 512]

    # ── Transformer ────────────────────────────────────────────────────────────
    # Matches fairseq wav2vec2/hubert TransformerEncoder with layer_norm_first=False
    # (verified from the hubert_base.pt args: conv_pos_groups=16, activation_fn=gelu).
    class TransformerEncoder(nn.Module):
        def __init__(self, d_model=768, nhead=12, num_layers=12, ffn_dim=3072, dropout=0.1):
            super().__init__()
            self.pos_conv = nn.Conv1d(d_model, d_model, 128, padding=64, groups=16)
            self.layers = nn.ModuleList([
                nn.TransformerEncoderLayer(
                    d_model=d_model, nhead=nhead, dim_feedforward=ffn_dim,
                    dropout=dropout, activation='gelu', batch_first=True, norm_first=False
                )
                for _ in range(num_layers)
            ])
            self.layer_norm = nn.LayerNorm(d_model)

        def forward(self, x):
            # fairseq make_conv_pos: weight_norm conv -> SamePad -> GELU, added to x
            pos = self.pos_conv(x.transpose(1, 2))[:, :, :x.size(1)].transpose(1, 2)
            x = x + F.gelu(pos)
            # layer_norm_first=False -> encoder.layer_norm is applied before the layers
            x = self.layer_norm(x)
            for layer in self.layers:
                x = layer(x)
            return x

    # ── Full model ─────────────────────────────────────────────────────────────
    class HuBERT(nn.Module):
        def __init__(self):
            super().__init__()
            self.feature_extractor = FeatureExtractor()
            self.layer_norm = nn.LayerNorm(512)
            self.feature_projection = nn.Sequential(
                nn.Linear(512, 768), nn.Dropout(0.1)
            )
            self.encoder = TransformerEncoder()

        def forward(self, waveform):
            x = self.feature_extractor(waveform)
            x = self.layer_norm(x)
            x = self.feature_projection(x)
            return self.encoder(x)  # [B, T', 768]

    model = HuBERT()

    # ── Load weights ───────────────────────────────────────────────────────────
    # Map fairseq HuBERT state_dict → our module names (strict: every key must load).
    def _fuse_wn(v, g, dim):
        norm_dims = tuple(d for d in range(v.dim()) if d != dim)
        norm = torch.sqrt((v ** 2).sum(dim=norm_dims, keepdim=True))
        return g * (v / norm)

    mapped = {
        'layer_norm.weight': state_dict['layer_norm.weight'],
        'layer_norm.bias': state_dict['layer_norm.bias'],
        'feature_projection.0.weight': state_dict['post_extract_proj.weight'],
        'feature_projection.0.bias': state_dict['post_extract_proj.bias'],
        'encoder.layer_norm.weight': state_dict['encoder.layer_norm.weight'],
        'encoder.layer_norm.bias': state_dict['encoder.layer_norm.bias'],
    }
    # pos_conv: fairseq weight_norm (dim=2) + bias
    mapped['encoder.pos_conv.weight'] = _fuse_wn(
        state_dict['encoder.pos_conv.0.weight_v'],
        state_dict['encoder.pos_conv.0.weight_g'], 2,
    )
    mapped['encoder.pos_conv.bias'] = state_dict['encoder.pos_conv.0.bias']

    for i in range(len(conv_cfg)):
        prefix = f'feature_extractor.conv_layers.{i}'
        mapped[f'{prefix}.conv.weight'] = state_dict[f'{prefix}.0.weight']
        if i == 0:
            mapped[f'{prefix}.norm.weight'] = state_dict[f'{prefix}.2.weight']
            mapped[f'{prefix}.norm.bias'] = state_dict[f'{prefix}.2.bias']

    for i in range(12):
        p = f'encoder.layers.{i}.'
        # fairseq stores separate q/k/v; torch MultiheadAttention uses fused in_proj [q;k;v]
        mapped[p + 'self_attn.in_proj_weight'] = torch.cat([
            state_dict[p + 'self_attn.q_proj.weight'],
            state_dict[p + 'self_attn.k_proj.weight'],
            state_dict[p + 'self_attn.v_proj.weight'],
        ], dim=0)
        mapped[p + 'self_attn.in_proj_bias'] = torch.cat([
            state_dict[p + 'self_attn.q_proj.bias'],
            state_dict[p + 'self_attn.k_proj.bias'],
            state_dict[p + 'self_attn.v_proj.bias'],
        ], dim=0)
        mapped[p + 'self_attn.out_proj.weight'] = state_dict[p + 'self_attn.out_proj.weight']
        mapped[p + 'self_attn.out_proj.bias'] = state_dict[p + 'self_attn.out_proj.bias']
        mapped[p + 'norm1.weight'] = state_dict[p + 'self_attn_layer_norm.weight']
        mapped[p + 'norm1.bias'] = state_dict[p + 'self_attn_layer_norm.bias']
        mapped[p + 'linear1.weight'] = state_dict[p + 'fc1.weight']
        mapped[p + 'linear1.bias'] = state_dict[p + 'fc1.bias']
        mapped[p + 'linear2.weight'] = state_dict[p + 'fc2.weight']
        mapped[p + 'linear2.bias'] = state_dict[p + 'fc2.bias']
        mapped[p + 'norm2.weight'] = state_dict[p + 'final_layer_norm.weight']
        mapped[p + 'norm2.bias'] = state_dict[p + 'final_layer_norm.bias']

    missing = [k for k in model.state_dict() if k not in mapped]
    if missing:
        raise RuntimeError(f"HuBERT weights missing: {missing[:5]}... ({len(missing)})")
    model.load_state_dict(mapped, strict=True)
    log(f"HuBERT weights: {len(mapped)} loaded, 0 skipped/default")
    model.eval()
    return model


# ── RVC synthesizer ───────────────────────────────────────────────────────────

def _build_rvc_synthesizer(ckpt, device):
    """Build the RVC v2 synthesizer (SynthesizerTrnMs768NSFsid) from checkpoint."""
    import rvc_models
    return rvc_models.build_synthesizer(ckpt, device)


# ── F0 extraction ─────────────────────────────────────────────────────────────

def _extract_f0_pyworld(audio, sr, f0_up_key=0):
    """Extract F0 pitch using pyworld (harvest algorithm)."""
    import pyworld as pw
    audio64 = audio.astype(np.float64)
    f0, t = pw.harvest(audio64, sr, frame_period=10.0, f0_floor=50.0, f0_ceil=1100.0)
    f0 = pw.stonemask(audio64, f0, t, sr)
    if f0_up_key != 0:
        f0 *= 2 ** (f0_up_key / 12.0)
    return f0.astype(np.float32)


def _extract_f0_parselmouth(audio, sr, f0_up_key=0):
    """Extract F0 pitch using praat-parselmouth."""
    import parselmouth
    snd = parselmouth.Sound(audio.astype(np.float64), sr)
    pitch = snd.to_pitch(time_step=0.01, pitch_floor=50.0, pitch_ceiling=1100.0)
    f0 = pitch.selected_array['frequency']
    f0[f0 == 0] = np.nan
    if f0_up_key != 0:
        f0 *= 2 ** (f0_up_key / 12.0)
    return f0.astype(np.float32)


# ── Global model state ────────────────────────────────────────────────────────
_hubert = None
_rvc_config = None
_rvc_state = None
_rvc_sr = 40000
_pitch_semitones = 0
_rms_mix_rate = 0.2   # 0 = fully match input loudness, 1 = keep model output loudness
_device = None
_model_path = None


def handle_check():
    send("ok",
         torch_ok=TORCH_OK,
         pyworld_ok=PYWORLD_OK,
         parselmouth_ok=PARSELMOUTH_OK,
         hubert_loaded=_hubert is not None,
         model_loaded=_rvc_state is not None,
         model_path=_model_path,
         cuda=False if not TORCH_OK else __import__('torch').cuda.is_available())


def handle_load(hubert_path: str, model_path: str):
    global _hubert, _rvc_config, _rvc_state, _rvc_sr, _device, _model_path
    if not TORCH_OK:
        send("error", msg="torch not installed"); return
    import torch

    _device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    log(f"Device: {_device}")

    # Load HuBERT
    if _hubert is None:
        if not os.path.exists(hubert_path):
            send("error", msg=f"HuBERT not found: {hubert_path}"); return
        log("Loading HuBERT...")
        try:
            sd = _load_fairseq_state_dict(hubert_path)
            _hubert = _build_hubert(sd).to(_device)
            log("HuBERT ready")
        except Exception as e:
            send("error", msg=f"HuBERT load failed: {e}"); return

    # Load RVC model
    if not os.path.exists(model_path):
        send("error", msg=f"RVC model not found: {model_path}"); return
    log(f"Loading RVC model: {model_path}")
    try:
        # RVC .pth is a plain state dict — weights_only=True is safe here
        ckpt = torch.load(model_path, map_location=_device, weights_only=True)
        _rvc_config = ckpt['config']
        _rvc_sr = ckpt.get('sr', '40k')
        _rvc_sr = int(str(_rvc_sr).replace('k', '000')) if isinstance(_rvc_sr, str) else _rvc_sr
        _rvc_state = _build_rvc_synthesizer(ckpt, _device)
        _model_path = model_path
        log(f"RVC model ready: sr={_rvc_sr}, version={ckpt.get('version')}")
        send("ok", model_path=model_path, sr=_rvc_sr)
    except Exception as e:
        send("error", msg=f"RVC model load failed: {e}")


def handle_unload():
    global _hubert, _rvc_config, _rvc_state, _model_path
    _hubert = None
    _rvc_config = None
    _rvc_state = None
    _model_path = None
    log("Models unloaded")
    send("ok")


def handle_set_pitch(semitones: float):
    global _pitch_semitones
    _pitch_semitones = float(semitones)
    send("ok")


def handle_set_rms_mix_rate(rate: float):
    global _rms_mix_rate
    _rms_mix_rate = min(1.0, max(0.0, float(rate)))
    send("ok")


# ── Loudness matching (ported from RVC change_rms, librosa-free) ─────────────

def _rms_envelope(x: np.ndarray, frame_length: int, hop_length: int) -> np.ndarray:
    """Per-frame RMS with center padding (librosa.feature.rms equivalent)."""
    half = frame_length // 2
    xp = np.pad(x, (half, half))
    n_frames = 1 + (len(xp) - frame_length) // hop_length
    if n_frames < 1:
        return np.array([np.sqrt(np.mean(x ** 2))], dtype=np.float32)
    idx = np.arange(frame_length)[None, :] + hop_length * np.arange(n_frames)[:, None]
    frames = xp[idx].astype(np.float64)
    return np.sqrt(np.mean(frames ** 2, axis=1)).astype(np.float32)


def _resample_envelope(env: np.ndarray, n: int) -> np.ndarray:
    m = len(env)
    if m == 1:
        return np.full(n, env[0], dtype=np.float32)
    # matches torch.nn.functional.interpolate(mode='linear', align_corners=False)
    pos = np.clip((np.arange(n) + 0.5) * (m / n) - 0.5, 0, m - 1)
    return np.interp(pos, np.arange(m), env).astype(np.float32)


def _change_rms(data1, sr1, data2, sr2, rate):
    """Scale output (data2) loudness towards input (data1) loudness.

    rate: 0 = match input loudness exactly, 1 = keep output unchanged.
    """
    rms1 = _rms_envelope(data1, sr1 // 2 * 2, sr1 // 2)
    rms2 = _rms_envelope(data2, sr2 // 2 * 2, sr2 // 2)
    rms1 = _resample_envelope(rms1, len(data2))
    rms2 = _resample_envelope(rms2, len(data2))
    rms1 = np.maximum(rms1, 1e-6)
    rms2 = np.maximum(rms2, 1e-6)
    scale = (rms1 ** (1.0 - rate)) * (rms2 ** (rate - 1.0))
    return (data2 * scale).astype(np.float32)


# ── Model preview (TTS via Windows SAPI → RVC → playback) ─────────────────────

_TTS_PS_SCRIPT = r"""
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$text = Get-Content -Raw -Encoding UTF8 -LiteralPath $env:VCAM_TTS_TEXT
if ($text -match '[\u4e00-\u9fff]') {
    $zh = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1
    if ($zh) { $s.SelectVoice($zh.VoiceInfo.Name) }
}
$s.SetOutputToWaveFile($env:VCAM_TTS_WAV)
$s.Speak($text)
$s.Dispose()
"""


def _sapi_tts(text: str) -> np.ndarray:
    """Synthesize speech from text using Windows SAPI; returns 48 kHz mono float32."""
    import scipy.signal
    import soundfile as sf

    tmpdir = tempfile.mkdtemp(prefix='vcam_tts_')
    try:
        text_path = os.path.join(tmpdir, 'text.txt')
        wav_path = os.path.join(tmpdir, 'tts.wav')
        ps_path = os.path.join(tmpdir, 'tts.ps1')
        with open(text_path, 'w', encoding='utf-8') as f:
            f.write(text)
        with open(ps_path, 'w', encoding='utf-8-sig') as f:
            f.write(_TTS_PS_SCRIPT)
        env = dict(os.environ, VCAM_TTS_TEXT=text_path, VCAM_TTS_WAV=wav_path)
        r = subprocess.run(
            ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps_path],
            capture_output=True, timeout=30, env=env,
            stdin=subprocess.DEVNULL,  # parent stdin is the still-open JSON pipe — don't inherit it
        )
        if r.returncode != 0 or not os.path.exists(wav_path):
            err = (r.stderr or b'').decode('utf-8', 'replace').strip()
            raise RuntimeError(f"TTS failed: {err[:200]}")
        wav, sr = sf.read(wav_path, dtype='float32')
        if wav.ndim > 1:
            wav = wav.mean(axis=1)
        wav = wav.astype(np.float32)
        if sr != 48000:
            wav = scipy.signal.resample_poly(wav, 48000, sr).astype(np.float32)
        return wav
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def handle_preview(text: str):
    """TTS → RVC → play locally. Runs in a background thread so the infer loop
    is not blocked."""
    text = (text or '').strip()
    if not text:
        send("preview_error", msg="请输入试听文本"); return
    if _hubert is None or _rvc_state is None:
        send("preview_error", msg="请先加载 RVC 模型"); return
    threading.Thread(target=_run_preview, args=(text,), daemon=True).start()


def _run_preview(text: str):
    send("preview_start")
    try:
        import sounddevice as sd
        log(f"Preview TTS: {text[:40]!r}")
        wav = _sapi_tts(text)
        if len(wav) < 1600:
            raise RuntimeError("TTS produced empty audio")
        out = _run_rvc(wav, 48000)
        sd.play(out, 48000)
        sd.wait()
        send("preview_ok")
    except Exception as e:
        log(f"Preview error: {e}")
        send("preview_error", msg=str(e))


def handle_infer(data_b64: str, src_sr: int = 48000, req_id=None):
    """
    Run RVC inference. Falls back to pitch-shift passthrough if model not ready.
    Full pipeline: waveform → HuBERT features → F0 → RVC synthesizer → waveform
    """
    import scipy.signal
    raw = base64.b64decode(data_b64)
    audio = np.frombuffer(raw, dtype=np.float32).copy()

    # Fallback: pitch-shift passthrough
    if _hubert is None or _rvc_state is None:
        if _pitch_semitones != 0:
            ratio = 2 ** (_pitch_semitones / 12.0)
            n_in = len(audio)
            n_rs = max(1, int(round(n_in / ratio)))
            audio = scipy.signal.resample_poly(audio, n_in, n_rs, padtype='line')
            audio = audio[:n_in].astype(np.float32)
        send("ok", data=base64.b64encode(audio.tobytes()).decode(), passthrough=True, id=req_id)
        return

    try:
        result = _run_rvc(audio, src_sr)
        send("ok", data=base64.b64encode(result.tobytes()).decode(), passthrough=False, id=req_id)
    except Exception as e:
        log_throttled("infer_error", f"Infer error: {e}")
        send("ok", data=base64.b64encode(audio.tobytes()).decode(), passthrough=True, id=req_id)


def _f0_to_coarse(f0, f0_min=50, f0_max=1100, f0_bin=256):
    """Quantize continuous F0 (Hz) into 1..255 coarse pitch bins (RVC convention)."""
    f0_mel_min = 1127 * np.log(1 + f0_min / 700)
    f0_mel_max = 1127 * np.log(1 + f0_max / 700)
    f0_mel = 1127 * np.log(1 + f0 / 700)
    pos = f0_mel > 0
    f0_mel[pos] = (f0_mel[pos] - f0_mel_min) * (f0_bin - 2) / (f0_mel_max - f0_mel_min) + 1
    f0_mel[f0_mel <= 1] = 1
    f0_mel[f0_mel > f0_bin - 1] = f0_bin - 1
    return np.rint(f0_mel).astype(np.int64)


def _run_rvc(audio: np.ndarray, src_sr: int) -> np.ndarray:
    """
    RVC v2 inference pipeline (SynthesizerTrnMs768NSFsid):
      48k → 16k → HuBERT features (×2 interp to 100 Hz)
      → F0 (100 Hz) → coarse pitch bins
      → TextEncoder + flow + NSF-HiFiGAN decoder → 40 kHz → resample to src_sr
    """
    import torch
    import torch.nn.functional as F
    import scipy.signal

    HUBERT_SR = 16000
    OUT_SR = int(_rvc_sr) if _rvc_sr else 40000

    # 1. Resample to 16kHz
    if src_sr != HUBERT_SR:
        audio_16k = scipy.signal.resample_poly(audio, HUBERT_SR, src_sr).astype(np.float32)
    else:
        audio_16k = audio.astype(np.float32)
    audio_16k_rms = audio_16k  # unpadded copy for loudness matching

    # HuBERT's conv stack needs >= 400 samples at 16kHz (~25ms)
    MIN_HUBERT_LEN = 400
    if len(audio_16k) < MIN_HUBERT_LEN:
        audio_16k = np.pad(audio_16k, (0, MIN_HUBERT_LEN - len(audio_16k)))

    # 2. HuBERT features: [1, T_h, 768] @ 50 Hz → interpolate ×2 → @ 100 Hz
    with torch.no_grad():
        wav_t = torch.from_numpy(audio_16k).unsqueeze(0).to(_device)
        feats = _hubert(wav_t)
        feats = F.interpolate(feats.transpose(1, 2), scale_factor=2).transpose(1, 2)

    # 3. F0 @ 100 Hz (frame_period 10 ms = 160 samples @ 16 kHz), pitch shift applied
    if PYWORLD_OK:
        f0 = _extract_f0_pyworld(audio_16k, HUBERT_SR, _pitch_semitones)
    elif PARSELMOUTH_OK:
        f0 = _extract_f0_parselmouth(audio_16k, HUBERT_SR, _pitch_semitones)
    else:
        f0 = np.zeros(feats.shape[1], dtype=np.float32)
    f0 = np.nan_to_num(f0, nan=0.0).astype(np.float32)

    p_len = min(len(audio_16k) // 160, feats.shape[1], len(f0))
    if p_len < 1:
        return audio
    feats = feats[:, :p_len, :]
    f0 = f0[:p_len]

    log_throttled("infer_stats",
                  f"frames={p_len}, F0 voiced={int((f0 > 0).sum())}, "
                  f"f0_range=({f0[f0 > 0].min():.0f}-{f0.max():.0f}Hz)" if (f0 > 0).any()
                  else f"frames={p_len}, F0 all unvoiced")

    # 4. Synthesizer
    pitch_coarse = torch.from_numpy(_f0_to_coarse(f0)).long().unsqueeze(0).to(_device)
    nsff0 = torch.from_numpy(f0).unsqueeze(0).to(_device)
    phone_lengths = torch.tensor([p_len], device=_device, dtype=torch.long)
    sid = torch.tensor([0], device=_device, dtype=torch.long)
    with torch.no_grad():
        o, _, _ = _rvc_state.infer(feats.contiguous(), phone_lengths, pitch_coarse, nsff0, sid)
    out = o[0, 0].float().cpu().numpy().astype(np.float32)  # 40 kHz

    # 4b. Loudness matching (RVC rms_mix_rate)
    if _rms_mix_rate < 1.0:
        out = _change_rms(audio_16k_rms, HUBERT_SR, out, OUT_SR, _rms_mix_rate)

    # 5. Resample output back to src_sr, trim/pad to input length
    if OUT_SR != src_sr:
        out = scipy.signal.resample_poly(out, src_sr, OUT_SR).astype(np.float32)
    n = len(audio)
    if len(out) < n:
        out = np.pad(out, (0, n - len(out)))
    else:
        out = out[:n]
    return out[:n].astype(np.float32)


# ── Main loop ─────────────────────────────────────────────────────────────────

def main():
    _check_deps()
    log("RVC service started")
    send("started", torch_ok=TORCH_OK, pyworld_ok=PYWORLD_OK, parselmouth_ok=PARSELMOUTH_OK)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
            action = cmd.get("cmd")

            if action == "ping":
                send("pong")
            elif action == "check":
                handle_check()
            elif action == "load":
                handle_load(cmd["hubert_path"], cmd["model_path"])
            elif action == "unload":
                handle_unload()
            elif action == "set_pitch":
                handle_set_pitch(cmd.get("semitones", 0))
            elif action == "set_rms_mix_rate":
                handle_set_rms_mix_rate(cmd.get("rate", 0.2))
            elif action == "preview":
                handle_preview(cmd.get("text", ""))
            elif action == "infer":
                handle_infer(cmd["data"], cmd.get("src_sr", 48000), cmd.get("id"))
            else:
                send("error", msg=f"Unknown command: {action}")

        except json.JSONDecodeError as e:
            send("error", msg=f"Invalid JSON: {e}")
        except Exception as e:
            log(f"Command error: {e}")
            send("error", msg=str(e))


if __name__ == "__main__":
    main()
