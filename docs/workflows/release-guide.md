# OmniTerm 发布指南

## 架构速览

```
GDWhisper/OmniTerm-dev (私有)              GDWhisper/OmniTerm (公共)
├── dev (开发前沿)                          └── main ← sync from dev
├── preview (私人稳定分支)                       └── vX.Y.Z tag → CI 触发
└── main (发布分支，sync 到 public)
```

- **私有仓**：完整开发历史，包含所有 dev 文件
- **公共仓**：干净发布代码（排除开发文档），`main` 即最新 release
- **CI**：在公共仓运行（tag 触发）

---

## 发布前必须确认

**发布是不可逆操作**，特别是：
- **Cargo (crates.io)**：一旦发布，**无法删除**，只能发布新版本覆盖
- **npm**：发布后 72 小时内可删除，之后无法删除
- **GitHub Release**：可删除但会影响用户
- **Docker**：可删除但会影响用户

**发布前必须与用户确认以下信息：**

1. 版本号是否正确？（检查 CHANGELOG）
2. CHANGELOG 是否已更新？
3. 是否有未完成的 TODO/已知问题？
4. 发布时间是否合适？

**禁止未经用户确认就执行发布操作。**

---

## ⚠️ 强制发布顺序（crates.io 不可逆，必须先验证 CI）

**Cargo (crates.io) 发布不可逆——一旦 `cargo publish` 成功，无法删除，只能发新版本覆盖。**

**铁律：`cargo publish` 必须排在「GitHub Release CI 完全通过」之后，绝不可抢跑。**

```
正确顺序：
  Step 1~4  →  bump / changelog / sync / preflight（本地）
  Step 5    →  用户确认
  Step 6    →  生成 release-notes 并 push public main ← 触发 ci.yml(push main)
  ↓ 等 ci.yml(push main) 全绿 ← tag 之前唯一的拦截点，此时修 CI 代价最小
  Step 7    →  git tag + 推送 ← 触发 release.yml CI
  ↓ 等待 release.yml 全绿（含 backend matrix 多平台编译 + frontend + docker + npm-publish）
  Step 8    →  cargo publish --allow-dirty   ← 仅在此之后执行
  Step 10   →  验证

错误顺序（0.2.0 踩坑）：
  ✗ tag 推送后立刻 cargo publish，此时 release.yml 仍在跑 / ci.yml 已红
  → 不可逆的 crate 已上线，但 GitHub Release 可能失败，造成「crates 有、GitHub 没有」的不一致

错误顺序（0.2.23 踩坑）：
  ✗ push main 与 push tag 紧邻执行 → ci.yml 的红灯在 tag 已推、Release 已建、npm/Docker 已自动发布之后才暴露
  → 修 CI 需要新提交，与已推送的 tag 冲突：改 tag 会让已发布产物与 tag 内容不一致，删 tag 会把 Release 打成 draft
  → 红线：**push main 之后必须等 ci.yml 绿，再打 tag**
```

**更早的门禁**：`ci.yml` 的触发分支含 `dev`（`branches: [dev, main, preview, debug]`），发版前先 `git push origin dev` 并等 `ci.yml(dev)` 全绿——在 dev 上拦截红灯，比在 main 上发现后重做一轮 sync + push public 便宜得多。

**判定「CI 完全通过」的标准：**
- `gh run list --branch main` 中本次 tag 对应的 `Release` (release.yml) run 全部 job 绿
- `gh run list` 中 push `main` 触发的 `CI` (ci.yml) run 也需绿（quality gate，非发布直接产物但反映 main 健康度）
- 任一红灯 → **暂停 cargo publish**，先修 CI 再继续
- **audit job 已是阻塞门禁**（2026-07-29 起移除 continue-on-error）：cargo-deny 对新发布的 RUSTSEC 公告会突然红灯。处置：确认公告影响后，短期在 `deny.toml` 的 `[advisories]` `ignore` 列表登记 id（附理由注释）解锁发布，长期升级依赖修复

**配套约束：** `ci.yml` 的 rust job 与 `build.rs` 契约必须对齐（`build.rs` 校验 `frontend/dist/index.html` 存在，故 rust job 必须先 `pnpm build` 再 `cargo check`，不能只 `mkdir -p frontend/dist` 空占位）。sync 脚本与 release.yml 已 build 前端，ci.yml 若不一致会导致 push main 即红，进而阻塞发布判定。

---

## 发布步骤

### Step 1：版本号 + 变更

```bash
# 在 dev worktree 执行
cd /home/pax/coding/OmniTerm-dev

# 更新版本号（脚本同步 Cargo.toml + Cargo.lock + frontend/package.json + npm-package/package.json）
./scripts/bump-version.sh 0.2.0

# 更新 CHANGELOG（将 [Unreleased] 改为 [0.2.0]）
# 提交版本号变更（确认 Cargo.lock 的版本行也在本次提交内——历史上曾漏掉导致 lock 落后两个版本）
git add -A && git commit -m "chore: bump to 0.2.0"
```

### Step 2：同步 dev → main

**在 main worktree 执行**（脚本会自检，误在 dev worktree 执行直接退出并提示路径）：

```bash
cd /home/pax/coding/OmniTerm   # main worktree

# 前置：dev 必须已推送到 origin，否则脚本报「dev 分支有未推送的提交」并退出
git -C /home/pax/coding/OmniTerm-dev push origin dev

./scripts/sync-main.sh "release: v0.2.0"
```

脚本会：
1. 切换到 main 分支
2. 合并 dev（保留个体 commit）
3. 删除黑名单文件（docs/、openspec/、.superpowers/、.pi/、.qoder/、AGENTS.md、CLAUDE.md、PROGRESS.md）
4. 修复分支专属配置（Cargo.toml, Dockerfile 等）
5. **运行编译验证**（cargo check + pnpm build）
6. 提交

### Step 3：编译验证

**在打 tag 之前，必须验证代码能编译通过：**

#### Linux 验证（自动）

sync-main.sh 会自动运行：
- 后端：`cargo check`
- 前端：`pnpm build`

#### Windows 验证（默认交 CI 矩阵，无需手动）

`release.yml` 的 `backend (windows-latest, x86_64-pc-windows-msvc)` job 会真实执行 `cargo build --release --target x86_64-pc-windows-msvc`，**编译级验证已由 CI 覆盖**——Linux 侧不预跑不构成盲区。

**默认行为（无需用户确认）**：发布操作运行在 Linux 环境时，**默认跳过 Windows 本地验证**，不回退任何 Windows 专有路径假设、也不要求用户在 Windows 上补验；CI 矩阵已覆盖编译级验证。

仅当改动触及 Windows **专有代码路径**时才需要本地/用户机验证：`#[cfg(windows)]` 分支、spawn/进程与信号 API、路径与 `PATHEXT` 语义、CRLF 字节契约（这类问题编译能过、运行必错）。此类改动仍需验证的，属例外情形，需在发布前显式确认验证方式。

验证流程（需要时）：用户在 Windows 上 clone 公开仓 → `git checkout main` → `cargo check`；失败则 agent 修复后重新 sync + 推送再验，直到通过。

**注意：禁止在编译失败时打 tag 推送，否则会触发失败的 CI 并浪费资源。**

### Step 4：发布前检查清单

**编译通过不等于发布就绪。** 逐项确认：

#### 渠道可发布性预检（打 tag / 建 Release 前必须通过）

**先跑预检脚本**，一次性验证 crates.io / npm 版本号可用性与 cargo 依赖可发布性，**避免 GitHub Release 已建、CI 跑完才发现渠道发不了**（v0.2.14 实测：npm 5 包版本号在 08-12 中止时已发布又删除、immutable 无法重发，tag/Release 建完 CI 跑到 npm-publish 才暴露）：

```bash
# 在 main worktree 执行
./scripts/preflight-release.sh 0.2.15
```

检查项：版本号格式与三处一致（Cargo.toml / frontend/package.json / npm-package/package.json）、crates.io 未发布、npm 5 包未发布且未被烧、无 git/path 依赖、Cargo.toml 元数据完整、migrations 全 LF。**任一 ❌ → 先修复再重跑，通过后才允许打 tag**。

> 版本号建议在 bump（Step 1）后立即跑一次预检，确认本次版本号四个渠道都发得出去，再继续 sync。

#### 验证完整性
- [ ] **目标平台编译** — 不只是本地平台，CI 会构建的所有平台都要验证（Linux/macOS/Windows）
- [ ] **测试通过** — `cargo test` + `pnpm test`（CI 会跑测试，失败会阻塞发布）
- [ ] **前端构建** — `cd frontend && pnpm build`（TypeScript 类型检查 + 打包）

#### 元数据完整性
- [ ] **Cargo.toml** — `name`、`version`、`description`、`license`、`include` 是否完整。这些字段曾在 FSL 改许可的提交里被整体覆盖丢失（`913f2b8` 加过又掉），**每次发布前必须逐项核对**，`include` 的 canonical 值：
  ```toml
  include = ["src/**", "frontend/dist/**", "migrations/**", "/build.rs", "/README.md", "/LICENSE.md"]
  ```
  ⚠️ 根级文件（`build.rs`/`README.md`/`LICENSE.md`）**必须加 `/` 前缀锚定到包根**——裸写会按 gitignore 语法在任意层级匹配，把 `frontend/node_modules` 下约 1080 个同名文件打进 crate（实测 2.6M/1168 文件 → 锚定后 988K/88 文件）。
- [ ] **crate 包内容验证** — `cargo package --allow-dirty` 后检查 `tar tzf target/package/omniterm-<ver>.crate`：`grep -c node_modules` 必须为 0，且含 `frontend/dist/`、`migrations/`、根级 `build.rs`/`README.md`/`LICENSE.md`。**不可逆发布前必做**。
- [ ] **README 中英文同步** — `README.md`（英文，默认）与 `README_ZH.md`（中文）内容对应，改了一边必须改另一边
- [ ] **CHANGELOG** — 版本号、日期、内容是否准确
- [ ] **Release Notes** — `.github/release-notes.md` 已基于模板生成并填好亮点（见下方「准备 Release Notes」步骤），否则 CI 发布会因 `body_path` 缺失文件失败

#### 变更影响分析
- [ ] **新增字段/类型** — 检查所有引用点：测试 mock、序列化/反序列化、前端类型定义
- [ ] **API 变更** — 后端改了接口，前端是否同步更新
- [ ] **平台特定代码** — 新增 `#[cfg(unix)]` 代码，是否有对应的 `#[cfg(windows)]` 实现

#### 环境差异意识
- [ ] **Shell 行为** — CI 的 Windows runner 默认用 PowerShell，bash 语法需要 `shell: bash`
- [ ] **编译环境** — 本地 Linux 无法验证 Windows 编译，需要用户在 Windows 上验证
- [ ] **依赖版本** — CI 环境可能与本地不同，锁定版本或使用 `--no-frozen-lockfile`

**核心原则：本地能验证的尽量本地验证，本地无法验证的明确标记并交给用户验证。**

### Step 5：用户确认

**在执行任何发布操作前，必须向用户确认：**

```
即将发布 v0.2.0：
- 版本号：0.2.0
- CHANGELOG：已更新
- 主要变更：[列出主要功能/修复]

确认发布？
```

**等待用户明确确认后才能继续。**

### Step 6：准备 Release Notes（必做，否则 CI 失败）

`release.yml` 使用 `body_path: .github/release-notes.md` 发布说明，不再自动生成。打 tag **之前**必须先在 main worktree 生成该文件，否则 CI 会因文件缺失报错。

**做法：**

1. 在 main worktree 复制模板：
   ```bash
   cd /home/pax/coding/OmniTerm   # main worktree
   cp .github/release-notes-template.md .github/release-notes.md
   ```
2. 填亮点（agent 基于 CHANGELOG 手动总结，不照搬原文）：
   - `{{VERSION}}` → 本次版本号（如 `0.1.9`）
   - `{{PREV}}` → 上一版本号（如 `0.1.8`，用于 Full Changelog 对比链接）
   - `## 新功能` / `## 重要修复` / `## 工程改进` 三段各填 1~4 条一句话亮点，聚焦用户可见价值；无内容的可删段
3. 提交并推送到 public main（CI 拉取的就是 public main）：
   ```bash
   git add .github/release-notes.md
   git commit -m "docs: release notes for vX.Y.Z"
   git push public main:main
   ```
4. **等 `ci.yml(push main)` 全绿**（`gh run list --branch main` 找对应 run；这一步是打 tag 前唯一的常规拦截点，红灯时 tag 还没打，修完重推即可）。
5. 再执行 Step 7 打 tag（tag 触发 CI，CI 读取已推送的 `release-notes.md`）

> 模板结构见 `.github/release-notes-template.md`，仅定骨架，内容由发布 agent 总结。

### Step 7：打 Tag 并推送

```bash
cd /home/pax/coding/OmniTerm

# 打 tag
git tag v0.2.0

# 推送 main 到 public 仓
git push public main:main

# 推送 tag 触发 CI
git push public v0.2.0

# 推送 main 到私有仓（保持同步）
git push origin main
```

### Step 8：Cargo 发布（crates.io）

> **前置条件（铁律）**：必须已确认上方「强制发布顺序」——GitHub Release CI（release.yml）完全通过、且 push main 的 CI（ci.yml）全绿后，才执行本步。crates.io 不可逆，抢跑后果见上方说明。

**依赖来源检查（git/path 依赖会直接阻塞发布，必做）：** crates.io 打包要求**所有依赖都能从 registry 解析**。任意一个 `git = "..."` 或 `path = "..."` 依赖都会让 `cargo package` 直接失败（实例见下方「Cargo publish 失败」）。此检查应在**打 tag 之前**就跑一次，避免 tag 推出后才发现不可发布而需撤回：

```bash
cargo package --no-verify --allow-dirty >/dev/null && echo "✅ 依赖均可从 registry 解析" || echo "❌ 存在 git/path 依赖或元数据缺失"
grep -nE '^\s*[a-z0-9_-]+\s*=\s*\{[^}]*(git|path)\s*=' Cargo.toml   # 期望无输出
```

**发布前先验证包内容（不可逆，必做）：**

```bash
cd /home/pax/coding/OmniTerm

# 打包并检查内容：node_modules 必须为 0，且含 frontend/dist、根级文件
cargo package --allow-dirty
tar tzf target/package/omniterm-<ver>.crate | grep -c node_modules   # 期望输出 0
tar tzf target/package/omniterm-<ver>.crate | grep -E "frontend/dist|migrations/|build.rs|README.md|LICENSE.md" | head
```

**migration 换行符检查（npm Windows 二进制 checksum 契约，必做）：** `sqlx::migrate!` 编译期内嵌 `migrations/*.sql` 原始字节算 Sha384 checksum，Windows CI（git `autocrlf`）若把文件转成 CRLF，npm 平台包内嵌 checksum 将与 crates.io 包（LF）不一致，用户会在已初始化的库上报 `migration N was previously applied but has been modified`。发布前必须确认：

```bash
# 1) .gitattributes 已提交并推送到 public main（CI checkout 的是 public main）
git -C /home/pax/coding/OmniTerm show HEAD:.gitattributes | grep "migrations/\*.sql" || echo "❌ .gitattributes 缺失"
# 2) migration 文件全为 LF
grep -rl $'\r' migrations/ >/dev/null && echo "❌ migrations 含 CRLF" || echo "✅ migrations 全为 LF"
```

```bash
# 登录 crates.io（如果未登录）
cargo login <your-crate-token>

# 发布（frontend/dist 在 .gitignore 中，必须 --allow-dirty）
cargo publish --allow-dirty
```

**注意：Cargo 发布不可逆：**
- 发布后无法删除，只能发布新版本
- 如果发现问题，只能通过发布新版本修复
- 确保版本号正确、代码无误、包内容验证通过后再发布

### Step 9：npm 发布（CI 自动，原生平台分包）

npm 渠道采用 **esbuild 式原生平台分包**：主包 `@gdwhisper/omniterm` 仅含 `shim.js` + `postinstall.js`（安装完成向用户打印引导提示：`Open a NEW terminal and run: omniterm start`），`optionalDependencies` 精确锁定 4 个平台子包（`@gdwhisper/omniterm-{linux-x64,linux-arm64,darwin-arm64,win32-x64}`），每个子包内嵌对应平台 binary，安装时 npm 按 `os`/`cpu` 只拉当前平台。**不再是 postinstall 下载壳包。**

**CI 自动发布**：`release.yml` 的 `npm-publish` job 在 `github-release` 成功后运行——从本次 Release 下载 `omniterm-*` 资产、`scripts/npm-prepare.sh` staging 出主包+平台包、幂等发布（已存在版本自动跳过，平台包先发主包后发）。tag push 即自动发布，**无需手动操作**。

**前置（一次性）**：npm 侧用 **Trusted Publishing（GitHub OIDC）**，不再依赖会过期的 `NPM_TOKEN` secret（2026-12-13 切换）：

- 在 npmjs.com 为 5 个包（`@gdwhisper/omniterm` 与 4 个平台包）各配置一个 trusted publisher：Publisher = GitHub Actions，Repository = `<owner>/OmniTerm`，Workflow filename = `release.yml`（**必须与实际工作流文件名逐字一致**，改名即失效），Environment 留空（工作流未使用 environment）。
- 工作流侧要求已内置：`npm-publish` job 声明 `permissions: id-token: write` + `contents: read`，**不传 `registry-url`**（setup-node 会写入 `_authToken=${NODE_AUTH_TOKEN}` 的 .npmrc，无 token 时干扰 OIDC），并先 `npm install -g npm@11`（Trusted Publishing 要求 npm >= 11.5.1，Node 22 自带 10.x）。
- 仓库 secret `NPM_TOKEN` 已不再被任何 job 读取，可删除。
- 启用后发布自动附带 provenance，无需 `--provenance`。
- 失败症状对照：`E404 PUT ... Not found` = trusted publisher 未配置 / 仓库或 workflow 文件名不匹配；`403 EOTP` = 包发布策略仍要求 2FA token。

**补发已发布版本**（如某版本 Release 已存在但 npm 漏发）：

```bash
# 触发 workflow_dispatch，仅 npm-publish 执行（frontend 等构建链被跳过）
gh workflow run release.yml --repo GDWhisper/OmniTerm -f version=0.2.2
gh run watch <run-id> --repo GDWhisper/OmniTerm   # 观察发布结果
```

**本地验证 staging（可选，发布前自检）**：

```bash
gh release download vX.Y.Z --repo GDWhisper/OmniTerm --pattern 'omniterm-*' --dir /tmp/otassets
./scripts/npm-prepare.sh X.Y.Z /tmp/otassets /tmp/otnpm
# 检查 /tmp/otnpm/main/package.json 含 4 个精确锁定 optionalDependencies
# 检查 /tmp/otnpm/main/ 含 shim.js + postinstall.js（npm 主包内容）
# 检查 /tmp/otnpm/platform/*/bin/omniterm(.exe) 可执行
```

> `npm-package/package.json` 只维护主包 version（由 `bump-version.sh` 同步），**不含 optionalDependencies**——后者与平台包 package.json 均由 `scripts/npm-prepare.sh` 在发布时注入生成，避免 4 份文件的版本漂移。

### Step 10：验证

| 方式 | 验证命令 |
|------|---------|
| GitHub Release | 打开 `https://github.com/GDWhisper/OmniTerm/releases` 确认 binary 已上传 |
| crates.io | `cargo install omniterm && omniterm --version` |
| npm | `npm install -g @gdwhisper/omniterm && omniterm --version` |
| Shell | `curl -fsSL https://raw.githubusercontent.com/GDWhisper/OmniTerm/main/install.sh \| bash` |
| Docker | `docker run -p 9077:9077 ghcr.io/GDWhisper/OmniTerm:v0.2.0` |

---

## 同步 vs 发布（两个独立操作）

| 操作 | 命令 | 说明 |
|------|------|------|
| 同步 main | `./scripts/sync-main.sh` | 日常操作，只更新 main 代码，不打 tag |
| 发布新版本 | `./scripts/sync-main.sh` + `git tag` + `git push public` + `cargo publish`（npm 由 CI 自动发布） | 正式发布，需要用户确认 |

---

## 黑名单说明

sync 脚本自动排除以下文件（开发文档不进入公开仓）：

```
docs/
openspec/
.superpowers/
.pi/
.qoder/
AGENTS.md
CLAUDE.md
PROGRESS.md
```

如需维护公开版 AGENTS.md，创建 `scripts/public-agents.md` 并修改 sync 脚本添加替换逻辑。

---

## 常见问题

### Windows 用户报 `migration N was previously applied but has been modified`（npm 版）

**背景**：npm Windows 平台包由 CI 在 `windows-latest` runner 构建，git 默认 `autocrlf=true` 会把 `migrations/*.sql` 转成 CRLF，导致内嵌 checksum 与 crates.io 包（LF）不一致。数据库由 LF 版（cargo）初始化后，npm 版启动即报此错；`cargo install` 同机正常。已在 `.gitattributes` 强制 `eol=lf` 并从新版本起生效。

**用户侧解困**：等修复版发布后重装 npm 包；立即要用则改用 `cargo install omniterm`（LF，正常）。**勿删库**（`~/.omniterm/omniterm.db` 重建会丢数据），除非确认无需保留会话/聊天历史。

### CI frontend 失败：`No pnpm version is specified`

CI 中 `pnpm/action-setup@v4` 的 `version` 字段缺失。确认 `.github/workflows/release.yml` 中有：
```yaml
- uses: pnpm/action-setup@v4
  with:
    version: 10
```

### CI frontend 失败：`ERR_PNPM_OUTDATED_LOCKFILE`

`pnpm-lock.yaml` 和 `package.json` 不一致时，CI 使用 `--no-frozen-lockfile` 避免此问题。本地 pnpm 10 存在 bug 不会自动更新锁文件，如遇此问题需手动修复锁文件或删掉 node_modules 重装。

### CI Docker 失败：`cargo build --release` OOM

Docker 不再从源码编译，改为复用 CI 已构建的 `linux-x86_64` binary。Dockerfile 在 CI 中使用 `Dockerfile.release`（只 COPY 不编译）。

### Docker 镜像启动报 `GLIBC_2.39 not found`（基础镜像 glibc 低于构建端）

**根因**：`Dockerfile.release` 只 COPY CI 构建的 binary，镜像能跑的前提是**基础镜像 glibc ≥ 构建 runner glibc**。CI linux-x86_64 曾在 ubuntu-latest（24.04，glibc 2.39）构建而基础镜像是 debian bookworm（2.36），v0.2.24/v0.2.25 的镜像启动即崩。**v0.2.25 已修**：基础镜像换 `ubuntu:24.04` + runner 钉 `ubuntu-24.04`（两者成对，升级勿只改一边；`ubuntu-latest` 2026-10-19 迁 26 后不钉会复发）。

**排查手法**：宿主上 `readelf --version-info <binary> | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1` 取二进制 glibc 门槛，与 `docker run --rm <image> ldd --version` 对比。判定镜像坏没坏：`docker run --rm <image> ./omniterm --version`（镜像 CMD 是 `./omniterm start`，直接传 `--version` 会覆盖 CMD 而报 docker CLI 错）。

### npm publish 403：`You do not have permission to publish "omniterm"`

包名已被占用。当前使用 scoped 包 `@gdwhisper/omniterm`。

### npm publish 403 EOTP / `cannot publish over previously published version`

- **EOTP（要求一次性密码）/ E404**：已改为 Trusted Publishing（OIDC）。`E404 PUT ... Not found` = 该包未配置 trusted publisher，或仓库 / `release.yml` 文件名与 npmjs 上绑定不一致；`403 EOTP` = 包发布策略仍要求 2FA token。核对 npmjs.com 上 5 个包的 Publishing access 与 trusted publisher 绑定后再补发。
- **新增新包名（OIDC 无法创建）**：trusted publisher 只能绑定**已存在**的包，OIDC 不能创建全新包名。要新增平台包必须先用一次性 granular token 手工 `npm publish` 首发一次，之后再到 npmjs 配置该包的 trusted publisher，或改名复用已有包。
- **cannot publish over previously published version**：该版本已发布。`npm-publish` job 已做 `npm view` 幂等跳过，正常不会触发；若手动 `npm publish` 撞车，说明版本号未 bump。
- **npm 版本号被烧（发布后删除，版本号 immutable）**：v0.2.14 中止发布时 5 个包（主包 + 4 平台包）已发布又删除，`time` 元数据里留下该版本时间戳但 `versions` 里没有——**npm 不允许重发同名版本**，`npm view` 幂等检查对已删版本返回 404 拦不住 publish，CI 报 `Cannot publish over previously published version`。**判定**：`curl https://registry.npmjs.org/@gdwhisper/<pkg> | jq '.time["0.2.14"]'` 有值但 `.versions` 无 → 版本号已烧，必须 bump 新版本号重发（npm 渠道可用 `X.Y.Z-fix` 形式作为独立版本号跳过冲突，但它是 pre-release，`cargo install` 默认不选中）。**教训：中止发布时如需撤回 npm，只能删除「刚发布且 24h 内、且不是唯一版本」的版本，且删除即烧号**——中止发布前先确认 npm 是否已发出，发出则后续只能换版本号。

### Step 10 验证时 npm 平台子包报 404（镜像滞后，非发布失败）

发布后在本机跑 `npm view @gdwhisper/omniterm-<plat>@<ver> version` 或 `npm install -g @gdwhisper/omniterm@<ver>` 报 404 / 主包装上了但平台子包没有，容易误判成「CI 漏发平台包」。**先确认查的是哪个 registry**：开发机 `~/.npmrc` 常指向镜像（如 `registry.npmmirror.com`），镜像对**新发布版本**的同步有分钟到小时级滞后，且各包独立滞后——实测 v0.2.20 出现过主包已同步、4 个平台包 404，且同一平台包多次查询结果在 200/404 间抖动。

**判定（两步，绕开镜像）：**

```bash
# 1) 直查 npmjs 官方的 per-version 端点，期望全部 200
for p in linux-x64 linux-arm64 darwin-arm64 win32-x64; do
  printf "%-14s " "$p"
  curl -fsSL -m 20 "https://registry.npmjs.org/@gdwhisper%2Fomniterm-$p/<ver>" -o /dev/null -w "HTTP %{http_code}\n"
done
# 2) 真装一次：确认平台包被解析、内嵌 binary 报对版本
cd $(mktemp -d) && npm init -y >/dev/null
npm install @gdwhisper/omniterm@<ver> --ignore-scripts --registry=https://registry.npmjs.org
ls node_modules/@gdwhisper/ && ./node_modules/@gdwhisper/omniterm-<本机 plat>/bin/omniterm --version
```

官方源 200 且 `+ @gdwhisper/omniterm-<plat>@<ver>` 出现在 CI 的 `npm-publish` job 日志里 → 发布已成功，镜像等待同步即可，**不要重跑发布或改版本号**。反之若官方源也 404，才按上方「版本号被烧」/`workflow_dispatch` 补发路径处理。

> 主包的 `optionalDependencies` 是精确锁定，平台包缺失时 npm 会**静默跳过**（optional 语义），只 `added 1 package` 而不报错——所以「装上主包 ≠ 拿到可执行二进制」，验证必须看 `@gdwhisper/` 目录下有没有平台子包。

### ci.yml 红灯但 tag 已推送（新公告 / flaky 测试）

`audit`（cargo-deny）会因**新发布的 RUSTSEC 公告**突然红灯，`rust` 会因**既有 flaky 测试**偶发红灯——两者都可能在 tag 推送后才暴露。按三步处置：

1. **定性质**（三条缺一不可）：红灯文件是否在本版 `git log v<上一版本>..main` 内（不在 → 非本版引入）；本地全量 `cargo test --workspace` 是否通过；重跑是否同点失败。全部指向外部公告 / flaky，才可考虑继续发布。
2. **查渠道是否已落地**：`gh run view <release-run-id> --json jobs`——`github-release` 一旦 success，`npm-publish` 与 `docker` 会紧接着自动执行，**npm 与 Docker 已经发出**。
3. **决策（必须经用户确认）**：
   - 新公告 → 修法只有 `cargo update -p <crate>` 升到修复版，或短期在 `deny.toml` 的 `[advisories]` ignore 登记 id（附理由注释）。两者都是新提交，与已推送 tag 冲突。
   - 跳过 crates.io 会造成渠道不一致（v0.2.17 教训：GitHub 与 npm 已发、crates 漏发）；而 `cargo install` 默认不读 `Cargo.lock`，用户侧会解析到已修复的传递依赖版本 → **通常选「照发 crates.io + 下一版修依赖」**。
   - flaky → 必须修测试根因（见 `docs/dev/debug-patterns/investigation.md` 手法 11「测试-时序耦合」），**不得用加长 sleep 掩盖**。

**禁止**：为让 CI 变绿而修改/移动已推送的 tag（已发布产物会与 tag 内容不一致）；删除远端 tag（Release 会转 draft，见下节）。

**唯一例外（2026-09-22 v0.2.24 勘误）**：tag 推出后发现**阻塞性构建失败**（实例：`agent_proc` 的 pid 捕获门控写 `unix && linux` 而调用点门控是 `unix`，macOS job 必然 E0425；本地/CI 全是 Linux 从未暴露），且修复必须改 tag 内容时——若 **Release 未创建、npm/Docker 未发布、crates.io 未 publish**（`github-release` 之前失败即零产物），上述两条禁令的理由（产物与 tag 不一致、Release 转 draft）均不成立，**经用户确认**可删除并重推同名 tag。零产物之外的任何情形仍一律禁止。前置教训：判断 release run 结论**勿用 `gh run watch ... | tail` 的管道退出码**（tail 恒 0，会把 failure 当成功，本次实测）——用 `gh run view <id> --json conclusion` 或先落文件再判 `$?`。

### 公共仓 tag 误推送到私有仓

每次推 tag 前先确认 remote：
```bash
git remote -v
# public → https://github.com/GDWhisper/OmniTerm.git
# origin → https://github.com/GDWhisper/OmniTerm-dev.git
```

### main 独有提交被 sync 静默覆盖（配置漂移）

发布相关配置（release.yml、模板等）若直接提交在 main 上而未回流 dev，会造成 dev/main 漂移：`sync-main.sh` 对合并冲突的非黑名单文件**无条件接受 dev 版本**，main 独有改动会被静默回退。实例：release-notes 机制（`body_path` + 模板）曾只提交在 main（`1b43016`），dev 的 release.yml 长期停留旧版 `generate_release_notes`，2026-07-29 才在 dev 重放对齐。

**守则：**
- 所有代码/CI 配置改动**一律先改 dev**，经 `sync-main.sh` 流向 main；main 上只允许发布时产生的内容（如 `release-notes.md`）
- 若历史上已有 main 独有改动，在 dev **重放等价改动**（复制文件/手动改），禁止 main→dev 反向合并（见 `branch-workflows.md` 同步规则）
- 发布前对比：`git -C <main-worktree> log --oneline main --not origin/dev -- .github/ scripts/` 检查 main 是否有未回流的配置提交

### sync 脚本冲突

如果 sync 脚本遇到合并冲突：
1. 脚本会自动 abort 并报错
2. 手动解决冲突后重新执行
3. 或者检查 dev 是否有未提交的变更

### Cargo publish 失败

常见原因：
- **依赖含 git / path 来源**（已实际发生，2026-08-13）：`cargo package` 报 `all dependencies must have a version requirement specified when packaging. dependency 'X' does not specify a version`。补 `version` 也无用——git 依赖的 crate 未发布到 registry 时，用户 `cargo install` 依旧解析失败。当时因 `wezterm-term`（wezterm 工作区内部 crate，从未发布）中止 v0.2.14 发布、撤回 tag 与已发产物。**规则：新增依赖必须来自 crates.io；选型阶段就要把「能否发布」当硬约束**（本例后续处理见 `docs/dev/plans/archive/2026-07-28-pty-engine-implementation.md` D8 v5）。
- 版本号未更新（Cargo.toml 中 version 与已发布版本重复）
- 依赖问题（运行 `cargo publish --dry-run` 检查）
- 元数据缺失（Cargo.toml 缺少 `description`、`license`、`include` 等字段）
- 前端资源未包含（检查 `include` 是否包含 `frontend/dist/**`）

如果版本号错误，只能发布新版本修复（无法删除已发布版本）。

### cargo publish 卡在 Uploading（curl 28 / HTTP 408，v0.2.29 实测）

**症状**：打包与构建校验都过（`Packaged 165 files…`、`Finished dev profile`），死在 `Uploading`，两种报错同源：

- `[28] Timeout was reached (Operation too slow. Less than 10 bytes/sec transferred the last 30 seconds)`——cargo 侧的 10B/s 低速门禁先掐断
- `failed to get a 200 OK response, got 408`，响应头 `server: Heroku` + `via: 1.1 heroku-router`——服务端 router 等不到完整请求体

**重试前先确认「有没有落库」**（决定能不能同号重发）：

```bash
curl -sS -H "User-Agent: release-check" https://crates.io/api/v1/crates/omniterm/<ver>   # 404 = 未落库
```

crates.io 与 npm 的关键差别：**上传失败不烧版本号**，同一版本号可无限重试，只有拿到 200 才算发出（npm 是 immutable，见上方「版本号被烧」）。

**排除包侧原因**：`cargo package --allow-dirty` 通过，且 `curl -X PUT --data-binary @<1.5MB样本> https://crates.io/api/v1/crates/new` 几秒内把 body 传完（返回 4xx 但已读完）→ 判定为**本机出口对 cargo 上传连接节流**，不是包内容、不是凭据问题（token 在 `~/.cargo/credentials.toml`，别读别打印）。

**处置顺序**（v0.2.29 第 5 次才成）：

1. **换代理出口节点后必须走代理重试**——直连不吃 Clash 的节点（除非开 TUN）：`https_proxy=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897 no_proxy=localhost,127.0.0.1,::1 cargo publish --allow-dirty`
2. 同时带 `CARGO_HTTP_MULTIPLEXING=false`（避 h2 复用卡死）+ `CARGO_HTTP_TIMEOUT=600` + `CARGO_HTTP_LOW_SPEED=1`（放宽默认 10B/s 门禁，让慢而持续的上传跑完）
3. 仍失败就停手报用户，**禁止**为发出去手搓 `PUT /api/v1/crates/new` 的 JSON 元数据——依赖表写错会以不可逆的方式进 crate

**渠道不一致可以留着**：GitHub Release / npm / Docker 由 CI 自动发出，cargo 单独补发不影响已上线渠道（用户 `cargo install` 短暂跳不到新版，取舍见 v0.2.17 教训一节）。

### main worktree 残留未完成合并（MERGE_HEAD）

`sync-main.sh` 若曾被中断（如编译失败 / 手动 Ctrl-C），main worktree 会留下 `MERGE_HEAD`，导致后续 `git merge --ff-only` 报「尚未结束您的合并」。

**做法：**
- sync 前先检查：`git -C <main-worktree> status` 看是否有 `MERGE_HEAD` 或 `You have unmerged paths`
- 有残留则先 `git merge --abort`，再用 `git reset --hard origin/main` 把本地 main 对齐远端
- 不要带着半截合并直接跑 sync，否则会污染 main

### public/main 落后于本地 main（non-fast-forward）

`main` 本应由 `sync-main.sh` 从 dev 单向同步，但历史上若有人在 public 仓 main 手动提交过，public/main 会领先本地 main 一个旧提交，push 被拒 `non-fast-forward`。

**根因：** public 仓 main 与同步源（dev）出现分叉；旧提交（如旧版 README 重写）的内容已被 0.1.8 完全覆盖，属历史遗留。

**做法：**
- 先 `git fetch public main`，用 `git log --oneline public/main --not HEAD` 确认 public 独有提交是什么
- 确认本地 main 已包含等价/更新内容后，用 `git push --force-with-lease public main:main` 安全覆盖（`--force-with-lease` 仅在 public/main 未被他人意外改动时才成功，比 `--force` 安全）
- **禁止**在 public 独有提交含有效改动时用强推——务必先 diff 确认其内容已被覆盖

### CHANGELOG 顶部堆积的 `[Unreleased]` 区块

若日常开发把改动随手写进顶部 `[Unreleased]` 而不随版本归档，多个版本后会混成一段时间线矛盾、跨版本的大块（如 06-23 ~ 07-13 混在一起），直接发布会污染新版本条目。

**做法：**
- 发布前用 `git log v<上一版本>..dev --oneline` 取得**权威的本次改动清单**，不依赖 CHANGELOG 里的 `[Unreleased]`
- 以该清单重写顶部 `[X.Y.Z] - YYYY-MM-DD` 条目，删除陈旧的 `[Unreleased]` 堆积块
- 落实「每次发版即时归档」习惯：发版时把 `[Unreleased]` 的内容移到对应版本号下，避免再次堆积
- **反方向同样会漏（0.2.23 实测）**：发版后才写下的条目若被**追加进已发布的 `## [X.Y.Z]` 段**（而不是新起 `[Unreleased]`），照 CHANGELOG 总结 Release notes 就会漏掉这些用户可见改动。发布前固定校验「已发布版本段与该 tag 的 CHANGELOG 逐字一致」：

  ```bash
  sed -n '/^## \[0.2.22\]/,/^## \[0.2.21\]/p' CHANGELOG.md > /tmp/cur-sec.md
  git show v0.2.22:CHANGELOG.md | sed -n '/^## \[0.2.22\]/,/^## \[0.2.21\]/p' > /tmp/rel-sec.md
  diff /tmp/cur-sec.md /tmp/rel-sec.md   # 期望无输出；有差异 = 有发版后追加到旧版本段的条目
  ```

### crates.io 前端资源未入库（`--allow-dirty`）

`frontend/dist` 在 `.gitignore` 中，但 `Cargo.toml` 的 `include` 显式含 `frontend/dist/**`。`cargo publish` 默认拒绝 dirty tree（未提交文件），直接 publish 会失败。

**做法：**
- publish 前确认 `cargo publish --dry-run` 已把 `frontend/dist/**` 打进包
- 用 `cargo publish --allow-dirty` 放行（dist 是构建产物，本就不入库，属既定方案）
- `include` 的 canonical 值（含根级文件，`/` 前缀锚定到包根）：
  ```toml
  include = ["src/**", "frontend/dist/**", "migrations/**", "/build.rs", "/README.md", "/LICENSE.md"]
  ```
  缺 `frontend/dist/**`、`migrations/**`、`src/**` 会导致 `cargo install` 后前端 / 迁移缺失。

**⚠️ node_modules 误打包陷阱（0.1.9 实测）：** `include` 里裸写 `README.md` / `LICENSE.md`（无 `/` 前缀）会按 gitignore 语法在**任意层级**匹配，把 `frontend/node_modules` 下约 1080 个同名文件打进 crate（2.6M/1168 文件）。根级文件**必须加 `/` 前缀**锚定。发布前用 `tar tzf target/package/omniterm-<ver>.crate | grep -c node_modules` 验证为 0。

### crates.io 上传超时（408 / "less than 10 bytes/sec"）

本机国际出口上行只有 ~30–40 KB/s（实测 httpbin PUT 1.6MB：直连 35 KB/s、HTTP 代理 28 KB/s、SOCKS5 39 KB/s），而 crate 压缩后 ~1.6MB，完整上传要约 45–60s。cargo 默认 `CARGO_HTTP_TIMEOUT=30` 会先报 `Timeout was reached (Operation too slow...)`；放大该值后 crates.io 边缘（Heroku/Fastly）等待整个请求体会返回 `HTTP 408`。两种表现都是同一根因：链路慢，不是仓库或凭据问题。

**v0.3.2 实测**：连续 4 次失败（2 次客户端 30s 超时 + 2 次服务端 408），第 6 次（SOCKS5 代理 + `CARGO_HTTP_TIMEOUT=900`）成功——吞吐在 28–40 KB/s 间波动，重试有机会撞上更快的窗口。

**做法：**
1. 失败后先确认 crate 没上去再重试（crates.io 发布是原子的，重复发同一版本只会报 already exists，安全）：
   ```bash
   curl -s -H "User-Agent: <任意>" https://crates.io/api/v1/crates/omniterm/<ver> | grep -q "does not have a version" && echo "未发布，可重试"
   ```
2. 重试时同时放大客户端超时并走 SOCKS5（实测三者中最快）：
   ```bash
   https_proxy=socks5h://127.0.0.1:7897 http_proxy=socks5h://127.0.0.1:7897 \
     CARGO_HTTP_TIMEOUT=900 cargo publish --allow-dirty
   ```
3. 连续多次 408 仍上不去 → 换网络（如让 CI 或用户在网络更好的机器上发），不要改 tag 或版本号。

### GitHub Release notes 缺少用户友好总结

`release.yml` 用 `body_path: .github/release-notes.md` 读取发布说明。若打 tag 前没生成该文件（见 Step 6），CI 会失败；若只是内容敷衍，Release 页就只剩骨架无亮点。

**做法：**
- 打 tag **前**先按 Step 6 用 `.github/release-notes-template.md` 生成并填好亮点，推送到 public main
- 已发布但内容不理想，用 `gh release edit vX.Y.Z --notes-file notes.md` 补救（新功能 / 重要修复 / 工程改进 / 安装升级指引）

---

## 踩坑方法论

### 1. 验证范围 = 发布范围

**本地能验证的 ≠ CI 会验证的。** CI 会构建多个平台、运行测试、检查 lint。本地验证只是子集。

**做法：**
- 发布前查看 CI workflow，列出所有验证步骤
- 本地能跑的全部跑一遍
- 本地跑不了的（如 Windows 编译），明确交给用户验证

### 2. 变更影响 = 所有引用点

**改了类型/接口，不只是改定义处。** 测试 mock、序列化、前端类型定义都是引用点。

**做法：**
- 改了 struct/interface，搜索所有使用点
- 特别关注：测试文件、mock 数据、序列化/反序列化
- 新增字段要有默认值或可选，避免破坏现有代码

### 3. 发布产物 = 代码 + 元数据 + 文档

**代码编译通过不等于发布就绪。** Cargo.toml、README、CHANGELOG 都是发布产物的一部分。

**做法：**
- Cargo.toml 检查：name、version、description、license、repository、readme、include（含 `/LICENSE.md`）
- README 检查：README.md（英文，默认）与 README_ZH.md（中文）内容同步、安装方式准确
- LICENSE.md 检查：与 Cargo.toml `license` 字段一致（当前 FSL-1.1-MIT）
- CHANGELOG 检查：版本号、日期、内容完整

### 4. 环境差异 = 提前识别

**本地环境 ≠ CI 环境。** Shell 行为、平台 API、依赖版本都可能不同。

**做法：**
- CI 用什么 shell，本地就用什么 shell 测试
- 平台特定代码用 `#[cfg]` 保护，并提供替代实现
- 依赖版本锁定或明确使用 `--no-frozen-lockfile`

### 5. 发布前清理 = 发布产物的一部分

**CHANGELOG 与 git 历史是发布产物的真相源，不是草稿纸。** 顶部 `[Unreleased]` 堆积、main worktree 残留合并、public/main 分叉，都会在发布时突然爆雷。

**做法：**
- 发布前固定三查：`git status`（无残留合并 / 干净树）→ `git fetch` 对比 main 与 public/main（无意外分叉）→ `git log v<上一版本>..dev`（本次改动权威清单）
- CHANGELOG 以 git log 为准重写，不信任历史 `[Unreleased]` 区块
- 把「清理」当作发布步骤而非事后补救，写进发布检查清单

---

## 平台映射表

install.sh / install.ps1 的 OS/架构 → Release 资产名，以及 npm 平台子包名映射：

| 用户环境 | Release 资产名 | npm 平台子包 |
|----------|--------------|-------------|
| Linux x86_64 | `omniterm-linux-x86_64` | `@gdwhisper/omniterm-linux-x64` |
| Linux aarch64 | `omniterm-linux-aarch64` | `@gdwhisper/omniterm-linux-arm64` |
| macOS Apple Silicon | `omniterm-macos-aarch64` | `@gdwhisper/omniterm-darwin-arm64` |
| Windows x86_64 | `omniterm-windows-x86_64.zip` | `@gdwhisper/omniterm-win32-x64` |
| macOS Intel | 不支持（提示用户换 Apple Silicon） | — |

> 资产名 ↔ npm 平台名的映射同时定义在 `scripts/npm-prepare.sh` 的 `asset_for()`。
