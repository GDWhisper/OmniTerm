# OmniTerm v0.3.8 更新摘要

> 本版本亮点由发布 agent 基于 CHANGELOG 手动总结。详细条目见 CHANGELOG.md。

## 新功能

- **图片大图浮层**：文件抽屉里点图片预览即可看大图——滚轮以指针为锚点缩放（一格 ±12.5%，可微调）、拖拽平移、双击与 pinch、FIT 一键复位；缩放区间为适配尺寸的 25% 至「自然像素×4」，小图标也能放大。按需懒加载，约 25KB gz 不进首屏。
- **应用级快捷键**：Ctrl/Cmd+B 开关侧栏、Ctrl/Cmd+` 开关右侧面板、Alt+↑/↓ 按侧栏顺序切换会话、「?」打开快捷键帮助浮层；输入框与终端内一律让位（Ctrl+B 仍归 tmux prefix），长按与 IME 合成不重复触发。
- **文件表行动作重做**：桌面端不再常驻 132px 操作列（图标隐藏后整列空白且持续挤压名称列），改为 hover 悬浮 + 右键菜单，默认面板下名称列 90→169px；触屏保留常驻列并支持长按，动作入口改 `<button>` 键盘可达。
- **复制会话 ID**：侧栏会话右键 / 长按菜单新增，复制 `sessions.id` 便于按会话定位聊天记录与上报问题，成功 / 失败各一条 toast。

## 重要修复

- **ACP 会话模型不再随 agent 全局默认漂移**：会话创建 / 恢复后把 agent 当前模型锚定为会话级偏好；agent 彻底移除该配置项时会话行自动清理，值被拒绝（模型下线 / 配额收窄）保留用户选择但不下发，恢复不可信（超时 / 读库失败）时不写锚点，避免把全局默认固化成会话值。
- **复制失败不再谎报「已复制」**：终端 Shift 拖选自动复制、Git SHA 等入口统一走 `copyWithToast`，失败如实提示；同时清掉 6 处重复的成败判断。
- **亮色主题可读性**：项目路径、强调文字、终端空态等改为过 WCAG AA 的配色（原先最低 1.59:1），新增 `--accent-text` 贯穿面包屑 / GIT / 徽标。
- **布局截断修复**：侧栏会话时间「just n」、logo 字标「OMNITE…」、文件表 mtime 列被省略与表头被裁。
- **其他**：界面缩放 ≠100% 时聊天气泡 tooltip 横向漂移（150% 下实测偏移 100+px）、ACP 聊天气泡内长 URL 溢出被裁。

## 工程改进

- **依赖审计清账**：`zip` 2.4.2 → 9.9.0（RUSTSEC-2026-0429，patched >= 9.0.0），`url` / `cookie` / `serde_json` 升级解除三条新公告；`libsqlite3-sys`（受 sqlx 约束）与 `chrono`（unmaintained）无升级路径，登记 `deny.toml` 并写清前提不成立 / 待迁移理由。
- **更新链路两处无界分配收口**：更新包 exe 提取改为流式读取 + 64MiB 上限（不再按 zip 头部声明大小预分配），更新资产下载增加 128MiB 上限，均带回归测试。
- **单一真源**：复制入口收敛到 `copyWithToast`，上下文菜单 clamp 抽为纯函数 `clampMenuPosition`（原先两处测试各抄一份 160/168 魔数）。
- **视觉体系归位**：26 处圆角 + 17 处 inline 半径统一归零，浮层外壳 2px 与状态圆点保留为例外；移动端点会话行即切到内容面板，底部 tab 补全 `role="tablist"` 语义。

## 安装与升级

- 新用户：使用 `install.sh`（Linux / macOS）或 `install.ps1`（Windows）一键安装
- 升级：`cargo install omniterm` 或从 Releases 下载对应平台 binary 覆盖

**Full Changelog**: https://github.com/GDWhisper/OmniTerm/compare/v0.3.7...v0.3.8
