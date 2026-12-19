# OmniTerm v0.3.10 更新摘要

> 本版本亮点由发布 agent 基于 CHANGELOG 手动总结。详细条目见 CHANGELOG.md。

## 工程改进

- **ACP 配置栏合并为单一底座**：底部「模型 / 思考等级 / 高级设置」收进同一个触发器与下钻菜单（权限模式芯片保持独立靠左），触发器直接显示当前模型与思考等级；移动端控件 44px、菜单改为配置栏上方全宽浮层，桌面端合并底座与浮层右对齐触发器，极窄配置栏自动换行兜底。
- **发送按钮自适应扩大**：输入区改为 extras / 输入行 / 配置栏 / 发送按钮同 grid 布局，宽屏下按钮加宽至 72px，视口高度充足且存在配置栏时纵向跨输入行与配置行两格，不新增行、不抬高输入区，空间不足时依次回退。

## 安装与升级

- 新用户：使用 `install.sh`（Linux / macOS）或 `install.ps1`（Windows）一键安装
- 升级：`cargo install omniterm` 或从 Releases 下载对应平台 binary 覆盖

**Full Changelog**: https://github.com/GDWhisper/OmniTerm/compare/v0.3.9...v0.3.10
