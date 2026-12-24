# VirtualCam AI

[English](README.md) | 简体中文

本地 AI 虚拟人物音视频客户端，将物理摄像头画面实时经 **Vidu S2 Editing** 转换为指定虚拟人物，并通过 **Softcam 虚拟摄像头** 和 **VB-CABLE 虚拟声卡** 输出，让微信、腾讯会议、Zoom 等应用直接使用虚拟人物的音视频。

> 本项目是在 [shengshu-ai/vidu-s-api](https://github.com/shengshu-ai/vidu-s-api) 官方示例 [`node-quickstart`](https://github.com/shengshu-ai/vidu-s-api/tree/main/examples/node-quickstart) 的基础上修改而来，扩展为完整的 Electron 桌面客户端，增加了虚拟摄像头/麦克风输出和可选的 RVC 变声功能。

> **平台：** Windows 10 / 11 x64  
> **状态：** 已实现待测试（第四阶段 — RVC 代码完成，尚未测试）

🚧 **项目处于早期阶段，欢迎参与贡献！** 部分功能（完整 RVC 音色合成、vidu相关参数等等）尚未完成或缺失。欢迎提交 Issue、PR 或想法，详见下方 [参与贡献](#参与贡献)。

---

## 功能概览

| 功能 | 状态 |
|------|------|
| 本地摄像头 → Vidu S2 Editing 实时人物替换 | ✅ |
| Softcam 虚拟摄像头输出（微信 / 腾讯会议验证） | ✅ |
| VB-CABLE 虚拟声卡 + 音频延迟补偿 | ✅ |
| 自动视频延迟测量（挥手测延迟） | ✅ |
| 旁路测试模式（无需 Vidu 会话验证音画同步） | ✅ |
| 音调变换（CPU，即时可用） | ✅ |
| RVC AI 变声（GPU，需 .pth 模型） | ⚠️ 已实现，待测试 |
| 安装包 / 自动启动 | ⬜ 计划中 |

---

## 技术架构

```
物理摄像头
    │
    ▼
AliRTC 推流 ──→ Vidu S2 Editing（云端 AI）──→ AliRTC 拉流
                                                    │
                                                    ▼
                                           Canvas 帧捕获
                                                    │
                                                    ▼
                                           Python Softcam 桥接
                                                    │
                                                    ▼
                                           Softcam 虚拟摄像头
                                                    │
                                           微信 / 腾讯会议 / Zoom

物理麦克风 → Python 音频服务 → [可选: RVC 变声] → 延迟缓冲 → VB-CABLE → 聊天软件
```

**核心组件：**

| 组件 | 技术 |
|------|------|
| 桌面框架 | Electron 28 |
| 前端 | 原生 HTML/CSS/JS（复用 Vidu 官方 Demo） |
| 视频 AI | Vidu S2 Editing API + AliRTC 7.1.9 |
| 虚拟摄像头 | [Softcam](https://github.com/tshino/softcam) DLL + Python ctypes |
| 音频采集 | PortAudio（sounddevice） |
| 虚拟声卡 | VB-Audio Virtual Cable |
| AI 变声 | RVC v2（torch + HuBERT + pyworld） |

---

## 快速开始

### 前置要求

- Windows 10 / 11 x64
- Node.js 20+
- Python 3.12
- Vidu API Key（[申请](https://platform.vidu.cn)）
- NVIDIA GPU（RVC 变声可选，需 CUDA 12.1）

### 安装

```bash
# 1. 克隆仓库
git clone https://github.com/askmenow/VirtualCamAI.git
cd VirtualCamAI

# 2. 安装 Node 依赖
npm install

# 3. 创建 Python 虚拟环境并安装依赖
python -m venv .venv
.venv\Scripts\pip install numpy sounddevice scipy soundfile opencv-python

# 4. （可选）安装 RVC 变声依赖
.venv\Scripts\pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu121
.venv\Scripts\pip install praat-parselmouth pyworld safetensors

# 5. 配置 API Key（方式二选一）
# 方式 A：写入配置文件（推荐，启动后在设置界面配置）
# 方式 B：复制 .env 文件
copy .env.example .env
# 编辑 .env，填入 VIDU_API_KEY=vda_...

# 6. 启动
npm start
```

### 注册虚拟摄像头

首次使用需以管理员权限注册 Softcam DLL：

1. 启动应用后点击右上角 **设置** Tab
2. 在 **视频 → Softcam 虚拟摄像头** 区块点击 **注册**
3. 授权 UAC 提示

### 安装 VB-CABLE

1. 设置 → 音频 → VB-CABLE 虚拟声卡 → **安装 VB-CABLE**
2. 安装完成后重启电脑
3. 在微信 / 腾讯会议音频设置中选择 `CABLE Output` 作为麦克风

---

## 目录结构

```
VirtualCamAI/
├── src/
│   ├── electron/          # Electron 主进程
│   │   ├── main.js        # 应用入口、子进程管理、IPC
│   │   └── preload.js     # 渲染进程 API 桥接
│   ├── python/
│   │   ├── softcam_service.py   # Softcam 虚拟摄像头桥接
│   │   ├── audio_service.py     # 音频采集、延迟缓冲、变声队列
│   │   └── rvc_service.py       # RVC AI 变声推理服务
│   └── server/
│       └── server.js      # Vidu API 代理服务器
├── public/                # 前端页面
│   ├── editing.html       # 主界面
│   ├── app.js             # Vidu RTC 逻辑 + Softcam 帧捕获
│   ├── vcam-settings.js   # 设置面板逻辑
│   └── styles.css
├── resources/
│   ├── softcam/           # Softcam DLL（x64 / x86）
│   ├── audio-sync/        # VB-CABLE 驱动包
│   └── presets/           # 参考图预设（按场景分类）
│       ├── virtual_tryon/
│       ├── subject_replacement/
│       ├── style_transfer/
│       └── background_replacement/
└── tests/
    └── audio/             # 音频服务单元测试
```

---

## RVC 变声

### 模型文件

将以下文件放入 `resources/rvc/models/`：

| 文件 | 说明 | 获取方式 |
|------|------|---------|
| `hubert_base.pt` | HuBERT 特征提取器（通用） | [下载](https://huggingface.co/lj1995/VoiceBenefactor/resolve/main/hubert_base.pt) |
| `*.pth` | 声音模型（每个音色一个） | RVC 社区 / 自训练 |

首次加载 `hubert_base.pt` 时会自动转换为 `.safetensors` 格式缓存，后续无需 pickle 反序列化。

### 使用

1. 设置 → 音频 → 变声 → 模式选 **RVC 模型变声**
2. 选择 `.pth` 模型文件
3. 点击 **启动 RVC 服务**（首次加载 HuBERT 需约 10 秒）

---

## 音画同步

Vidu 云端处理引入约 1~1.5 秒视频延迟，音频需设置等量补偿：

1. 创建 Vidu 会话并连接
2. 设置 → 音频 → 音频转发 → 点击 **📏 测量视频延迟**
3. 对摄像头做明显挥手动作
4. 测量完成后点击 **应用到音频延迟**

---

## 已知限制

- Vidu S2 Editing 不支持同时叠加多种编辑场景（如主体替换 + 背景替换）
- RVC 变声已实现，但尚未进行端到端测试，实际效果未知
- 仅支持 Windows 10 / 11 x64

---

## 参与贡献

本项目仍处于积极的早期开发阶段，欢迎各种形式的参与：

- 🐛 **报告问题** — 提交 Issue 时请附上复现步骤和你的环境信息（Windows 版本、显卡、Node/Python 版本）
- 💡 **功能建议 / 讨论** — 大改动前建议先开 Issue 讨论方案，避免白做功
- 🔧 **提交 PR** — 尤其欢迎以下方向：
  - 测试并修复 RVC 变声管线（已实现但尚未测试，详见上方 [已知限制](#已知限制)）
  - 打包 / 安装包 / 自动启动（第五阶段，尚未开始）
  - 跨设备兼容性测试（不同摄像头、麦克风、显卡）
  - 文档完善与翻译
- ✅ 提交 PR 前请运行 `tests/` 目录下的现有测试，并尽量保持改动聚焦——小而专注的 PR 比大而全的更容易被合并。

目前没有 CLA 或正式流程，直接提 Issue 或 PR 即可。

---

## 许可

- 本项目代码：MIT
- Softcam：MIT（[tshino/softcam](https://github.com/tshino/softcam)）
- VB-CABLE：捐赠软件（[vb-audio.com](https://vb-audio.com/Cable/)）
- Vidu API：需遵守 [Vidu 服务条款](https://www.vidu.cn/terms)

---

## 关于本项目

本仓库所有代码均由 [Claude](https://claude.ai)（Anthropic AI）生成。项目由作者通过对话方式主导开发，Claude 负责具体实现。如果你发现 Bug 或异常行为——尤其是 RVC 变声等尚未测试的部分——非常欢迎提交 Issue 或 PR。

---

## 致谢

感谢 [@qianyubtc](https://github.com/qianyubtc)，我是看了他做的感觉挺好, 然后复刻了一个类似的, 增加了RVC变声功能。
