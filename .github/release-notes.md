# OmniTerm v0.3.13 更新摘要

> 本版本亮点由发布 agent 基于 CHANGELOG 手动总结。详细条目见 CHANGELOG.md。

## 新功能

- **ACP 首字延迟（TTFT）读数**：后端实测从回合开始到首个非空正文/思考文本 chunk 的工作时长（扣除审批等待），随 `turn_stats` 实时推送并持久化；聊天气泡元信息行显示「首字 Nms」/「TTFT Nms」，刷新后常驻，首字前与历史无记录行不显示。

## 安装与升级

- 新用户：使用 `install.sh`（Linux / macOS）或 `install.ps1`（Windows）一键安装
- 升级：`cargo install omniterm` 或从 Releases 下载对应平台 binary 覆盖

**Full Changelog**: https://github.com/GDWhisper/OmniTerm/compare/v0.3.12...v0.3.13
