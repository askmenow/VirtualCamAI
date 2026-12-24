# Softcam 验证测试

这个目录包含用于验证 Softcam 虚拟摄像头集成的测试脚本。

## 文件说明

- `softcam_ctypes.py` - 使用 ctypes 封装的 Softcam C API，无需编译 .pyd
- `test_basic.py` - 基础功能测试（弹球动画）
- `register_softcam.bat` - 注册 Softcam DLL（需要管理员权限）
- `unregister_softcam.bat` - 卸载 Softcam DLL（需要管理员权限）

## 运行步骤

### 1. 注册 Softcam DLL

**重要：必须以管理员身份运行**

```bash
# 右键点击 register_softcam.bat，选择"以管理员身份运行"
```

注册成功后，`DirectShow Softcam` 将出现在系统摄像头列表中。

### 2. 运行测试脚本

```bash
# 在项目根目录
.venv\Scripts\python.exe tests\softcam-verify\test_basic.py
```

### 3. 验证虚拟摄像头

在测试脚本运行期间，使用以下任一应用打开摄像头：

- **Windows 自带相机应用**（推荐）
- Chrome/Edge 浏览器访问 https://webcamtests.com
- 微信视频通话设置
- 腾讯会议摄像头设置

在摄像头列表中选择 **"DirectShow Softcam"**，应该能看到弹球动画。

### 4. 卸载（可选）

测试完成后，如果不再需要虚拟摄像头，可以卸载：

```bash
# 右键点击 unregister_softcam.bat，选择"以管理员身份运行"
```

## 预期结果

✓ 成功创建虚拟摄像头实例
✓ Windows 相机应用能识别 "DirectShow Softcam"
✓ 能看到 640x480 的弹球动画，帧率接近 60fps
✓ 帧计数器正常更新

## 常见问题

### 1. 创建摄像头失败

**原因**：
- DLL 未注册 → 运行 `register_softcam.bat`
- 已有其他 Softcam 实例在运行 → 关闭其他实例
- 架构不匹配 → 确认使用 x64 Python 和 x64 DLL

### 2. 摄像头列表中看不到 "DirectShow Softcam"

**解决**：
- 确认 DLL 注册成功
- 重启摄像头应用
- 检查注册表：`HKEY_CLASSES_ROOT\CLSID\{4A245510-7C6A-4121-9A6F-57F7F5B5FAB2}`

### 3. 画面卡顿或延迟

**原因**：
- CPU 占用过高 → 降低分辨率或帧率
- Python GIL 锁竞争 → 正常，第二阶段会优化
- 摄像头应用本身的编码延迟

### 4. 微信/腾讯会议无法使用

**可能原因**：
- 某些应用需要重启才能刷新摄像头列表
- 部分应用可能使用 Media Foundation 而非 DirectShow
- 32 位应用需要注册 32 位 DLL（softcam32.dll）

## 技术细节

### API 封装

`softcam_ctypes.py` 直接调用 `softcam.dll` 的 C API：

```python
cam = softcam.camera(640, 480, 60)  # width, height, fps
cam.send_frame(image)  # BGR numpy array
cam.wait_for_connection(timeout=10.0)
cam.is_connected()
cam.delete()
```

### 图像格式

- **颜色顺序**：BGR（OpenCV 默认格式）
- **数据类型**：uint8
- **维度**：(height, width, 3)
- **内存布局**：C-contiguous（行优先）
- **分辨率限制**：宽高必须是 4 的倍数

### 性能指标

- **理论帧率**：60 fps（可配置）
- **实际帧率**：取决于 Python 处理速度和 GIL
- **延迟**：~16-50ms（DLL 内部缓冲 + DirectShow 链路）

## 下一步

验证通过后，将进行：

1. **Electron ↔ Python 通信协议设计**
2. **WebRTC 视频流 → Softcam 转换管道**
3. **共享内存优化（减少帧拷贝开销）**
4. **异常恢复和进程管理**
