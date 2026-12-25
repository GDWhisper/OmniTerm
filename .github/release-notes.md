# OmniTerm v0.3.12 更新摘要

> 本版本亮点由发布 agent 基于 CHANGELOG 手动总结。详细条目见 CHANGELOG.md。

## 重要修复

- **裸围栏代码块渲染修复**：无语言标记的 ``` 代码块不再被当成行内代码渲染，ASCII 图与代码不再被折行打散，统一提供深色底、等宽字体、复制按钮与横向滚动。
- **ACP 发送中操作区对齐**：「取消 / 排队」移入与发送按钮同列的右侧动作区，配置栏宽度不再随发送状态切换而跳动。
- **隐藏项文件搜索**：隐藏文件与隐藏目录可按名称命中，显式指向隐藏路径时进入对应子树；普通查询仍不遍历隐藏目录以免耗尽扫描预算。

## 安装与升级

- 新用户：使用 `install.sh`（Linux / macOS）或 `install.ps1`（Windows）一键安装
- 升级：`cargo install omniterm` 或从 Releases 下载对应平台 binary 覆盖

**Full Changelog**: https://github.com/GDWhisper/OmniTerm/compare/v0.3.11...v0.3.12
