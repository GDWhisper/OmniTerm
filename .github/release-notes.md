# OmniTerm v0.3.11 更新摘要

> 本版本亮点由发布 agent 基于 CHANGELOG 手动总结。详细条目见 CHANGELOG.md。

## 新功能

- **移动端沉浸模式切换**：底部导航栏右侧新增淡化的全屏切换按钮（44×44 触控目标），不抢主 tab 焦点，全屏不可用时自动隐藏。

## 重要修复

- **ACP 会话重放修复**：重放不再把历史后台任务通知当实时事件处理，也不再抹掉已落库的用户图片缩略图与文件元数据；同一消息的文字与图片分片正确合并，手动恢复后用户图片附件不再丢失或产生重复 user 行。
- **移动端文件表布局修复**：移除 132px 常驻「操作」列，改为零宽 sticky 悬浮（桌面 hover/键盘焦点显形，触屏通过长按菜单操作），390px 宽下三列可完整显示。
- **移动端提问导航行高修复**：列表行不再被 flex 容器压回最小高度，两行正文与时间戳显示正常。

## 安装与升级

- 新用户：使用 `install.sh`（Linux / macOS）或 `install.ps1`（Windows）一键安装
- 升级：`cargo install omniterm` 或从 Releases 下载对应平台 binary 覆盖

**Full Changelog**: https://github.com/GDWhisper/OmniTerm/compare/v0.3.10...v0.3.11
