import { t, label } from './i18n.js';

const mode = document.body.dataset.demo;
const $ = selector => document.querySelector(selector);
const form = $('#createForm');
const localVideo = $('#localVideo');
const remoteVideo = $('#remoteVideo');
let active = null;
let configured = false;
let ending = false;
const images = mode === 'editing' ? {
  initial: imageGallery('image', form.elements.editing_type, true),
  next:    imageGallery('switchImage', $('#switchEditingType'), false)
} : {};

boot();

async function boot() {
  try {
    const config = await requestJson('/api/config');
    configured = config.has_api_key;
    $('#hostLabel').textContent = config.host;
    label($('#apiKeyState'), configured ? 'ready' : 'missingKey');
    $('#apiKeyState').classList.add(configured ? 'ready' : 'missing');
    const defaults = config.defaults[mode];
    if (mode === 'avatar') {
      for (const [key, value] of Object.entries({ call_mode: defaults.call_mode, character_id: defaults.character_id, ...defaults.avatar })) {
        const input = form.elements.namedItem(key);
        if (!input) continue;
        if (input.type === 'checkbox') input.checked = Boolean(value);
        else input.value = value;
      }
      updateCallMode();
    } else {
      form.elements.editing_type.value = defaults.editing_type;
      $('#switchEditingType').value = defaults.editing_type;
      images.initial.update();   // reload gallery to match editing_type from config
      images.initial.setUrl(defaults.image_url);
      images.next.update();
    }
    if (!configured) notice(t('keyHint'));
    $('#startButton').disabled = !configured;
  } catch (error) { notice(error.message); }
}

function updateCallMode() {
  form.elements.persona_enhance.disabled = form.elements.call_mode.value !== 'video';
}
form.elements.call_mode?.addEventListener('change', updateCallMode);
form.addEventListener('submit', event => { event.preventDefault(); startCall(); });
$('#hangupButton').addEventListener('click', () => endSession(active));
$('#clearLog').addEventListener('click', () => { $('#eventLog').replaceChildren(); });

async function startCall() {
  if (active || ending) return;
  const session = { ended: false, controlReady: false, rtcReady: false };
  active = session;
  $('#createFields').disabled = true;
  notice('');
  status('creating');
  try {
    const payload = mode === 'avatar' ? {
      call_mode: form.elements.call_mode.value,
      character_id: form.elements.character_id.value,
      avatar: {
        image_uri: form.elements.image_uri.value.trim(), persona: form.elements.persona.value.trim(),
        name: form.elements.name.value.trim(), voice: form.elements.voice.value.trim(),
        persona_enhance: form.elements.call_mode.value === 'video' && form.elements.persona_enhance.checked
      }
    } : { image_url: images.initial.value(), editing_type: form.elements.editing_type.value };
    session.callMode = payload.call_mode || 'video';
    const data = await requestJson(`/api/${mode}/lives`, { method: 'POST', body: JSON.stringify(payload) });
    session.data = data;
    $('#sessionOutput').textContent = JSON.stringify({
      live: data.live, rtc: { ...data.rtc, token: `[${String(data.rtc.token).length} characters]` },
      ...(data.render_uid ? { render_uid: data.render_uid } : {})
    }, null, 2);
    log('live_created', { live_id: data.live.id, render_uid: data.render_uid });
    const ready = connectControl(session);
    const join = () => { session.joinTask = joinRtc(session); return session.joinTask; };
    // Audio starts publishing while control initializes; video waits for the renderer first.
    if (session.callMode === 'audio') await Promise.all([ready, join()]);
    else { await ready; await join(); }
    ensureActive(session);
    session.rtcReady = true;
    status('live');
    $('#measureDelayBtn') && ($('#measureDelayBtn').disabled = false);
    $('#interactionFields').disabled = false;
    if (mode === 'editing') {
      $('#switchEditingType').value = payload.editing_type;
      images.next.update();
    }
  } catch (error) {
    if (active === session) {
      notice(error.message);
      log('start_failed', { message: error.message });
      await endSession(session, 'failed');
    }
  }
}

function connectControl(session) {
  status('connecting');
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/ws/live?live_id=${encodeURIComponent(session.data.live.id)}`);
  session.socket = socket;
  $('#hangupButton').disabled = false;
  return new Promise((resolve, reject) => {
    session.rejectReady = reject;
    session.controlTimer = setTimeout(() => terminate('Control initialization timed out.'), mode === 'editing' ? 125000 : 65000);
    function terminate(message) {
      reject(new Error(message));
      if (active === session) {
        notice(message);
        endSession(session, 'ended', false);
      }
    }
    socket.addEventListener('message', event => {
      if (active !== session) return;
      let envelope;
      try { envelope = JSON.parse(event.data); } catch { return; }
      log(envelope.event, envelope.message || envelope.reason);
      if (envelope.event === 'on_live') {
        clearTimeout(session.controlTimer);
        session.controlReady = true;
        resolve();
      } else if (envelope.event === 'not_ready') status('warmingUp');
      else if (envelope.event === 'fatal') terminate(envelope.message);
      else if (envelope.event === 'server_hangup') terminate(`Session ended: ${envelope.reason}`);
      else if (envelope.event === 'remote_closed') terminate(t('closed'));
      else if (envelope.event === 'action_error') notice(envelope.message);
      else if (envelope.event === 'text_sent') notice(t('textSent'));
      else if (envelope.event === 'switch_prompt_sent') notice(t('switchSent'));
      const ack = envelope.message?.payload?.switch_prompt_ack;
      if (envelope.message?.type === 14 && ack?.success === false) notice(`${ack.error_code}: ${ack.error_msg || ''}`);
    });
    socket.addEventListener('close', () => terminate(t('closed')));
    socket.addEventListener('error', () => terminate(t('closed')));
  });
}

async function joinRtc(session) {
  ensureActive(session);
  const Engine = window.AliRtcEngine;
  if (!Engine?.getInstance) throw new Error(t('sdkMissing'));
  const support = await Engine.isSupported();
  ensureActive(session);
  if (!support.support) throw new Error(t('unsupported'));
  status('joining');
  const engine = Engine.getInstance();
  session.engine = engine;

  // Log available Engine methods for debugging
  console.log('[RTC] Engine available methods:', Object.keys(Engine).filter(k => typeof Engine[k] === 'function'));
  if (engine) {
    console.log('[RTC] Instance available methods:', Object.keys(engine).filter(k => typeof engine[k] === 'function'));
  }

  bindRtc(session);
  await engine.setChannelProfile('communication');
  await engine.setAudioOnlyMode(session.callMode === 'audio');
  ensureActive(session);
  await engine.setDefaultSubscribeAllRemoteAudioStreams(true);
  await engine.setDefaultSubscribeAllRemoteVideoStreams(true);
  ensureActive(session);
  const rtc = session.data.rtc;
  await engine.joinChannel(rtc.token, rtc.user_id);
  ensureActive(session);
  if (session.callMode === 'video') {
    await engine.setLocalViewConfig(localVideo, 1);
    await engine.startPreview(1);
    ensureActive(session);
    await engine.publishLocalVideoStream(true);
  }

  // Camera switching is handled by vcam-settings.js panel
  const selectedCameraId = localStorage.getItem('vcam_selectedCameraId');
  if (selectedCameraId) {
    console.log('[RTC] Selected camera:', selectedCameraId, '(Switch via vcam-settings panel)');
  }

  ensureActive(session);
  await engine.publishLocalAudioStream(true);
  ensureActive(session);
  log('rtc_joined', { user_id: rtc.user_id, channel_id: rtc.channel_id });
}

function bindRtc(session) {
  const engine = session.engine;
  const on = (name, callback) => engine.on(name, (...args) => { if (active === session && !session.ended) callback(...args); });
  on('remoteUserOnLineNotify', userId => log('rtc_remote_online', { user_id: userId }));
  on('remoteUserOffLineNotify', userId => {
    if (session.remoteUserId === userId) { remoteVideo.srcObject = null; session.remoteUserId = ''; }
    log('rtc_remote_offline', { user_id: userId });
  });
  const subscribe = (userId, oldState, newState, streamType) => {
    log('rtc_subscription', { user_id: userId, old_state: oldState, state: newState, stream_type: streamType });
    if (mode === 'editing' && (userId !== session.data.render_uid || streamType !== 1)) return;
    if (mode === 'avatar' && !/^live-(bot|video-push)-/.test(userId)) return;
    if (newState === 3) {
      session.remoteUserId = userId;
      engine.setRemoteViewConfig(remoteVideo, userId, streamType);
      remoteVideo.play().catch(error => {
        if (active !== session) return;
        if (error.name === 'NotAllowedError') notice(t('playback'), 'playback');
        else log('rtc_playback_interrupted', { name: error.name });
      });
    }
  };
  on('videoSubscribeStateChanged', (userId, oldState, newState) => subscribe(userId, oldState, newState, 1));
  on('screenShareSubscribeStateChanged', (userId, oldState, newState) => subscribe(userId, oldState, newState, 2));
  on('bye', code => { log('rtc_bye', { code }); endSession(session); });
  on('authInfoWillExpire', () => log('rtc_credentials_expiring'));
  on('authInfoExpired', () => { notice(t('expired')); endSession(session); });
}

$('#interactionForm').addEventListener('submit', event => {
  event.preventDefault();
  if (!active?.rtcReady || !active.controlReady) return;
  try {
    const message = mode === 'avatar' ? { action: 'text', content: $('#textInput').value.trim() } : {
      action: 'switch_prompt', image_url: images.next.value(), editing_type: $('#switchEditingType').value
    };
    if (mode === 'avatar' && !message.content) return;
    send(active, message);
    if (mode === 'avatar') $('#textInput').value = '';
  } catch (error) { notice(error.message); }
});
$('#textInput')?.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('#interactionForm').requestSubmit();
  }
});

function send(session, message) {
  if (session.socket?.readyState !== WebSocket.OPEN) throw new Error(t('closed'));
  session.socket.send(JSON.stringify(message));
}

async function endSession(session, finalStatus = 'ended', hangup = true) {
  if (!session || session.ended) return;
  session.ended = true;
  ending = true;
  active = null;
  status('ending');
  clearTimeout(session.controlTimer);
  session.rejectReady?.(new Error('Session ended.'));
  $('#hangupButton').disabled = true;
  $('#interactionFields').disabled = true;
  $('#measureDelayBtn') && ($('#measureDelayBtn').disabled = true);
  if (hangup && session.socket?.readyState === WebSocket.OPEN) send(session, { action: 'hangup' });
  if (session.socket?.readyState === WebSocket.CONNECTING) {
    session.socket.addEventListener('open', () => { send(session, { action: 'hangup' }); session.socket.close(); }, { once: true });
  } else session.socket?.close();
  // Finish the pending join before destroying the SDK singleton or allowing another call.
  await session.joinTask?.catch(() => {});
  await cleanupRtc(session);
  localVideo.srcObject = null;
  remoteVideo.srcObject = null;
  stopFrameCapture();
  $('#createFields').disabled = false;
  $('#startButton').disabled = !configured;
  if (mode === 'avatar') updateCallMode();
  ending = false;
  status(finalStatus);
}

async function cleanupRtc(session) {
  if (!session.engine) return;
  const engine = session.engine;
  for (const method of ['stopPreview', 'leaveChannel', 'destroy']) {
    try { await engine[method]?.(); } catch (error) { log(`rtc_${method}_failed`, { message: error.message }); }
  }
  session.engine = null;
}

window.addEventListener('pagehide', () => {
  if (active?.socket?.readyState === WebSocket.OPEN) send(active, { action: 'hangup' });
  active?.socket?.close();
});

function imageGallery(prefix, scenarioSelect, required) {
  const container = $(`#${prefix}Gallery`);
  const fileInput  = $(`#${prefix}File`);
  const preview    = $(`#${prefix}Preview`);
  const PAGE = 50;
  let cachedValue = '';
  let selectedUrl = '';
  let loading = false;
  let currentMode = '';
  let currentItems = [];  // { file, dir }
  let totalCount = 0;
  let loadedCount = 0;

  async function loadPresets(mode) {
    if (!container) return;
    currentMode = mode;
    cachedValue = '';
    selectedUrl = '';
    currentItems = [];
    totalCount = 0;
    loadedCount = 0;
    updatePreview();
    container.innerHTML = '<span class="gallery-empty">加载中...</span>';
    await fetchMore();
  }

  async function fetchMore() {
    try {
      const res = await fetch(`/api/presets/${currentMode}?offset=${loadedCount}&limit=${PAGE}`);
      const data = await res.json();
      totalCount = data.total || 0;
      currentItems = currentItems.concat(data.files || []);
      loadedCount = currentItems.length;
    } catch {}
    renderGallery();
  }

  function renderGallery() {
    if (!container) return;
    container.innerHTML = '';
    currentItems.forEach(({ file, dir }) => {
      const url = `/presets/${dir}/${file}`;
      const item = document.createElement('div');
      item.className = 'gallery-item' + (selectedUrl === url ? ' selected' : '');
      item.dataset.url = url;
      const img = document.createElement('img');
      img.src = url;
      img.alt = file;
      img.draggable = false;
      img.loading = 'lazy';
      item.appendChild(img);
      item.addEventListener('click', () => selectPreset(url));
      container.appendChild(item);
    });
    // 上传卡片
    const upload = document.createElement('div');
    upload.className = 'gallery-item gallery-upload';
    upload.innerHTML = '<span class="gallery-upload-icon">+</span><span>上传</span>';
    upload.addEventListener('click', () => fileInput?.click());
    container.appendChild(upload);
    // 加载更多
    if (loadedCount < totalCount) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'gallery-more';
      more.textContent = `加载更多（还有 ${totalCount - loadedCount} 张）`;
      more.addEventListener('click', () => { more.disabled = true; fetchMore(); });
      container.appendChild(more);
    }
    // 无预设提示
    if (currentItems.length === 0) {
      const hint = document.createElement('p');
      hint.className = 'gallery-hint';
      hint.textContent = '暂无预设图，请上传自定义图片';
      container.appendChild(hint);
    }
  }

  // 仅更新选中状态的 CSS class，不重建 DOM
  function updateSelected() {
    if (!container) return;
    container.querySelectorAll('.gallery-item[data-url]').forEach(item => {
      item.classList.toggle('selected', item.dataset.url === selectedUrl);
    });
  }

  async function selectPreset(url) {
    if (loading) return;
    loading = true;
    selectedUrl = url;
    updateSelected();   // 只切换 class，不重建
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      cachedValue = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    } catch (e) {
      console.error('[Gallery] Failed to load preset:', e);
      cachedValue = '';
      selectedUrl = '';
      updateSelected();
    } finally { loading = false; }
    updatePreview();
  }

  function updatePreview() {
    if (!preview) return;
    // Find the sibling hint span in the same wrap
    const hint = preview.parentElement?.querySelector('.gallery-preview-hint');
    if (cachedValue) {
      preview.src = cachedValue;
      preview.hidden = false;
      if (hint) hint.hidden = true;
    } else {
      preview.hidden = true;
      preview.removeAttribute('src');
      if (hint) hint.hidden = false;
    }
  }

  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) { notice(t('imageInvalid')); return; }
    if (file.size > 4 * 1024 * 1024) { notice(t('imageLarge')); return; }
    loading = true;
    try {
      cachedValue = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error(t('imageInvalid')));
        reader.readAsDataURL(file);
      });
      selectedUrl = '';
      renderGallery();
      updatePreview();
    } catch (e) { notice(e.message); }
    finally { loading = false; }
  });

  scenarioSelect?.addEventListener('change', () => loadPresets(scenarioSelect.value));
  loadPresets(scenarioSelect?.value || 'style_transfer');  // boot() will call update() to reload with real value

  return {
    update() { loadPresets(scenarioSelect?.value || currentMode); },
    setUrl(url) {
      if (url) { cachedValue = url; selectedUrl = ''; updatePreview(); }
    },
    value() {
      if (loading) throw new Error(t('imageReading'));
      if (!cachedValue && required) throw new Error(t('imageRequired'));
      return cachedValue;
    }
  };
}

function ensureActive(session) { if (active !== session || session.ended) throw new Error('Session ended.'); }
function status(key) { label($('#sessionState'), key); }
function notice(message, kind = '') {
  $('#notice').textContent = message;
  $('#notice').hidden = !message;
  $('#notice').dataset.kind = kind;
}
remoteVideo.addEventListener('playing', () => {
  if ($('#notice').dataset.kind === 'playback') notice('');

  // Start sending frames to Softcam when video starts playing
  startFrameCapture();
});
function log(event, data) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()} ${event}${data ? ` ${JSON.stringify(data)}` : ''}`;
  $('#eventLog').prepend(li);
  if ($('#eventLog').children.length > 200) $('#eventLog').lastChild.remove();
}
async function requestJson(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json' } });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

// Softcam frame capture
let frameCapturing = false;
let captureCanvas = null;
let captureCtx = null;

function startFrameCapture() {
  if (frameCapturing) return;
  if (!window.electronAPI) { console.warn('[Softcam] electronAPI unavailable, frame capture disabled'); return; }

  const video = remoteVideo;
  if (!video.videoWidth || !video.videoHeight) {
    console.log('[Softcam] Video not ready, retrying...');
    setTimeout(startFrameCapture, 500);
    return;
  }

  // Create camera with actual video dimensions (cap width: base64 over IPC at 1080p is ~8MB/frame)
  let width = Math.round(video.videoWidth / 4) * 4; // ensure multiple of 4
  let height = Math.round(video.videoHeight / 4) * 4;
  if (width > 1280) {
    height = Math.max(4, Math.round(height * 1280 / width / 4) * 4);
    width = 1280;
  }

  console.log('[Softcam] Creating camera:', width, 'x', height);
  window.electronAPI.sendToPython({ cmd: 'create', width, height, fps: 30 });

  // Prepare canvas for frame extraction
  captureCanvas = document.createElement('canvas');
  captureCanvas.width = width;
  captureCanvas.height = height;
  captureCtx = captureCanvas.getContext('2d', { willReadFrequently: true });

  frameCapturing = true;
  captureFrame();
}

function captureFrame() {
  if (!frameCapturing || !active) return;

  try {
    // Draw video frame to canvas
    captureCtx.drawImage(remoteVideo, 0, 0, captureCanvas.width, captureCanvas.height);

    // Get RGBA image data
    const imageData = captureCtx.getImageData(0, 0, captureCanvas.width, captureCanvas.height);
    const rgba = imageData.data;

    // Convert RGBA to BGR
    const bgr = new Uint8Array(captureCanvas.width * captureCanvas.height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      bgr[j] = rgba[i + 2];     // B
      bgr[j + 1] = rgba[i + 1]; // G
      bgr[j + 2] = rgba[i];     // R
    }

    // Encode to base64 in chunks (apply() on ~1M args overflows the stack)
    let binary = '';
    for (let i = 0; i < bgr.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bgr.subarray(i, i + 0x8000));
    }
    const base64 = btoa(binary);

    // Send to Python
    window.electronAPI.sendToPython({ cmd: 'frame', data: base64 });

  } catch (error) {
    console.error('[Softcam] Frame capture error:', error);
  }

  // Schedule next frame (~30fps)
  setTimeout(captureFrame, 33);
}

function stopFrameCapture() {
  frameCapturing = false;
  if (captureCanvas) {
    captureCanvas = null;
    captureCtx = null;
  }
  window.electronAPI?.sendToPython({ cmd: 'destroy' });
}

// Listen to Python status
if (window.electronAPI) {
  window.electronAPI.onPythonMessage((msg) => {
    console.log('[Softcam]', msg);
    if (msg.status === 'ready') {
      log('softcam_ready', { width: msg.width, height: msg.height });
    } else if (msg.status === 'error') {
      notice(`Softcam error: ${msg.msg}`);
      stopFrameCapture();
    }
  });
}


// ── Video delay measurement (motion peak correlation) ─────────────────────

const MEASURE_SAMPLE_MS  = 50;
const MEASURE_RECORD_MS  = 5000;
const MEASURE_MIN_DELAY  = 300;
const MEASURE_MAX_DELAY  = 3000;

function motionSample(video, ctx, w, h, prev) {
  ctx.drawImage(video, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  let cur = 0;
  for (let i = 0; i < data.length; i += 4) cur += (data[i] + data[i + 1] + data[i + 2]) / 3;
  cur /= (w * h);
  return { brightness: cur, motion: Math.abs(cur - prev) };
}

async function measureVideoDelay(onStatus) {
  const W = 160, H = 90;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  for (let i = 3; i > 0; i--) {
    onStatus(`${i}…`);
    await new Promise(r => setTimeout(r, 1000));
  }
  onStatus('请做明显动作（挥手）！');

  const localSamples = [], remoteSamples = [];
  let prevL = 128, prevR = 128;
  const t0 = performance.now();

  while (performance.now() - t0 < MEASURE_RECORD_MS) {
    await new Promise(r => setTimeout(r, MEASURE_SAMPLE_MS));
    const t = performance.now() - t0;
    const { motion: ml, brightness: bl } = motionSample(localVideo, ctx, W, H, prevL);
    prevL = bl;
    localSamples.push({ t, v: ml });
    const { motion: mr, brightness: br } = motionSample(remoteVideo, ctx, W, H, prevR);
    prevR = br;
    remoteSamples.push({ t, v: mr });
  }

  const localPeak = localSamples.reduce((a, b) => b.v > a.v ? b : a);
  if (localPeak.v < 1) return null;

  const lo = localPeak.t + MEASURE_MIN_DELAY;
  const hi = localPeak.t + MEASURE_MAX_DELAY;
  const window = remoteSamples.filter(s => s.t >= lo && s.t <= hi);
  if (!window.length) return null;

  const remotePeak = window.reduce((a, b) => b.v > a.v ? b : a);
  if (remotePeak.v < 1) return null;

  return Math.round(remotePeak.t - localPeak.t);
}

async function runDelayMeasurement() {
  const overlay  = $('#measureOverlay');
  const statusEl = $('#measureStatus');
  const resultEl = $('#measureResult');
  const applyBtn = $('#applyDelayBtn');

  overlay.hidden = false;
  applyBtn.hidden = true;
  resultEl.textContent = '';

  const samples = [];
  for (let i = 0; i < 3; i++) {
    statusEl.textContent = `第 ${i + 1} / 3 次测量`;
    const delay = await measureVideoDelay(msg => { statusEl.textContent = msg; });
    if (delay !== null) samples.push(delay);
    if (i < 2) {
      statusEl.textContent = '稍等 2 秒后进行下一次…';
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  if (!samples.length) {
    statusEl.textContent = '未检测到明显动作，请重试';
    return;
  }

  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  statusEl.textContent = '测量完成';
  resultEl.textContent = `视频延迟约 ${median} ms（建议音频补偿 ${median} ms）`;
  log('delay_measured', { samples, median });

  applyBtn.hidden = false;
  applyBtn.dataset.delay = median;
}

$('#measureDelayBtn')?.addEventListener('click', () => {
  if (!active?.rtcReady) { notice('请先创建会话并等待连接成功后再测量延迟'); return; }
  // Switch to editing tab first so both videos are visible
  document.querySelector('.tab[data-tab="editing"]')?.click();
  runDelayMeasurement();
});
$('#closeMeasureBtn')?.addEventListener('click', () => { $('#measureOverlay').hidden = true; });
$('#applyDelayBtn')?.addEventListener('click', function () {
  const ms = parseInt(this.dataset.delay);
  const slider = document.getElementById('audio-delay');
  const lbl    = document.getElementById('audio-delay-label');
  if (slider) {
    slider.value = Math.min(3000, ms);
    if (lbl) lbl.textContent = slider.value + 'ms';
    try { localStorage.setItem('vcam_audioDelay', slider.value); } catch {}
    window.electronAPI?.sendToAudio({ cmd: 'set_delay', delay_ms: parseInt(slider.value) });
  }
  $('#measureOverlay').hidden = true;
});

// ── Bypass mode: local camera → frame delay buffer → Softcam ─────────────

let bypassActive = false;
let bypassStream = null;
let bypassFrameBuf = [];   // { ts, data: Uint8ClampedArray }
let bypassCapturing = false;
let bypassCaptureCanvas = null;
let bypassDisplayCanvas = null;
let bypassDisplayCtx = null;

async function startBypassMode() {
  if (active) { notice('请先挂断 Vidu 会话再使用旁路模式'); return; }
  if (bypassActive) { stopBypassMode(); return; }

  try {
    const deviceId = localStorage.getItem('vcam_selectedCameraId');
    const constraint = deviceId
      ? { video: { deviceId: { exact: deviceId } } }
      : { video: true };
    bypassStream = await navigator.mediaDevices.getUserMedia(constraint);
  } catch (e) {
    notice('无法获取摄像头：' + e.message);
    return;
  }

  bypassActive = true;
  bypassFrameBuf = [];
  localVideo.srcObject = bypassStream;

  // Wait for video to be ready before reading actual dimensions
  await new Promise(r => {
    if (localVideo.readyState >= 2) { r(); return; }
    localVideo.addEventListener('loadeddata', r, { once: true });
    setTimeout(r, 2000);
  });

  const W = localVideo.videoWidth  || 640;
  const H = localVideo.videoHeight || 480;
  const sw = Math.min(1280, Math.floor(W / 4) * 4);
  const sh = Math.floor(H / 4) * 4 || 480;

  // Display canvas: delayed frames shown in remoteVideo
  bypassDisplayCanvas = document.createElement('canvas');
  bypassDisplayCanvas.width = sw;
  bypassDisplayCanvas.height = sh;
  bypassDisplayCtx = bypassDisplayCanvas.getContext('2d');
  remoteVideo.srcObject = bypassDisplayCanvas.captureStream(30);

  window.electronAPI?.sendToPython({ cmd: 'create', width: sw, height: sh, fps: 30 });
  updateBypassBtn(true);
  log('bypass_start', { resolution: sw + 'x' + sh });
  bypassCapturing = true;
  captureBypassFrame(sw, sh);
}

function stopBypassMode() {
  bypassCapturing = false;
  bypassActive = false;
  bypassFrameBuf = [];
  if (bypassStream) { bypassStream.getTracks().forEach(t => t.stop()); bypassStream = null; }
  localVideo.srcObject = null;
  remoteVideo.srcObject = null;
  bypassDisplayCanvas = null;
  bypassDisplayCtx = null;
  window.electronAPI?.sendToPython({ cmd: 'destroy' });
  updateBypassBtn(false);
  log('bypass_stop', null);
}

function captureBypassFrame(sw, sh) {
  if (!bypassCapturing) return;

  // Read delay dynamically so slider changes take effect immediately
  const delayMs = parseInt(document.getElementById('audio-delay')?.value || '1000');

  const canvas = bypassCaptureCanvas || (bypassCaptureCanvas = document.createElement('canvas'));
  canvas.width = sw; canvas.height = sh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(localVideo, 0, 0, sw, sh);
  const imageData = ctx.getImageData(0, 0, sw, sh);
  const now = performance.now();
  bypassFrameBuf.push({ ts: now, data: imageData.data });

  // Prune frames older than delay + 500ms margin
  const cutoff = now - delayMs - 500;
  while (bypassFrameBuf.length > 1 && bypassFrameBuf[0].ts < cutoff) bypassFrameBuf.shift();

  // Find the frame closest to delayMs ago
  const target = now - delayMs;
  const frame = bypassFrameBuf.find(f => f.ts >= target) || bypassFrameBuf[0];

  if (frame) {
    // Show delayed frame in remoteVideo
    if (bypassDisplayCtx) {
      bypassDisplayCtx.putImageData(new ImageData(frame.data, sw, sh), 0, 0);
    }
    // Send delayed frame to Softcam (RGBA to BGR)
    if (window.electronAPI) {
      const rgba = frame.data;
      const bgr = new Uint8Array(sw * sh * 3);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
        bgr[j] = rgba[i + 2]; bgr[j + 1] = rgba[i + 1]; bgr[j + 2] = rgba[i];
      }
      let b64 = '';
      const chunk = 0x8000;
      for (let i = 0; i < bgr.length; i += chunk) {
        b64 += String.fromCharCode(...bgr.subarray(i, i + chunk));
      }
      window.electronAPI.sendToPython({ cmd: 'frame', data: btoa(b64) });
    }
  }

  setTimeout(() => captureBypassFrame(sw, sh), 33);
}

function updateBypassBtn(active) {
  const btn = $('#bypassBtn');
  if (!btn) return;
  btn.textContent = active ? '⏹ 停止旁路' : '🔄 旁路测试';
  btn.classList.toggle('active', active);
}

$('#bypassBtn')?.addEventListener('click', startBypassMode);
