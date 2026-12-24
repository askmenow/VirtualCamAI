VB-CABLE 虚拟声卡（第三方组件）
================================

本目录下的 VBCABLE_Driver_Pack45.zip 是 VB-Audio 官方发布的 VB-CABLE 驱动包 v45，
未做任何修改，仅随「实时换人」一起分发，供用户在「音画同步」窗口里按需安装。

VB-CABLE 由 VB-Audio Software 提供：
- 官网：https://vb-audio.com/Cable/
- 中文站：https://www.vb-cable.cn/
- 许可：捐赠软件（donationware）。可以免费使用；如果觉得有用，或用于专业场景，
  请到官网自愿捐赠或购买许可。
- VB-Audio 的《Distribution with another product》允许把 VB-CABLE 原包随软件一起
  分发，也允许嵌进安装包静默安装，前提是保留 VB-Audio 的来源说明和捐赠模式。
  详见：https://vb-audio.com/Services/licensing.htm

安全校验（程序安装前会核对，防止包被替换）：
- ZIP SHA256：B950E39F01AF1D04EA623C8F6D8EB9B6EA5C477C637295FABF20631C85116BFB
- VBCABLE_Setup_x64.exe SHA256：734C35DFA6D98F48782A451633CEB471166EC70D60482FD89A1123D0EE3C4F41
- 安装器签名者：CN=BUREL VINCENT Entrepreneur individuel
- 签名者证书指纹：A77952D93229D0EC36E2543081EEA7D125732B9C

安装后：
- 播放设备会出现 CABLE Input (VB-Audio Virtual Cable)
- 录音设备会出现 CABLE Output (VB-Audio Virtual Cable)
- 本软件把延迟后的声音写进 CABLE Input；微信 / 直播伴侣 / OBS 的麦克风选 CABLE Output。
- 一般需要重启一次电脑，设备才会稳定出现。

注意：
- 驱动是机器级的，卸载「实时换人」不会自动删除 VB-CABLE（其它软件可能也在用）。
- 仅内置 x64 安装器；32 位 Windows 不支持。
