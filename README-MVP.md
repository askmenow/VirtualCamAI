# VirtualCam AI - 第一阶段 MVP 使用文档

## 完成功能

Vidu S2 Editing 实时视频替换 → Softcam 虚拟摄像头输出

**视频流路径**:
```
物理摄像头 → Vidu S2 Editing (云端人物替换)
           ↓
  WebRTC 传回编辑后视频
           ↓
  Electron Canvas 提取帧 → BGR 转换 → base64
           ↓
  Python Softcam 服务 → softcam.dll
           ↓
  DirectShow 虚拟摄像头
           ↓
  微信 / 腾讯会议 / Windows 相机
```

---

## 运行前准备

### 1. 确认 Softcam 已注册

```bash
tests\softcam-verify\register_softcam.bat  # 右键"以管理员身份运行"
```

### 2. 配置 Vidu API Key

编辑 `vidu-s-api-main/.env`:
```env
VIDU_API_KEY=vda_your_api_key_here
VIDU_HOST=api.vidu.cn
```

### 3. 安装依赖

```bash
npm install
```

---

## 启动应用

```bash
npm start
```

**启动流程**:
1. Electron 启动
2. Vidu WebSocket 服务器启动 (http://localhost:8787)
3. Python Softcam 桥接服务启动
4. 浏览器窗口加载 Vidu Editing 界面

---

## 使用步骤

### 步骤 1: 创建 Vidu Session

1. 在 Electron 窗口中选择 **Editing scenario** (默认 Style transfer)
2. 点击 **Reference image** 下拉框:
   - **Sample image**: 使用预设图片
   - **Image URL**: 输入图片 URL
   - **Local image**: 上传本地图片
3. 点击 **Create and connect** 按钮
4. 等待 "Waiting for connection..." 变为 "Connected"

### 步骤 2: 确认视频流

- 左侧 **Local preview**: 显示本地摄像头画面
- 右侧 **Edited result**: 显示 Vidu 替换后的视频

当 "Edited result" 开始播放时，Python Softcam 自动开始捕获帧。

### 步骤 3: 使用虚拟摄像头

在微信 / 腾讯会议 / Zoom 等应用中:
1. 打开视频设置
2. 选择摄像头: **DirectShow Softcam**
3. 应该看到 Vidu 编辑后的人物视频

---

## 控制台日志说明

### 成功启动

```
[Main] Starting Vidu server on http://localhost:8787
[Main] Starting Python bridge
[Python] {"status": "started"}
[Python] {"status": "pong"}  # 心跳检测成功
```

### 视频流开始

```
[Softcam] Creating camera: 640 x 480
[Python] {"status": "ready", "width": 640, "height": 480}
[Softcam] softcam_ready {"width": 640, "height": 480}
[Python] {"status": "ok", "connected": false}  # 未连接应用
```

### 应用连接虚拟摄像头

```
[Python] {"status": "ok", "connected": true}  # 微信已连接
```

---

## 常见问题

### 1. Python 进程启动失败

**错误**: `[Main] Python process exited: 1`

**原因**:
- `.venv` 路径错误
- Python 依赖未安装

**解决**:
```bash
.venv\Scripts\python.exe -m pip install numpy opencv-python
```

### 2. Softcam 创建失败

**错误**: `{"status": "error", "msg": "Failed to create camera instance"}`

**原因**:
- Softcam 未注册
- 已有其他 Softcam 实例运行

**解决**:
1. 以管理员身份运行 `register_softcam.bat`
2. 关闭其他使用 Softcam 的程序（如 `test_basic.py`）

### 3. 虚拟摄像头黑屏

**原因**:
- Vidu 视频流未开始播放
- Canvas 帧提取失败
- Python base64 解码错误

**排查**:
1. 确认 Electron 右侧 "Edited result" 有视频
2. 打开开发者工具，查看 `[Softcam]` 日志
3. 检查 Python stderr 是否有异常

### 4. 帧率低或卡顿

**原因**:
- base64 编码开销 (~30%)
- 网络延迟（Vidu 云端处理）
- CPU 占用过高

**临时方案**:
- 降低分辨率（修改 `startFrameCapture()` 中的缩放比例）
- 降低帧率（修改 `setTimeout(captureFrame, 33)` 为更大值，如 50ms = 20fps）

**后续优化**:
- 第二阶段使用共享内存替代 base64

### 5. 微信看不到虚拟摄像头

**原因**:
- 32 位微信需要注册 32 位 Softcam DLL
- 应用未刷新摄像头列表

**解决**:
1. 检查微信是 32 位还是 64 位（任务管理器查看）
2. 如果是 32 位，运行 `register_softcam32.bat`
3. 重启微信

---

## 技术细节

### 分辨率和帧率

- **Vidu 输出**: 根据输入摄像头自动调整
- **Canvas 缩放**: 自动对齐到 4 的倍数（Softcam 要求）
- **目标帧率**: 30 fps（可在 `captureFrame()` 中调整）

### 颜色格式

- **Canvas 提取**: RGBA (4 字节/像素)
- **转换**: BGR (3 字节/像素，丢弃 Alpha 通道)
- **Softcam 输入**: BGR uint8

### 传输协议

**Electron → Python**:
```json
{"cmd": "create", "width": 640, "height": 480, "fps": 30}
{"cmd": "frame", "data": "<base64_bgr_image>"}
{"cmd": "destroy"}
```

**Python → Electron**:
```json
{"status": "ready", "width": 640, "height": 480}
{"status": "ok", "connected": true}
{"status": "error", "msg": "..."}
```

---

## 下一步优化方向

### 第二阶段（性能优化）

- [ ] 共享内存传帧（替代 base64，减少 ~30% 开销）
- [ ] 多线程视频编码（Python GIL 优化）
- [ ] 自适应帧率（根据 CPU 占用调整）
- [ ] 异常自动恢复（Python 崩溃重启）

### 第三阶段（音频同步）

- [ ] 物理麦克风采集
- [ ] VB-CABLE 虚拟音频输出
- [ ] 视频延迟自动测量
- [ ] 音频延迟补偿

### 第四阶段（AI 变声）

- [ ] 集成 w-okada Voice Changer
- [ ] RVC 实时推理
- [ ] 音视频延迟重新校准

---

## 故障排除日志

如遇问题，提供以下信息：

1. **Electron 控制台日志** (开发者工具 → Console)
2. **Python stderr 输出** (主进程日志中的 `[Python stderr]`)
3. **Git commit hash**: `dd95ad9`
4. **操作系统**: Windows 10/11 x64
5. **Vidu API 状态**: 是否能正常创建 session

---

## 验收清单

- [x] Softcam 虚拟摄像头注册成功
- [ ] Electron 应用启动无错误
- [ ] Python 子进程响应 ping
- [ ] Vidu session 创建成功
- [ ] remoteVideo 显示编辑后视频
- [ ] Python 收到 "create camera" 指令
- [ ] Python 持续收到 "frame" 数据
- [ ] Windows 相机应用看到虚拟摄像头画面
- [ ] 微信视频通话选择虚拟摄像头
- [ ] 对方看到 Vidu 替换后的人物

---

**当前状态**: Task 1-6 完成，等待 Task 7 端到端验证
