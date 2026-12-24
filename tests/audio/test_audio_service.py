"""Tests for audio_service.py"""
import subprocess
import json
import sys
import os

PYTHON = os.path.join(os.path.dirname(sys.executable), 'python.exe') if os.name == 'nt' else sys.executable
SERVICE = os.path.join(os.path.dirname(__file__), '..', '..', 'src', 'python', 'audio_service.py')


def start_service():
    proc = subprocess.Popen(
        [PYTHON, SERVICE],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, cwd=os.path.join(os.path.dirname(__file__), '..', '..')
    )
    startup = json.loads(proc.stdout.readline())
    assert startup['status'] == 'started'
    return proc


def send_cmd(proc, cmd):
    proc.stdin.write(json.dumps(cmd) + '\n')
    proc.stdin.flush()
    return json.loads(proc.stdout.readline())


def cleanup(proc):
    proc.stdin.close()
    proc.wait(timeout=5)


def test_ping():
    proc = start_service()
    resp = send_cmd(proc, {"cmd": "ping"})
    assert resp['status'] == 'pong'
    cleanup(proc)


def test_list_devices():
    proc = start_service()
    resp = send_cmd(proc, {"cmd": "list_devices"})
    assert resp['status'] == 'ok'
    assert 'inputs' in resp
    assert 'outputs' in resp
    assert isinstance(resp['inputs'], list)
    assert isinstance(resp['outputs'], list)
    # Each device should have id, name, channels
    for dev in resp['inputs'] + resp['outputs']:
        assert 'id' in dev
        assert 'name' in dev
        assert 'channels' in dev
    cleanup(proc)


def test_unknown_command():
    proc = start_service()
    resp = send_cmd(proc, {"cmd": "nonsense"})
    assert resp['status'] == 'error'
    cleanup(proc)


def test_start_stop():
    """Start audio forwarding with first available devices, then stop."""
    proc = start_service()
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        cleanup(proc)
        import pytest
        pytest.skip("No audio devices available")

    input_id = devices['inputs'][0]['id']
    output_id = devices['outputs'][0]['id']

    resp = send_cmd(proc, {"cmd": "start", "input_id": input_id, "output_id": output_id, "delay_ms": 0})
    assert resp['status'] == 'started'

    resp = send_cmd(proc, {"cmd": "stop"})
    assert resp['status'] == 'stopped'
    cleanup(proc)


def test_set_delay_and_level():
    proc = start_service()
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        cleanup(proc)
        import pytest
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


def test_zero_delay():
    proc = start_service()
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        cleanup(proc)
        import pytest
        pytest.skip("No audio devices available")

    input_id = devices['inputs'][0]['id']
    output_id = devices['outputs'][0]['id']
    resp = send_cmd(proc, {"cmd": "start", "input_id": input_id, "output_id": output_id, "delay_ms": 0})
    assert resp['status'] == 'started'

    send_cmd(proc, {"cmd": "stop"})
    cleanup(proc)


def test_voice_mode_bypass():
    proc = start_service()
    resp = send_cmd(proc, {"cmd": "set_voice_mode", "mode": "bypass"})
    assert resp['status'] == 'ok'
    cleanup(proc)


def test_voice_mode_pitch():
    proc = start_service()
    send_cmd(proc, {"cmd": "set_voice_mode", "mode": "pitch"})
    resp = send_cmd(proc, {"cmd": "set_pitch", "semitones": 3})
    assert resp['status'] == 'ok'
    cleanup(proc)


def test_get_voice_status():
    proc = start_service()
    resp = send_cmd(proc, {"cmd": "get_voice_status"})
    assert resp['status'] == 'ok'
    assert 'mode' in resp
    assert 'latency_ms' in resp
    assert 'rvc_ready' in resp
    cleanup(proc)


def test_pitch_shift_active():
    """Start audio stream with pitch mode and verify it works."""
    proc = start_service()
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        cleanup(proc)
        import pytest
        pytest.skip("No audio devices available")

    send_cmd(proc, {"cmd": "set_voice_mode", "mode": "pitch"})
    send_cmd(proc, {"cmd": "set_pitch", "semitones": 4})

    input_id = devices['inputs'][0]['id']
    output_id = devices['outputs'][0]['id']
    resp = send_cmd(proc, {"cmd": "start", "input_id": input_id, "output_id": output_id, "delay_ms": 0})
    assert resp['status'] == 'started'

    send_cmd(proc, {"cmd": "stop"})
    cleanup(proc)
    """Multiple start/stop cycles should not leak resources."""
    proc = start_service()
    devices = send_cmd(proc, {"cmd": "list_devices"})
    if not devices['inputs'] or not devices['outputs']:
        cleanup(proc)
        import pytest
        pytest.skip("No audio devices available")

    input_id = devices['inputs'][0]['id']
    output_id = devices['outputs'][0]['id']

    for _ in range(3):
        resp = send_cmd(proc, {"cmd": "start", "input_id": input_id, "output_id": output_id, "delay_ms": 100})
        assert resp['status'] == 'started'
        resp = send_cmd(proc, {"cmd": "stop"})
        assert resp['status'] == 'stopped'

    cleanup(proc)


def test_voice_rms_mix_rate():
    proc = start_service()
    send_cmd(proc, {"cmd": "set_voice_mode", "mode": "rvc"})
    resp = send_cmd(proc, {"cmd": "set_rms_mix_rate", "rate": 0.5})
    assert resp['status'] == 'ok'
    resp = send_cmd(proc, {"cmd": "get_voice_status"})
    assert resp['status'] == 'ok'
    assert resp['rms_mix_rate'] == 0.5
    cleanup(proc)
