const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
    // Python Softcam bridge
    sendToPython: (data) => ipcRenderer.invoke('python-send', data),
    onPythonMessage: (callback) => {
        ipcRenderer.on('python-message', (event, data) => callback(data));
    },
    // Python Audio bridge
    sendToAudio: (data) => ipcRenderer.invoke('audio-send', data),
    onAudioMessage: (callback) => {
        ipcRenderer.on('audio-message', (event, data) => callback(data));
    },
    // Softcam management
    softcamCheck: () => ipcRenderer.invoke('softcam:check'),
    softcamRegister: (arch) => ipcRenderer.invoke('softcam:register', arch || 'x64'),
    softcamUnregister: (arch) => ipcRenderer.invoke('softcam:unregister', arch || 'x64'),
    // VB-CABLE management
    vbcableCheck: () => ipcRenderer.invoke('vbcable:check'),
    vbcableInstall: () => ipcRenderer.invoke('vbcable:install'),
    // Config management
    configRead: () => ipcRenderer.invoke('config:read'),
    configWrite: (data) => ipcRenderer.invoke('config:write', data),
    // RVC voice changer
    rvcCheck: () => ipcRenderer.invoke('rvc:check'),
    rvcStart: () => ipcRenderer.invoke('rvc:start'),
    rvcStop: () => ipcRenderer.invoke('rvc:stop'),
    rvcSend: (data) => ipcRenderer.invoke('rvc:send', data),
    rvcScanModels: () => ipcRenderer.invoke('rvc:scan-models'),
    onRvcMessage: (callback) => { ipcRenderer.on('rvc-message', (event, data) => callback(data)); },
});
