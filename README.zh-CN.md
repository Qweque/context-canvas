# context-canvas

**给 AI 用的项目上下文画布。** 本地优先，跨设备同步，CLI 代理和网页版 AI 共用同一张图。

[English](README.md) | 简体中文

![canvas](docs/canvas.png)

把用户意图、AI 产出、文件和资源沉淀成一张带类型的关系图。下次打开项目时，不用重新解释、不用反复检索——直接拿到一份预算内的上下文包（Context Pack）。

- **省 token**：只注入相关子图，长文本优先用摘要，回答约定压掉废话。
- **省次数**：预计算 bundle + 图邻接导航，替代一轮轮搜索。
- **省额度**：网页端注入的包里带输出契约（不复述、只给 delta、限制长度）。
- **跨 AI**：Claude Code、Codex、ChatGPT、Claude、Gemini 写进同一张图。
- **本地优先**：数据在 `.canvas/`，没有账号，没有云同步。

## 为什么

用 AI 做项目时，上下文散落在：CLI 会话、网页对话、文件、笔记、链接。换一个 AI 就要重讲一遍；同一个 AI 下次打开又要重新搜索。`context-canvas` 把这件事变成一张图：

```
一次采集 ──▶ 节点 + 类型化边 ──▶ 预算内 bundle ──▶ 任意 AI
                 ▲                        │
                 └──── 回答回收 ◀──────────┘
```

适不适合你、和 `CLAUDE.md`/grep/RAG 的区别，见 [docs/why.md](docs/why.md)。

## 特性

| 能力 | 说明 |
|---|---|
| 事件溯源 | `.canvas/events/*.jsonl` 是唯一真相源；SQLite 只是可重建投影 |
| 跨设备同步 | events 是纯文本，git / Syncthing / OneDrive 任选；按事件 id 并集、lamport 重放 |
| CLI 采集 | 解析 Claude Code transcripts，`UserPromptSubmit` hook 实时采集 |
| 网页采集 | 浏览器扩展抓取 ChatGPT / Claude / Gemini 对话 |
| 上下文包 | 查询 → 激活扩散 → 预算裁剪 → Markdown，自带 token 估算 |
| 包缓存 | 按查询/预算缓存，图一变就失效；`ccanvas cache` 查看 |
| 会话增量 | 首包完整，后续只补新的外部上下文，并有 token 上限 |
| 分页 | `--page-size` / `--page` 与 MCP 的 `page_size` / `page`；第 1 页带回答约定 |
| 回答约定 | 不复述、只给 delta、先结论后展开、不确定只问一个问题 |
| 检索 | 中文二元组做候选 + 最长公共子串打分，标题命中优先，整句加成 |
| 可视化画布 | 零依赖力导向图，点击节点看内容与邻接，一键生成 bundle |
| Token 账本 | 从 transcript 读取**真实** input/output/缓存用量，按会话统计；`ccanvas ab` 对比带/不带 bundle 的工具调用率 |
| 配对实测 | `ccanvas bench` 用 `claude -p` 同题跑带包/不带包，统计工具调用与成本 |
| 新鲜度 | 增量 ingest、节点时间戳；transcript 在上次 ingest 后有更新时，包内直接警告 |
| 自动连边 | 确定性 token 重叠相似度，给孤立节点补 `similar_to` 边 |
| Warm start | `ccanvas resume` 恢复上次任务与资源，`--open` 直接打开文件/链接 |
| Claude Code 插件 | hooks 自动采集、首条 prompt 按任务类型决定是否注入、直接提供 MCP 工具 |
| 双语上下文包 | 回答约定与分区标题按查询语言自动切换中英文 |
| 离线检查 | `ccanvas bench --offline` 报告检索覆盖率与 token 成本；`ccanvas gate-eval` 报告闸门分类准确率，都不调用模型 |
| 自检 | `ccanvas doctor` 检查 node、画布、transcript 与 ingest 状态 |
| 隐私保护 | 采集前自动抹掉常见 API key 与私钥；`.canvas/` 默认拒绝被 git 提交 |
| MCP | 搜索、邻接、bundle、写节点、连边、最近节点，供任意 MCP 客户端使用 |

## 架构

```
CLI / hooks / MCP ──写──▶ .canvas/events/<device>.jsonl   唯一真相源（可同步）
                                  │ 重放
                                  ▼
                           .canvas/canvas.db                SQLite 投影（可重建）
                                  │
             ┌────────────────────┼────────────────────┐
             ▼                    ▼                    ▼
         bundle / MCP        HTTP API (127.0.0.1)   画布 UI
                                  ▲
                                  │
                         浏览器扩展（网页 AI 采集/注入）
```

冲突语义：节点最后写入覆盖（lamport 排序），边幂等加法，删除用墓碑事件。`canvas.db` 丢了就 `ccanvas rebuild`。

## 快速开始

```bash
git clone <repo> && cd context-canvas
npm install
npm run build
npm link            # 可选：之后直接使用 ccanvas

cd <你的项目>
ccanvas start       # init + 解析 Claude Code 记录 + 打开画布
ccanvas bundle "当前在做什么"
```

还没有对话记录？先看演示：

```bash
ccanvas demo --serve
```

## Claude Code 插件（推荐）

仓库本身就是一个 Claude Code 插件市场。装好之后，每次会话都会自动增量采集 transcript、在首条 prompt 按任务类型决定是否注入上下文包（见[什么时候注入](#什么时候注入什么时候不注入)）、记录用户 prompt，并直接提供 MCP 工具，不用逐个项目配 hook。

```bash
# 先构建一次，让插件有 CLI 可调用
cd context-canvas && npm install && npm run build
```

然后在 Claude Code 里：

```bash
# 先 clone 并构建一次（SQLite 驱动按平台分发，不能只靠文本文件）
git clone https://github.com/Qweque/context-canvas
cd context-canvas && npm install && npm run build

# 然后在 Claude Code 里
/plugin marketplace add /path/to/context-canvas
/plugin install context-canvas@context-canvas
```

只从 GitHub 添加 marketplace 时没有 `dist/` 和 `node_modules`，所以要先把本地 checkout 构建好，再用本地路径添加。不要依赖同名的 npm 包：npm 上的 `context-canvas` 属于另一个项目。以后如果用唯一包名发布，可设 `CCANVAS_NPX_SPEC=@scope/context-canvas@latest` 开启 npx 回退。

| 组件 | 行为 |
|---|---|
| `SessionStart` hook | 增量 ingest；默认不注入包 |
| 首条 prompt 闸门 | 只有“上下文型任务且命中历史”时才注入完整的包 |
| 会话增量 | 后续 prompt 只补充新的、相关的外部上下文，并受 token 预算限制 |
| `Stop` / `SessionEnd` hook | 增量采集刚结束的会话 |
| `UserPromptSubmit` hook | 记录 prompt；后续只发增量，不再发第二个完整包 |
| MCP server | `context_bundle`、`search_nodes`、`get_neighbors`、`add_node` 等 |
| 命令 | `/context-canvas:recall`、`/context-canvas:remember`、`/context-canvas:canvas-status` |
| 技能 | 告诉 agent 什么时候查图而不是重新搜仓库 |

首次在某个项目会话时自动创建 `.canvas/`。不想同步就把 `.canvas/` 加进 `.gitignore`。

环境开关：

- `CCANVAS_INJECT=0` — 完全不注入包；`=1` 恢复“会话开始无条件注入”的旧行为
- `CCANVAS_INJECT_PROMPT=1` — 每次 prompt 都注入（昂贵）；`=0` 完全关闭 prompt 注入
- `CCANVAS_NPX_SPEC` — 插件包装脚本的可选 npx 回退，例如 `@scope/context-canvas@latest`；默认关闭，因为无 scope 的 npm 名字属于另一个项目
- `CCANVAS_SESSION_TOKEN_BUDGET=3000` — 单会话注入 token 上限（含首包）；`=0` 关闭首包后的增量
- `CCANVAS_CACHE=0` — 关闭上下文包缓存；`CCANVAS_CACHE_TTL_HOURS`（默认 24）和 `CCANVAS_CACHE_MAX`（默认 200）可调
- `CCANVAS_GATE_LOG=1` — 把闸门判断追加到 `.canvas/gate-log.jsonl`
- `CCANVAS_AUTO_INIT=0` — hook 不再自动创建 `.canvas/`
- `CCANVAS_NO_REDACT=1` — 关闭密钥抹除（不建议）
- `CCANVAS_LANG=zh|en` — 强制上下文包语言（默认按查询自动判断）
- `CCANVAS_ROOT` / `CLAUDE_PROJECT_DIR` — 覆盖项目根目录

### 什么时候注入，什么时候不注入

闸门在 prompt 写入图之前运行，所以不会拿 prompt 匹配自己。

- **代码类任务跳过**：修复、实现、重构、调试、运行、测试、改文件，或者 prompt 里出现文件路径、shell 命令、堆栈信息——这些去仓库和工具里找更快，包里没有代码答案，注入只会白花 token。裸代码名词（`sql`、`函数`）和库名（`sql.js`）只算弱信号；“为什么选 sql.js”是决策问题，“改 sql.js”才是代码任务。如果靠前的命中全是文件节点，也按代码任务处理。
- **上下文类任务才评估**：决策、原因（“为什么上次…”）、方案、进度、状态（包括“修好了吗？”）、需求、取舍、续接。只有在命中足够强时才注入：prompt 的内容词至少一半出现在靠前节点里，或有一段很长的原文命中。
- **按任务选材**：决策类优先 `decision/note`；进度类优先最近的 `intent/decision`，单节点更短、预算上限约 2k 字符，避免状态包膨胀。
- **纯续接**（“继续”“接着上次”）注入最近活动，这正是 warm start 的场景。
- **只有首包是完整的**：之后只发紧凑增量——首包之后由**其他入口**新增的节点（浏览器扩展、另一个 AI 会话、手动笔记），绝不会重发本会话自己产生的 prompt 和回答。增量还必须与当前 prompt 相关，且整个会话不超过 `CCANVAS_SESSION_TOKEN_BUDGET`。这样实时新增内容不会把首包省下的 token 又花回去。
- **弱命中不注入**：图里没有具体相关内容就不花 token。默认偏向“不注入”。

本地检查判断依据：

```bash
ccanvas gate "为什么选 better-sqlite3？"        # 判断 + 分数
ccanvas gate "继续" --show                     # 顺便打印包
ccanvas gate-eval                              # 32 条标注 prompt 的分类/注入检查
```

图不是启动后不变的。上下文包按查询和预算缓存，节点或边一变化缓存立即失效，所以新内容不会命中旧包。用 `ccanvas cache` 查看缓存，`--clear` 清空。首包是一个会话的稳定基线；增量包不缓存，因为它依赖会话水位和本会话已经看过什么。

### 上下文包分页

大包可以按页取，分页是可选功能；不传 `--page-size` 仍然返回完整的包。

```bash
ccanvas bundle "架构设计" --page-size 3000 --page 1
ccanvas bundle "架构设计" --page-size 3000 --page 2
```

分页按已排序节点的渲染字符数贪心切分，所以每页大小可预期。只有第 1 页带回答约定，后续页把预算都用在内容上。页头和页脚显示 `第 N/M 页`，`--json` 里也有 `page`、`pages`。MCP 的 `context_bundle` 接受 `page_size` 和 `page`，agent 可以按需再取下一页。每一页单独缓存。

hook 包装脚本按本地 `dist/` → `ccanvas` 的顺序找 CLI，都找不到就静默退出，不会打断会话。它**不会**自动运行 `npx context-canvas@latest`：npm 上的这个名字属于另一个项目。需要 npx 回退时，用 `CCANVAS_NPX_SPEC` 指向你自己控制的包。

## 命令

```
ccanvas start [--port 4173] [--pair] [--no-open] 一步完成 init + ingest + serve
ccanvas demo [--serve]                  生成演示项目，打印 bundle，可选打开画布
ccanvas init [--name <name>]            创建 .canvas/
ccanvas ingest [--dir <path>] [--link] [--full] [--no-redact]
ccanvas bundle [query] [--budget 8000] [--since 24h|ISO] [--fresh] [--no-cache] [--lang zh|en] [--json] [--copy]
ccanvas bench "<question>" [--query <q>] [--runs 1] [--max-turns 6] [--model <id>]
ccanvas bench --offline                 确定性检索检查，不调用模型
ccanvas gate "<prompt>" [--budget 2500] [--show] [--json]  判断是否值得注入
ccanvas gate-eval [--json]               32 条标注 prompt 的闸门检查，不调用模型
ccanvas cache [--clear] [--json]         上下文包缓存：大小、清空
ccanvas stats                           token 账本：真实用量 vs 注入量
ccanvas usage [--limit 20] [--since 7d] 按会话查看真实 token 用量
ccanvas ab [--with <id>] [--without <id>]  工具调用率：带 vs 不带 bundle
ccanvas home [--json]                   列出已注册项目
ccanvas autolink [--threshold 0.3]      相似节点自动连边
ccanvas resume [--limit 10] [--bundle] [--open]
ccanvas resource <file|url|app> <value> 登记资源，供 warm start 打开
ccanvas serve [--port 4173] [--pair] [--open] 本地画布 + HTTP API
ccanvas status / doctor / sync / rebuild
ccanvas note "<title>" [content]
ccanvas link <from> <to> [--type ...] [--evidence ...]
ccanvas hook [--inject] [--auto-init]   Claude Code hook 入口
ccanvas mcp                             MCP server (stdio)
```

`ingest` 是增量的：记录每个文件的字节偏移，只读新增行，重新打开项目很快；`--full` 强制重解析。

`bundle --since` 只取某个时间之后更新的节点，用于“上次之后有什么变化”的 delta 包。`bundle --fresh` 先增量 ingest 再打包，保证包是最新的。`bundle` 默认复用缓存到图变化为止（`--no-cache` 关闭）。`--copy` 把上下文包放进剪贴板，不用扩展也能直接粘贴到 ChatGPT / Claude / Gemini。

`bench` 回答“到底省不省”：同一个问题用 `claude -p` 跑两遍（带包/不带包），从 transcript 统计工具调用、token 与成本。

`home` 列出 `init` / `start` 注册过的所有画布（`~/.ccanvas/projects.json`）。

## 画布 UI

```bash
ccanvas serve --open
```

- 节点按类型着色，大小随访问热度变化
- 搜索高亮、拖拽平移、滚轮缩放
- 点击节点查看全文与邻接，可跳转
- “生成上下文包”直接预览并复制 Markdown
- 服务只监听 `127.0.0.1`，API 需要 token

## 接入 Claude Code

上面的插件是零配置路径。不用插件时，手动注册 MCP：

```bash
claude mcp add canvas --scope user -- node <绝对路径>/dist/cli/index.js mcp
```

MCP 工具：`search_nodes`、`get_neighbors`、`context_bundle`、`recent_nodes`、`add_node`、`link_nodes`、`project_status`。

任意 MCP 客户端（Cursor、Codex、自建 agent）都能用同一个 stdio server：

```json
{
  "mcpServers": {
    "canvas": {
      "command": "node",
      "args": ["<绝对路径>/dist/cli/index.js", "mcp"]
    }
  }
}
```

客户端要在项目目录里启动：server 从当前工作目录解析 `.canvas/`，也可以用 `CCANVAS_ROOT` 指定。

不用插件时的手动采集（项目 `.claude/settings.json`）：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node <绝对路径>/dist/cli/index.js hook"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node <绝对路径>/dist/cli/index.js hook"
          }
        ]
      }
    ]
  }
}
```

加 `--inject` 会把 bundle 直接注入本次对话（会消耗 token，默认关闭）。

## 浏览器扩展

`extension/` 是 Manifest V3 扩展：

1. `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序
2. 在项目里 `ccanvas serve --pair`，把打印的一次性配对码填进扩展（10 分钟有效），也可以直接填 token
3. 支持 ChatGPT / Claude / Gemini：采集当前对话、注入上下文包、打开画布

扩展把 token 放在请求头里，画布页面从 URL fragment 读取 token，不会出现在 URL 查询串或服务端日志里。

详见 [extension/README.md](extension/README.md)。

## 跨设备同步

任选一种传输，`events/` 和 `canvas.json` 必须同步，`canvas.db` 不要同步：

**git**

`.canvas/.gitignore` 默认忽略整个目录（对话内容敏感）。要同步就把规则换成只保留事件日志和元数据：

```gitignore
*
!.gitignore
!canvas.json
!events/
!events/**
```

提交 `.canvas/`，另一台机器 `ccanvas sync`。不要提交 `canvas.db`、`server.json` 或 `ingest-state.json`。

**Syncthing / OneDrive**
把 `.canvas/` 设为同步目录，忽略 `canvas.db`。

## 隐私

所有数据都在本机：对话在本地解析，事件是 `.canvas/` 下的纯文本，HTTP 服务只监听 `127.0.0.1` 且需要 token。`.canvas/` 里会有你的对话原文，所以 `init` 会写入嵌套的 `.canvas/.gitignore` 默认忽略整个目录，不可能被误提交。要同步时按上面的规则显式放开。

采集前会抹掉常见密钥形状：`sk-…` / `sk-ant-…`、GitHub token（`ghp_…`、`github_pat_…`）、AWS key（`AKIA…`）、Slack token（`xox…`）、`Bearer` token、私钥块和 `password=…`。这是尽力而为，不是安全边界；除非你清楚风险，否则不要设 `CCANVAS_NO_REDACT=1`。

## Token 是怎么省的

1. **子图预算**：bundle 默认 8k 字，单节点 700 字，按预算截断。
2. **摘要优先**：超过 800 字的 AI 产出在采集时生成抽取式摘要，注入时用摘要而不是全文；同一条长行在多个节点里出现时只计一次。
3. **回答契约**：bundle 头部固定“回答约定”，压掉复述和铺垫。
4. **先缓存，再增量**：包缓存到图变化为止；同一会话在首包之后只发新的、相关的外部节点，并由 `CCANVAS_SESSION_TOKEN_BUDGET` 封顶。
5. **取代关系**：新节点 `supersedes` 旧节点时，只注入当前结论。
6. **少探索**：模型不用多轮 grep/读文件找上下文，这是省 token 的主要来源。
7. **该省才花**：代码任务和弱命中不注入；上下文任务按类型选材，状态包默认不超过约 2k 字符。

### 账本怎么读

`ccanvas ingest` 会从 Claude Code transcript 里抽取每个会话的**真实用量**（按 `message.id` 去重，因为同一条消息会被重复写入）：

```bash
ccanvas usage --since 7d     # 每个会话的 input / output / 工具调用次数
ccanvas stats                # 注入量 vs 真实输入；有样本时给工具调用率对比
ccanvas ab                   # 带 bundle vs 不带 bundle 的每次调用工具数
```

诚实说明：

- **“注入 vs 实际输入”不是节省**，只是说明注入包相对整次会话很小。
- 真正的因果指标是**工具调用率**（每次模型调用触发的工具数）。bundle 的价值是减少探索轮次；`ccanvas ab` 在有足够的带/不带 bundle 会话样本后给出对比。
- `ccanvas bench` 把配对对比自动化：同一个问题带包/不带包各跑一次 `claude -p`，从各自 transcript 数工具调用，输出 token 和成本。用 `--runs 3` 平均掉噪声。
- bundle token 是**混合估算**（中文约 1 token/字，英文约 1 token/4 字符）；账本里的真实用量来自 API 返回的 usage 字段。
- 包可能过时：头部有生成时间，每个节点带更新日期，transcript 在上次 ingest 后更新时包内会直接警告。

### 一次实测（2026-12-05，`claude -p`，同一提示，各跑一次）

可用 `ccanvas bench "<问题>" --query "<检索词>"` 复现。

问题只能从**项目历史**里得到答案（“实测每次模型调用平均输入 token 是多少？”）：

| | 工具调用 | 结果 | 成本 |
|---|---|---|---|
| 不带包 | 15 | 达到轮次上限，**没答出来** | $0.164 |
| 带包 | 0 | **答对**（≈9,552 输入 token/次） | $0.026 |

问题问的是**包里没有的代码常量**：

| | 工具调用 | 结果 | 成本 |
|---|---|---|---|
| 不带包 | 5 | 答对 | $0.140 |
| 带包 | 6 | 答对（包没覆盖，仍去读了代码） | $0.250 |

结论：答案在对话历史里时，包非常划算；答案一个 grep 就能找到时，包不会省。过时的包还会自信地答错——依赖前先重新 `ccanvas ingest`。以上各只跑了一次，不是受控实验。

后来对同一个“答案只在历史里”的问题做了 **3 组配对**：工具调用 46 → 24（−48%），输入 token 460,635 → 315,569（−31%），成本 $0.844 → $0.630（−25%）；不带包 0/3 完成，带包 2/3 完成。逐次数据、一个“grep 就能找到”的反例和口径说明见 [docs/measurements.md](docs/measurements.md)。

## 性能（2026-12-05，Windows 11，Node 24，单机实测）

| 操作 | 耗时 |
|---|---|
| `SessionStart` hook，稳态 | 约 170 ms |
| `SessionStart` hook，首次遇到 10 MB transcript | 约 0.9 s |
| `UserPromptSubmit` / `Stop` hook | 约 125 ms |
| 340 MB transcript 冷启动 ingest | 约 10 s（加预筛前 22 s） |
| 闸门命中时注入的上下文 | 约 2.5k 字符 ≈ 1.3k tokens |

预筛会跳过元数据和工具输出记录（约占 transcript 字节数的 60%），不再对它们做 `JSON.parse`；解析出的节点与用量计数和全量解析一致。会话开始不再默认注入，闸门等第一条 prompt，只在“上下文型任务且命中足够强”时注入；代码任务和弱命中都跳过。MCP 工具 schema 约占 750 tokens 的缓存提示开销。以上是单机、单数据集实测，不是基准测试套件。

### 离线检索检查

`ccanvas bench --offline`（或 `npm run bench:offline`）回答一个更便宜的问题：包里还找得到那个事实吗，代价多少 token？确定性、无需 API key、可进 CI。

合成数据：10 个问题、80 条消息、共 6,163 tokens 历史。

| 给模型的上下文 | 召回率 | 每问题 tokens |
|---|---|---|
| 不给 | 0% | 0 |
| 完整 transcript | 100% | 6,163 |
| 上下文包（1.8k 字符预算） | 100% | 514 |

这衡量的是“每 token 的检索覆盖率”，不是回答质量。真实的 340MB 历史根本放不进任何上下文窗口；包的大小则是有界的。

### 闸门检查

`ccanvas gate-eval`（或 `npm run bench:gate`）用 32 条标注 prompt 跑固定图：代码/上下文分类，以及该不该注入。确定性、无模型调用、CI 会跑。

| 指标 | 结果 |
|---|---|
| 任务分类 | 32/32 |
| 注入/跳过 | 32/32 |

这是随代码一起维护的回归集，不是独立人工研究；它保证改检索或正则时不会把已知判断改坏。



## 常见问题

**会把我的数据传到别处吗？** 不会。解析、存储和 HTTP API 都在本机；唯一的网络请求是你本来就在用的模型。`.canvas/` 默认拒绝被 git 提交。

**只能在 Claude Code 里用吗？** 不是。任意 MCP 客户端都能连同一个 stdio server，CLI 可独立使用，浏览器扩展覆盖 ChatGPT / Claude / Gemini。

**会拖慢会话吗？** 稳态 hook 在 Windows 单机约 125–170ms；首次 ingest 几百 MB 历史是一次性约 10s。设 `CCANVAS_INJECT=0` 可以完全关闭会话开始的注入。

**要花多少 token？** 闸门判断不值得就不花：代码任务直接跳过，上下文任务要强命中才注入。首包默认 2.5k 字符预算，约 1.3k tokens（状态包上限约 2k 字符）；之后的 prompt 只补新的外部上下文小增量，整个会话不超过 `CCANVAS_SESSION_TOKEN_BUDGET`（默认 3000）。增量不会重发本会话已经看过的内容。MCP 工具 schema 约 750 个缓存 token。

**能代替 `CLAUDE.md` 或记忆吗？** 不能。`CLAUDE.md` 放稳定指令；画布放决策、产出和文件的演进轨迹，两者互补。

**为什么不直接 grep？** 你知道关键词时 grep 更快；包回答的是“我们决定了什么、现在做到哪了”，包括没写进代码的决策。

## 开发

```bash
npm run build
npm test              # node:test，覆盖事件、bundle、ingest、新鲜度、脱敏、注册表
npm run bench:offline # 确定性检索检查，不调用 API
npm run bench:gate    # 32 条标注 prompt 的闸门检查
npm run release:check # 版本一致性 + build + test + 两个检查 + npm pack 预览
```

CI 在 `.github/workflows/ci.yml`：Node 22/24 × Linux/macOS/Windows，build + test + 两个确定性检查。发布步骤见 [RELEASING.md](RELEASING.md)。

## 路线图

- [x] 事件溯源存储 + 跨设备合并
- [x] Claude Code 采集 + hooks + MCP
- [x] 上下文包 + 真实 token 账本 + 自动连边
- [x] 本地画布 UI + HTTP API
- [x] 浏览器扩展采集/注入
- [x] 回答回收：网页 AI 的回复自动连回注入的上下文包
- [x] Claude Code 插件（市场、hooks、命令、技能）
- [x] 增量 ingest、新鲜度警告、配对基准测试
- [x] 多项目首页与密钥脱敏
- [x] 离线检索检查、双语包、`doctor`、隐私优先 gitignore
- [x] 摘要节点、bundle 缓存与会话增量
- [ ] 语义嵌入（本地 ONNX）替代 token 重叠

## 免责声明

本项目是独立项目，**与 Anthropic、OpenAI、Google 或任何 AI 服务商无隶属、背书或赞助关系**。按 MIT 协议“按原样”提供，不附带任何担保。你需要对 `.canvas/` 里的数据、同步方式以及模型/API 成本负责。密钥抹除是尽力而为，不是安全边界。是否节省取决于任务，不构成承诺。详见 [DISCLAIMER.md](DISCLAIMER.md)。

## License

MIT
