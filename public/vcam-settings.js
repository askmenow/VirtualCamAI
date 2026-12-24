/* VirtualCam AI — Settings tab logic */
/* Expects DOM from editing.html; runs as ES module */
if (!window.electronAPI) {
  console.warn('[Settings] electronAPI not available — running outside Electron?');
}

// ── Tab switching ──────────────────────────────────────────────────────────

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach(t => {
      t.classList.toggle('active', t.dataset.tab === target);
      t.setAttribute('aria-selected', t.dataset.tab === target ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-panel').forEach(p => {
      const active = p.id === `tab-${target}`;
      p.classList.toggle('active', active);
      p.hidden = !active;
    });
    if (target === 'settings') initSettings();
  });
});

// ── Settings init (lazy — only when tab first opened) ─────────────────────

let settingsInited = false;
function initSettings() {
  if (settingsInited || !window.electronAPI) return;
  settingsInited = true;
  loadApiConfig();
  refreshSoftcamStatus();
  refreshVbcableStatus();
  loadCameraList();
  loadAudioDevices();
  initVoiceChanger();
}

// ── API config ─────────────────────────────────────────────────────────────

async function loadApiConfig() {
  if (!window.electronAPI) return;
  const cfg = await window.electronAPI.configRead();
  const keyEl  = document.getElementById('cfg-api-key');
  const hostEl = document.getElementById('cfg-vidu-host');
  const typeEl = document.getElementById('cfg-editing-type');
  const resEl  = document.getElementById('cfg-resolution');
  if (keyEl  && cfg.apiKey)      keyEl.value  = cfg.apiKey;
  if (hostEl && cfg.viduHost)    hostEl.value = cfg.viduHost;
  if (typeEl && cfg.editingType) typeEl.value = cfg.editingType;
  if (resEl  && cfg.resolution)  resEl.value  = cfg.resolution;
}

document.getElementById('cfg-api-key-toggle')?.addEventListener('click', () => {
  const inp = document.getElementById('cfg-api-key');
  if (!inp) return;
  inp.type = inp.type === 'password' ? 'text' : 'password';
});

document.getElementById('cfg-save-btn')?.addEventListener('click', async () => {
  if (!window.electronAPI) return;
  const btn  = document.getElementById('cfg-save-btn');
  const msg  = document.getElementById('cfg-save-msg');
  const data = {
    apiKey:      document.getElementById('cfg-api-key')?.value.trim(),
    viduHost:    document.getElementById('cfg-vidu-host')?.value,
    editingType: document.getElementById('cfg-editing-type')?.value,
    resolution:  document.getElementById('cfg-resolution')?.value,
  };
  btn.disabled = true;
  btn.textContent = '保存中…';
  if (msg) { msg.textContent = '正在重启 Vidu 服务…'; msg.className = 'cfg-save-msg'; }
  const result = await window.electronAPI.configWrite(data);
  btn.disabled = false;
  btn.textContent = '保存配置';
  if (msg) {
    msg.textContent = result.ok ? '✓ 保存成功，服务已重启' : `✗ ${result.msg}`;
    msg.className = `cfg-save-msg ${result.ok ? 'ok' : 'err'}`;
    setTimeout(() => { if (msg) msg.textContent = ''; }, 4000);
  }
});

// ── Camera device management ───────────────────────────────────────────────

let selectedCameraId = '';
try { selectedCameraId = localStorage.getItem('vcam_selectedCameraId') || ''; } catch {}

async function loadCameraList() {
  const select = document.getElementById('vcam-camera-select');
  if (!select) return;
  select.innerHTML = '<option value="">-- 自动（默认）--</option>';

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    devices.filter(d => d.kind === 'videoinput').forEach((device, index) => {
      const label = device.label || `摄像头 ${index + 1} (${device.deviceId.slice(0, 8)}...)`;
      const isSoftcam = label.includes('摄像头换装') || label.toLowerCase().includes('softcam');
      const opt = document.createElement('option');
      opt.value = device.deviceId;
      opt.textContent = isSoftcam ? `${label} [虚拟]` : label;
      select.appendChild(opt);
    });
    if (selectedCameraId && [...select.options].some(o => o.value === selectedCameraId)) {
      select.value = selectedCameraId;
    }
  } catch (e) {
    console.error('[Camera] Enumerate error:', e);
  }
}

async function switchCamera(deviceId) {
  if (!deviceId) return;
  const Engine = window.AliRtcEngine;
  if (Engine) {
    try {
      const engine = Engine.getInstance?.();
      if (engine?.setCurrentCameraDevice) { await engine.setCurrentCameraDevice(deviceId); return; }
      if (engine?.switchCamera) { await engine.switchCamera(deviceId); return; }
    } catch (e) { console.warn('[Camera] AliRTC switch failed:', e); }
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: deviceId } } });
    const localVideo = document.getElementById('localVideo');
    if (localVideo?.srcObject instanceof MediaStream) {
      const sender = localVideo.srcObject.getSenders?.()?.find(s => s.track?.kind === 'video');
      if (sender) { await sender.replaceTrack(stream.getVideoTracks()[0]); return; }
    }
  } catch (e) { console.warn('[Camera] replaceTrack failed:', e); }
}

document.getElementById('vcam-camera-select')?.addEventListener('change', async (e) => {
  selectedCameraId = e.target.value;
  try { localStorage.setItem('vcam_selectedCameraId', selectedCameraId); } catch {}
  await switchCamera(selectedCameraId);
});

// ── Softcam status ─────────────────────────────────────────────────────────

let softcamStatus = null;

function softcamTag(registered, exists) {
  const el = document.createElement('span');
  el.className = `status-tag ${!exists ? 'na' : registered ? 'ok' : 'no'}`;
  el.textContent = !exists ? 'No DLL' : registered ? '已注册' : '未注册';
  return el;
}

async function refreshSoftcamStatus() {
  if (!window.electronAPI) return;
  const statusEl = document.getElementById('vcam-status');
  if (statusEl) statusEl.textContent = '检查中...';

  softcamStatus = await window.electronAPI.softcamCheck();
  const { x64, x32, dllExists, dll32Exists } = softcamStatus;

  const x64El = document.getElementById('vcam-x64-status');
  const x32El = document.getElementById('vcam-x32-status');
  if (x64El) { x64El.replaceChildren(); x64El.appendChild(softcamTag(x64, dllExists)); }
  if (x32El) { x32El.replaceChildren(); x32El.appendChild(softcamTag(x32, dll32Exists)); }

  const x64Btn = document.getElementById('vcam-x64-btn');
  const x32Btn = document.getElementById('vcam-x32-btn');
  if (x64Btn) { x64Btn.textContent = !dllExists ? 'N/A' : x64 ? '卸载注册' : '注册'; x64Btn.disabled = !dllExists; }
  if (x32Btn) { x32Btn.textContent = !dll32Exists ? 'N/A' : x32 ? '卸载注册' : '注册'; x32Btn.disabled = !dll32Exists; }

  if (statusEl) {
    if (x64) { statusEl.textContent = '✓ 虚拟摄像头就绪'; statusEl.className = 'status-line ok'; }
    else if (dllExists) { statusEl.textContent = '⚠ DLL 存在但未注册'; statusEl.className = 'status-line warn'; }
    else { statusEl.textContent = '✗ DLL 未找到'; statusEl.className = 'status-line err'; }
  }
}

async function handleSoftcamAction(arch, btn) {
  if (!window.electronAPI || !softcamStatus) return;
  const registered = arch === 'x32' ? softcamStatus.x32 : softcamStatus.x64;
  const action = registered ? 'softcamUnregister' : 'softcamRegister';
  btn.disabled = true;
  btn.textContent = registered ? '卸载中...' : '注册中...';
  try {
    const result = await window.electronAPI[action](arch);
    if (!result.ok) console.warn('[Softcam]', result.msg);
  } catch (e) { console.error('[Softcam]', e); }
  await refreshSoftcamStatus();
}

document.getElementById('vcam-x64-btn')?.addEventListener('click', function () { handleSoftcamAction('x64', this); });
document.getElementById('vcam-x32-btn')?.addEventListener('click', function () { handleSoftcamAction('x32', this); });

// ── VB-CABLE status ────────────────────────────────────────────────────────

async function refreshVbcableStatus() {
  if (!window.electronAPI) return;
  const statusEl = document.getElementById('vbcable-status');
  const installBtn = document.getElementById('vbcable-install-btn');
  if (statusEl) statusEl.textContent = '检查中...';

  try {
    const result = await window.electronAPI.vbcableCheck();
    if (result.installed) {
      if (statusEl) { statusEl.textContent = '✓ VB-CABLE 已安装'; statusEl.className = 'status-line ok'; }
      if (installBtn) { installBtn.textContent = '已安装'; installBtn.disabled = true; }
    } else if (result.zipExists) {
      if (statusEl) { statusEl.textContent = '⚠ 未安装（驱动包已就绪）'; statusEl.className = 'status-line warn'; }
      if (installBtn) { installBtn.textContent = '安装 VB-CABLE'; installBtn.disabled = false; }
    } else {
      if (statusEl) { statusEl.textContent = '✗ 驱动包未找到'; statusEl.className = 'status-line err'; }
      if (installBtn) { installBtn.textContent = 'N/A'; installBtn.disabled = true; }
    }
  } catch (e) {
    console.error('[VB-CABLE]', e);
    if (statusEl) { statusEl.textContent = '✗ 检查失败'; statusEl.className = 'status-line err'; }
  }
}

document.getElementById('vbcable-install-btn')?.addEventListener('click', async function () {
  if (!window.electronAPI) return;
  this.disabled = true;
  this.textContent = '安装中...';
  try {
    const result = await window.electronAPI.vbcableInstall();
    if (!result.ok) console.warn('[VB-CABLE]', result.msg);
  } catch (e) { console.error('[VB-CABLE]', e); }
  await refreshVbcableStatus();
  await loadAudioDevices();
});

// ── Audio forwarding ───────────────────────────────────────────────────────

let audioRunning = false;
let audioMuted = false;
let audioLevelTimer = null;
let pendingAudioResolve = null;

function handleAudioMessage(msg) {
  if (msg.inputs !== undefined && pendingAudioResolve) {
    const resolve = pendingAudioResolve;
    pendingAudioResolve = null;
    resolve(msg);
    return;
  }
  if (msg.status === 'started') {
    audioRunning = true; updateAudioButtons(); startLevelPolling();
  } else if (msg.status === 'stopped') {
    audioRunning = false; audioMuted = false;
    stopLevelPolling(); updateAudioButtons(); resetLevel();
  } else if (msg.status === 'ok' && msg.rms !== undefined) {
    const db = msg.rms > 0 ? Math.max(-60, 20 * Math.log10(msg.rms)) : -60;
    const pct = Math.min(100, Math.max(0, ((db + 60) / 60) * 100));
    const fill = document.getElementById('audio-level-fill');
    if (fill) {
      fill.style.width = pct + '%';
      fill.style.background = pct > 80 ? '#e55' : pct > 50 ? '#e9a' : '#4caf78';
    }
    const dbEl = document.getElementById('audio-level-db');
    if (dbEl) dbEl.textContent = db > -60 ? db.toFixed(0) + 'dB' : '-∞';
  } else if (msg.status === 'error') {
    console.warn('[Audio]', msg.msg);
    audioRunning = false; stopLevelPolling(); updateAudioButtons(); resetLevel();
  }
}

if (window.electronAPI) {
  window.electronAPI.onAudioMessage(handleAudioMessage);
}

async function loadAudioDevices() {
  if (!window.electronAPI) return;
  const inputSelect = document.getElementById('audio-input-select');
  const outputSelect = document.getElementById('audio-output-select');
  if (!inputSelect || !outputSelect) return;
  inputSelect.innerHTML = '<option value="">-- 选择麦克风 --</option>';
  outputSelect.innerHTML = '<option value="">-- 选择输出 --</option>';

  try {
    const response = await new Promise((resolve, reject) => {
      pendingAudioResolve = resolve;
      window.electronAPI.sendToAudio({ cmd: 'list_devices' });
      setTimeout(() => { pendingAudioResolve = null; reject(new Error('Timeout')); }, 5000);
    });
    if (response.status !== 'ok') return;

    const savedInput = (() => { try { return localStorage.getItem('vcam_audioInputId'); } catch { return null; } })();
    const savedOutput = (() => { try { return localStorage.getItem('vcam_audioOutputId'); } catch { return null; } })();
    let cableFound = false;

    response.inputs.forEach(dev => {
      const opt = new Option(dev.name, dev.id);
      inputSelect.appendChild(opt);
    });
    response.outputs.forEach(dev => {
      const isCable = dev.name.includes('CABLE') || dev.name.includes('VB-Audio');
      const opt = new Option(isCable ? `${dev.name} [VB-CABLE]` : dev.name, dev.id);
      outputSelect.appendChild(opt);
      if (isCable && !cableFound) { cableFound = true; opt.selected = true; }
    });

    if (savedInput) inputSelect.value = savedInput;
    if (savedOutput) outputSelect.value = savedOutput;
    else if (cableFound) { try { localStorage.setItem('vcam_audioOutputId', outputSelect.value); } catch {} }

    updateAudioButtons();
  } catch (e) { console.error('[Audio] Device load error:', e); }
}

function updateAudioButtons() {
  const startBtn = document.getElementById('audio-start-btn');
  const muteBtn = document.getElementById('audio-mute-btn');
  const inputId = document.getElementById('audio-input-select')?.value;
  const outputId = document.getElementById('audio-output-select')?.value;
  if (!startBtn) return;
  if (audioRunning) {
    startBtn.textContent = '⏹ 停止'; startBtn.disabled = false; startBtn.classList.add('active');
    if (muteBtn) { muteBtn.disabled = false; muteBtn.textContent = audioMuted ? '🔊 取消静音' : '🔇 静音'; }
  } else {
    startBtn.textContent = '▶ 开始'; startBtn.disabled = !(inputId && outputId); startBtn.classList.remove('active');
    if (muteBtn) { muteBtn.disabled = true; muteBtn.textContent = '🔇 静音'; }
  }
}

function startLevelPolling() {
  stopLevelPolling();
  audioLevelTimer = setInterval(() => { if (audioRunning) window.electronAPI?.sendToAudio({ cmd: 'get_level' }); }, 150);
}
function stopLevelPolling() { if (audioLevelTimer) { clearInterval(audioLevelTimer); audioLevelTimer = null; } }
function resetLevel() {
  const fill = document.getElementById('audio-level-fill');
  const dbEl = document.getElementById('audio-level-db');
  if (fill) fill.style.width = '0%';
  if (dbEl) dbEl.textContent = '--';
}

// Restore saved delay
try {
  const savedDelay = localStorage.getItem('vcam_audioDelay');
  if (savedDelay) {
    const slider = document.getElementById('audio-delay');
    const label = document.getElementById('audio-delay-label');
    if (slider) slider.value = savedDelay;
    if (label) label.textContent = savedDelay + 'ms';
  }
} catch {}

document.getElementById('audio-input-select')?.addEventListener('change', (e) => {
  try { localStorage.setItem('vcam_audioInputId', e.target.value); } catch {}
  updateAudioButtons();
});
document.getElementById('audio-output-select')?.addEventListener('change', (e) => {
  try { localStorage.setItem('vcam_audioOutputId', e.target.value); } catch {}
  updateAudioButtons();
});
document.getElementById('audio-delay')?.addEventListener('input', (e) => {
  const ms = parseInt(e.target.value);
  const label = document.getElementById('audio-delay-label');
  if (label) label.textContent = ms + 'ms';
  try { localStorage.setItem('vcam_audioDelay', ms); } catch {}
  if (audioRunning) window.electronAPI?.sendToAudio({ cmd: 'set_delay', delay_ms: ms });
});
document.getElementById('audio-start-btn')?.addEventListener('click', () => {
  if (!window.electronAPI) return;
  if (audioRunning) {
    window.electronAPI.sendToAudio({ cmd: 'stop' });
    audioRunning = false; audioMuted = false; stopLevelPolling(); updateAudioButtons(); resetLevel();
  } else {
    const inputId = parseInt(document.getElementById('audio-input-select').value);
    const outputId = parseInt(document.getElementById('audio-output-select').value);
    const delayMs = parseInt(document.getElementById('audio-delay').value);
    window.electronAPI.sendToAudio({ cmd: 'start', input_id: inputId, output_id: outputId, delay_ms: delayMs });
  }
});
document.getElementById('audio-mute-btn')?.addEventListener('click', () => {
  if (!window.electronAPI) return;
  audioMuted = !audioMuted;
  window.electronAPI.sendToAudio({ cmd: 'set_mute', muted: audioMuted });
  updateAudioButtons();
});

// ── Voice Changer ──────────────────────────────────────────────────────────

let voiceLatencyTimer = null;

async function initVoiceChanger() {
  if (!window.electronAPI) return;

  // Register RVC message handler
  window.electronAPI.onRvcMessage(handleRvcMessage);

  // Mode selector
  document.getElementById('voice-mode')?.addEventListener('change', async (e) => {
    const mode = e.target.value;
    updateVoicePanels(mode);
    // Tell audio_service to switch mode
    window.electronAPI.sendToAudio({ cmd: 'set_voice_mode', mode });
    if (mode === 'rvc') await refreshRvcStatus();
  });

  // Pitch slider (used by both pitch mode and RVC mode)
  document.getElementById('voice-pitch')?.addEventListener('input', (e) => {
    const v = parseInt(e.target.value);
    const lbl = document.getElementById('voice-pitch-label');
    if (lbl) lbl.textContent = (v > 0 ? '+' : '') + v + ' 半音';
    window.electronAPI.sendToAudio({ cmd: 'set_pitch', semitones: v });
  });

  // RVC loudness matching slider (rms_mix_rate)
  document.getElementById('rvc-rms-mix')?.addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    const lbl = document.getElementById('rvc-rms-mix-label');
    if (lbl) lbl.textContent = v.toFixed(2);
    window.electronAPI.sendToAudio({ cmd: 'set_rms_mix_rate', rate: v });
  });

  // RVC model refresh
  document.getElementById('rvc-model-refresh')?.addEventListener('click', loadRvcModels);

  // RVC preview (TTS → RVC → local playback)
  document.getElementById('rvc-preview-btn')?.addEventListener('click', () => {
    const btn = document.getElementById('rvc-preview-btn');
    const st = document.getElementById('rvc-preview-status');
    const startBtn = document.getElementById('rvc-start-btn');
    const text = (document.getElementById('rvc-preview-text')?.value || '').trim();
    if (!text) { if (st) st.textContent = '请输入试听文本'; return; }
    if (!startBtn || startBtn.dataset.running !== 'true') {
      if (st) { st.textContent = '请先启动 RVC 服务并加载模型'; st.className = 'status-line warn'; }
      return;
    }
    if (st) { st.textContent = '⏳ 生成中...'; st.className = 'status-line'; }
    if (btn) btn.disabled = true;
    window.electronAPI.rvcSend({ cmd: 'preview', text });
  });

  // RVC start/stop
  document.getElementById('rvc-start-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('rvc-start-btn');
    if (!btn) return;
    if (btn.dataset.running === 'true') {
      await window.electronAPI.rvcStop();
      window.electronAPI.sendToAudio({ cmd: 'set_voice_mode', mode: 'bypass' });
      document.getElementById('voice-mode').value = 'bypass';
      updateVoicePanels('bypass');
    } else {
      btn.disabled = true;
      btn.textContent = '启动中...';
      const result = await window.electronAPI.rvcStart();
      if (!result.ok) {
        const st = document.getElementById('rvc-dep-status');
        if (st) { st.textContent = '✗ ' + result.msg; st.className = 'status-line err'; }
        btn.disabled = false;
        btn.textContent = '启动 RVC 服务';
      }
      // Actual status update comes via onRvcMessage
    }
  });

  // Poll voice latency every 2s
  voiceLatencyTimer = setInterval(() => {
    window.electronAPI.sendToAudio({ cmd: 'get_voice_status' });
  }, 2000);
}

function updateVoicePanels(mode) {
  const pitchPanel = document.getElementById('voice-pitch-panel');
  const rvcPanel   = document.getElementById('voice-rvc-panel');
  if (pitchPanel) pitchPanel.hidden = !(mode === 'pitch' || mode === 'rvc');
  if (rvcPanel)   rvcPanel.hidden   = mode !== 'rvc';
}

function handleRvcMessage(msg) {
  const st = document.getElementById('rvc-dep-status');
  const btn = document.getElementById('rvc-start-btn');
  if (msg.status === 'started') {
    if (st) { st.textContent = '⏳ 加载模型中...'; st.className = 'status-line'; }
    if (btn) { btn.textContent = '⏹ 停止 RVC 服务'; btn.disabled = false; btn.dataset.running = 'true'; }
    // Load HuBERT + selected model
    const modelPath = document.getElementById('rvc-model-select')?.value;
    if (modelPath) {
      window.electronAPI.rvcSend({
        cmd: 'load',
        hubert_path: 'resources/rvc/models/hubert_base.pt',
        model_path: modelPath
      });
    } else {
      if (st) { st.textContent = '⚠ 请先选择模型文件'; st.className = 'status-line warn'; }
    }
  } else if (msg.status === 'ok' && msg.model_path) {
    // Model loaded successfully
    if (st) { st.textContent = `✓ 模型已加载: ${msg.model_path.split(/[/\\]/).pop()}`; st.className = 'status-line ok'; }
    const pvBtn = document.getElementById('rvc-preview-btn');
    if (pvBtn) pvBtn.disabled = false;
    // Tell audio_service to use RVC mode
    window.electronAPI.sendToAudio({ cmd: 'set_voice_mode', mode: 'rvc' });
  } else if (msg.status === 'preview_start') {
    const pvSt = document.getElementById('rvc-preview-status');
    if (pvSt) { pvSt.textContent = '⏳ 生成中...'; pvSt.className = 'status-line'; }
  } else if (msg.status === 'preview_ok') {
    const pvSt = document.getElementById('rvc-preview-status');
    const pvBtn = document.getElementById('rvc-preview-btn');
    if (pvSt) { pvSt.textContent = '✓ 已播放'; pvSt.className = 'status-line ok'; }
    if (pvBtn) pvBtn.disabled = false;
  } else if (msg.status === 'preview_error') {
    const pvSt = document.getElementById('rvc-preview-status');
    const pvBtn = document.getElementById('rvc-preview-btn');
    if (pvSt) { pvSt.textContent = '✗ ' + msg.msg; pvSt.className = 'status-line err'; }
    if (pvBtn) pvBtn.disabled = false;
  } else if (msg.status === 'stopped') {
    if (st) { st.textContent = '⚠ RVC 服务已停止'; st.className = 'status-line warn'; }
    if (btn) { btn.textContent = '启动 RVC 服务'; btn.disabled = false; btn.dataset.running = 'false'; }
    const pvBtn = document.getElementById('rvc-preview-btn');
    if (pvBtn) pvBtn.disabled = true;
  } else if (msg.status === 'pong') {
    if (st) { st.textContent = '✓ RVC 服务就绪'; st.className = 'status-line ok'; }
  } else if (msg.status === 'error') {
    if (st) { st.textContent = '✗ ' + msg.msg; st.className = 'status-line err'; }
  }
}

async function refreshRvcStatus() {
  if (!window.electronAPI) return;
  const st  = document.getElementById('rvc-dep-status');
  const btn = document.getElementById('rvc-start-btn');
  if (st) st.textContent = '检查中...';

  const result = await window.electronAPI.rvcCheck();
  if (!result.depsOk) {
    if (st) { st.textContent = '✗ 未安装依赖（需 torch，见 resources/rvc/models/README.md）'; st.className = 'status-line err'; }
    if (btn) btn.disabled = true;
    return;
  }
  if (!result.hubertOk) {
    if (st) { st.textContent = '⚠ 缺少 hubert_base.pt，请下载到 resources/rvc/models/'; st.className = 'status-line warn'; }
    if (btn) btn.disabled = true;
    return;
  }
  if (result.running) {
    if (st) { st.textContent = '✓ RVC 服务运行中'; st.className = 'status-line ok'; }
    if (btn) { btn.textContent = '⏹ 停止 RVC 服务'; btn.disabled = false; btn.dataset.running = 'true'; }
  } else {
    if (st) { st.textContent = '○ 就绪，请选择模型后启动'; st.className = 'status-line'; }
    if (btn) { btn.textContent = '启动 RVC 服务'; btn.disabled = false; btn.dataset.running = 'false'; }
  }
  await loadRvcModels();
}

async function loadRvcModels() {
  if (!window.electronAPI) return;
  const result = await window.electronAPI.rvcScanModels();
  const sel = document.getElementById('rvc-model-select');
  if (!sel) return;
  sel.innerHTML = '<option value="">-- 选择模型 --</option>';
  (result.models || []).forEach(m => {
    const opt = new Option(m.name, m.path);
    sel.appendChild(opt);
  });
}

// Update voice latency display from audio_service get_voice_status response
const _origAudioMsg = window.electronAPI?.onAudioMessage;
if (window.electronAPI) {
  window.electronAPI.onAudioMessage((msg) => {
    // voice_status response
    if (msg.status === 'ok' && msg.mode !== undefined && msg.latency_ms !== undefined) {
      const el = document.getElementById('voice-latency');
      if (el) el.textContent = msg.latency_ms > 0 ? msg.latency_ms.toFixed(1) + ' ms' : '-- ms';
    }
  });
}
