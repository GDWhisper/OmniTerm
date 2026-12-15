# OmniTerm v0.3.9 更新摘要

> 本版本亮点由发布 agent 基于 CHANGELOG 手动总结。详细条目见 CHANGELOG.md。

## 新功能

- **ACP 会话渲染 agent 输出图片**：agent 输出的截图 / 生成图不再落到 `[AgentMessageChunk]` 文本兜底，而是以 assistant 图片块显示（缩略图 + 点击大图预览），不随过程容器折叠；超单条 / 单 turn / 队列预算时写出带计数的显式占位块，落库优先缩略图。
- **提问导航**：桌面右侧 44px 编号书签栏（hover 预览、点击跳回并高亮，只列最近 50 条并标注更早数量），移动端 18×54px 短把手点按展开列表；设置 → 会话改为「书签栏 / 顶部卡片 / 关闭」三态，旧「上次输入卡片」开关自动迁移。
- **「上次输入」卡片可关且居右**：悬浮卡片由顶部居中改为顶部靠右，并在设置 → 会话新增独立开关。
- **文件管理器软链接角标**：软链接目录与文件统一显示角标。

## 重要修复

- **文件抽屉预览不存在文件**：不再显示原始 `No such file or directory (os error 2)`，返回 404 + 结构化错误并展示本地化「文件不存在」文案。
- **agent 上报绝对路径点击误报「不存在」**：分号 / 逗号拼接的多条路径按起始符拆开，统一剥离 `:行号` 后缀后再判目录 / 文件。
- **tok/s 对中文输出低报**：token 估算改为按字符类别加权（非 ASCII 0.625 token/字），中文为主的 turn 读数不再只有实测值一半左右。
- **ACP 图片快照与错误路径落库**：turn 累积器为输出图片增加有界侧存（64 张 / 32MiB），被预算拒收的张数随快照下发并写占位块；`prompt_error` 补可选 `row_id`，失败 / 崩溃两条错误路径都能正确回写 cooked blocks 与迟到缩略图。
- **滚动条主题统一**：聊天 / 文件表格 / 编辑器等原生滚动容器并入统一主题规则，去掉滚动槽与提问书签栏的底色。
- **移动端提问把手**：由垂直居中移至右上角，不再遮挡内容。

## 工程改进

- **依赖升级**：`serde` 1.0.229 / `pin-project-lite` 0.2.17 升级（原版本已被 yank）。
- **npm 发布链路**：改用 Trusted Publishing（GitHub OIDC），弃用长期 `NPM_TOKEN`，发布自动附带 provenance。
- **前端细节**：有活动会话时标题栏由会话名直接替换 `◆ TERMINAL` / `◆ CHAT` 装饰标题，可用宽度放宽到 60%。

## 安装与升级

- 新用户：使用 `install.sh`（Linux / macOS）或 `install.ps1`（Windows）一键安装
- 升级：`cargo install omniterm` 或从 Releases 下载对应平台 binary 覆盖

**Full Changelog**: https://github.com/GDWhisper/OmniTerm/compare/v0.3.8...v0.3.9
