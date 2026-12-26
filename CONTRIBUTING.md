# 贡献指南 (Contributing)

欢迎提交 Issue 或 Pull Request 来改进 **GV Live 同传助手**。

## 开发与测试约定

1. **保持零第三方运行时依赖**：浏览器扩展代码采用原生 ES Modules 与浏览器 Web API，无需打包构建即可直接以解压扩展形式加载测试。
2. **禁止提交任何敏感信息**：请勿在代码、测试或文档中提交真实的 API Key、GCP Project ID、个人邮箱或代理配置。
3. **提交前运行单元测试**：
   在 macOS 上可通过系统自带的 `jsc` 运行全部单元测试：
   ```bash
   /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc tests/test_audio.js
   /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc -m tests/test_protocol.mjs
   ```
4. **文档如实描述**：任何新增模型、权限或语言支持，请同步更新 `README.md` 中的说明与限制范围。
