# ACP 协议开发参考手册

> **来源**：本文档从 ACP 官方文档（https://agentclientprotocol.com/）提取整理，对应协议版本 v2（当前稳定版）。仓库：https://github.com/agentclientprotocol/agent-client-protocol
>
> **用途**：开发 ACP Client/Agent 时的协议参考手册。按主题分章，可直接查阅。

---

## 目录

1. [协议概览](#1-协议概览)
2. [传输层](#2-传输层)
3. [初始化握手](#3-初始化握手)
4. [认证](#4-认证)
5. [会话管理](#5-会话管理)
6. [Prompt 生命周期](#6-prompt-生命周期)
7. [消息内容类型](#7-消息内容类型)
8. [Tool Calls](#8-tool-calls)
9. [权限请求](#9-权限请求)
10. [Agent Plan](#10-agent-plan)
11. [Slash 命令](#11-slash-命令)
12. [会话配置选项](#12-会话配置选项)
13. [终端（Terminal）](#13-终端terminal)
14. [文件系统访问](#14-文件系统访问)
15. [取消机制](#15-取消机制)
16. [扩展机制](#16-扩展机制)
17. [会话列表与删除](#17-会话列表与删除)
18. [Client 实现清单](#18-client-实现清单)
19. [错误码参考](#19-错误码参考)

---

## 1. 协议概览

### 1.1 什么是 ACP

Agent Client Protocol（ACP）标准化 code editor（Client）与 coding agent（Agent）之间的通信。类似于 LSP 标准化了语言服务器集成，ACP 标准化了 AI agent 集成。

### 1.2 设计理念

1. **MCP-friendly**：基于 JSON-RPC，复用 MCP 类型，集成者不需要再造数据表示
2. **UX-first**：解决 AI agent 交互的 UX 挑战，足够灵活渲染 agent 意图
3. **Trusted**：用户信任 agent 时工作，editor 给 agent 访问本地文件和 MCP server 的权限

### 1.3 通信模型

基于 **JSON-RPC 2.0**，两种消息类型：

- **Methods**：请求-响应对，期望返回 result 或 error
- **Notifications**：单向通知，不期望响应

### 1.4 消息流（完整生命周期）

```
1. 初始化阶段
   Client → Agent: initialize（协商版本 + 能力）
   Client → Agent: auth/login（如果需要认证）

2. 会话创建（二选一）
   Client → Agent: session/new（新建会话）
   Client → Agent: session/resume（恢复已有会话，可选 replay 历史）

3. Prompt 生命周期
   Client → Agent: session/prompt（发送用户消息）
   Agent → Client: session/prompt response（prompt 已接受）
   Agent → Client: session/update 通知（消息、状态、工具调用等）
   Agent → Client: session/request_permission（如需权限）
   Client → Agent: session/cancel（可选取消）
   Agent → Client: state_update: idle（前台工作完成，附带 stopReason）

4. 会话关闭
   Client → Agent: session/close
```

### 1.5 角色定义

| 角色 | 说明 | 我们的身份 |
|------|------|------------|
| **Client** | 提供用户界面，管理环境，处理用户交互，控制资源访问 | ✅ 我们是 Client |
| **Agent** | 使用生成式 AI 自主修改代码的程序，通常作为 Client 的子进程运行 | Agent adapter（如 claude-agent-acp） |

### 1.6 约定

- 所有文件路径 **MUST** 是绝对路径
- 行号从 1 开始（1-based）
- JSON 对象属性名用 `camelCase`
- 判别字段的字符串值用 `snake_case`
- JSON-RPC 信封字段（`jsonrpc`, `id`, `method`, `params`, `result`, `error`）遵循 JSON-RPC 2.0 规范

### 1.7 MCP 集成

Client 可在 session 创建时传入 MCP server 配置，Agent 直接连接 MCP server：

```
Client → Agent: session/new (含 mcpServers 配置)
Agent → MCP Server: 直接连
```

Client 也可自身导出 MCP 工具，通过 proxy 桥接。

---

## 2. 传输层

### 2.1 stdio（主要传输）

```
Client 启动 Agent 作为子进程
Agent 从 stdin 读 JSON-RPC 消息，向 stdout 写消息
消息用换行符 \n 分隔，MUST NOT 包含内嵌换行
Agent MAY 向 stderr 写 UTF-8 日志（Client 可捕获、转发或忽略）
Agent MUST NOT 向 stdout 写非 ACP 消息
Client MUST NOT 向 Agent stdin 写非 ACP 消息
```

消息格式：每行一个 JSON-RPC 消息（ndJSON）。

```
Client → Agent stdin:  {"jsonrpc":"2.0","id":0,"method":"initialize","params":{...}}\n
Agent → Client stdout: {"jsonrpc":"2.0","id":0,"result":{...}}\n
```

### 2.2 JSON-RPC 批量消息

JSON-RPC 2.0 允许将多个请求/通知组合在批量数组中。ACP 遵循 JSON-RPC 2.0 批量规则：

- 批量本身无效 JSON → 返回单个 Parse error（code: -32700, id: null）
- 空数组 → 返回单个 Invalid Request（code: -32600, id: null）
- 接收方 MAY 并发处理批量条目，顺序不限
- 接收方 SHOULD 返回对应响应数组
- 通知条目不产生响应
- 全通知批量 → 不返回任何内容（不返回空数组）
- **生命周期敏感消息**（`initialize`, `auth/login`, `session/new`, `session/resume`, `session/prompt`）**SHOULD NOT** 批量发送

### 2.3 Streamable HTTP（草案中）

正在讨论中，尚未稳定。

### 2.4 自定义传输

协议是传输无关的，只要支持双向消息交换的通道都可以用。自定义传输 MUST 保持 JSON-RPC 消息格式和生命周期要求。

---

## 3. 初始化握手

### 3.1 请求

```json
{
  "jsonrpc": "2.0",
  "id": 0,
  "method": "initialize",
  "params": {
    "protocolVersion": 2,
    "capabilities": {},
    "info": {
      "name": "my-client",
      "title": "My Client",
      "version": "1.0.0"
    }
  }
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `protocolVersion` | integer | Client 支持的最新协议版本 |
| `capabilities` | object | Client 能力声明（全部 OPTIONAL） |
| `info.name` | string | 程序标识符 |
| `info.title` | string | 人类可读名称 |
| `info.version` | string | 实现版本号 |

### 3.2 响应

```json
{
  "jsonrpc": "2.0",
  "id": 0,
  "result": {
    "protocolVersion": 2,
    "capabilities": {
      "session": {
        "prompt": {
          "image": {},
          "audio": {},
          "embeddedContext": {}
        },
        "mcp": {
          "stdio": {},
          "http": {}
        },
        "delete": {},
        "additionalDirectories": {}
      }
    },
    "info": {
      "name": "my-agent",
      "title": "My Agent",
      "version": "1.0.0"
    },
    "authMethods": []
  }
}
```

### 3.3 版本协商

- Client 发送自己支持的最新版本
- Agent 如果支持该版本，返回相同版本
- 否则返回 Agent 支持的最新版本
- Client 不支持 Agent 返回的版本 → SHOULD 关闭连接

### 3.4 Agent 能力（capabilities）

| 能力 | 含义 | 省略/null | `{}` |
|------|------|-----------|------|
| `session` | 支持 session/* 方法面 | 不支持 | 支持基线方法：session/new, session/list, session/resume, session/close, session/prompt, session/cancel, session/update |
| `session.prompt.image` | prompt 可含 Image 内容 | 不支持 | 支持 |
| `session.prompt.audio` | prompt 可含 Audio 内容 | 不支持 | 支持 |
| `session.prompt.embeddedContext` | prompt 可含 Resource 内容 | 不支持 | 支持 |
| `session.mcp.stdio` | 支持 stdio MCP server | 不支持 | 支持 |
| `session.mcp.http` | 支持 HTTP MCP server | 不支持 | 支持 |
| `session.delete` | 支持 session/delete 方法 | 不支持 | 支持 |
| `session.additionalDirectories` | 支持额外工作区根目录 | 不支持 | 支持 |

**基线要求**：声明了 `session` 的 Agent MUST 支持 `ContentBlock::Text` 和 `ContentBlock::ResourceLink` 在 prompt 中。

---

## 4. 认证

### 4.1 认证方法声明

Agent 在 `initialize` 响应的 `authMethods` 字段声明认证方法：

```json
{
  "authMethods": [
    {
      "methodId": "agent-login",
      "name": "Agent login",
      "type": "agent",
      "description": "Sign in using the agent's login flow"
    }
  ]
}
```

- 返回 ≥1 个有效条目 → Agent MUST 实现 `auth/login` 和 `auth/logout`
- 省略或空 → Client MUST NOT 调用这两个方法
- `type: "agent"` 是标准类型，表示 Agent 自己处理认证
- 自定义 type MUST 以 `_` 开头

### 4.2 登录

```json
// Client → Agent
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "auth/login",
  "params": {
    "methodId": "agent-login"
  }
}

// Agent → Client
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {}
}
```

### 4.3 登出

```json
// Client → Agent
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "auth/logout",
  "params": {}
}

// Agent → Client
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {}
}
```

登出后，需要认证的新 session 需要重新 `auth/login`。已有 session 的行为不保证（可能终止、可能继续、可能返回 auth_required 错误）。

---

## 5. 会话管理

### 5.1 创建会话

```json
// Client → Agent
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "session/new",
  "params": {
    "cwd": "/home/user/project",
    "mcpServers": [
      {
        "type": "stdio",
        "name": "workspace-tools",
        "command": "/path/to/mcp-server",
        "args": ["--stdio"],
        "env": [
          { "name": "API_KEY", "value": "secret123" }
        ]
      },
      {
        "type": "http",
        "name": "api-server",
        "url": "https://api.example.com/mcp",
        "headers": [
          { "name": "Authorization", "value": "Bearer token123" }
        ]
      }
    ],
    "additionalDirectories": [
      "/home/user/shared-lib",
      "/home/user/product-docs"
    ]
  }
}

// Agent → Client
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "sessionId": "sess_abc123def456",
    "configOptions": [
      // 可选：会话配置选项（见第 12 章）
    ]
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `cwd` | string | ✅ | 工作目录，MUST 为绝对路径 |
| `mcpServers` | array | ❌ | MCP server 配置列表 |
| `additionalDirectories` | string[] | ❌ | 额外工作区根目录（需 Agent 声明 `session.additionalDirectories`） |

**MCP Server 类型**：

| 传输 | 必填字段 |
|------|---------|
| `stdio` | `type`, `name`, `command`；可选：`args`, `env` |
| `http` | `type`, `name`, `url`；可选：`headers` |

### 5.2 恢复会话

```json
// Client → Agent
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/resume",
  "params": {
    "sessionId": "sess_789xyz",
    "cwd": "/home/user/project",
    "mcpServers": [],
    "replayFrom": {
      "type": "start"
    }
  }
}
```

| 字段 | 说明 |
|------|------|
| `replayFrom` 省略/null | 不回放历史，仅恢复上下文 |
| `replayFrom: { type: "start" }` | 回放完整历史 |

回放时 Agent 通过 `session/update` 通知发送历史消息（`user_message`, `agent_message`, `agent_thought`），全部回放完毕后才响应。

回放的消息含 `messageId`，是 upsert 语义：
- 完整消息更新：`content` 替换全部内容
- chunk 更新：`content` 追加到当前内容
- 如果完整更新在 chunk 之后到达，替换 chunk 积累的内容

### 5.3 关闭会话

```json
// Client → Agent
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "session/close",
  "params": {
    "sessionId": "sess_789xyz"
  }
}

// Agent → Client
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {}
}
```

Agent MUST 取消该 session 的所有进行中工作（如同 session/cancel），然后释放资源。

### 5.4 工作目录规则

- `cwd` MUST 为绝对路径
- MUST 作为 session 的主工作目录，无论 Agent 进程在哪启动
- MUST 作为相对路径解析的基准
- MUST 在 session 的有效根集中
- 使用 `additionalDirectories` 时，有效根集 = `[cwd, ...additionalDirectories]`

---

## 6. Prompt 生命周期

### 6.1 发送 Prompt

```json
// Client → Agent
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/prompt",
  "params": {
    "sessionId": "sess_abc123def456",
    "prompt": [
      {
        "type": "text",
        "text": "Can you analyze this code for potential issues?"
      },
      {
        "type": "resource",
        "resource": {
          "uri": "file:///home/user/project/main.py",
          "mimeType": "text/x-python",
          "text": "def process_data(items):\n    for item in items:\n        print(item)"
        }
      }
    ]
  }
}
```

`prompt` 是 `ContentBlock[]`，类型受 Prompt Capabilities 限制（见 §3.4）。

### 6.2 Prompt 已接受

Agent 接受 prompt 后返回空响应：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {}
}
```

**完成不通过 prompt 响应报告**，而是通过 `state_update` 通知。

### 6.3 用户消息确认

Agent MUST 报告用户消息插入位置（含 `messageId`）：

```json
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "sess_abc123def456",
    "update": {
      "sessionUpdate": "user_message",
      "messageId": "msg_user_8f7a1",
      "content": [
        { "type": "text", "text": "Can you analyze this code for potential issues?" }
      ]
    }
  }
}
```

### 6.4 状态流转

```json
// 前台工作开始
{
  "update": {
    "sessionUpdate": "state_update",
    "state": "running"
  }
}

// 前台工作完成
{
  "update": {
    "sessionUpdate": "state_update",
    "state": "idle",
    "stopReason": "end_turn"
  }
}

// 需要用户操作（如权限）
{
  "update": {
    "sessionUpdate": "state_update",
    "state": "requires_action"
  }
}
```

| 状态 | 说明 |
|------|------|
| `running` | 前台工作进行中 |
| `idle` | Agent 就绪，可接受新 prompt |
| `requires_action` | 前台工作阻塞于用户操作 |

**注意**：`idle` 状态下仍 MAY 发送其他 `session/update` 通知（如 tool_call_update），这些通知不改变状态。

### 6.5 Agent 输出通知

Agent 通过多种 `session/update` 通知报告输出：

| sessionUpdate 类型 | 说明 |
|-------------------|------|
| `agent_message` | 完整 agent 消息（含 content 数组） |
| `agent_message_chunk` | 流式 agent 消息（追加内容） |
| `agent_thought` | 完整 agent 思考 |
| `agent_thought_chunk` | 流式 agent 思考 |
| `tool_call_update` | 工具调用状态更新 |
| `tool_call_content_chunk` | 工具调用内容流式追加 |
| `plan_update` | 执行计划更新 |
| `usage_update` | token 使用量和费用 |
| `session_info_update` | 会话元数据更新 |
| `available_commands_update` | slash 命令列表更新 |
| `config_option_update` | 配置选项更新 |
| `terminal_update` | 终端状态更新 |
| `terminal_output_chunk` | 终端输出流式追加 |

### 6.6 消息 ID 语义

`messageId` 是 Agent 分配的不透明标识符：

- `user_message` / `agent_message` / `agent_thought` 是 **upsert**（按 messageId 键）
  - 省略 `content` → 内容不变
  - `content: null` 或 `content: []` → 清空内容
  - 具体 `content` → 替换全部内容（包括之前 chunk 积累的）
- `*_chunk` 更新 → **追加**内容到当前 messageId

**示例**：
1. `agent_message` content: [A] → 渲染 [A]
2. `agent_message_chunk` B → 渲染 [A, B]
3. `agent_message` content: [C] → 渲染 [C]（替换）
4. `agent_message_chunk` D → 渲染 [C, D]

### 6.7 Usage 更新

```json
{
  "update": {
    "sessionUpdate": "usage_update",
    "used": 53000,
    "size": 200000,
    "cost": {
      "amount": 0.045,
      "currency": "USD"
    }
  }
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `used` | ✅ | 当前 session 上下文已用 token 数 |
| `size` | ✅ | 当前 session 上下文总大小 |
| `cost` | ❌ | 累计费用，含 `amount`（数字）和 `currency`（ISO 4217） |

#### 多实现差异（实测，勿把单一实现当约定）

`usage_update` 是正式变体但**非强制**：宿主的一切依赖（上下文用量徽章、`sessions.usage_json` 快照）必须能在它永不到达时正常工作。

| 实现 | 是否发送 `usage_update` | 取证 |
|------|------------------------|------|
| qodercli 1.1.73 | ❌ 从不发送 | ① 二进制内 `usage_update` 仅 2 处、均为 zod 入站 schema；全部发送点字面量（`sessionUpdate:"agent_message_chunk"` 等 9 种）无它；② 2026-10-18 直连探针（initialize→session/new→session/prompt 完整一轮）只收到 `agent_thought_chunk` / `agent_message_chunk` / `available_commands_update` |
| pi-acp 0.0.34 | ✅ 发送 | 2026-10-09 空气泡现场：turn 的 `blocks` 含 `usage_update`（见 §6.8 与失败可见性计划） |

另一条**不承载上下文长度**的通道：qodercli 在 `session/prompt` 应答里带非稳定字段 `usage`（`totalTokens`/`inputTokens`/`outputTokens` 等，无上下文窗口大小）。它属于 schema 的 `unstable_end_turn_token_usage` feature，omniterm 用默认 feature 编译，该字段在反序列化即被丢弃；且其 `Usage` 结构本身没有 `size`/窗口字段，拿不到上下文长度。

**实测该字段的值恒为 0**（2026-10-18，qodercli 1.1.73，本机唯一模型 Qwen3.8-Flash / 自定义 `qfmodel`）：短 turn 与 30 行输出的 turn 两次探针，`usage` 均为 `{inputTokens:0, outputTokens:0, totalTokens:0}`，`_meta.quota.model_usage[].token_count` 同样全 0；非 ACP 的 `-p` 模式也不显示 token 计数。即 qodercli 有 schema 形状、无记账数据，不能用作 tps 或计费真值来源。

**上下文上限（token 上限）同理不可知悉**。ACP 1.4.0 schema 里唯一承载上下文窗口的字段就是 `UsageUpdate.size`（`client.rs:305`「Total context window size in tokens」），qodercli 从不发送该通知。其余通道逐条实测均无此信息：`session/new` 的 `models`（qoder 厂商扩展）只有 `modelId`/`name`/`description`；`configOptions` 只有 mode / model / reasoning_effort 三项，无上下文窗口选项。唯一存有上限的地方是 qoder 自己的私有配置 `~/.qoder/settings.json` 的 `preferences.<model>.contextWindow`（本机 qfmodel = 400000），属 agent 内部文件、随机器与账号变化，不构成协议通道，宿主不应读取。

### 6.8 停止原因（stopReason）

idle 状态转换结束前台工作时 MUST 包含 stopReason：

| stopReason | 说明 |
|------------|------|
| `end_turn` | LLM 完成响应，没有更多工具调用 |
| `max_tokens` | 达到最大 token 限制 |
| `max_turn_requests` | 超过最大模型请求次数 |
| `refusal` | Agent 拒绝继续 |
| `cancelled` | Client 取消了活动工作 |

自定义 stopReason MUST 以 `_` 开头。

#### 实现差异与宿主兜底（AGENTS.md §8）

`refusal` 在规范里只是「Agent 拒绝继续」，**不承诺失败原因会随消息流下发**。实测 codebuddy 2.155.0（2026-09-19，正式库会话 `codebuddy_0919-0946`）：

| 观测点 | codebuddy 实测行为 |
|--------|-------------------|
| 触发 | agent 侧工具批次执行异常（本例：Bash 命令解析抛 `Bad substitution: createHmac`），非用户取消、非网络错误 |
| ACP 应答 | `session/prompt` 正常返回、`stopReason=refusal`；内部错误码 `rpcCode=-32603 / category=internal` **只进它自己的日志**，不走 JSON-RPC error |
| 消息流 | **不保证**下发任何 `agent_message_chunk`；失败文案只存在于它自己的会话记录（`status:"incomplete"` + `providerData.error`） |
| 同一实现的另一形态 | `cancelled`（用户中断）：agent 侧把 `Interrupted by user` 作为 assistant 文本追加，会随消息流下发 |

**更恶劣的第二形态：把失败折成合法的成功值**。实测 pi-acp 0.0.34（2026-10-09，正式库会话 `Pi ACP_1009-1438`，会话文件 `~/.pi/agent/sessions/<cwd>/<时间>_<acp_session_id>.jsonl`）：

| 观测点 | pi-acp 实测行为 |
|--------|----------------|
| 触发 | 模型提供方拒供 —— HTTP 403 `real_name_required`（stepfun 免费档要求实名认证），assistant 消息 `content: []`、`usage` 全 0（请求根本没进模型）、`stopReason: "error"` + `errorMessage: "403: ..."` |
| ACP 应答 | `session/prompt` 正常返回 **`stopReason="end_turn"`**。两处折叠点：`agent_settled` → `settleTurn()` 的 `reason = cancelRequested ? "cancelled" : "end_turn"`（只看有无取消）；`prompt()` 出口 `result === "error" ? (wasCancelRequested ? "cancelled" : "end_turn") : result` |
| 消息流 | 一个 `agent_message_chunk` 都没有。宿主该 turn 的 `blocks` 只剩 `session_info_update(running:true)` + `usage_update` + `session_info_update(running:false)` —— 记账帧会开出消息行，于是 UI 上是一个几百毫秒的**空气泡** |
| `errorMessage` | 只存在于它自己的会话文件，既不进 JSON-RPC error、也不进消息流 |

**因此仅靠 stopReason 白名单判不出这一类失败**（值合法、内容空）。宿主的判据必须加一条**独立观测量**：本轮是否出现过**可见产出**帧（`agent_message_chunk` / `agent_thought_chunk` / `tool_call` / `tool_call_update` / `plan`）。

因此宿主对 `end_turn` 之外的**所有** stopReason（`refusal` / `max_tokens` / `max_turn_requests` / `_` 前缀自定义值）都不得当作正常完成——至少要在 UI 留痕并落库，否则表现为「turn 静默定稿、无任何错误」（本项目 0.2.22 即此状态，见 `docs/dev/plans/2026-09-19-acp-failure-visibility.md`）。

**宿主现状（2026-09-26 起 = 已留痕，0.2.26；2026-10-09 起补「空 turn」窄口径）**：OmniTerm 按白名单判定 `stopReason`——`end_turn` / `max_tokens` / `max_turn_requests` 为正常（不留痕），`cancelled` 单独文案（不算错误），其余含未来新增值一律按非正常。**白名单值再叠加一条产出观测**：本轮一个可见产出帧都没有（`turn_accumulator` 的 `output_seen`，按 `SessionUpdate` 变体判定，未知变体按「有产出」以免误判失败）则判为**空 turn**，单独文案 `system.turnFailed.empty`。非正常/空 turn 结束时由后端写入一条 `role='system'` 的 `chat_messages` 行（内含 i18n key 与协议原文 `stopReason`）并广播 `system_message` 帧，刷新/切设备后 hydrate 仍可见；同时 `prompt_done` 帧下发 `abnormal` 布尔量让前端把通知与回合状态切到错误语义（`cancelled` 为 `false`，`empty` 为 `true`）。判定只在后端做一次（`classify_turn_end`），前端不得自行解析 `stopReason` 分类（同一判断散在两处必然漂移）。已知残留：`system_notice_tx` 是普通 broadcast（无补发），而前端 hydrate 每会话只跑一次，故 WS 离线期间产生的 system 通知要整页刷新后才可见——见上述计划文档的「勘误」块。

**取证入口**（宿主日志只显示「turn 被定稿」，病因在 agent 侧）：codebuddy —— `~/.codebuddy/logs/<YYYY-MM-DD>/<项目>__<hash>.log`（搜 `[Interruption]` / `[ToolCallError` / `Prompt refused`）与 `~/.codebuddy/projects/<项目>/<acp_session_id>.jsonl` 末尾记录；pi —— `~/.pi/agent/sessions/<cwd 转义名>/*_<acp_session_id>.jsonl` 末条 assistant 消息（`content` / `usage` / `stopReason` / `errorMessage` 四件套即可判定「提供方拒供」还是「agent 自己有输出」）。

**已知实现缺陷（上游 codebuddy，非本项目、与宿主和链路无关——裸 CLI 同样复现）**：codebuddy 在**派发前**用 `shell-quote@1.8.3` 解析 Bash 命令（该库不支持 heredoc 语义），凡出现 `${<非合法 shell 变量名>}` 即抛 `Bad substitution: <标识符前缀>`；异常从批量派发路径逸出（同一 bundle 里 shell-quote 抽取策略自身有 `catch{return null}` 兜底，此处没有）→ **携带违规命令的那次工具调用不执行**（同批其他调用仍可能执行；命令原文连 `[BashTool] execute start` 都没打，只能定性、无法还原原文），随后整个 run 被判定失败（`RUN_FAILED` + `willRetry=false`）→ **turn 直接结束，后续步骤不再进行**（ACP 侧收敛为 `stopReason=refusal`；交互式 CLI 侧打印错误并结束本轮）。

触发面：真 shell 语义 vs 解析器实测

| 写法 | 真 shell（bash） | shell-quote 解析器 |
|------|-----------------|-------------------|
| `<<'EOF'`（引号分隔符）+ `${JS 表达式}` | ✅ 合法，正文原样输出 | ❌ 抛错 —— **误判** |
| `<<EOF`（无引号）+ `${JS 表达式}` | ❌ bad substitution | ❌ 抛错 |
| `<<EOF` + `${合法名}` | ✅ 展开为空串 | ✅ 通过 |
| 未引号 `${JS 表达式}` | ❌ bad substitution | ❌ 抛错 |
| 双引号内 / 单引号内 / `\$` 转义 / 注释内 | ✅ | ✅ |

即：**误判发生在「引号分隔符 heredoc」这一合法写法上**（最常用的多行文本承载方式）；其余情形 shell 自身也报错，解析器「拒绝」不算错，但失败模式仍不合格（错误信息只有截断的标识符、命令不落日志、整个 run 被判失败）。

报错名字 = `${` 之后到第一个非法字符（空格、`(` 等）为止的标识符前缀：`${crypto.createHmac(…)}` → `crypto.createHmac`，`${createHmac(…)}` → `createHmac`，`${JS 表达式}` → `JS`，`${}` → `${}`。

**对使用者的硬规则**：命令里要出现 `${…}` 字面量时**禁止用 heredoc 承载**（解析器不区分分隔符是否加引号）——改用引号包裹、`\$` 转义，或把内容写进文件后命令里只引用路径（如 `git commit -F <file>`）。

复现：`require('shell-quote').parse('echo ' + '$' + '{Date.now()}')`。命中记录：2026-09-10 14:36（`Date.now`）、2026-09-19 10:04（`createHmac`，正式库 ACP 会话，见 `docs/dev/plans/2026-09-19-acp-failure-visibility.md`）、2026-09-19 11:14（`${}`）与 17:55（`JS`，本仓交互式 CLI 会话，heredoc 提交信息命中，该次 `git commit` 未执行）。

---

## 7. 消息内容类型

Content Block 复用 MCP 的 `ContentBlock` 结构，出现在 prompt、消息更新、工具调用内容中。

### 7.1 Text Content（基线，所有 Agent MUST 支持）

```json
{
  "type": "text",
  "text": "What's the weather like today?"
}
```

### 7.2 Image Content（需 `session.prompt.image` 能力）

```json
{
  "type": "image",
  "mimeType": "image/png",
  "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB..."
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `data` | ✅ | Base64 编码图片数据 |
| `mimeType` | ✅ | MIME 类型（image/png, image/jpeg 等） |
| `uri` | ❌ | 图片来源 URI |
| `annotations` | ❌ | 内容使用/显示元数据 |

### 7.3 Audio Content（需 `session.prompt.audio` 能力）

```json
{
  "type": "audio",
  "mimeType": "audio/wav",
  "data": "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAAB..."
}
```

### 7.4 Embedded Resource（需 `session.prompt.embeddedContext` 能力）

直接嵌入资源内容，适合 @-mention 引用文件：

```json
{
  "type": "resource",
  "resource": {
    "uri": "file:///home/user/script.py",
    "mimeType": "text/x-python",
    "text": "def hello():\n    print('Hello, world!')"
  }
}
```

Resource 可为 Text Resource（含 `text`）或 Blob Resource（含 base64 `blob`）。

### 7.5 Resource Link

引用 Agent 可访问的资源：

```json
{
  "type": "resource_link",
  "uri": "file:///home/user/document.pdf",
  "name": "document.pdf",
  "mimeType": "application/pdf",
  "title": "Project Spec",
  "description": "Project specification document",
  "icons": [
    {
      "src": "https://example.com/icons/pdf.png",
      "mimeType": "image/png",
      "sizes": ["48x48"]
    }
  ],
  "size": 1024000
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `uri` | ✅ | 资源 URI |
| `name` | ✅ | 人类可读名称 |
| `mimeType` | ❌ | MIME 类型 |
| `title` | ❌ | 显示标题 |
| `description` | ❌ | 资源描述 |
| `icons` | ❌ | 图标列表 |
| `size` | ❌ | 文件大小（字节） |

---

## 8. Tool Calls

### 8.1 报告工具调用

当 LLM 请求工具调用时，Agent SHOULD 报告 `tool_call_update`：

```json
{
  "method": "session/update",
  "params": {
    "sessionId": "sess_abc123",
    "update": {
      "sessionUpdate": "tool_call_update",
      "toolCallId": "call_001",
      "title": "Reading configuration file",
      "kind": "read",
      "status": "pending"
    }
  }
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `toolCallId` | ✅ | session 内唯一的工具调用 ID |
| `title` | ❌ | 人类可读标题（首次报告 SHOULD 包含） |
| `kind` | ❌ | 工具类型 |
| `status` | ❌ | 执行状态（默认 pending） |
| `content` | ❌ | 工具产生的内容 |
| `locations` | ❌ | 文件位置（用于"跟随"功能） |
| `rawInput` | ❌ | 工具的原始输入参数 |
| `rawOutput` | ❌ | 工具的原始输出 |

### 8.2 工具类型（kind）

| kind | 说明 |
|------|------|
| `read` | 读取文件或数据 |
| `edit` | 修改文件或内容 |
| `delete` | 删除文件或数据 |
| `move` | 移动或重命名文件 |
| `search` | 搜索信息 |
| `execute` | 运行命令或代码 |
| `think` | 内部推理或规划 |
| `fetch` | 获取外部数据 |
| `other` | 其他（默认） |

自定义 kind MUST 以 `_` 开头。

### 8.3 工具状态（status）

| status | 说明 |
|--------|------|
| `pending` | 工具尚未开始运行（输入流式或等待批准） |
| `in_progress` | 工具正在运行 |
| `completed` | 工具成功完成 |
| `failed` | 工具失败 |

### 8.4 Upsert 语义

`tool_call_update` 是按 `toolCallId` 的 upsert：

- 省略字段 → 值不变
- `null` → 清除值
- 具体值 → 替换值
- `content` 和 `locations` 作为整个数组替换
- `content: []` 或 `content: null` → 清空

### 8.5 流式内容

工具执行时，Agent MAY 用 `tool_call_content_chunk` 流式发送内容：

```json
{
  "update": {
    "sessionUpdate": "tool_call_content_chunk",
    "toolCallId": "call_001",
    "content": {
      "type": "content",
      "content": {
        "type": "text",
        "text": "Found 3 configuration files..."
      }
    }
  }
}
```

- chunk **追加**到当前 content
- 后续 `tool_call_update` with `content` **替换**全部 content（包括 chunk 积累的）
- 再后续的 chunk 追加到新 content

### 8.6 工具调用内容类型

| content.type | 说明 |
|--------------|------|
| `content` | 标准 ContentBlock（text/image/resource 等） |
| `terminal` | 终端引用（见 §13） |
| `diff` | 文件差异（见下） |

### 8.7 Diff 内容

```json
{
  "type": "diff",
  "changes": [
    {
      "operation": "modify",
      "path": "/home/user/project/src/config.json",
      "fileType": "text",
      "mimeType": "application/json"
    }
  ],
  "patch": {
    "format": "git_patch",
    "text": "diff --git a/config.json b/config.json\n--- a/config.json\n+++ b/config.json\n@@ -1,3 +1,3 @@\n {\n-  \"debug\": false\n+  \"debug\": true\n }\n"
  }
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `changes` | ✅ | 结构化文件变更列表 |
| `changes[].operation` | ✅ | `add` / `delete` / `modify` / `move` / `copy` |
| `changes[].path` | ✅ | 操作后的绝对路径 |
| `changes[].oldPath` | move/copy 必填 | 操作前的绝对路径 |
| `changes[].fileType` | ❌ | `text` / `binary` / `directory` / `symlink` |
| `changes[].mimeType` | ❌ | 文件 MIME 类型 |
| `patch` | ❌ | 可渲染的补丁文本 |
| `patch.format` | ✅ | 补丁格式，ACP 定义了 `git_patch` |
| `patch.text` | ✅ | 补丁文本（`diff --git` 格式，路径 MUST 为绝对路径） |

`changes` 是权威的结构化变更。`patch` 是可选的渲染文本，SHOULD 与 changes 一致。Client MUST 处理 `patch` 省略的情况。

### 8.8 文件位置（locations）

```json
{
  "path": "/home/user/project/src/main.py",
  "line": 42
}
```

用于实现"跟随 Agent"功能，显示 Agent 正在访问的文件位置。

---

## 9. 权限请求

### 9.1 请求格式

Agent MAY 在执行操作前请求用户权限：

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "session/request_permission",
  "params": {
    "sessionId": "sess_abc123",
    "title": "Approve file edit?",
    "description": "Allow the agent to edit src/main.rs?",
    "subject": {
      "type": "tool_call",
      "toolCall": {
        "toolCallId": "call_001"
      }
    },
    "options": [
      {
        "optionId": "allow-once",
        "name": "Allow once",
        "kind": "allow_once"
      },
      {
        "optionId": "allow-always",
        "name": "Allow always",
        "kind": "allow_always"
      },
      {
        "optionId": "reject-once",
        "name": "Reject",
        "kind": "reject_once"
      }
    ]
  }
}
```

### 9.2 Subject 类型

| subject.type | 说明 | 附加字段 |
|--------------|------|---------|
| `tool_call` | 关联工具调用 | `toolCall: { toolCallId }` |
| `command` | 关联命令 | `command`, `cwd`（必填）；`toolCallId`, `terminalId`（可选） |

`command` subject 示例：
```json
{
  "title": "Run the test suite?",
  "subject": {
    "type": "command",
    "command": "cargo test",
    "cwd": "/home/user/project",
    "toolCallId": "call_001",
    "terminalId": "term_001"
  }
}
```

### 9.3 权限选项（options）

| 字段 | 必填 | 说明 |
|------|------|------|
| `optionId` | ✅ | 唯一标识符 |
| `name` | ✅ | 人类可读标签 |
| `kind` | ✅ | UI 提示类型 |

| kind | 说明 |
|------|------|
| `allow_once` | 仅允许本次 |
| `allow_always` | 允许并记住选择 |
| `reject_once` | 仅拒绝本次 |
| `reject_always` | 拒绝并记住选择 |

### 9.4 Client 响应

```json
// 用户选择了某个选项
{
  "jsonrpc": "2.0",
  "id": 5,
  "result": {
    "outcome": {
      "outcome": "selected",
      "optionId": "allow-once"
    }
  }
}

// 活动工作被取消时
{
  "jsonrpc": "2.0",
  "id": 5,
  "result": {
    "outcome": {
      "outcome": "cancelled"
    }
  }
}
```

- Client MAY 根据用户设置自动允许或拒绝
- 当前活动工作被取消时，Client MUST 返回 `"cancelled"` outcome
- Agent 不理解的 outcome MUST NOT 视为批准

---

## 10. Agent Plan

### 10.1 创建计划

```json
{
  "update": {
    "sessionUpdate": "plan_update",
    "plan": {
      "type": "items",
      "planId": "plan-1",
      "entries": [
        {
          "content": "Analyze the existing codebase structure",
          "priority": "high",
          "status": "pending"
        },
        {
          "content": "Identify components that need refactoring",
          "priority": "high",
          "status": "pending"
        },
        {
          "content": "Create unit tests for critical functions",
          "priority": "medium",
          "status": "in_progress"
        }
      ]
    }
  }
}
```

### 10.2 字段说明

| 字段 | 必填 | 说明 |
|------|------|------|
| `plan.type` | ✅ | 计划内容类型，当前只有 `items` |
| `plan.planId` | ✅ | session 内唯一的计划 ID |
| `plan.entries[]` | ✅ | 计划条目列表 |

### 10.3 Plan Entry

| 字段 | 说明 | 可选值 |
|------|------|--------|
| `content` | 任务描述 | 任意字符串 |
| `priority` | 优先级 | `high` / `medium` / `low` |
| `status` | 状态 | `pending` / `in_progress` / `completed` |

### 10.4 更新语义

- 更新时 MUST 发送完整的 entries 列表（全量替换）
- Agent MAY 动态增删改计划条目
- 多个 plan 通过不同 `planId` 独立跟踪
- 自定义 plan.type MUST 以 `_` 开头

---

## 11. Slash 命令

### 11.1 声明命令

Agent 创建 session 后 MAY 推送可用命令：

```json
{
  "update": {
    "sessionUpdate": "available_commands_update",
    "availableCommands": [
      {
        "name": "web",
        "description": "Search the web for information",
        "input": {
          "type": "text",
          "hint": "query to search for"
        }
      },
      {
        "name": "test",
        "description": "Run tests for the current project"
      }
    ]
  }
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | ✅ | 命令名（如 "web", "test"） |
| `description` | ✅ | 命令描述 |
| `input` | ❌ | 输入规范，`type: "text"` + `hint` |

### 11.2 执行命令

命令作为普通用户消息发送，Agent 自行识别前缀：

```json
{
  "method": "session/prompt",
  "params": {
    "sessionId": "sess_abc123",
    "prompt": [
      { "type": "text", "text": "/web agent client protocol" }
    ]
  }
}
```

### 11.3 动态更新

Agent MAY 随时通过另一个 `available_commands_update` 通知更新命令列表。

---

## 12. 会话配置选项

### 12.1 初始状态

`session/new` 或 `session/resume` 响应 MAY 返回 `configOptions`：

```json
{
  "result": {
    "sessionId": "sess_abc123",
    "configOptions": [
      {
        "configId": "mode",
        "name": "Session Mode",
        "description": "Controls how the agent requests permission",
        "category": "mode",
        "type": "select",
        "currentValue": "ask",
        "options": [
          { "value": "ask", "name": "Ask", "description": "Request permission before changes" },
          { "value": "code", "name": "Code", "description": "Write and modify code with full tool access" }
        ]
      },
      {
        "configId": "model",
        "name": "Model",
        "category": "model",
        "type": "select",
        "currentValue": "model-1",
        "options": [
          { "value": "model-1", "name": "Model 1", "description": "The fastest model" },
          { "value": "model-2", "name": "Model 2", "description": "The most powerful model" }
        ]
      },
      {
        "configId": "brave_mode",
        "name": "Brave Mode",
        "description": "Skip confirmation prompts",
        "type": "boolean",
        "currentValue": false
      }
    ]
  }
}
```

### 12.2 ConfigOption 字段

| 字段 | 必填 | 说明 |
|------|------|------|
| `configId` | ✅ | 唯一标识符 |
| `name` | ✅ | 人类可读标签 |
| `description` | ❌ | 描述 |
| `category` | ❌ | 语义类别（见下） |
| `type` | ✅ | `select` 或 `boolean` |
| `currentValue` | ✅ | 当前值（select 为 string，boolean 为 bool） |
| `options` | select 必填 | 可选值列表 |

### 12.3 类别（category）

| 类别 | 说明 |
|------|------|
| `mode` | 会话模式选择器 |
| `model` | 模型选择器 |
| `model_config` | 模型相关参数（上下文大小、速度/质量权衡） |
| `thought_level` | 思考/推理级别选择器 |

类别仅用于 UX，MUST NOT 影响正确性。Client MUST 优雅处理缺失或未知类别。

### 12.4 Client 设置配置

```json
{
  "method": "session/set_config_option",
  "params": {
    "sessionId": "sess_abc123",
    "configId": "mode",
    "type": "id",
    "value": "code"
  }
}
```

- `type: "id"` 用于 select 选项，`value` 是 string
- `type: "boolean"` 用于 boolean 选项，`value` 是 boolean

响应返回**完整配置状态**（允许 Agent 反映依赖变更，如切换 model 影响可用 reasoning 选项）。

### 12.5 Agent 推送配置变更

```json
{
  "update": {
    "sessionUpdate": "config_option_update",
    "configOptions": [/* 完整配置状态 */]
  }
}
```

常见场景：规划阶段后切换模式、因 rate limit 回退到其他模型、基于上下文调整可用选项。

---

## 13. 终端（Terminal）

### 13.1 v2 方式：Display-only Terminals

v2 中终端是 Agent 拥有的，通过 `session/update` 通知报告状态：

**创建/更新终端状态**：
```json
{
  "update": {
    "sessionUpdate": "terminal_update",
    "terminalId": "term_001",
    "command": "cargo test",
    "cwd": "/home/user/project",
    "output": {
      "data": "cnVubmluZyB0ZXN0cw0K"
    },
    "exitStatus": {
      "exitCode": 0,
      "signal": null
    }
  }
}
```

| 字段 | 说明 |
|------|------|
| `terminalId` | session 内唯一，生命周期内稳定，MUST NOT 复用 |
| `command` | 运行的命令 |
| `cwd` | 命令工作目录（绝对路径） |
| `output.data` | base64 编码的字节快照（RFC 4648） |
| `exitStatus.exitCode` | 退出码 |
| `exitStatus.signal` | 终止信号（如 SIGTERM） |

`output` 是权威替换快照——替换之前存储的全部字节，Client MUST NOT 合并或拼接旧快照。

**流式输出**：
```json
{
  "update": {
    "sessionUpdate": "terminal_output_chunk",
    "terminalId": "term_001",
    "data": "cGFzc2VkDQo="
  }
}
```

每个 `data` 是独立的 base64 编码字节块，Client 解码后按顺序追加。chunk 边界可能拆分 UTF-8 码点或终端转义序列，解码器需保留解析器状态。

**终端引用（在 tool_call 中）**：
```json
{
  "type": "terminal",
  "terminalId": "term_001"
}
```

`terminal_update` 是 upsert 语义。引用和终端更新可能以任意顺序到达，Client 需为首次见到的 `terminalId` 保留状态。

### 13.2 v1 方式：Client-managed Terminals（向后兼容）

v1 中终端由 Client 管理，Agent 通过请求创建：

**terminal/create**：
```json
{
  "method": "terminal/create",
  "params": {
    "sessionId": "sess_abc123",
    "command": "npm",
    "args": ["test", "--coverage"],
    "env": [{ "name": "NODE_ENV", "value": "test" }],
    "cwd": "/home/user/project",
    "outputByteLimit": 1048576
  }
}
// 响应
{ "result": { "terminalId": "term_xyz789" } }
```

**terminal/output**：
```json
{
  "method": "terminal/output",
  "params": { "sessionId": "...", "terminalId": "term_xyz789" }
}
// 响应
{
  "result": {
    "output": "Running tests...\n✓ All tests passed\n",
    "truncated": false,
    "exitStatus": { "exitCode": 0, "signal": null }
  }
}
```

**terminal/wait_for_exit**：
```json
{
  "method": "terminal/wait_for_exit",
  "params": { "sessionId": "...", "terminalId": "term_xyz789" }
}
// 响应
{ "result": { "exitCode": 0, "signal": null } }
```

**terminal/kill**：终止命令但不释放 terminal ID，仍可用于 output/wait_for_exit。

**terminal/release**：终止命令（如仍在运行）并释放所有资源，terminal ID 变为无效。

**超时模式**：
1. `terminal/create` 创建
2. 启动计时器
3. 并发等待计时器到期 or `terminal/wait_for_exit`
4. 计时器先到 → `terminal/kill` → `terminal/output` 取输出 → `terminal/release`

---

## 14. 文件系统访问

### 14.1 能力声明

```json
{
  "clientCapabilities": {
    "fs": {
      "readTextFile": true,
      "writeTextFile": true
    }
  }
}
```

### 14.2 读取文件

```json
{
  "method": "fs/read_text_file",
  "params": {
    "sessionId": "sess_abc123",
    "path": "/home/user/project/src/main.py",
    "line": 10,
    "limit": 50
  }
}
// 响应
{
  "result": {
    "content": "def hello_world():\n    print('Hello, world!')\n"
  }
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `path` | ✅ | 绝对路径 |
| `line` | ❌ | 起始行号（1-based） |
| `limit` | ❌ | 最大行数 |

### 14.3 写入文件

```json
{
  "method": "fs/write_text_file",
  "params": {
    "sessionId": "sess_abc123",
    "path": "/home/user/project/config.json",
    "content": "{\n  \"debug\": true\n}"
  }
}
// 响应
{ "result": null }
```

Client MUST 在文件不存在时创建它。

---

## 15. 取消机制

### 15.1 session/cancel（通知）

**多实现行为差异（实测 2026-10-06）**：cancel 的作用域是**发出通知时在途的那个请求**，但部分实现（codebuddy 2.161.4）清理取消状态是异步的——紧随其后（≤250ms）的新 `session/prompt` 会被秒回 `stopReason:"cancelled"`，响应复用**上一轮**的 `requestId` 且不带 `userMessageId`（即这一轮 agent 未执行，用户消息被吞）；间隔 500ms 起正常。宿主侧不得把这种 `cancelled` 当成用户意图（判据用「本世代是否发出过 cancel」的记账，不用延时），见 `docs/dev/debug-patterns/platform-protocol.md` 模式 13。

```json
{
  "jsonrpc": "2.0",
  "method": "session/cancel",
  "params": {
    "sessionId": "sess_abc123"
  }
}
```

行为：
- Client SHOULD 立即标记所有未完成的 tool_call 为 `cancelled`
- Client MUST 回应所有待处理的 `session/request_permission` 为 `"cancelled"` outcome
- Agent SHOULD 尽快停止所有 LLM 请求和工具调用
- Agent MUST 最终发送 idle `state_update`，stopReason 为 `"cancelled"`
- Agent MAY 在 cancel 后、idle 前发送更多 update（如工具结果）
- Client SHOULD 接受 cancel 后到达的 tool_call 更新

### 15.2 `$/cancel_request`（通用 JSON-RPC 取消）

```json
{
  "jsonrpc": "2.0",
  "method": "$/cancel_request",
  "params": {
    "id": 2
  }
}
```

通用取消机制，取消指定 id 的请求。接收方 MAY 取消，MUST 最终返回有效响应或 -32800 错误。

### 15.3 级联取消示例

```
1. session/prompt 进行中
2. Agent 发起多个并发权限请求 (id=2, id=3)
3. Client 发送 session/cancel
4. Agent 内部级联：对 id=2 和 id=3 发送 $/cancel_request
5. Client 确认每个取消（返回 -32800 错误）
6. Agent 发送 state_update: idle, stopReason: cancelled
```

---

## 16. 扩展机制

### 16.1 `_meta` 字段

所有协议类型都包含 `_meta` 字段（`{ [key: string]: unknown }`），可附加自定义信息。

```json
{
  "method": "session/prompt",
  "params": {
    "sessionId": "...",
    "prompt": [...],
    "_meta": {
      "traceparent": "00-80e1afed08e019fc-7a085853722dc6d2-01",
      "zed.dev/debugMode": true
    }
  }
}
```

保留的 `_meta` 根级键（用于 W3C trace context）：
- `traceparent`
- `tracestate`
- `baggage`

**MUST NOT** 在规范类型的根级添加自定义字段——所有名称保留给未来协议版本。

### 16.2 扩展方法

以 `_` 开头的方法名保留给扩展：

```json
{
  "method": "_zed.dev/workspace/buffers",
  "params": { "language": "rust" }
}
```

- 扩展请求：含 `id`，期望响应
- 扩展通知：不含 `id`，单方向
- 不识别的扩展请求 → 返回 -32601 Method not found
- 不识别的扩展通知 → SHOULD 忽略

### 16.3 扩展能力声明

在 capabilities 的 `_meta` 中声明扩展：

```json
{
  "capabilities": {
    "session": { "load": {} },
    "_meta": {
      "zed.dev": {
        "workspace": true,
        "fileNotifications": true
      }
    }
  }
}
```

### 16.4 枚举/联合类型扩展规则

- `_` 前缀值 → 实现特定扩展
- 非 `_` 前缀的未知值 → 保留给未来 ACP 变体
- 扩展 MUST NOT 定义非 `_` 前缀的自定义值
- 实现 MUST NOT 将未知非 `_` 值视为自定义扩展
- 存储回放/代理转发时 SHOULD 保留未知值

---

## 17. 会话列表与删除

### 17.1 列出会话

```json
{
  "method": "session/list",
  "params": {
    "cwd": "/home/user/project",
    "cursor": "eyJwYWdlIjogMn0="
  }
}
// 响应
{
  "result": {
    "sessions": [
      {
        "sessionId": "sess_abc123",
        "cwd": "/home/user/project",
        "title": "Implement session list API",
        "updatedAt": "2025-10-29T14:22:15Z",
        "_meta": { "messageCount": 12, "hasErrors": false }
      }
    ],
    "nextCursor": "eyJwYWdlIjogM30="
  }
}
```

| 参数 | 必填 | 说明 |
|------|------|------|
| `cwd` | ❌ | 按工作目录过滤（绝对路径） |
| `cursor` | ❌ | 分页游标（不透明） |

| 响应字段 | 说明 |
|---------|------|
| `sessions[]` | SessionInfo 数组 |
| `sessions[].sessionId` | 唯一标识 |
| `sessions[].cwd` | 工作目录 |
| `sessions[].title` | 标题（可选） |
| `sessions[].updatedAt` | RFC 3339 时间戳 |
| `nextCursor` | 有则表示还有更多结果 |

无匹配时返回空数组，不是 null。

### 17.2 会话元数据实时更新

```json
{
  "update": {
    "sessionUpdate": "session_info_update",
    "title": "Implement user authentication",
    "_meta": { "tags": ["feature", "auth"], "priority": "high" }
  }
}
```

所有字段可选，仅包含变更字段，`null` 清除字段。

### 17.3 删除会话（需 `session.delete` 能力）

```json
{
  "method": "session/delete",
  "params": { "sessionId": "sess_abc123" }
}
// 响应
{ "result": {} }
```

- 删除后不再出现在 `session/list` 结果中
- 删除不存在的 session SHOULD 静默成功
- 软删除还是硬删除由实现决定
- 删除活动 session 的行为由实现定义

### 17.3 omniterm 侧接入状态（2026-10-06 实探）

`session/delete` 已接入「删除会话」链路，2026-10-09 起为**两段式**：
`DELETE /api/v1/sessions/{id}?delete_agent_side=true` 在 agent 子进程仍活着时就地发
`session/delete` 再 shutdown（省一次 spawn）；进程未驻留（已释放 / 回收 / 后端重启 /
连接已死）则立即返回 `agent_side:"pending"`，客户端随后调
`DELETE /api/v1/agents/{id}/acp-sessions/{acp_session_id}?cwd=<workspace_path>`——该
端点临时拉起一个短命 agent 进程（不注册 supervisor，spawn 与 RPC 各 15s 预算）现场探明
能力后补发，随后立即收尾。勾选即承诺，用户不必自己先恢复会话（实测 opencode / pi-acp
的 `session/delete` 按 id 生效、不要求是创建该会话的那个进程；两段式实测 opencode：
第一段 4ms 返回 `pending`、第二段 0.84s 返回 `deleted`）。响应体 `agent_side` 四态
（`deleted` / `skipped` / `pending` / `not_requested`）。能力判据来自 initialize 响应的
`agentCapabilities.sessionCapabilities.delete`（marker 空结构，存在即支持），经
`capabilities` WS 帧的 `agent_delete` 下发前端做勾选框门控（前端仅对「已知不支持」
禁用；能力未知与进程已释放可勾选）。`session/list` 尚未接入。

**多实现差异（§8，实测取证，勿把单一实现当约定）**：

| 实现 | `sessionCapabilities` | `session/delete` 实测 | 备注 |
|------|----------------------|----------------------|------|
| opencode 2.0.24 | `list`+`delete`+`fork`+`resume`+`close`+`additionalDirectories` | ✅ 0.1s 回 `{}`；删后 `session/list` 中消失；重复删同样回 `{}` | 行为最完整，可作为参考实现 |
| pi-acp 0.0.34 | `list`+`delete` | ✅ 1.2s 回 `{}`；重复删仍回 `{}` | ⚠️ `session/list` **不列出刚新建的会话**（同 cwd 下 `session/new` 后 list 返回 0 条）——不能拿 list 结果反推 delete 是否生效 |
| omp 18.7.0 | `list`+`fork`+`resume`+`close`（**无 delete**） | 未调用 | 未声明即不支持 |
| codebuddy | **完全无 `sessionCapabilities`** | 未调用（不盲发） | 连 `session/list` 也回 `-32601 Method not found` |

结论（写进实现的三条约束）：
1. **未声明 = 不支持**，不盲发——盲发会让 `method not found` 与真失败混为一谈；
2. **`session/delete` 成功 ≠ 文件已删**：软删/硬删由实现决定，UI 文案只能说
   「从 agent 会话列表移除」；
3. **不能只按 `session/list` 验证删除效果**（pi-acp 反例），单测与回归须以
   RPC 往返本身（fake agent 事件日志）为准。

---

### 17.4 会话标题：多实现实测（2026-10-16，勿把单一实现当约定）

两条通道都能拿到 agent 侧标题，但**没有一条对所有实现可用**。最小 JSON-RPC 探针实测（直连 `initialize` + `session/list`，只读）：

| 实现 | `sessionCapabilities` | `session/list` 的 `title` | live `session_info_update.title` |
|------|----------------------|--------------------------|----------------------------------|
| opencode 2.0.24 | `list`+`delete`+`fork`+`resume`+`close`+`additionalDirectories` | ✅ 全有、质量高（`检查待提交改动`）；旧会话退化成 `New session - <ISO时间>` | ❌ 从不发（只发 `_meta` 厂商键） |
| qodercli 1.1.68 | `list`+`delete`+`fork`+… | ✅ 短句（`查看未发布改动`） | ❌ 只有 schema 定义，无发送点 |
| pi-acp 0.0.34 | `list`+`delete` | ✅ 有，但 = **用户首条消息原文**（可能极长、含 shell 提示符） | ⚠️ 仅在用户敲 `/name <title>` 后发 |
| omp 18.7.0 | `list`+`fork`+`resume`+`close`（无 delete） | ⚠️ **部分缺省**（实测 50 条仅 1 条有） | ✅ **自动 LLM 生成**（首条消息后一次模型调用产 3-7 词标题；`refreshOnReplan` 会重生成） |
| codebuddy | **无 `sessionCapabilities`** | ❌ 整个方法 `-32601 Method not found` | ❌ 只发 `_meta` |

写进 omniterm 实现的四条约束：

1. **`title` 是可选字段**，必须容忍缺省（展示回落 session_id 截断；回填时缺省跳过）；
2. **`SessionInfo.title` 缺省 ≠ `SessionInfoUpdate.title: null`**：前者是普通 `Option`（字段缺席 = 该实现没给），后者是 `MaybeUndefined` 的 `Null`（协议「清除」语义）。混为一谈会让 omp 一拉 `session/list` 就擦掉 live 通知刚写好的标题；
3. **`session/list` 不做能力 gate**：能力位覆盖不一（omp 声明 `list` 却对部分会话不给 title），gate 会把「不支持」与「声明了但 RPC 失败」混成一谈——`Method not found` 原文已足以对用户如实交代；
4. **只读枚举不发 `session/new`**：否则每次拉列表都在 agent 自己历史里留一条空会话（opencode 实测即多一行 `New session - <时间>`）——枚举动作会污染它正在展示的数据。

**终端 OSC 标题刻意不用作会话名**（结论沉淀，避免重复调研）：链路本来就在（pty `VtState::title()` 截获 OSC 0/2 → `WatchTarget.title` → tmux `#{pane_title}`），但内容是**状态串**——Claude Code = `⠹ agent is thinking`（`claude.toml` 的 braille spinner 正则）、Codex = `Codex — Action Required`、普通 shell = hostname；且 `agent/watch.rs` 只给「识别出 agent 的 pane」建 entry，普通 shell 标题进不来。拿它当名字会让侧栏每秒跳一次。

宿主侧落地见 `docs/architecture/backend.md`「agent 侧会话标题回填」与 `docs/dev/plans/2026-10-16-session-title-backfill.md`。

### 17.5 `session/load` 重放：多实现实测（2026-12-19，勿把单一实现当约定）

协议只规定 agent 可接受 `session/load` 并按实现选择回放历史，具体回放什么由实现决定：

| 维度 | 实测 Claude 适配器（claude-agent-acp） | 宿主兜底 |
|------|----------------------------------------|----------|
| 内部合成用户条目 | 压缩续写摘要（`This session is being continued from a previous conversation that ran out of context…`）与 `[Request interrupted by user]` / `[Request interrupted by user for tool use]` 以 `user_message_chunk` 回放 | 前端重放分类时用 `isSyntheticReplayUserText` 丢弃已确认形态（live/RAW 解码不过滤），不落成 user 行 |
| 用户图片附件 | 与文字共享同一 `messageId` 的独立 `user_message_chunk`（image content block） | 前端按 `messageId` 合并文字/图片（重复文本片段也追加，空 `messageId` 不合并）并异步生成缩略图，单消息图片守 64 张/32MiB；重放 user 落库与 assistant 共用缩略图优先 + 单张 512KiB / 单条 1MiB 预算（超限占位），同步按 2MiB 目标分批并受 4MiB 请求体上限约束；未知 content 不落 SYSTEM 气泡 |
| 历史 `async_task_*` 通知 | load 期间原样重放历史后台任务生命周期 | 后端 load 在途计数期间丢弃重放帧（`AcpClient::load_replay_active`），否则重复落 system 行并污染 active 注册表 |
| 回放缺失的附件块 | 部分路径/旧前端只重建文字，sync 回写会覆盖 DB user 附件 | 后端 `sync_messages_excluding::would_drop_user_attachments` 按图片/文件类型分别计数并区分真实附件与 `omitted` 占位（真实附件不得减少），保留原 blocks；批量同步以 `exclude_ids`/`consumed_ids` 保持一行只消费一次 |

其它实现不保证具备上述形态（可能回放全量、部分或空历史，也可能不重放历史后台任务）；宿主只对已实测形态做识别，不得据 Claude 行为推断协议约定。细节见 `docs/architecture/frontend.md`「用户消息重放」与 `docs/architecture/backend.md`「Multi-implementation compatibility」。

## 18. Client 实现清单

### 18.1 Client → Agent 方法（Client 调用）

| 方法 | 类型 | 必须实现 | 说明 |
|------|------|---------|------|
| `initialize` | request | ✅ 必须 | 握手协商 |
| `auth/login` | request | 条件 | Agent 声明 authMethods 时 |
| `auth/logout` | request | 条件 | Agent 声明 authMethods 时 |
| `session/new` | request | ✅ 必须 | 创建会话 |
| `session/resume` | request | ✅ 必须 | 恢复会话 |
| `session/close` | request | ✅ 必须 | 关闭会话 |
| `session/prompt` | request | ✅ 必须 | 发送 prompt |
| `session/list` | request | ✅ 必须 | 列出会话（omniterm：**已接入**——`GET /agents/{id}/acp-sessions?cwd=`，探针短命进程 + 有界翻页，见 §17.4） |
| `session/delete` | request | 条件 | Agent 声明 session.delete 时（omniterm：**已接入**——删会话勾选「同时永久删除 agent 侧会话记录」，见 §17.3） |
| `session/set_config_option` | request | 可选 | 设置配置选项 |
| `session/cancel` | notification | ✅ 必须 | 取消活动工作 |

### 18.2 Agent → Client 方法（Client 实现 handler）

| 方法 | 类型 | 必须实现 | 说明 |
|------|------|---------|------|
| `session/update` | notification | ✅ 必须 | 接收所有 session 事件 |
| `session/request_permission` | request | ✅ 必须 | 权限请求 |
| `terminal/create` | request | v1 可选 | 创建终端 |
| `terminal/output` | request | v1 可选 | 获取终端输出 |
| `terminal/wait_for_exit` | request | v1 可选 | 等待终端退出 |
| `terminal/kill` | request | v1 可选 | 杀终端 |
| `terminal/release` | request | v1 可选 | 释放终端 |
| `fs/read_text_file` | request | 可选 | 读文件 |
| `fs/write_text_file` | request | 可选 | 写文件 |

### 18.3 session/update 事件类型汇总

| sessionUpdate | 说明 | 关键字段 |
|---------------|------|---------|
| `state_update` | 状态变更 | `state`, `stopReason` |
| `user_message` | 用户消息（完整） | `messageId`, `content` |
| `user_message_chunk` | 用户消息（追加） | `messageId`, `content` |
| `agent_message` | Agent 消息（完整） | `messageId`, `content` |
| `agent_message_chunk` | Agent 消息（追加） | `messageId`, `content` |
| `agent_thought` | Agent 思考（完整） | `messageId`, `content` |
| `agent_thought_chunk` | Agent 思考（追加） | `messageId`, `content` |
| `tool_call_update` | 工具调用更新 | `toolCallId`, `title`, `kind`, `status`, `content`, `locations` |
| `tool_call_content_chunk` | 工具内容追加 | `toolCallId`, `content` |
| `plan_update` | 计划更新 | `plan.type`, `plan.planId`, `plan.entries` |
| `usage_update` | 使用量更新 | `used`, `size`, `cost` |
| `session_info_update` | 会话元数据 | `title`, `updatedAt` |
| `available_commands_update` | 命令列表 | `availableCommands` |
| `config_option_update` | 配置选项 | `configOptions` |
| `terminal_update` | 终端状态 | `terminalId`, `command`, `cwd`, `output`, `exitStatus` |
| `terminal_output_chunk` | 终端输出追加 | `terminalId`, `data` |

---

## 19. 错误码参考

遵循 JSON-RPC 2.0 错误处理：

| 错误码 | 含义 |
|--------|------|
| `-32700` | Parse error（解析错误） |
| `-32600` | Invalid Request（无效请求） |
| `-32601` | Method not found（方法未找到） |
| `-32602` | Invalid params（无效参数） |
| `-32603` | Internal error（内部错误） |
| `-32800` | Request Cancelled（请求已取消） |

- 成功响应包含 `result` 字段
- 错误响应包含 `error` 对象（含 `code` 和 `message`）
- 通知永远不接收响应

---

## 附录：完整交互时序

```
Client                                          Agent
  |                                               |
  |--- initialize (protocolVersion, caps) ------->|
  |<-- initialize response (version, caps) -------|
  |                                               |
  |--- auth/login (methodId) -------------------> |  (如需认证)
  |<-- auth/login response -----------------------|
  |                                               |
  |--- session/new (cwd, mcpServers) -----------> |
  |<-- session/new response (sessionId, config) --|
  |                                               |
  |<-- session/update (available_commands) -------|  (可选)
  |<-- session/update (config_options) ----------|  (可选)
  |                                               |
  |--- session/prompt (prompt[]) ---------------> |
  |<-- session/prompt response ({}) --------------|
  |                                               |
  |<-- session/update (user_message) -------------|
  |<-- session/update (state_update: running) ---|
  |                                               |
  |<-- session/update (plan_update) -------------|  (可选)
  |<-- session/update (agent_message_chunk) -----|  (流式)
  |<-- session/update (agent_message_chunk) -----|
  |<-- session/update (tool_call_update) --------|
  |                                               |
  |<-- session/request_permission (id=5) --------|  (可选)
  |--- permission response (allow) ------------->|
  |                                               |
  |<-- session/update (tool_call_update: in_progress) |
  |<-- session/update (tool_call_content_chunk) -|
  |<-- session/update (tool_call_update: completed) |
  |                                               |
  |<-- session/update (usage_update) ------------|  (可选)
  |<-- session/update (agent_message_chunk) -----|
  |                                               |
  |<-- session/update (state_update: idle,       |
  |    stopReason: end_turn) --------------------|
  |                                               |
  |--- session/prompt (next message) ----------> |  (继续对话)
  |                                               |
  |--- session/cancel -------------------------> |  (可选取消)
  |<-- session/update (state_update: idle,       |
  |    stopReason: cancelled) ------------------|
  |                                               |
  |--- session/close (sessionId) --------------> |  (结束)
  |<-- session/close response -------------------|
```

---

## 参考链接

| 资源 | 地址 |
|------|------|
| ACP 官网 | https://agentclientprotocol.com/ |
| 协议仓库 | https://github.com/agentclientprotocol/agent-client-protocol |
| TS SDK | https://github.com/agentclientprotocol/typescript-sdk |
| TS SDK examples | `typescript-sdk/src/examples/` |
| JSON Schema (v2) | `schema/v2/schema.json` |
| JSON Schema (unstable) | `schema/v2/schema.unstable.json` |
| v1→v2 迁移指南 | `docs/protocol/v2/migration.mdx` |
| 参考实现（Obsidian） | https://github.com/RAIT-09/obsidian-agent-client |
