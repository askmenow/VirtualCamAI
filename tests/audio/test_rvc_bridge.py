"""Tests for the audio_service <-> rvc_service inference bridge."""
import base64
import json
import os
import subprocess
import sys

import numpy as np
import pytest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.insert(0, os.path.join(ROOT, 'src', 'python'))

import audio_service  # noqa: E402

PYTHON = os.path.join(os.path.dirname(sys.executable), 'python.exe') if os.name == 'nt' else sys.executable
RVC = os.path.join(ROOT, 'src', 'python', 'rvc_service.py')


def test_rvc_infer_roundtrip():
    """Chunked RVC: a full chunk triggers one rvc_infer and yields processed blocks."""
    vp = audio_service.VoiceProcessor()
    sent = []

    def fake_writer(**msg):
        sent.append(msg)
        # simulate main.js -> rvc_service -> audio_service roundtrip
        n = len(base64.b64decode(msg['data'])) // 4
        out = np.ones(n, dtype=np.float32)
        vp.resolve_rvc_result(msg['id'], 'ok', base64.b64encode(out.tobytes()).decode())

    vp.writer = fake_writer
    vp.rvc_available = True
    vp.mode = 'rvc'

    audio = np.zeros(audio_service.BLOCKSIZE, dtype=np.float32)
    results = [vp._process(audio) for _ in range(audio_service.RVC_CHUNK_BLOCKS)]

    assert len(sent) == 1
    assert sent[0]['event'] == 'rvc_infer'
    assert sent[0]['src_sr'] == audio_service.SAMPLE_RATE
    # no inference before the first chunk is full
    assert all(r.shape == (audio_service.BLOCKSIZE,) for r in results)
    assert float(results[-1][0]) == pytest.approx(1.0)


def test_rvc_chunk_overlap_crossfades():
    """Second chunk's overlapping head is blended with the previous tail."""
    vp = audio_service.VoiceProcessor()
    calls = []

    def fake_writer(**msg):
        calls.append(1)
        n = len(base64.b64decode(msg['data'])) // 4
        value = 2.0 if len(calls) == 1 else 4.0
        out = np.full(n, value, dtype=np.float32)
        vp.resolve_rvc_result(msg['id'], 'ok', base64.b64encode(out.tobytes()).decode())

    vp.writer = fake_writer
    vp.rvc_available = True
    vp.mode = 'rvc'

    block = audio_service.BLOCKSIZE
    # first chunk + enough blocks for the second chunk (hop)
    n_blocks = audio_service.RVC_CHUNK_BLOCKS + audio_service.RVC_HOP_BLOCKS
    results = [vp._process(np.zeros(block, dtype=np.float32)) for _ in range(n_blocks)]
    assert len(calls) == 2
    # pick the first block that came from the second chunk: values between old tail (2) and new head (4)
    z = results[audio_service.RVC_CHUNK_BLOCKS]
    assert z.min() >= 2.0 - 1e-5
    assert z.max() <= 4.0 + 1e-5
    assert z[0] == pytest.approx(2.0)


def test_rvc_infer_skipped_when_unavailable():
    vp = audio_service.VoiceProcessor()
    called = []
    vp.writer = lambda **kw: called.append(kw)
    vp.rvc_available = False
    vp.mode = 'rvc'
    audio = np.ones(1024, dtype=np.float32)
    result = vp._process(audio)
    assert not called
    assert np.array_equal(result, audio)


def test_rvc_service_echoes_request_id():
    """rvc_service must echo the request id so main.js can route the response."""
    proc = subprocess.Popen(
        [PYTHON, RVC],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, cwd=ROOT,
    )
    try:
        startup = json.loads(proc.stdout.readline())
        assert startup['status'] == 'started'
        audio = np.zeros(1024, dtype=np.float32)
        proc.stdin.write(json.dumps({
            'cmd': 'infer', 'id': 42,
            'data': base64.b64encode(audio.tobytes()).decode(),
            'src_sr': 48000,
        }) + '\n')
        proc.stdin.flush()
        resp = json.loads(proc.stdout.readline())
        assert resp['status'] == 'ok'
        assert resp['id'] == 42
        assert 'data' in resp
    finally:
        proc.stdin.close()
        proc.wait(timeout=10)


def test_f0_to_coarse_range():
    sys.path.insert(0, os.path.join(ROOT, 'src', 'python'))
    import rvc_service
    f0 = np.array([0.0, 50.0, 200.0, 1100.0, 1500.0], dtype=np.float32)
    coarse = rvc_service._f0_to_coarse(f0)
    assert coarse.dtype == np.int64
    assert coarse[0] == 1                      # unvoiced -> bin 1
    assert 1 <= coarse.min() and coarse.max() <= 255
    assert coarse[1] < coarse[2] < coarse[3]   # monotonically increasing
    assert coarse[3] == 255                    # clamped at top


def test_change_rms_loudness_matching():
    sys.path.insert(0, os.path.join(ROOT, 'src', 'python'))
    import rvc_service
    sr = 48000
    t = np.arange(sr) / sr
    inp = (0.1 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    out = (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)

    def rms(x):
        return float(np.sqrt(np.mean(x ** 2)))

    y0 = rvc_service._change_rms(inp, 16000, out, 40000, 0.0)
    y1 = rvc_service._change_rms(inp, 16000, out, 40000, 1.0)
    assert abs(rms(y0) - rms(inp)) / rms(inp) < 0.2   # rate=0 -> match input loudness
    assert np.allclose(y1, out, atol=1e-6)            # rate=1 -> unchanged


def test_rvc_service_set_rms_mix_rate():
    proc = subprocess.Popen(
        [PYTHON, RVC],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, cwd=ROOT,
    )
    try:
        startup = json.loads(proc.stdout.readline())
        assert startup['status'] == 'started'
        proc.stdin.write(json.dumps({'cmd': 'set_rms_mix_rate', 'rate': 0.5}) + '\n')
        proc.stdin.flush()
        resp = json.loads(proc.stdout.readline())
        assert resp['status'] == 'ok'
    finally:
        proc.stdin.close()
        proc.wait(timeout=10)


def test_rvc_service_preview_requires_model():
    """preview without a loaded model returns preview_error instead of crashing."""
    proc = subprocess.Popen(
        [PYTHON, RVC],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, cwd=ROOT,
    )
    try:
        startup = json.loads(proc.stdout.readline())
        assert startup['status'] == 'started'
        proc.stdin.write(json.dumps({'cmd': 'preview', 'text': 'hello'}) + '\n')
        proc.stdin.flush()
        resp = json.loads(proc.stdout.readline())
        assert resp['status'] == 'preview_error'
        assert 'msg' in resp
    finally:
        proc.stdin.close()
        proc.wait(timeout=10)
