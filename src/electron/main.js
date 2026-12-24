const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const SOFTCAM_CLSID = '{AEF3B972-5FA5-4647-9571-358EB472BC9E}';
const SOFTCAM_DLL = path.join(__dirname, '../../resources/softcam/softcam.dll');
const SOFTCAM_DLL32 = path.join(__dirname, '../../resources/softcam/softcam32.dll');
const VBCABLE_ZIP = path.join(__dirname, '../../resources/audio-sync/VBCABLE_Driver_Pack45.zip');

let mainWindow;
let pythonProcess;
let audioProcess;
let viduServerProcess;

// ── Config management ─────────────────────────────────────────────────────
// Stored in userData/config.json; takes priority over .env at startup.
// Keys: apiKey, viduHost, editingType, resolution

const ALLOWED_VIDU_HOSTS = ['api.vidu.cn', 'api.vidu.com'];
const EDITING_TYPES_ALLOWED = ['style_transfer', 'virtual_tryon', 'subject_replacement', 'background_replacement'];

const ALLOWED_RESOLUTIONS = ['540p', '720p', '1080p'];

let CONFIG_PATH; // set after app is ready

function readConfig() {
    try {
        if (CONFIG_PATH && fs.existsSync(CONFIG_PATH)) {
            return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        }
    } catch { console.error('[Config] Read failed: config file may be corrupted'); }
    return {};
}

// Returns config safe for renderer: API key is masked
function readConfigMasked() {
    const cfg = readConfig();
    return {
        apiKey:      cfg.apiKey ? maskApiKey(cfg.apiKey) : '',
        viduHost:    cfg.viduHost    || 'api.vidu.cn',
        editingType: cfg.editingType || 'virtual_tryon',
        resolution:  cfg.resolution  || '540p',
    };
}

function maskApiKey(key) {
    if (!key || key.length < 8) return '****';
    return key.slice(0, 4) + '****' + key.slice(-4);
}

function writeConfig(data) {
    try {
        // Validate viduHost against allowlist (prevent SSRF)
        if (data.viduHost && !ALLOWED_VIDU_HOSTS.includes(data.viduHost)) {
            return { ok: false, msg: 'Invalid viduHost value.' };
        }
        // Validate editingType
        if (data.editingType && !EDITING_TYPES_ALLOWED.includes(data.editingType)) {
            return { ok: false, msg: 'Invalid editingType value.' };
        }
        // Validate resolution
        if (data.resolution && !ALLOWED_RESOLUTIONS.includes(data.resolution)) {
            return { ok: false, msg: 'Invalid resolution value.' };
        }
        const existing = readConfig();
        const safe = {
            // If renderer sends back a masked key, preserve the stored key
            apiKey:      (data.apiKey && !data.apiKey.includes('****')) ? String(data.apiKey) : existing.apiKey || '',
            viduHost:    data.viduHost    || existing.viduHost    || 'api.vidu.cn',
            editingType: data.editingType || existing.editingType || 'virtual_tryon',
            resolution:  data.resolution  || existing.resolution  || '540p',
        };
        fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(safe, null, 2), { encoding: 'utf8', mode: 0o600 });
        return { ok: true, cfg: safe };
    } catch {
        return { ok: false, msg: 'Failed to write config file.' };
    }
}

function applyConfigToEnv(cfg) {
    if (cfg.apiKey)       process.env.VIDU_API_KEY      = cfg.apiKey;
    if (cfg.viduHost)     process.env.VIDU_HOST         = cfg.viduHost;
    if (cfg.editingType)  process.env.VIDU_EDITING_TYPE = cfg.editingType;
    if (cfg.resolution)   process.env.VIDU_RESOLUTION   = cfg.resolution;
}

// Return masked config to renderer — full key stays in main process only
ipcMain.handle('config:read', () => readConfigMasked());

ipcMain.handle('config:write', async (event, data) => {
    const result = writeConfig(data);
    if (!result.ok) return result;
    applyConfigToEnv(result.cfg);
    // Restart Vidu server so it picks up new API key / host
    if (viduServerProcess) {
        viduServerProcess.kill();
        viduServerProcess = null;
        await new Promise(r => setTimeout(r, 600));
    }
    startViduServer();
    return { ok: true };
});

// Python Softcam bridge
function startPythonBridge() {
    const pythonPath = path.join(__dirname, '../../.venv/Scripts/python.exe');
    const scriptPath = path.join(__dirname, '../python/softcam_service.py');

    console.log('[Main] Starting Python bridge');

    pythonProcess = spawn(pythonPath, [scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe']
    });

    pythonProcess.stdout.on('data', (data) => {
        const lines = data.toString().trim().split('\n');
        lines.forEach(line => {
            try {
                const msg = JSON.parse(line);
                console.log('[Python]', msg);
                if (mainWindow) {
                    mainWindow.webContents.send('python-message', msg);
                }
            } catch (e) {
                console.log('[Python stdout]', line);
            }
        });
    });

    pythonProcess.stderr.on('data', (data) => {
        console.log('[Python log]', data.toString().trim());
    });

    pythonProcess.on('close', (code) => {
        console.log('[Main] Python exited:', code);
    });

    setTimeout(() => sendToPython({ cmd: 'ping' }), 1000);
}

function sendToPython(data) {
    if (pythonProcess && pythonProcess.stdin.writable) {
        pythonProcess.stdin.write(JSON.stringify(data) + '\n');
    }
}

function stopPythonBridge() {
    if (pythonProcess) {
        sendToPython({ cmd: 'destroy' });
        setTimeout(() => pythonProcess && pythonProcess.kill(), 500);
    }
}

// Python Audio bridge
function startAudioBridge() {
    const pythonPath = path.join(__dirname, '../../.venv/Scripts/python.exe');
    const scriptPath = path.join(__dirname, '../python/audio_service.py');

    console.log('[Main] Starting Audio bridge');

    audioProcess = spawn(pythonPath, [scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe']
    });

    let audioStdoutBuf = '';
    audioProcess.stdout.on('data', (data) => {
        audioStdoutBuf += data.toString();
        const lines = audioStdoutBuf.split('\n');
        audioStdoutBuf = lines.pop();   // keep partial line for next chunk
        lines.forEach(line => {
            line = line.trim();
            if (!line) return;
            try {
                const msg = JSON.parse(line);
                // Internal RVC inference request from audio_service — route to rvc service,
                // do not forward to renderer.
                if (msg.event === 'rvc_infer') {
                    if (rvcProcess && rvcProcess.stdin.writable) {
                        rvcProcess.stdin.write(JSON.stringify({
                            cmd: 'infer', id: msg.id, data: msg.data, src_sr: msg.src_sr,
                        }) + '\n');
                    } else {
                        sendToAudio({ cmd: 'rvc_result', id: msg.id, status: 'error' });
                    }
                    return;
                }
                if (msg.event === 'rvc_set_pitch') {
                    if (rvcProcess && rvcProcess.stdin.writable) {
                        rvcProcess.stdin.write(JSON.stringify({
                            cmd: 'set_pitch', semitones: msg.semitones,
                        }) + '\n');
                    }
                    return;
                }
                if (msg.event === 'rvc_set_rms_mix') {
                    if (rvcProcess && rvcProcess.stdin.writable) {
                        rvcProcess.stdin.write(JSON.stringify({
                            cmd: 'set_rms_mix_rate', rate: msg.rate,
                        }) + '\n');
                    }
                    return;
                }
                console.log('[Audio]', msg);
                if (mainWindow) {
                    mainWindow.webContents.send('audio-message', msg);
                }
            } catch (e) {
                console.log('[Audio stdout]', line);
            }
        });
    });

    audioProcess.stderr.on('data', (data) => {
        console.log('[Audio log]', data.toString().trim());
    });

    audioProcess.on('close', (code) => {
        console.log('[Main] Audio exited:', code);
    });

    setTimeout(() => sendToAudio({ cmd: 'ping' }), 1000);
}

function sendToAudio(data) {
    if (audioProcess && audioProcess.stdin.writable) {
        audioProcess.stdin.write(JSON.stringify(data) + '\n');
    }
}

function stopAudioBridge() {
    if (audioProcess) {
        sendToAudio({ cmd: 'stop' });
        setTimeout(() => audioProcess && audioProcess.kill(), 500);
    }
}

// RVC Voice Changer service (uses same .venv as audio — torch installed there)
const RVC_PYTHON = path.join(__dirname, '../../.venv/Scripts/python.exe');
const RVC_SCRIPT = path.join(__dirname, '../python/rvc_service.py');
const RVC_MODELS_DIR = path.join(__dirname, '../../resources/rvc/models');
let rvcProcess = null;

function rvcCheckDeps() {
    // Check torch is importable in the venv
    try {
        execSync(`"${RVC_PYTHON}" -c "import torch"`, { stdio: 'pipe', timeout: 10000 });
        return true;
    } catch { return false; }
}

ipcMain.handle('rvc:check', () => {
    const depsOk = rvcCheckDeps();
    const hubertPath = path.join(RVC_MODELS_DIR, 'hubert_base.pt');
    let models = [];
    try {
        models = fs.readdirSync(RVC_MODELS_DIR)
            .filter(f => f.endsWith('.pth'))
            .map(f => ({ name: f, path: path.join(RVC_MODELS_DIR, f) }));
    } catch {}
    return { depsOk, running: rvcProcess !== null, models, hubertOk: fs.existsSync(hubertPath) };
});

ipcMain.handle('rvc:start', async () => {
    if (rvcProcess) return { ok: true, msg: 'Already running' };
    if (!rvcCheckDeps()) return { ok: false, msg: '.venv-rvc not ready. Install torch first.' };

    rvcProcess = spawn(RVC_PYTHON, [RVC_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
    let rvcStdoutBuf = '';
    rvcProcess.stdout.on('data', data => {
        rvcStdoutBuf += data.toString();
        const lines = rvcStdoutBuf.split('\n');
        rvcStdoutBuf = lines.pop();   // keep partial line for next chunk
        lines.forEach(line => {
            line = line.trim();
            if (!line) return;
            try {
                const msg = JSON.parse(line);
                // Response to an audio_service inference request — return via audio stdin
                if (msg.id !== undefined) {
                    sendToAudio({ cmd: 'rvc_result', id: msg.id, status: msg.status, data: msg.data });
                    return;
                }
                console.log('[RVC]', msg);
                if (mainWindow) mainWindow.webContents.send('rvc-message', msg);
            } catch { console.log('[RVC stdout]', line); }
        });
    });
    rvcProcess.stderr.on('data', d => console.log('[RVC log]', d.toString().trim()));
    rvcProcess.on('close', code => {
        console.log('[Main] RVC exited:', code);
        rvcProcess = null;
        sendToAudio({ cmd: 'set_rvc_available', available: false });
        if (mainWindow) mainWindow.webContents.send('rvc-message', { status: 'stopped' });
    });
    sendToAudio({ cmd: 'set_rvc_available', available: true });
    return { ok: true };
});

ipcMain.handle('rvc:stop', async () => {
    if (rvcProcess) { rvcProcess.kill(); rvcProcess = null; }
    sendToAudio({ cmd: 'set_rvc_available', available: false });
    return { ok: true };
});

ipcMain.handle('rvc:send', (event, data) => {
    const ALLOWED_RVC_CMDS = new Set(['ping', 'check', 'load', 'unload', 'infer', 'preview']);
    if (!data || !ALLOWED_RVC_CMDS.has(data.cmd)) return;
    if (rvcProcess && rvcProcess.stdin.writable) {
        rvcProcess.stdin.write(JSON.stringify(data) + '\n');
    }
});

ipcMain.handle('rvc:scan-models', () => {
    let models = [];
    try {
        models = fs.readdirSync(RVC_MODELS_DIR)
            .filter(f => f.endsWith('.pth'))
            .map(f => ({ name: f, path: path.join(RVC_MODELS_DIR, f) }));
    } catch {}
    return { models };
});

// Vidu server - run original server.js
function startViduServer() {
    const serverPath = path.join(__dirname, '../server/server.js');
    const cwd = path.join(__dirname, '../..');

    // Load .env from project root
    const envPath = path.join(__dirname, '../../.env');
    if (fs.existsSync(envPath)) {
        fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
            const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
            if (match && !process.env[match[1]]) {
                process.env[match[1]] = match[2].replace(/^["']|["']$/g, '').trim();
            }
        });
    }

    console.log('[Main] Starting Vidu server on http://localhost:8787');

    viduServerProcess = spawn('node', [serverPath], {
        cwd,
        env: { ...process.env, PORT: '8787' },
        stdio: 'inherit'
    });
    viduServerProcess.on('error', (err) => console.error('[Main] Vidu error:', err));
    viduServerProcess.on('close', (code) => console.log('[Main] Vidu exited:', code));
}

// Electron window
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 900,
        height: 900,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'preload.js')
        }
    });

    // Wait for server to start
    setTimeout(() => {
        mainWindow.loadURL('http://localhost:8787/editing');
    }, 2000);

    mainWindow.on('closed', () => { mainWindow = null; });
}

// IPC handlers
ipcMain.handle('python-send', (event, data) => {
    sendToPython(data);
});

const AUDIO_COMMANDS = new Set(['ping', 'list_devices', 'start', 'stop', 'set_delay', 'set_mute', 'get_level',
    'set_voice_mode', 'set_pitch', 'set_rms_mix_rate', 'get_voice_status']);
ipcMain.handle('audio-send', (event, data) => {
    if (!data || typeof data !== 'object' || !AUDIO_COMMANDS.has(data.cmd)) {
        console.warn('[Main] Invalid audio command:', data?.cmd);
        return;
    }
    sendToAudio(data);
});

// Softcam management
function softcamCheckStatus() {
    const result = { x64: false, x32: false, dllExists: fs.existsSync(SOFTCAM_DLL), dll32Exists: fs.existsSync(SOFTCAM_DLL32) };
    try {
        execSync(`reg query "HKCR\\CLSID\\${SOFTCAM_CLSID}" /ve`, { stdio: 'pipe' });
        result.x64 = true;
    } catch {}
    try {
        execSync(`reg query "HKCR\\WOW6432Node\\CLSID\\${SOFTCAM_CLSID}" /ve`, { stdio: 'pipe' });
        result.x32 = true;
    } catch {}
    return result;
}

ipcMain.handle('softcam:check', () => softcamCheckStatus());

ipcMain.handle('softcam:register', async (event, arch) => {
    const dll = arch === 'x32' ? SOFTCAM_DLL32 : SOFTCAM_DLL;
    if (!fs.existsSync(dll)) return { ok: false, msg: `DLL not found: ${dll}` };
    try {
        execSync(
            `powershell -Command "Start-Process regsvr32 -ArgumentList '/s','${dll.replace(/'/g, "''")}' -Verb RunAs -Wait"`,
            { stdio: 'pipe', timeout: 30000 }
        );
        const status = softcamCheckStatus();
        const ok = arch === 'x32' ? status.x32 : status.x64;
        return { ok, msg: ok ? 'Registered' : 'Registration may have been cancelled' };
    } catch (e) {
        return { ok: false, msg: e.message || 'Registration failed' };
    }
});

ipcMain.handle('softcam:unregister', async (event, arch) => {
    const dll = arch === 'x32' ? SOFTCAM_DLL32 : SOFTCAM_DLL;
    if (!fs.existsSync(dll)) return { ok: false, msg: `DLL not found: ${dll}` };
    try {
        execSync(
            `powershell -Command "Start-Process regsvr32 -ArgumentList '/u','/s','${dll.replace(/'/g, "''")}' -Verb RunAs -Wait"`,
            { stdio: 'pipe', timeout: 30000 }
        );
        const status = softcamCheckStatus();
        const ok = arch === 'x32' ? !status.x32 : !status.x64;
        return { ok, msg: ok ? 'Unregistered' : 'Unregistration may have been cancelled' };
    } catch (e) {
        return { ok: false, msg: e.message || 'Unregistration failed' };
    }
});

// VB-CABLE management
function vbcableCheck() {
    const result = { installed: false, zipExists: fs.existsSync(VBCABLE_ZIP) };
    try {
        // Check for VB-CABLE driver in audio devices via PowerShell
        const output = execSync(
            'powershell -Command "Get-PnpDevice -FriendlyName \'*VB-Audio*\' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Status"',
            { stdio: 'pipe', timeout: 10000 }
        ).toString().trim();
        result.installed = output === 'OK';
    } catch {
        // Not found — check alternative: look for the CABLE device name in audio endpoints
        try {
            const output = execSync(
                'powershell -Command "Get-AudioDevice -List 2>$null | Where-Object { $_.Name -match \'CABLE\' } | Select-Object -First 1 -ExpandProperty Name"',
                { stdio: 'pipe', timeout: 10000 }
            ).toString().trim();
            result.installed = output.length > 0;
        } catch {
            // Neither method works; also try registry
            try {
                execSync('reg query "HKLM\\SOFTWARE\\VB-Audio" /ve', { stdio: 'pipe' });
                result.installed = true;
            } catch {
                // Not installed
            }
        }
    }
    return result;
}

ipcMain.handle('vbcable:check', () => vbcableCheck());

ipcMain.handle('vbcable:install', async () => {
    if (!fs.existsSync(VBCABLE_ZIP)) {
        return { ok: false, msg: 'VB-CABLE zip not found' };
    }
    try {
        const tempDir = path.join(app.getPath('temp'), 'vbcable-install');
        // Extract zip
        const safeZip = VBCABLE_ZIP.replace(/'/g, "''");
        const safeTemp = tempDir.replace(/'/g, "''");
        execSync(
            `powershell -Command "Remove-Item -Recurse -Force '${safeTemp}' -ErrorAction SilentlyContinue; Expand-Archive -Path '${safeZip}' -DestinationPath '${safeTemp}' -Force"`,
            { stdio: 'pipe', timeout: 30000 }
        );
        // Run installer with UAC elevation
        const installer = path.join(tempDir, 'VBCABLE_Setup_x64.exe');
        if (!fs.existsSync(installer)) {
            return { ok: false, msg: 'Installer not found in zip' };
        }
        const safeInstaller = installer.replace(/'/g, "''");
        execSync(
            `powershell -Command "Start-Process '${safeInstaller}' -Verb RunAs -Wait"`,
            { stdio: 'pipe', timeout: 120000 }
        );
        // Cleanup temp
        try { execSync(`powershell -Command "Remove-Item -Recurse -Force '${safeTemp}'"`, { stdio: 'pipe' }); } catch {}

        return { ok: true, msg: 'VB-CABLE installed. A system restart may be required.', needRestart: true };
    } catch (e) {
        return { ok: false, msg: e.message || 'Installation failed' };
    }
});

// App lifecycle
app.whenReady().then(() => {
    CONFIG_PATH = path.join(__dirname, '../../config.json');
    applyConfigToEnv(readConfig());  // config file takes priority over .env
    startViduServer();
    startPythonBridge();
    startAudioBridge();
    createWindow();
});

app.on('window-all-closed', () => {
    stopPythonBridge();
    stopAudioBridge();
    if (rvcProcess) rvcProcess.kill();
    if (viduServerProcess) viduServerProcess.kill();
    if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
    if (mainWindow === null) createWindow();
});
