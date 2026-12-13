use anyhow::{Context, Result, bail};
use clap::Parser;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// npm 包名的单一真源（宏形式以便 `concat!` 编译期拼接 spec）。
macro_rules! npm_package {
    () => {
        "@gdwhisper/omniterm"
    };
}
const CRATE_NAME: &str = "omniterm";
/// npm 官方源。用户配置的 registry 常是国内镜像（npmmirror 等），其同步是**逐包异步**
/// 的——主包已同步、某个平台包（optionalDependencies 分发二进制）仍停留在旧版本时，
/// npm 会把缺失版本的 optional dep 静默跳过（`placeDep ... @pkg@` 空版本 → `REMOVE`）
/// 并以 0 退出，装完只剩一个没有二进制的壳。官方源永远先于镜像完整，用于自愈重试。
const OFFICIAL_NPM_REGISTRY: &str = "https://registry.npmjs.org";
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const USER_AGENT: &str = concat!("omniterm-update/", env!("CARGO_PKG_VERSION"));
/// 更新资产下载上限：体积由 GitHub 侧决定，不由本项目控制，不设上限时异常/伪造
/// 资产会把整个进程内存拉满（性能红线 P1）。真实产物为 20–40MB 量级。
const MAX_UPDATE_DOWNLOAD_BYTES: u64 = 128 * 1024 * 1024;

/// 自重启的 exec 参数剥离 `-d/--daemonize`：当前进程若原为 daemon，exec 后
/// 已在无终端环境，无需再次 daemonize（重复 double-fork 只会让 PID 漂移，
/// 白白引入 pid 文件迁移问题）。剥离后新进程以前台模式续跑，stdout/stderr
/// 仍指向原 log fd（exec 保留非 CLOEXEC fd），行为与 daemon 一致。
fn strip_daemon_flag(args: &[std::ffi::OsString]) -> Vec<std::ffi::OsString> {
    args.iter()
        .filter(|a| a.as_os_str() != "-d" && a.as_os_str() != "--daemonize")
        .cloned()
        .collect()
}

/// 为前端手动重启提示组装**忠实复现本进程启动形态**的重启命令
/// （`omniterm stop [--db X] && omniterm start [-d] <原参数...>`）。
/// 不能盲目提示 `omniterm stop && omniterm start`：自定义参数启动的实例
/// （`-H 0.0.0.0`、`--db` 等）照抄会丢参——轻则连错库，重则只绑 127.0.0.1
/// 断掉远程接入。规则：
/// - daemon 态补 `-d`（exec 自重启会剥离 argv 里的它，但进程仍是 daemon，
///   提示的命令复制粘贴后须维持后台形态）；
/// - `stop` 同步携带 `--db`（stop 靠 db 派生的 pid 文件定位进程，缺参会停错）；
/// - `--jwt-secret` 值脱敏——密钥材料不得经 API 回显；
/// - 含空白/引号的参数用双引号包裹（sh / cmd / PowerShell 通用）。
pub(crate) fn restart_command(argv: &[std::ffi::OsString], daemonized: bool) -> String {
    // npm 渠道的 argv[0] 是 node_modules 深处的原生二进制绝对路径，升级
    // （npm 把旧包目录 retire+delete）后随时可能失效。提示命令面向用户 shell
    // 回显，这类路径一律归一为 PATH 上的全局 shim `omniterm`，保证复制粘贴可用。
    let bin = argv
        .first()
        .map(|a| a.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .map(|s| if s.contains("node_modules") { "omniterm".to_string() } else { quote_arg(&s) })
        .unwrap_or_else(|| "omniterm".to_string());
    // 服务端进程仅由 `start` 拉起；argv[1] 异常时保守地把全部参数当 start 参数回显
    let tail: &[std::ffi::OsString] = if argv.get(1).is_some_and(|a| a.as_os_str() == "start") {
        &argv[2..]
    } else {
        &argv[argv.len().min(1)..]
    };
    let tail = strip_daemon_flag(tail);

    let mut start_args: Vec<String> = Vec::with_capacity(tail.len() + 1);
    if daemonized {
        start_args.push("-d".to_string());
    }
    let mut stop_db: Option<String> = None;
    let mut iter = tail.iter();
    while let Some(arg) = iter.next() {
        let s = arg.to_string_lossy().into_owned();
        if s == "--db" {
            let val = iter.next().map(|v| v.to_string_lossy().into_owned()).unwrap_or_default();
            stop_db = Some(val.clone());
            start_args.push(format!("--db {}", quote_arg(&val)));
            continue;
        }
        if let Some(val) = s.strip_prefix("--db=") {
            stop_db = Some(val.to_string());
            start_args.push(quote_arg(&s));
            continue;
        }
        if s == "--jwt-secret" {
            iter.next();
            start_args.push("--jwt-secret <redacted>".to_string());
            continue;
        }
        if s.starts_with("--jwt-secret=") {
            start_args.push("--jwt-secret=<redacted>".to_string());
            continue;
        }
        start_args.push(quote_arg(&s));
    }
    let stop = match &stop_db {
        Some(db) => format!("{bin} stop --db {}", quote_arg(db)),
        None => format!("{bin} stop"),
    };
    format!(
        "{stop} && {bin} start{}",
        if start_args.is_empty() { String::new() } else { format!(" {}", start_args.join(" ")) }
    )
}

fn quote_arg(s: &str) -> String {
    if s.chars().any(|c| c.is_whitespace() || c == '"') {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

/// 是否运行在容器环境（Docker 等）。容器内自更新替换的二进制在容器重启后会
/// 还原为镜像旧版，属无效更新——Web 端据此禁用一键升级并提示重新拉取镜像。
/// 用 `/.dockerenv`（Docker 官方标记）为主判据，cgroup 特征兜底其他运行时
/// （podman/containerd）；未命中的容器环境视为普通安装（可更新但不持久，用户自担）。
pub(crate) fn in_container() -> bool {
    if Path::new("/.dockerenv").exists() {
        return true;
    }
    #[cfg(target_os = "linux")]
    if let Ok(cg) = std::fs::read_to_string("/proc/1/cgroup") {
        return ["docker", "containerd", "libpod"].iter().any(|k| cg.contains(k));
    }
    false
}

#[derive(Parser)]
pub struct UpdateArgs {
    /// 只检查是否有新版本，不执行更新
    #[arg(long)]
    check: bool,
}

#[derive(Debug, PartialEq, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Channel {
    Npm,
    Cargo,
    GithubRelease,
}

#[derive(Deserialize)]
pub(crate) struct ReleaseAsset {
    name: String,
    browser_download_url: String,
    digest: Option<String>,
}

#[derive(Deserialize)]
struct ReleaseInfo {
    tag_name: String,
    assets: Vec<ReleaseAsset>,
}

pub(crate) struct LatestRelease {
    pub(crate) version: Version,
    assets: Vec<ReleaseAsset>,
}

impl LatestRelease {
    /// 只有版本号、没有 assets 的探测结果（渠道降级源专用）。自更新路径需要
    /// assets 时必须拿到明确错误，不能拿空列表装出误导性的 "No release asset"。
    pub(crate) fn version_only(version: Version) -> Self {
        Self { version, assets: Vec::new() }
    }
}

fn repo_slug() -> &'static str {
    env!("CARGO_PKG_REPOSITORY").trim_start_matches("https://github.com/")
}

/// Linux `/proc/self/exe` 对已 unlink/rename 走的文件带字面 ` (deleted)` 后缀，
/// `std::env::current_exe()` 原样带回、不剥离。Windows 无此后缀（剥离是无害空操作）。
const DELETED_SUFFIX: &str = " (deleted)";

/// 把「运行中二进制已被 npm reify retire」造成的死路径复活为 **live 安装路径**。
///
/// npm 升级时 reify 先把旧包目录 rename 成 `.omniterm-<hash>` 之类的 staging 目录
/// （retire），新包就位后删掉 staging——运行中的进程 /proc/self/exe 因此指向
/// `staging (deleted)` 死路径，exec 必 ENOENT。npm 同时在**原路径重建包目录**，
/// 故 live 路径 = 把 staging 组件替换回其宿主目录名（`.omniterm-K1Ah91fh`
/// → `omniterm`）。复活结果必须真实存在，否则返回 None（调用方保持原死路径，
/// 渠道判定只依赖路径组成，不受影响）。
/// 非 npm 形态的死路径（未 retire 的单纯删除、github_release rename-in-place）
/// 不匹配 staging 形状，原样返回 None，由 `relaunch` 的存在性预检报错。
fn revive_dead_exe(exe: &Path) -> Option<PathBuf> {
    let raw = exe.to_string_lossy();
    let trimmed = raw.strip_suffix(DELETED_SUFFIX).unwrap_or(&raw);
    let candidate = Path::new(trimmed);
    if candidate.exists() {
        return Some(candidate.to_path_buf());
    }
    let comps: Vec<std::ffi::OsString> =
        candidate.components().map(|c| c.as_os_str().to_owned()).collect();
    // npm 渠道守卫：retire staging 只可能出现在 node_modules 安装树内
    if !comps.iter().any(|c| c == "node_modules") {
        return None;
    }
    for (i, comp) in comps.iter().enumerate() {
        // staging 形状：`.` + 宿主名 + `-` + hash（npm reify retire 命名）
        let name = comp.to_string_lossy();
        let Some(rest) = name.strip_prefix('.') else { continue };
        let Some(dash) = rest.rfind('-') else { continue };
        let owner = &rest[..dash];
        if owner.is_empty() || owner.contains('.') || owner.contains('/') {
            continue;
        }
        let mut revived = PathBuf::new();
        for (j, c) in comps.iter().enumerate() {
            revived.push(if j == i { std::ffi::OsStr::new(owner) } else { c.as_os_str() });
        }
        if revived.exists() {
            return Some(revived);
        }
    }
    None
}

pub(crate) fn current_exe_channel() -> Result<(PathBuf, Channel)> {
    let exe = std::env::current_exe().context("failed to locate current executable")?;
    // npm 升级会把旧包目录 retire 后删除，运行中进程的 /proc/self/exe 此后是
    // 带 "(deleted)" 后缀的死路径，canonicalize 必然 ENOENT。渠道判定只依赖
    // 路径组成（node_modules / CARGO_HOME），死路径照样可判——但 exec 自重启
    // 等真实文件访问必须拿到 live 路径：先尝试按 npm retire staging 形状复活
    // （同一路径已被 npm 重建为新包），复活不了才回退原始路径，保住
    // /system/version 的渠道识别与 restart_command 链路（否则一键升级
    // 入口整个 500，升级徽标消失，用户连重试入口都没有）。
    let exe = exe.canonicalize().unwrap_or_else(|_| revive_dead_exe(&exe).unwrap_or(exe));
    let channel = detect_channel(
        &exe,
        std::env::var_os("CARGO_HOME").map(PathBuf::from).as_deref(),
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .as_deref(),
    );
    Ok((exe, channel))
}

pub async fn run(args: UpdateArgs) -> Result<()> {
    let current = Version::parse(env!("CARGO_PKG_VERSION"))?;
    eprintln!("Checking for updates... (current: v{current})");

    let release = fetch_latest().await?;
    match release.version.cmp(&current) {
        Ordering::Equal => {
            eprintln!("Already up to date (v{current}).");
            return Ok(());
        }
        Ordering::Less => {
            eprintln!(
                "Current version v{current} is newer than the latest release v{} (development build?). Nothing to do.",
                release.version
            );
            return Ok(());
        }
        Ordering::Greater => {}
    }

    let (exe, channel) = current_exe_channel()?;

    eprintln!("New version available: v{current} -> v{} (channel: {channel:?})", release.version);
    if args.check {
        return Ok(());
    }

    match channel {
        Channel::Npm => {
            let args = npm_upgrade_args(&exe);
            let program = resolve_program("npm").with_context(|| {
                "the binary appears to be npm-managed but npm is unavailable. Update manually or reinstall via install.sh."
            })?;
            eprintln!("Detected npm installation. Running: npm {}", args.join(" "));
            delegate(&program, "npm", &args).await?;
            // Windows 上 npm 升级本包必伴 cleanup EPERM warn，但那是成功路径：npm 先把旧
            // 包目录 rename 为 `.omniterm-<hash>`（retire）再装新的，最后删 retire 目录时因
            // 里面的 omniterm.exe 正被本进程/服务器进程持有而 unlink 失败。退出码仍为 0，
            // 不加这句用户会把成功误读为失败。
            if cfg!(windows) {
                eprintln!(
                    "Note: any 'npm warn cleanup ... EPERM ... unlink omniterm.exe' above is harmless. \
                     npm moved the old binary aside and a running omniterm process still holds it; \
                     the new version is already installed."
                );
            }
            eprintln!(
                "Run 'omniterm --version' to verify — the npm package may lag behind the GitHub release."
            );
            eprintln!(
                "If a server is running, restart it to pick up the new version: omniterm stop && omniterm start"
            );
            Ok(())
        }
        Channel::Cargo => {
            eprintln!(
                "Detected cargo installation. Running: cargo install {CRATE_NAME}\n\
                 This will recompile from source (may take several minutes). For a prebuilt binary, reinstall via install.sh."
            );
            let program = resolve_program("cargo").with_context(|| {
                "the binary appears to be cargo-managed but cargo is unavailable. Update manually or reinstall via install.sh."
            })?;
            delegate(&program, "cargo", &["install", CRATE_NAME]).await
        }
        Channel::GithubRelease => {
            self_replace(&exe, &release).await?;
            eprintln!(
                "Updated omniterm v{current} -> v{}. Restart any running server (omniterm stop && omniterm start) to use the new version.",
                release.version
            );
            Ok(())
        }
    }
}

fn detect_channel(exe: &Path, cargo_home: Option<&Path>, home: Option<&Path>) -> Channel {
    if exe.components().any(|c| c.as_os_str() == "node_modules") {
        return Channel::Npm;
    }
    let cargo_bin =
        cargo_home.map(|h| h.join("bin")).or_else(|| home.map(|h| h.join(".cargo").join("bin")));
    if let Some(bin) = cargo_bin
        && exe.parent() == Some(bin.as_path())
    {
        return Channel::Cargo;
    }
    Channel::GithubRelease
}

fn asset_name() -> Result<&'static str> {
    if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Ok("omniterm-linux-x86_64")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Ok("omniterm-linux-aarch64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Ok("omniterm-macos-aarch64")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Ok("omniterm-windows-x86_64.zip")
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        Ok("omniterm-windows-aarch64.zip")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        bail!("macOS Intel is not supported.")
    } else {
        bail!("No release asset for this platform. See https://github.com/{}/releases", repo_slug())
    }
}

/// 规范化并选取 GitHub token：空串/纯空白视为未设置，`GH_TOKEN` 优先。
fn pick_github_token(gh: Option<String>, github: Option<String>) -> Option<String> {
    let normalize =
        |raw: Option<String>| raw.map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    normalize(gh).or_else(|| normalize(github))
}

/// 每次请求现读 `GH_TOKEN` → `GITHUB_TOKEN`，只在本次请求使用、不落盘。
fn github_token() -> Option<String> {
    let [gh, github] = crate::GITHUB_TOKEN_ENV_VARS.map(|key| std::env::var(key).ok());
    pick_github_token(gh, github)
}

pub(crate) async fn fetch_latest() -> Result<LatestRelease> {
    let client = reqwest::Client::builder().timeout(HTTP_TIMEOUT).build()?;
    let url = format!("https://api.github.com/repos/{}/releases/latest", repo_slug());
    // token 缺失时保持匿名（60 次/时/IP）；有效 token 单独计额（5000 次/时）。
    // 401/403/额度耗尽与网络错误同等对待——调用方按渠道降级，不因认证失败断链。
    let token = github_token();
    let mut request = client
        .get(&url)
        .header("User-Agent", USER_AGENT)
        .header("Accept", "application/vnd.github+json");
    if let Some(token) = token.as_deref() {
        request = request.bearer_auth(token);
    }
    let resp = request.send().await.with_context(|| {
        format!(
            "failed to reach GitHub API. You can update manually: curl -fsSL https://raw.githubusercontent.com/{}/main/install.sh | bash",
            repo_slug()
        )
    })?;
    match resp.status() {
        reqwest::StatusCode::UNAUTHORIZED => bail!(
            "GitHub API rejected the {}. Check that the token is valid and has not expired.",
            if token.is_some() {
                "configured token (401)"
            } else {
                "unauthenticated request (401)"
            }
        ),
        reqwest::StatusCode::FORBIDDEN => {
            // 403 既可能是额度耗尽，也可能是 token 权限不足；仅前者按限流报错，
            // 两者都会由调用方走渠道降级。
            let rate_limited = resp
                .headers()
                .get("x-ratelimit-remaining")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.trim() == "0");
            if rate_limited {
                bail!("GitHub API rate limit reached. Try again later.");
            }
            bail!("GitHub API access forbidden (403). If a token is configured, check its scopes.");
        }
        reqwest::StatusCode::TOO_MANY_REQUESTS => {
            bail!("GitHub API rate limit reached. Try again later.");
        }
        _ => {}
    }
    let info: ReleaseInfo = resp
        .error_for_status()
        .context("GitHub API returned an error")?
        .json()
        .await
        .context("failed to parse GitHub API response")?;
    let version = Version::parse(info.tag_name.trim_start_matches('v'))
        .with_context(|| format!("unexpected release tag: {}", info.tag_name))?;
    Ok(LatestRelease { version, assets: info.assets })
}

/// GitHub API 主源失败（匿名配额 403 / 不可达）时的**版本探测降级源**：按安装渠道
/// 查该渠道自己的版本源。三者都不受 GitHub 匿名配额（60 次/时/IP，共享出口 IP
/// 常被陌生流量耗尽）限制：
/// - npm → registry.npmjs.org 主包 `dist-tags.latest`（官方源，先于国内镜像）
/// - cargo → crates.io packument `versions[0].num`（最新 stable）
/// - github_release → GitHub releases 页 302 `Location` 的 tag（HTML 端点不占 API 配额）
///
/// 只回答「最新版本号」，**不带 assets**：探测路径（`/system/version` 的
/// `update_available`）只需要版本号；自更新路径需要 assets 时会走 fresh 主源查询，
/// 拿不到就明确报错，而不是拿空 assets 装出误导性的 "No release asset"。
pub(crate) async fn fetch_latest_version(channel: Channel) -> Result<Version> {
    let client = reqwest::Client::builder().timeout(HTTP_TIMEOUT).build()?;
    match channel {
        Channel::Npm => {
            // scope 分隔符必须转义：`@gdwhisper/omniterm` 裸斜杠会被 URL 解析成两级路径
            let spec = npm_package!().replace('/', "%2F");
            let url = format!("{OFFICIAL_NPM_REGISTRY}/{spec}");
            let body = client
                .get(&url)
                .header("User-Agent", USER_AGENT)
                .send()
                .await
                .with_context(|| format!("failed to reach npm registry ({url})"))?
                .error_for_status()
                .context("npm registry returned an error")?
                .text()
                .await
                .context("failed to read npm registry response")?;
            parse_npm_dist_tag(&body)
        }
        Channel::Cargo => {
            let url = format!("https://crates.io/api/v1/crates/{CRATE_NAME}");
            let body = client
                .get(&url)
                .header("User-Agent", USER_AGENT)
                .send()
                .await
                .with_context(|| format!("failed to reach crates.io ({url})"))?
                .error_for_status()
                .context("crates.io returned an error")?
                .text()
                .await
                .context("failed to read crates.io response")?;
            parse_crates_newest(&body)
        }
        Channel::GithubRelease => {
            let url = format!("https://github.com/{}/releases/latest", repo_slug());
            // 要读 Location 拿 tag，不能跟随重定向——重定向策略在 client 上设
            let client = reqwest::Client::builder()
                .timeout(HTTP_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()?;
            let resp = client
                .get(&url)
                .header("User-Agent", USER_AGENT)
                .send()
                .await
                .with_context(|| format!("failed to reach GitHub releases page ({url})"))?;
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .with_context(|| "GitHub releases page did not redirect to a tag")?
                .to_str()
                .context("non-ascii Location header")?;
            parse_github_tag_location(location)
        }
    }
}

/// npm packument → `dist-tags.latest`。
fn parse_npm_dist_tag(body: &str) -> Result<Version> {
    let value: serde_json::Value =
        serde_json::from_str(body).context("failed to parse npm registry response")?;
    let tag = value
        .pointer("/dist-tags/latest")
        .and_then(|t| t.as_str())
        .with_context(|| "npm registry response has no dist-tags.latest")?;
    Version::parse(tag).with_context(|| format!("unexpected npm dist-tag: {tag}"))
}

/// crates.io packument → `versions[0].num`（接口按最新stable 优先排序）。
fn parse_crates_newest(body: &str) -> Result<Version> {
    let value: serde_json::Value =
        serde_json::from_str(body).context("failed to parse crates.io response")?;
    let num = value
        .pointer("/versions/0/num")
        .and_then(|t| t.as_str())
        .with_context(|| "crates.io response has no versions[0].num")?;
    Version::parse(num).with_context(|| format!("unexpected crates.io version: {num}"))
}

/// `/releases/latest` 的 302 Location → tag 版本号。
/// 形如 `https://github.com/<owner>/<repo>/releases/tag/v0.3.2`；不含
/// `/releases/tag/` 的 Location 交给 `Version::parse` 失败，绝不猜版本。
fn parse_github_tag_location(location: &str) -> Result<Version> {
    let tag = location
        .rsplit("/releases/tag/")
        .next()
        .with_context(|| format!("unexpected releases redirect: {location}"))?;
    Version::parse(tag.trim_start_matches('v'))
        .with_context(|| format!("unexpected release tag: {tag}"))
}

/// 解析外部命令到**绝对路径**再交给 `Command`，而不是传裸名。
///
/// Windows 必需：`std::process::Command` 只按 PATH 补 `.exe`，不读 `PATHEXT`，
/// 而 npm 在 Windows 上只有 `npm.cmd`/`npm.ps1` → 裸名 spawn 报 `program not found`。
/// `which` 遵循 PATHEXT 能解析到 `npm.cmd`，且 std（≥1.77.2）对 `.bat`/`.cmd`
/// 结尾的 program 会自动用 cmd.exe 包装并做 CVE-2024-24576 的参数转义。
fn resolve_program(cmd: &str) -> Result<PathBuf> {
    which::which(cmd).with_context(|| format!("{cmd} not found in PATH"))
}

/// npm 全局安装布局里承载本进程的安装前缀（npm 的 `prefix`）：
/// `<prefix>/lib/node_modules/@gdwhisper/omniterm[/node_modules/@gdwhisper/omniterm-<platform>]/bin/omniterm`。
/// 取**最深**的 `lib/node_modules` 边界——平台 optionalDependency 嵌在主包下那层
/// `node_modules` 的父级不是 `lib`，天然被排除。推不出（Windows 的 `<root>/node_modules`
/// 没有 `lib` 层 / pnpm store / 非 npm 形态）返回 None，调用方退化为默认安装目标。
fn owning_install_prefix(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .find(|a| {
            a.file_name() == Some(std::ffi::OsStr::new("node_modules"))
                && a.parent().and_then(|p| p.file_name()) == Some(std::ffi::OsStr::new("lib"))
        })
        .and_then(|node_modules| node_modules.parent()?.parent().map(Path::to_path_buf))
}

/// npm 渠道升级参数：`install -g [--prefix <prefix>] @gdwhisper/omniterm@latest`。
///
/// 语义统一 `install -g <pkg>@latest` 而非 `npm update -g`：`update` 受已安装的 semver
/// range 约束（不跨 major），且对本包分发平台二进制所用的 optionalDependencies 重解析
/// 不可靠；`install @latest` 语义明确、幂等、可跨 major。
///
/// `--prefix` 是**安装目标必保项**：npm 的全局安装目录由「**运行 npm 的 node** 的位置」
/// （npm 是可执行 JS shim，shebang `#!/usr/bin/env node` → PATH 上第一个 node）叠加
/// npmrc / `npm_config_*` 决定，**与 npm 脚本自身在哪无关**。多 node 安装并存
/// （nvm / hermes / volta / asdf / n 任选两个）时，即使用拥有当前安装的那个 node 自带
/// 的 npm，装完仍可能落进**别的 prefix**——实测 PATH 里 hermes 的 node 排在前面时，
/// nvm 自带的 npm 把包装进 hermes 的根，跑着 nvm prefix 旧版的正式版纹丝不动，退出码
/// 仍是 0（一键升级「假成功」）。显式传 `--prefix` 让安装目标回归「本进程二进制所在的
/// 那棵树」，与 PATH / npmrc / 哪个 node 解释 npm 全部无关；推导不出前缀时才退化为
/// 默认行为，由装后版本校验（`verify_installed_version`）把错装变成明确报错。
fn npm_upgrade_args(exe: &Path) -> Vec<String> {
    npm_upgrade_args_with_registry(exe, None)
}

/// 同上，可显式指定 registry（`None` 表示沿用用户 npm 配置）。
///
/// `--registry` 显式传入时无视 npmrc / 环境变量——镜像源只同步了主包、没同步平台包
/// 时，第一次安装会静默产出一个没有二进制的安装，需要官方源重试才能恢复。
fn npm_upgrade_args_with_registry(exe: &Path, registry: Option<&str>) -> Vec<String> {
    let mut args = vec!["install".to_string(), "-g".to_string()];
    // npm 对不存在的 prefix 直接 ENOENT（实测）；推得出的前缀来自活路径必然存在，
    // 仍留 is_dir 防御——半删除的 node 安装不该把升级变成一次莫名其妙的 lstat 失败。
    if let Some(prefix) = owning_install_prefix(exe).filter(|p| p.is_dir()) {
        args.push("--prefix".to_string());
        args.push(prefix.to_string_lossy().into_owned());
    }
    if let Some(registry) = registry {
        args.push("--registry".to_string());
        args.push(registry.to_string());
    }
    args.push(concat!(npm_package!(), "@latest").to_string());
    args
}

/// token 只服务于本进程的更新探测，不进入 npm/cargo/校验子进程及其生命周期脚本。
fn strip_github_token_env(cmd: &mut tokio::process::Command) {
    for var in crate::GITHUB_TOKEN_ENV_VARS {
        cmd.env_remove(var);
    }
}

// CLI 专用：继承 stdio 直通用户终端，失败时透传子进程退出码（会终止本进程）。
// 服务器进程内严禁使用，Web 端点请用 npm_upgrade。
async fn delegate<S: AsRef<std::ffi::OsStr>>(
    program: &Path,
    cmd: &str,
    cmd_args: &[S],
) -> Result<()> {
    let mut child = tokio::process::Command::new(program);
    child.args(cmd_args);
    strip_github_token_env(&mut child);
    let status = child.status().await.with_context(|| format!("failed to run {cmd}"))?;
    if !status.success() {
        std::process::exit(status.code().unwrap_or(1));
    }
    Ok(())
}

/// npm 渠道一键升级（Web 端点用）：执行 `install -g [--prefix <拥有当前安装的前缀>] <pkg>@latest`。
/// 捕获输出、失败返回 Err（携带 stderr 尾部），绝不退出进程。装后版本校验由调用方接
/// `verify_installed_version` 完成——退出码 0 不等于装对了地方（镜像滞后装回旧版、
/// 装进别的 prefix，退出码都仍是 0）。
pub(crate) async fn npm_upgrade(exe: &Path) -> Result<String> {
    let program = resolve_program("npm")?;
    let args = npm_upgrade_args(exe);
    run_captured(&program, "npm", &args).await
}

/// 官方源重试：镜像缺平台包 / 版本滞后时的自愈路径（参数与 `npm_upgrade` 一致，
/// 仅追加 `--registry`）。调用方负责再跑一次 `verify_installed_version`。
pub(crate) async fn npm_upgrade_from_official(exe: &Path) -> Result<String> {
    let program = resolve_program("npm")?;
    let args = npm_upgrade_args_with_registry(exe, Some(OFFICIAL_NPM_REGISTRY));
    run_captured(&program, "npm", &args).await
}

// 服务器内安全版：捕获输出、失败返回 Err（携带 stderr 尾部），绝不退出进程
async fn run_captured<S: AsRef<std::ffi::OsStr>>(
    program: &Path,
    cmd: &str,
    cmd_args: &[S],
) -> Result<String> {
    let mut child = tokio::process::Command::new(program);
    child.args(cmd_args);
    strip_github_token_env(&mut child);
    let output = child.output().await.with_context(|| format!("failed to run {cmd}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: String =
            stderr.chars().rev().take(2048).collect::<Vec<_>>().into_iter().rev().collect();
        bail!("{cmd} exited with {}: {}", output.status, tail.trim());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// npm 渠道升级后校验**实际装到的版本**。
///
/// `npm install -g @latest` 的退出码只代表命令执行完毕，不代表包内容已更新：
/// registry 镜像（如 npmmirror）尚未同步新版时 npm 会成功退出但装的仍是旧版。
/// 不校验则 Web 端报「升级成功」→ 一键重启 exec 得到的还是旧版 → 前端「等待
/// 目标版本上线」的重启监测永远不满足（表现为「重启一直卡着」，强刷后版本回退）。
///
/// 校验方式与 relaunch 同一前提：升级前捕获的 exe 路径在 npm reify 后指向新包
/// 内容，直接执行 `--version` 比对目标版本；不一致即如实报错（错误信息给出官方
/// 源重试命令），绝不报假成功。
pub(crate) async fn verify_installed_version(exe: &Path, expected: &Version) -> Result<()> {
    let exe = revive_dead_exe(exe).unwrap_or_else(|| exe.to_path_buf());
    if !exe.exists() {
        bail!(
            "npm finished but the platform binary is missing at {}. The registry mirror \
             probably skipped the optional platform package; reinstall from the official \
             registry: npm install -g {} --registry={}",
            exe.display(),
            concat!(npm_package!(), "@latest"),
            OFFICIAL_NPM_REGISTRY
        );
    }
    let mut verify = tokio::process::Command::new(&exe);
    verify.arg("--version");
    strip_github_token_env(&mut verify);
    let output = verify
        .output()
        .await
        .with_context(|| format!("npm finished but failed to run {}", exe.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    match parse_version_output(&stdout) {
        Some(v) if v == *expected => Ok(()),
        Some(v) => bail!(
            "npm finished but the installed version is still v{v} (expected v{expected}). \
             Your npm registry probably has not synced the new release yet — retry later, or \
             update from the official registry: npm install -g {} --registry=https://registry.npmjs.org",
            concat!(npm_package!(), "@latest")
        ),
        None => {
            bail!("npm finished but `--version` printed an unexpected value: {}", stdout.trim())
        }
    }
}

/// 从 `omniterm --version` 输出解析版本号（clap 输出格式为 `<bin> <semver>`）。
fn parse_version_output(stdout: &str) -> Option<Version> {
    stdout.split_whitespace().find_map(|tok| Version::parse(tok).ok())
}

pub(crate) async fn self_replace(exe: &Path, release: &LatestRelease) -> Result<()> {
    let asset_name = asset_name()?;
    let asset = release.assets.iter().find(|a| a.name == asset_name).with_context(|| {
        format!(
            "No release asset '{asset_name}' for your platform. See https://github.com/{}/releases",
            repo_slug()
        )
    })?;

    let dir = exe.parent().context("executable has no parent directory")?;
    let file_name = exe.file_name().context("executable has no file name")?.to_string_lossy();
    let tmp = dir.join(format!("{}.update-{}", file_name, std::process::id()));

    // 下载前探测目录可写性，避免白下 20MB 后才失败
    if let Err(e) = std::fs::File::create(&tmp) {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            bail!(
                "Permission denied writing to {}. Re-run with: sudo omniterm update",
                dir.display()
            );
        }
        return Err(e).with_context(|| format!("failed to create {}", tmp.display()));
    }

    let result = download_and_install(asset, exe, &tmp, &release.version).await;
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Content-Length 预检：缺失（chunked）时放行，由分片累计上限兜底。
fn check_declared_len(declared: Option<u64>, max_bytes: u64) -> Result<()> {
    if let Some(len) = declared
        && len > max_bytes
    {
        bail!("release asset is unexpectedly large ({len} bytes)");
    }
    Ok(())
}

/// 按上限累加下载分片：超限立即报错、且不写入该分片（性能红线 P1，下载量不由本项目控制）。
fn extend_capped(buf: &mut Vec<u8>, chunk: &[u8], max_bytes: u64) -> Result<()> {
    if buf.len() as u64 + chunk.len() as u64 > max_bytes {
        bail!("release asset exceeds the {max_bytes} byte limit");
    }
    buf.extend_from_slice(chunk);
    Ok(())
}

async fn download_and_install(
    asset: &ReleaseAsset,
    exe: &Path,
    tmp: &Path,
    new_version: &Version,
) -> Result<()> {
    eprintln!("Downloading {}...", asset.name);
    // 大文件下载不设总超时（慢网络下会误杀），只限制连接与读间隔
    let client = reqwest::Client::builder()
        .connect_timeout(HTTP_TIMEOUT)
        .read_timeout(HTTP_TIMEOUT)
        .build()?;
    let mut resp = client
        .get(&asset.browser_download_url)
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .context("download failed")?
        .error_for_status()
        .context("download failed")?;

    // 资产体积由 GitHub 侧决定，不由本项目控制：先看声明的 Content-Length，
    // 再按累计字节数截断，避免异常资产把整个进程内存拉满（上限远大于真实产物）。
    check_declared_len(resp.content_length(), MAX_UPDATE_DOWNLOAD_BYTES)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.context("download interrupted")? {
        extend_capped(&mut bytes, &chunk, MAX_UPDATE_DOWNLOAD_BYTES)?;
    }

    match &asset.digest {
        Some(digest) => {
            verify_digest(&bytes, digest)?;
            eprintln!("Checksum verified.");
        }
        None => eprintln!("No checksum published for this asset; relying on --version validation."),
    }

    let binary = if asset.name.ends_with(".zip") { extract_exe_from_zip(&bytes)? } else { bytes };

    std::fs::write(tmp, &binary).with_context(|| format!("failed to write {}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(tmp, std::fs::Permissions::from_mode(0o755))?;
    }

    // 替换前验证新 binary 可执行且版本正确（防架构错配/损坏下载）
    let mut verify = tokio::process::Command::new(tmp);
    verify.arg("--version");
    strip_github_token_env(&mut verify);
    let output = verify
        .output()
        .await
        .context("downloaded binary failed to execute (wrong architecture?)")?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    if !stdout.contains(&new_version.to_string()) {
        bail!("downloaded binary reports unexpected version: {}", stdout.trim());
    }

    replace_exe(tmp, exe)
}

fn verify_digest(bytes: &[u8], digest: &str) -> Result<()> {
    let expected = digest
        .strip_prefix("sha256:")
        .with_context(|| format!("unsupported digest format: {digest}"))?;
    let actual = format!("{:x}", Sha256::digest(bytes));
    if !actual.eq_ignore_ascii_case(expected) {
        bail!(
            "Checksum verification failed — download may be corrupted. Aborting (nothing was replaced)."
        );
    }
    Ok(())
}

#[cfg(unix)]
fn replace_exe(tmp: &Path, exe: &Path) -> Result<()> {
    // Unix 下 rename 覆盖运行中的 binary 是合法的：旧 inode 由进程持有至退出
    std::fs::rename(tmp, exe).with_context(|| format!("failed to replace {}", exe.display()))
}

#[cfg(windows)]
fn replace_exe(tmp: &Path, exe: &Path) -> Result<()> {
    // Windows 不能覆盖运行中的 exe，但可以 rename：自身让位为 .old，再把新文件就位
    let old = exe.with_extension("exe.old");
    let _ = std::fs::remove_file(&old);
    std::fs::rename(exe, &old)
        .with_context(|| format!("failed to move aside {}", exe.display()))?;
    if let Err(e) = std::fs::rename(tmp, exe) {
        let _ = std::fs::rename(&old, exe); // 回滚
        return Err(e).with_context(|| format!("failed to install {}", exe.display()));
    }
    if std::fs::remove_file(&old).is_err() {
        eprintln!(
            "Note: previous binary left at {}; it will be cleaned up on the next update.",
            old.display()
        );
    }
    Ok(())
}

/// 更新完成后自动重启当前进程（Unix）：exec 新二进制，**PID 不变**——pid 文件、
/// 监听地址、daemon 身份全部无需迁移。exec 前必须已回收 ACP 子进程（见
/// `api/system.rs::run_update`），否则它们会被 init 收养成孤儿。
///
/// 关键机制：
/// - `exe` 必须是**替换前**捕获的规范化路径（调用方在更新前经
///   `current_exe_channel()` 取得），不能事后重新解析 `std::env::current_exe()`：
///   自替换是 rename 覆盖，替换后本进程仍映射旧 inode，Linux 上
///   readlink("/proc/self/exe") 会带 ` (deleted)` 后缀，exec 必然 ENOENT
///   （症状：提示自动重启却静默不重启、刷新仍是旧版）；替换前的路径在替换后
///   恰好指向新二进制，才是正确的 exec 目标。macOS 的 `_NSGetExecutablePath`
///   返回启动路径字符串、rename 后同名路径已指向新二进制，巧合可用——不得依赖
///   该平台差异。npm 渠道的例外在 `revive_dead_exe`：进程被 npm retire 过后
///   捕获路径是 staging 死路径，按 staging 形状复活为 npm 重建后的 live 路径；
/// - listen socket 由 tokio/mio 以 CLOEXEC 创建，exec 时内核自动关闭，
///   新进程 bind 不会 `Address already in use`；
/// - daemon 模式的 log fd 非 CLOEXEC，exec 后保留，新进程日志继续落同一文件；
/// - exec 失败时本进程**继续运行旧版本**（不会退出），由调用方记 error 日志，
///   前端兜底显示手动重启提示——自重启失败不造成服务中断。
#[cfg(unix)]
pub(crate) fn relaunch(exe: &Path) -> Result<()> {
    use std::os::unix::process::CommandExt;

    let args = strip_daemon_flag(&std::env::args_os().collect::<Vec<_>>());
    // exec 前最后一道复活：调用方传入的目标可能是**上一次**升级时捕获的死路径
    // （进程曾被 npm retire 过、未重启又升了一次级），按 staging 形状还原成
    // npm 当前安装位置的 live 路径。无法复活时保持死路径，由下面的预检报错。
    let exe = revive_dead_exe(exe).unwrap_or_else(|| exe.to_path_buf());
    let mut cmd = std::process::Command::new(&exe);
    // 保留原始 argv[0]（可能为相对路径/别名），参数从 argv[1] 起
    if let Some(argv0) = args.first() {
        cmd.arg0(argv0);
    }
    cmd.args(&args[1..]);
    // exec 目标必须仍存在：npm retire+delete 或前次升级失败留下的 "(deleted)"
    // 残局里，捕获路径可能已死——预检把裸 ENOENT 转成可诊断的明确错误
    // （调用方会直写 stderr，用户能看到明确的 restart manually 指引）。
    if !exe.exists() {
        bail!(
            "exec target {} no longer exists on disk (previous update left a deleted binary); restart manually",
            exe.display()
        );
    }
    let err = cmd.exec();
    Err(err).with_context(|| format!("failed to relaunch {}", exe.display()))
}

#[cfg(not(unix))]
pub(crate) fn relaunch(_exe: &Path) -> Result<()> {
    bail!("automatic relaunch is not supported on this platform")
}

/// 更新包内 exe 的提取上限。按 zip 头部声明的未压缩大小预分配会被单条记录直接拉爆内存
/// （该值由包作者控制，同类问题见 RUSTSEC-2026-0429 的 `extract` 分配缺陷）。
#[cfg(any(windows, test))]
const MAX_UPDATE_BINARY_BYTES: u64 = 64 * 1024 * 1024;

#[cfg(any(windows, test))]
fn extract_exe_from_zip(bytes: &[u8]) -> Result<Vec<u8>> {
    extract_exe_from_zip_capped(bytes, MAX_UPDATE_BINARY_BYTES)
}

#[cfg(any(windows, test))]
fn extract_exe_from_zip_capped(bytes: &[u8], max_bytes: u64) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(bytes)).context("failed to open release zip")?;
    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let name = entry
            .name()
            .map_err(|e| anyhow::anyhow!("bad entry name in release zip (index {i}): {e}"))?;
        if name.ends_with(".exe") {
            let mut buf = Vec::new();
            entry.take(max_bytes.saturating_add(1)).read_to_end(&mut buf)?;
            if buf.len() as u64 > max_bytes {
                bail!("release binary exceeds the {max_bytes} byte limit");
            }
            return Ok(buf);
        }
    }
    bail!("no .exe found in release zip")
}

#[cfg(not(any(windows, test)))]
fn extract_exe_from_zip(_bytes: &[u8]) -> Result<Vec<u8>> {
    bail!("zip assets are only published for Windows")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_npm_channel_from_node_modules_path() {
        let exe = Path::new("/usr/lib/node_modules/@gdwhisper/omniterm/omniterm");
        assert_eq!(detect_channel(exe, None, None), Channel::Npm);
    }

    #[test]
    fn detects_cargo_channel_from_cargo_home() {
        let exe = Path::new("/custom/cargo/bin/omniterm");
        assert_eq!(detect_channel(exe, Some(Path::new("/custom/cargo")), None), Channel::Cargo);
    }

    #[test]
    fn detects_cargo_channel_from_home_fallback() {
        let exe = Path::new("/home/user/.cargo/bin/omniterm");
        assert_eq!(detect_channel(exe, None, Some(Path::new("/home/user"))), Channel::Cargo);
    }

    #[test]
    fn falls_back_to_github_release_channel() {
        for p in ["/usr/local/bin/omniterm", "/tmp/foo/omniterm"] {
            assert_eq!(
                detect_channel(Path::new(p), None, Some(Path::new("/home/user"))),
                Channel::GithubRelease
            );
        }
    }

    #[test]
    fn asset_name_matches_current_platform() {
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        assert_eq!(asset_name().unwrap(), "omniterm-linux-x86_64");
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        assert_eq!(asset_name().unwrap(), "omniterm-macos-aarch64");
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        assert_eq!(asset_name().unwrap(), "omniterm-windows-x86_64.zip");
    }

    #[test]
    fn verify_digest_accepts_matching_sha256() {
        let digest = format!("sha256:{:x}", Sha256::digest(b"hello"));
        assert!(verify_digest(b"hello", &digest).is_ok());
    }

    #[test]
    fn verify_digest_rejects_mismatch() {
        let digest = format!("sha256:{:x}", Sha256::digest(b"hello"));
        assert!(verify_digest(b"tampered", &digest).is_err());
    }

    #[test]
    fn verify_digest_rejects_unknown_algorithm() {
        assert!(verify_digest(b"hello", "sha512:abc").is_err());
    }

    #[test]
    fn parse_version_output_accepts_clap_format() {
        assert_eq!(
            parse_version_output("omniterm 0.2.29\n"),
            Some(Version::parse("0.2.29").unwrap())
        );
        assert_eq!(
            parse_version_output("omniterm 0.2.29"),
            Some(Version::parse("0.2.29").unwrap())
        );
        // 容忍首尾杂散行——只要输出里出现一个合法 semver 即可
        assert_eq!(
            parse_version_output("warning: something\nomniterm 0.2.29\n"),
            Some(Version::parse("0.2.29").unwrap())
        );
    }

    #[test]
    fn parse_version_output_rejects_unparseable() {
        assert_eq!(parse_version_output(""), None);
        assert_eq!(parse_version_output("omniterm unknown"), None);
    }

    #[test]
    fn github_token_prefers_gh_and_trims() {
        assert_eq!(crate::GITHUB_TOKEN_ENV_VARS, ["GH_TOKEN", "GITHUB_TOKEN"]);
        assert_eq!(
            pick_github_token(Some("  gh-token  ".into()), Some("github-token".into())),
            Some("gh-token".to_string())
        );
        assert_eq!(
            pick_github_token(Some("   ".into()), Some("github-token".into())),
            Some("github-token".to_string())
        );
        assert_eq!(pick_github_token(Some("".into()), Some("".into())), None);
        assert_eq!(pick_github_token(None, None), None);
    }

    #[test]
    fn extracts_exe_from_zip_archive() {
        use std::io::Write;
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("omniterm.exe", options).unwrap();
            writer.write_all(b"fake-binary").unwrap();
            writer.finish().unwrap();
        }
        let extracted = extract_exe_from_zip(cursor.get_ref()).unwrap();
        assert_eq!(extracted, b"fake-binary");
    }

    #[test]
    fn extract_rejects_zip_without_exe() {
        use std::io::Write;
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default();
            writer.start_file("readme.txt", options).unwrap();
            writer.write_all(b"hi").unwrap();
            writer.finish().unwrap();
        }
        assert!(extract_exe_from_zip(cursor.get_ref()).is_err());
    }

    #[test]
    fn extend_capped_rejects_overflow() {
        let mut buf = vec![0u8; 4];
        assert!(extend_capped(&mut buf, &[1, 2], 6).is_ok());
        assert_eq!(buf.len(), 6);
        assert!(extend_capped(&mut buf, &[3], 6).is_err());
        assert_eq!(buf.len(), 6, "超限分片不得部分写入");
    }

    #[test]
    fn check_declared_len_bounds_content_length() {
        // 缺失 Content-Length（chunked）时放行，由分片累计上限兜底
        assert!(check_declared_len(None, 6).is_ok());
        assert!(check_declared_len(Some(6), 6).is_ok());
        assert!(check_declared_len(Some(7), 6).is_err());
    }

    #[test]
    fn extract_rejects_binary_over_cap() {
        use std::io::Write;
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("omniterm.exe", options).unwrap();
            writer.write_all(b"0123456789").unwrap();
            writer.finish().unwrap();
        }
        // 恰好等于上限放行，超一字节拒绝（上限按读取流长度判定，不信任 zip 头部声明）
        assert_eq!(extract_exe_from_zip_capped(cursor.get_ref(), 10).unwrap(), b"0123456789");
        assert!(extract_exe_from_zip_capped(cursor.get_ref(), 9).is_err());
    }

    #[test]
    fn resolve_program_rejects_missing_command() {
        assert!(resolve_program("omniterm-no-such-program-xyz").is_err());
    }

    #[test]
    fn owning_install_prefix_finds_deepest_lib_node_modules_boundary() {
        // 真实 npm 渠道形态：平台 optionalDependency 嵌在主包下那层 node_modules
        let exe = Path::new(
            "/home/pax/.nvm/versions/node/v24.15.0/lib/node_modules/@gdwhisper/omniterm/node_modules/@gdwhisper/omniterm-linux-x64/bin/omniterm",
        );
        assert_eq!(
            owning_install_prefix(exe),
            Some(PathBuf::from("/home/pax/.nvm/versions/node/v24.15.0"))
        );
    }

    #[test]
    fn owning_install_prefix_accepts_hoisted_platform_package() {
        // 平台包被提升为兄弟目录（npm 常见布局）时同样推得出前缀
        let exe = Path::new("/usr/lib/node_modules/@gdwhisper/omniterm-linux-x64/bin/omniterm");
        assert_eq!(owning_install_prefix(exe), Some(PathBuf::from("/usr")));
    }

    #[test]
    fn owning_install_prefix_rejects_non_npm_layouts() {
        // github_release / cargo / pnpm store / Windows 的 `<root>/node_modules`（无 lib 层）
        // 都推不出前缀——调用方退化为默认安装目标，由装后版本校验兜底
        for p in [
            "/usr/local/bin/omniterm",
            "/home/pax/.cargo/bin/omniterm",
            "/home/pax/.local/share/pnpm/global/5/node_modules/@gdwhisper/omniterm/bin/omniterm",
            "/opt/foo/node_modules/@gdwhisper/omniterm/bin/omniterm",
        ] {
            assert_eq!(owning_install_prefix(Path::new(p)), None, "{p} 不应推导出安装前缀");
        }
    }

    #[test]
    fn npm_upgrade_uses_install_latest_not_update() {
        // 推不出前缀时参数必须仍是 `install -g <pkg>@latest`，不能退回 `npm update -g`
        // （`update` 受已安装 semver range 约束、不跨 major，且对 optionalDependencies
        // 重解析不可靠）
        assert_eq!(
            npm_upgrade_args(Path::new("/usr/local/bin/omniterm")),
            vec!["install", "-g", "@gdwhisper/omniterm@latest"]
        );
    }

    #[test]
    fn npm_upgrade_args_pin_install_prefix_to_owning_tree() {
        // 回归「假成功」：npm 的全局安装目标由**运行 npm 的 node**（shim shebang 取 PATH
        // 第一个 node）叠加 npmrc 决定，与 npm 脚本自身位置无关——多 node 安装并存时
        // 装进别的 prefix 还退 0。前缀必须显式钉到本进程二进制所在的那棵树。
        let root = std::env::temp_dir().join(format!("omniterm-npm-prefix-{}", std::process::id()));
        let exe = root.join(
            "lib/node_modules/@gdwhisper/omniterm/node_modules/@gdwhisper/omniterm-linux-x64/bin/omniterm",
        );
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"").unwrap();
        assert_eq!(
            npm_upgrade_args(&exe),
            vec![
                "install".to_string(),
                "-g".to_string(),
                "--prefix".to_string(),
                root.to_string_lossy().into_owned(),
                "@gdwhisper/omniterm@latest".to_string(),
            ]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn npm_upgrade_args_can_override_registry_for_official_retry() {
        // 镜像缺平台包时（主包已同步、optional dep 没同步）必须能换官方源重装；
        // --registry 要显式覆盖 npmrc，否则重试仍走同一个残缺镜像。
        assert_eq!(
            npm_upgrade_args_with_registry(
                Path::new("/usr/local/bin/omniterm"),
                Some(OFFICIAL_NPM_REGISTRY)
            ),
            vec![
                "install",
                "-g",
                "--registry",
                OFFICIAL_NPM_REGISTRY,
                "@gdwhisper/omniterm@latest"
            ]
        );
    }

    #[test]
    fn resolve_program_returns_absolute_path() {
        // cargo 一定存在于测试环境（CARGO 由 cargo 自身注入）
        let cargo = std::env::var("CARGO").expect("CARGO env var set by cargo test");
        let name = Path::new(&cargo).file_stem().unwrap().to_string_lossy().into_owned();
        let resolved = resolve_program(&name).expect("cargo resolvable via PATH/which");
        assert!(resolved.is_absolute(), "expected absolute path, got {}", resolved.display());
    }

    #[test]
    fn channel_serializes_snake_case() {
        assert_eq!(serde_json::to_value(Channel::GithubRelease).unwrap(), "github_release");
        assert_eq!(serde_json::to_value(Channel::Npm).unwrap(), "npm");
        assert_eq!(serde_json::to_value(Channel::Cargo).unwrap(), "cargo");
    }

    #[test]
    fn parse_npm_dist_tag_reads_latest() {
        // 官方 registry packument 的真实形状（截断）：latest 是权威最新稳定版
        let body = r#"{"name":"@gdwhisper/omniterm","dist-tags":{"latest":"0.3.2","next":"0.4.0-beta.1"}}"#;
        assert_eq!(parse_npm_dist_tag(body).unwrap(), Version::parse("0.3.2").unwrap());
    }

    #[test]
    fn parse_npm_dist_tag_rejects_missing_or_malformed() {
        assert!(parse_npm_dist_tag("{}").is_err());
        assert!(parse_npm_dist_tag(r#"{"dist-tags":{"latest":"not-a-version"}}"#).is_err());
        assert!(parse_npm_dist_tag("not json").is_err());
    }

    #[test]
    fn parse_crates_newest_reads_first_version() {
        // crates.io packument：versions 按最新 stable 优先排序
        let body = r#"{"crate":{"name":"omniterm"},"versions":[{"num":"0.3.2"},{"num":"0.3.1"}]}"#;
        assert_eq!(parse_crates_newest(body).unwrap(), Version::parse("0.3.2").unwrap());
    }

    #[test]
    fn parse_crates_newest_rejects_missing_or_malformed() {
        assert!(parse_crates_newest(r#"{"versions":[]}"#).is_err());
        assert!(parse_crates_newest(r#"{"versions":[{"num":"v0.3.2"}]}"#).is_err());
    }

    #[test]
    fn parse_github_tag_location_parses_tag() {
        assert_eq!(
            parse_github_tag_location("https://github.com/GDWhisper/OmniTerm/releases/tag/v0.3.2")
                .unwrap(),
            Version::parse("0.3.2").unwrap()
        );
    }

    #[test]
    fn parse_github_tag_location_rejects_non_tag_redirect() {
        // 登录墙 / 重定向到别处时绝不猜版本——直接失败，由调用方回填主源错误
        for loc in [
            "https://github.com/login",
            "https://github.com/GDWhisper/OmniTerm",
            "https://github.com/GDWhisper/OmniTerm/releases/tag/not-a-version",
        ] {
            assert!(parse_github_tag_location(loc).is_err(), "should reject {loc}");
        }
    }

    #[test]
    fn semver_ordering_covers_three_states() {
        let local = Version::parse("0.1.9").unwrap();
        assert_eq!(Version::parse("0.1.9").unwrap().cmp(&local), Ordering::Equal);
        assert_eq!(Version::parse("0.2.0").unwrap().cmp(&local), Ordering::Greater);
        assert_eq!(Version::parse("0.1.8").unwrap().cmp(&local), Ordering::Less);
    }

    fn os(s: &str) -> std::ffi::OsString {
        std::ffi::OsString::from(s)
    }

    #[test]
    fn strip_daemon_flag_removes_short_and_long_forms() {
        let args =
            vec![os("omniterm"), os("start"), os("-d"), os("--daemonize"), os("-p"), os("9077")];
        let stripped = strip_daemon_flag(&args);
        assert_eq!(stripped, vec![os("omniterm"), os("start"), os("-p"), os("9077")]);
    }

    #[test]
    fn strip_daemon_flag_keeps_args_without_flag() {
        let args = vec![os("omniterm"), os("start"), os("-p"), os("9077")];
        assert_eq!(strip_daemon_flag(&args), args);
    }

    #[test]
    fn strip_daemon_flag_keeps_dash_values_untouched() {
        // `-d` 只剥离独立 token；`-d` 作为其他参数的值（如 db 路径片段）不得误删
        let args = vec![os("omniterm"), os("start"), os("--db"), os("/data/-d/omniterm.db")];
        assert_eq!(strip_daemon_flag(&args), args);
    }

    #[test]
    fn restart_command_faithful_for_daemon_launch() {
        let argv = vec![os("omniterm"), os("start"), os("-d"), os("-H"), os("0.0.0.0")];
        assert_eq!(restart_command(&argv, true), "omniterm stop && omniterm start -d -H 0.0.0.0");
    }

    #[test]
    fn restart_command_readds_d_for_exec_stripped_daemon() {
        // exec 自重启后 argv 已无 -d，但进程仍是 daemon，提示命令须补回
        let argv = vec![os("omniterm"), os("start"), os("-H"), os("0.0.0.0"), os("-p"), os("9077")];
        assert_eq!(
            restart_command(&argv, true),
            "omniterm stop && omniterm start -d -H 0.0.0.0 -p 9077"
        );
    }

    #[test]
    fn restart_command_keeps_foreground_without_d() {
        let argv = vec![os("omniterm"), os("start"), os("-H"), os("0.0.0.0")];
        assert_eq!(restart_command(&argv, false), "omniterm stop && omniterm start -H 0.0.0.0");
    }

    #[test]
    fn restart_command_carries_db_to_stop_and_redacts_secret() {
        let argv = vec![
            os("omniterm"),
            os("start"),
            os("-d"),
            os("--db"),
            os("/data/my db/omniterm.db"),
            os("--jwt-secret"),
            os("sup3r-secret"),
        ];
        let cmd = restart_command(&argv, true);
        assert!(cmd.contains("stop --db \"/data/my db/omniterm.db\""), "{cmd}");
        assert!(cmd.contains("--jwt-secret <redacted>"), "{cmd}");
        assert!(!cmd.contains("sup3r-secret"), "{cmd}");
        // e7c7f36 起 stop 段忠实携带 --db（防止 stop 后 start 用默认库），
        // 断言同步为新行为（原 starts_with("omniterm stop && ...") 已过期）。
        assert!(cmd.starts_with("omniterm stop --db"), "{cmd}");
    }

    #[test]
    fn restart_command_uses_global_bin_for_npm_channel() {
        // npm 渠道 argv[0] 是 node_modules 深处的原生二进制路径，升级后该路径
        // 会被 retire+delete；提示命令必须归一为 PATH 上的 shim，否则用户照抄
        // 重启命令必然 no such file
        let argv = vec![
            os(
                "/home/u/.nvm/versions/node/v24.15.0/lib/node_modules/@gdwhisper/omniterm/node_modules/@gdwhisper/omniterm-linux-x64/bin/omniterm",
            ),
            os("start"),
            os("-d"),
            os("-H"),
            os("0.0.0.0"),
        ];
        assert_eq!(restart_command(&argv, true), "omniterm stop && omniterm start -d -H 0.0.0.0");
    }

    /// 按真实 npm 安装树建一份 layout：live 包在 `<root>/@gdwhisper/omniterm/...`，
    /// retire staging 在 `<root>/@gdwhisper/.omniterm-<hash>/...`（只建目录不建文件，
    /// 模拟 reify retire 后删 staging 的运行中二进制死路径）。
    fn npm_layout(root: &Path) -> (PathBuf, PathBuf) {
        let live = root
            .join("@gdwhisper/omniterm/node_modules/@gdwhisper/omniterm-linux-x64/bin/omniterm");
        let staging = root.join(
            "@gdwhisper/.omniterm-K1Ah91fh/node_modules/@gdwhisper/omniterm-linux-x64/bin/omniterm",
        );
        // live：wrapper 包 + 平台包二进制
        std::fs::create_dir_all(live.parent().unwrap()).unwrap();
        std::fs::write(&live, b"native-binary").unwrap();
        // staging：仅目录（真实场景里文件已被 npm 删除）
        std::fs::create_dir_all(staging.parent().unwrap()).unwrap();
        (live, staging)
    }

    #[test]
    fn revive_maps_npm_retire_staging_back_to_live_install() {
        let dir = std::env::temp_dir().join(format!(
            "omniterm-revive-staging-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let (live, staging) = npm_layout(&dir);
        // /proc/self/exe 对已删文件带字面 " (deleted)" 后缀（Linux）
        let dead = format!("{} (deleted)", staging.display());
        assert_eq!(revive_dead_exe(Path::new(&dead)).as_deref(), Some(live.as_path()));
        // 无后缀的 staging 路径同样复活（Windows retire 无后缀）
        assert_eq!(revive_dead_exe(&staging).as_deref(), Some(live.as_path()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revive_strips_deleted_suffix_when_file_still_exists() {
        let dir = std::env::temp_dir().join(format!(
            "omniterm-revive-live-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let (live, _) = npm_layout(&dir);
        let dead = format!("{} (deleted)", live.display());
        assert_eq!(revive_dead_exe(Path::new(&dead)).as_deref(), Some(live.as_path()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revive_none_when_live_install_missing() {
        let dir = std::env::temp_dir().join(format!(
            "omniterm-revive-missing-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let staging = dir.join(
            "@gdwhisper/.omniterm-K1Ah91fh/node_modules/@gdwhisper/omniterm-linux-x64/bin/omniterm",
        );
        std::fs::create_dir_all(staging.parent().unwrap()).unwrap();
        // live 位置不存在（npm 未重建）→ 复活不了，保持死路径由预检报错
        assert_eq!(revive_dead_exe(&staging), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revive_none_for_non_npm_and_plain_hidden_dirs() {
        // 非 node_modules 路径（github_release rename-in-place）不匹配
        assert_eq!(revive_dead_exe(Path::new("/tmp/gone/omniterm (deleted)")), None);
        // node_modules 内但非 staging 形状的隐藏目录（.config / .cache）不得误判
        assert_eq!(
            revive_dead_exe(Path::new(
                "/root/node_modules/.config/omniterm-linux-x64/bin/omniterm"
            )),
            None
        );
    }
}
