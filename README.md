# GV Live 同传助手 (Google Voice + Gemini Live)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-green.svg)](manifest.json)

面向 **Google Voice 网页版 (`https://voice.google.com`)** 的轻量级浏览器实时双向同声传译扩展（Manifest V3，跨平台支持 **macOS** 与 **Windows** 桌面端 Chrome / Edge 等 Chromium 内核浏览器）。

本项目通过浏览器端直接拦截并混音 WebRTC 通话音轨，配合用户自备的 **Google Gemini Live / Vertex AI Live API**，在通话过程中提供双向中英实时口译。

> [!NOTE]
> **项目缘起与说明**
>
> 作者因日常需要使用 Google Voice 与美国通话，但受限于自身英语水平，借助 **Google Antigravity** 编写了这个小工具，希望能为有同样需求、英文不太流利的朋友提供一点便利。
>
> 本项目代码由 AI 协作生成，受限于实际测试场景与个人能力，难免存在不尽如人意的地方。非常欢迎各位大佬通过 Issue 或 Pull Request 提出宝贵修改意见，一起把它打磨得更好！

---

## ⚠️ 适用范围与使用边界（请先阅读）

为了避免误解，以下严格说明本扩展**能做什么**与**不能做什么**：

1. **仅限特定网站**：`manifest.json` 仅在 `https://voice.google.com/*` 下注入脚本。**不支持**其他网页、其他会议/语音软件（如 Zoom、Teams、Discord、WhatsApp、微信等），也**不是**系统级全局翻译工具。
2. **仅限固定语言方向**：当前源码中的指令与配置固定为**中英双向互译**：
   - **听（对方来话）**：英语语音 → 简体中文字幕（可选中文语音播报，仅部分模型有效）。
   - **说（我方发言）**：简体中文语音 → 美式英语语音（合成音频直接注入网页通话麦克风音轨）。
   - 暂不支持界面切换其他语种（如需其他语种需自行修改源码）。
3. **仅限桌面端 Chromium 浏览器**：依赖 Chrome Extension Manifest V3 的 `world: "MAIN"` 内容脚本注入与 Web Audio / WebRTC API。支持 **macOS / Windows** 桌面端 Chrome、Edge 等 Chromium 内核浏览器；**不支持** Safari、Firefox 以及 iOS / Android 手机端浏览器。
4. **必须自备 API Key 与可用网络**：
   - 本扩展**不包含任何内置后端、代理服务器或免费 API 额度**。
   - 必须自行准备有效的 Google AI Studio 或 Vertex AI Express API Key，并确保当前网络环境能够正常访问 `voice.google.com` 以及 Google Gemini / Vertex AI API（受限网络环境需自行配置本地代理）。

---

## 🔑 自备 API 与模型支持详情

扩展仅在当前浏览器的本地存储（`chrome.storage.local`）中保存你的 API Key，并由扩展 Service Worker 直接建立 WebSocket 双向流连接，不经过任何第三方中转服务器。

### 支持的 API 通道（按 Key 前缀自动识别）

| API 通道 | Key 格式 | 连接端点 | 说明 |
| :--- | :--- | :--- | :--- |
| **Google AI Studio** (Gemini Developer API) | `AIza...` | `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | 标准 Gemini API Key |
| **Vertex AI Express Mode** | `AQ....` | 全局或区域 `wss://[region-]aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent` | 扩展会先调用 `aiplatform.googleapis.com` 的 `__probe__` 接口自动解析对应的 GCP Project Number 并缓存 |

### 可选模型列表与实际路由逻辑

根据 [gemini_protocol.js](gemini_protocol.js) 中的实现，不同通道下模型解析与行为如下：

| 设置选项 | AI Studio Key (`AIza...`) 实际使用 | Vertex Express Key (`AQ....`) 实际使用 | 特点与限制 |
| :--- | :--- | :--- | :--- |
| `auto`（推荐） | `gemini-4-live-translate` | `gemini-4-live-translate`（`global` 端点） | 专用流式实时同传模型，边听边翻，支持最长 60 分钟通话；出站开启 `echoTargetLanguage: true`，说英文单词/字母/数字也能直接透传给对方 |
| `gemini-4-live-translate` | `gemini-4-live-translate` | `gemini-4-live-translate`（`global` 端点） | 启用 `translationConfig`（`targetLanguageCode: zh-Hans / en`），支持音色 `auto`（自动复刻原声）与内置客服保真指令 |
| `gemini-live-1` | `gemini-live-1` | 回退为 `gemini-4-live-translate` | AI Studio 对话式原生音频 Live 模型（支持免费层）；已配置 `AUDIO` 模态 + `outputAudioTranscription`、`NO_INTERRUPTION` 防截断与滑动窗口上下文压缩 |

### 音色（Voice）支持

- 预设音色：`Kore`（默认）、`Aoede`、`Puck`、`Charon`、`Fola`、`auto`。
- **注意**：
  - 在 **Vertex AI 通道** 下使用非 `gemini-4-live-translate` 模型时，预设音色仅支持 `Kore / Aoede / Puck / Charon`，若选择 `Fola` 或 `auto` 会自动回退为 `Kore`。
  - 选择 `auto` 时仅在 `gemini-4-live-translate` 模式下生效（会省略 `speechConfig`）。

---

## 💻 分平台详细安装与使用指南

本扩展为纯前端 Manifest V3 代码，无需编译打包，下载后即可直接加载。

### 第一步：获取代码（通用）
* **方式 A（Git 克隆）**：
  ```bash
  git clone https://github.com/enzofalaaaaa/gv-live-translator.git
  ```
* **方式 B（网页下载 ZIP）**：点击 GitHub 仓库页面右上角 **Code → Download ZIP**，解压到本地一个**不会被随手删除的固定目录**（例如桌面或文档目录；注意不要直接加载压缩包本身，必须先解压，且目录内应直接能看到 `manifest.json`）。

---

### 🍎 macOS 使用方法

1. **浏览器加载扩展**
   * 打开桌面端 **Google Chrome** 或 **Microsoft Edge**。
   * 地址栏输入并访问：`chrome://extensions/`（Edge 为 `edge://extensions/`）。
   * 打开右上角 **开发者模式（Developer mode）**。
   * 点击左上角 **加载已解压的扩展程序（Load unpacked）**，选中解压后的 `gv-live-translator` 文件夹。
2. **开启系统与浏览器麦克风权限**
   * 打开 macOS **系统设置 → 隐私与安全性 → 麦克风**，确保已勾选允许你使用的浏览器（`Google Chrome` 或 `Microsoft Edge`）。
   * 首次在设置页点击“耳麦试讲”或进入 `https://voice.google.com` 时，在浏览器地址栏弹出的提示中选择 **允许使用麦克风**。
3. **网络与代理配置（如适用）**
   * 扩展的 WebSocket 请求由浏览器扩展后台（Service Worker）发起，会走浏览器的系统代理设置。
   * 若你处于需要代理才能访问 Google 的网络环境，请确保系统代理（或浏览器代理插件）已覆盖 `voice.google.com`、`generativelanguage.googleapis.com` 与 `aiplatform.googleapis.com`。
4. **音频设备建议**
   * **强烈建议佩戴有线或蓝牙耳机**（避免外放英语翻译语音被麦克风重新拾音导致回声循环）。
   * 若在 **系统设置 → 声音** 中使用了蓝牙耳机，macOS 在启用通话麦克风时可能会切换到较低采样率的通话模式（HFP/SCO），这是系统蓝牙协议限制，如有条件优先推荐有线耳机或独立麦克风。
5. **macOS 备用虚拟声卡（仅网页注入失效时）**
   * 如果未来 Google Voice 更新导致无法将合成语音注入网页麦克风（表现为本端字幕正常但对方听不到翻译英语），可安装开源虚拟声卡 **BlackHole** 配合“音频 MIDI 设置”做声道桥接。

---

### 🪟 Windows 使用方法

1. **浏览器加载扩展**
   * 打开桌面端 **Google Chrome** 或 **Microsoft Edge**。
   * 地址栏输入：`chrome://extensions/`（Edge 为 `edge://extensions/`）。
   * 打开右上角 **开发者模式（Developer mode）**。
   * 点击 **加载已解压的扩展程序（Load unpacked）**，选择内部直接包含 `manifest.json` 的 `gv-live-translator` 文件夹（注意若 ZIP 解压出双层嵌套文件夹，需选到包含 `manifest.json` 的那一层）。
2. **开启 Windows 系统与浏览器麦克风权限**
   * 打开 Windows **设置 → 隐私和安全性 → 麦克风**：
     * 开启 **麦克风访问权限**；
     * 开启 **允许应用访问你的麦克风**；
     * 下滑确认已开启 **允许桌面应用访问你的麦克风**（Chrome / Edge 属于桌面应用）。
   * 在浏览器提示访问麦克风时点击 **允许**；同时在 Windows 右下角音量图标 → **声音设置** 中确认当前使用的耳机麦克风设为默认输入设备且未静音。
3. **网络与代理配置（如适用）**
   * 确保你的代理工具已开启 **系统代理**（或 **TUN / 虚拟网卡模式**），确保 Chromium 内核浏览器的 `wss://` WebSocket 流量能够正常连接 Google API。
   * 若开启了杀毒软件或防火墙的“HTTPS 扫描/拦截”，如遇到 WebSocket 握手异常，可将浏览器或 Google API 域名加入白名单测试。
4. **音频设备建议**
   * 同样建议佩戴 **耳机 + 麦克风**，避免扬声器外放导致回声。
   * Windows 下若同时使用蓝牙耳机的立体声（A2DP）和免提麦克风（Hands-Free AG Audio），部分设备可能出现静音或音质下降，建议通话时统一将 Google Voice 与系统输入/输出指向同一有效耳麦设备，或使用有线耳机。
5. **Windows 备用虚拟声卡（仅网页注入失效时）**
   * 若 Google Voice 改版导致网页内部虚拟麦注入失效，可安装 **VB-Cable** 虚拟音频线进行桥接，无需改动 API Key 与模型配置。

---

## 🚀 配置、自检与通话流程（双平台通用）

### 1. 填写 API Key 与本地自检（无需拨打电话）
1. 点击浏览器右上角扩展栏中的 **GV Live 同传助手** 图标，点击 **完整设置 / 试麦** 打开配置页（也可在网页悬浮窗点 `⚙ 设置`）。
2. 粘贴你的 **Gemini / Vertex AI Express API Key**，选择模型与音色，点击 **保存设置**。
3. 点击 **测试 API 连通性**：
   * 成功会提示已连接的通道（`Google AI Studio` 或 `Vertex AI`）、解析出的项目编号及模型名称；
   * 若超时（10 秒）或报错 `1008`，请检查 API Key 是否有效、余额/权限是否正常、以及网络代理是否可连通 Google API。
4. 点击 **开始耳麦试讲**，用中文说一句话（若使用需要手动结束的对话模型，可点 **我刚说完这一句（立即翻译）**），即可在页面看到识别文本并在耳机中听到译出的英语语音。

### 2. Google Voice 网页通话实战
1. 打开 `https://voice.google.com` 并登录可用账号。
2. 页面右下角会出现 **GV 同传助手** 悬浮窗（支持标题栏拖拽位置、点击 `—` 最小化、点击 `复制记录` 一键复制带时间戳的双语字幕、点击 `清屏` 清空字幕；字幕按说话人交替和停顿自动分气泡，翻看上方编号/金额时不会强制跳回底部）。
3. 拨通电话并捕获到对方音频轨后，悬浮窗会**自动启动同传**，**挂断通话后约 2.5 秒会自动停止同传**释放连接（你也可以随时点击 **开始同传** / **停止同传** 手动控制；手动停止后在本次通话结束前不会再次自动拉起）。
4. **三种发声模式随时切换**：
   - **自动翻译 (`auto`)**：基于本地 RMS 音量门限（阈值 `0.0015`，我方尾音 `850ms` 快速收尾、对方尾音 `1800ms` 防截断，带 `200ms` 前导音频缓冲避免吞掉首字），安静环境下使用最省心；支持你直接说 “Yes / OK” 或拼读字母数字，不会吞音。
   - **按住说话 (`ptt`)**：按住悬浮窗按钮（已支持指针捕获，鼠标滑出按钮不会意外中断）或**按住键盘空格键**采集中文语音，松开立即触发翻译，环境嘈杂时强烈推荐。
   - **原声直通 (`bypass`)**：立刻清空待播翻译队列并把你的原声直通送入通话（适合在 IVR 语音菜单或直接用英语沟通时使用）。
5. **接通人工客服礼貌开场（悬浮窗内置提示）**：悬浮窗会在字幕区上方提醒你——接通人工客服后建议先照着说一句：“您好，我不会说英语，现在正在使用 AI 翻译工具与您交流，可能会有几秒延迟，谢谢您的理解与耐心等候。”这样能避免客服因 1–2 秒翻译延迟误以为掉线，也能让沟通更顺畅。
6. **本机试听英语输出**：勾选后可在耳机里同步听到你发给对方的英语合成语音，用于确认翻译内容是否已发出。

---

## 🔒 权限与隐私说明

[manifest.json](manifest.json) 仅声明了运行所需的最小权限：

- **扩展权限 (`permissions`)**：仅 `storage`（用于在本地 `chrome.storage.local` 保存 API Key、模型偏好、词汇表与探测到的 Vertex 项目编号）。
- **主机权限 (`host_permissions`)**：
  - `https://voice.google.com/*`（注入通话页面 HUD 与音频钩子）
  - `https://generativelanguage.googleapis.com/*`（Google AI Studio Live API）
  - `https://aiplatform.googleapis.com/*` 与 `https://us-central1-aiplatform.googleapis.com/*`（Vertex AI Live API 与项目编号探测）
- **数据存储**：无远程后端，无埋点统计。通话实时转写仅保留在当前页面 DOM 中（上限 60 条，可一键复制留存），关闭或刷新标签页即清除。
- **敏感信息与合规提示**：按 Google Gemini API 条款，Google AI Studio **免费层** 提交的数据可能被 Google 用于改进产品；拨打银行、运营商客服涉及卡号、SSN、密码等敏感信息时，建议使用 **付费层 API Key 或 Vertex AI**，并遵守当地通话录制/转译知情同意相关法规。

---

## 🗂️ 项目结构

```text
gv-live-translator/
├── manifest.json         # Manifest V3 配置、权限与内容脚本注入声明
├── background.js         # Service Worker：管理按标签页隔离的双向 Gemini WebSocket 会话与重连
├── gemini_protocol.js    # 模型路由、WS URL 构建、Setup 协议构造与服务端消息解析
├── page_hook.js          # MAIN world 脚本：拦截 getUserMedia / RTCPeerConnection 与 Web Audio 混音
├── content.js            # ISOLATED world 脚本：桥接页面与后台、跨 frame 同步控制与渲染 HUD
├── audio_utils.js        # 16kHz PCM 重采样、Int16 编解码、Base64 转换与 RMS 计算
├── hud.css               # 页面右下角悬浮窗样式
├── popup.html / .js      # 扩展弹窗快捷配置与连通测试
├── options.html / .js    # 完整设置页与本地耳麦回环试讲工具
└── tests/
    ├── test_audio.js     # 音频重采样、Base64 与 RMS 单元测试
    └── test_protocol.mjs # WebSocket URL、Setup 负载、Vertex 与消息解析单元测试
```

---

## 🧪 运行单元测试（开发者）

仓库中的测试脚本原生兼容 **macOS 系统自带的 JavaScriptCore CLI (`jsc`)**：

```bash
/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc tests/test_audio.js
/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc -m tests/test_protocol.mjs
```

> 说明：Windows 用户正常安装和使用本扩展**无需**运行上述测试；由于测试脚本使用了 `jsc` 的 `load()` 与 `print()` 全局函数，Windows 下若需运行单元测试，需使用兼容的 JS 引擎或自行调整脚本导入/输出方式。

---

## ❓ 常见问题排查

- **点击“开始同传”没反应，提示缺少 Key**：请先在弹窗或设置页填写并保存有效的 API Key。
- **测试连接提示超时或 `[1008]`**：
  - 超时通常为本地网络代理未生效或无法连通 `generativelanguage.googleapis.com` / `aiplatform.googleapis.com`。
  - `[1008]` 通常为 API Key 无效、所在项目未开通对应 Live API 权限、或空闲断开。
- **“我方麦克风”音量条不动**：请检查系统麦克风隐私设置（macOS 隐私与安全性 / Windows 允许桌面应用访问麦克风）及浏览器地址栏麦克风权限是否已放行。
- **我能看到对方字幕，但对方听不到我的翻译英语**：确认未处于 `原声直通` 模式且 `我方中文 → 英语语音` 已勾选；若仍无效，可能是 Google Voice 网页端 WebRTC 管线变更，可暂时切为 `原声直通` 或配合系统虚拟声卡（BlackHole / VB-Cable）使用。

---

## ⚠️ 已知局限与免责声明

1. **强依赖 Google Voice 页面 WebRTC 实现**：若 Google Voice 后续改版调整 `getUserMedia` 或 `RTCPeerConnection` 调用方式，可能导致网页内虚拟麦注入失效。
2. **音频处理线程限制**：目前 `page_hook.js` 与 `options.js` 使用 `ScriptProcessorNode`（2048 采样缓冲，100ms 打包发送 16kHz PCM）而非 `AudioWorklet`，在页面主线程高负载时可能出现轻微音频抖动或延迟。
3. **翻译质量与延迟**：完全取决于所选 Gemini / Vertex 模型的实时推理能力、网络代理质量以及环境信噪比；重要信息（金额、地址、证件号码等）请务必在字幕或核对后自行确认。

---

## 📄 开源协议

基于 [MIT License](LICENSE) 开源。
