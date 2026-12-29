<p align="center">
  <img src="./assets/hero-banner.jpg" width="100%" alt="JianYing Agent CLI">
</p>

<h1 align="center">JianYing Agent CLI</h1>

<p align="center">让外部自研 Agent 直接编辑真实剪映草稿并导出 MP4 —— 不经过剪映内置 Studio Agent，不消耗其 Agent 积分/模型。</p>

<p align="center"><a href="README_EN.md">English</a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18.17-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 18.17">
  <img src="https://img.shields.io/badge/platform-macOS-lightgrey.svg?style=flat-square&logo=apple&logoColor=white" alt="Platform: macOS">
  <img src="https://img.shields.io/badge/JianYing%20Pro-12.0.0%20tested-blue.svg?style=flat-square" alt="JianYing Pro 12.0.0 tested">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg?style=flat-square" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/tests-63%20passing-success.svg?style=flat-square" alt="63 tests passing">
  <img src="https://img.shields.io/badge/version-0.4.0-orange.svg?style=flat-square" alt="Version 0.4.0">
  <img src="https://img.shields.io/badge/MCP-stdio%20server-purple.svg?style=flat-square" alt="MCP stdio server">
</p>

<p align="center">
  <a href="#架构">架构</a> ·
  <a href="#直接外部编辑工作原理">原理</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#cli-速查">CLI</a> ·
  <a href="#库-api">API</a> ·
  <a href="#作为-mcp-server-接入-cursor--claude-desktop">MCP</a> ·
  <a href="#已知限制与实测边界">限制</a>
</p>

---

> npm 包名与 CLI 命令均为 `jianying-blueprint-kit`。目前尚未发布至 npm，v0.4.0 安装包可从 [Release](https://github.com/bear-0329/JianYing-agent-CLI/releases/tag/v0.4.0) 下载。

## 简介

**JianYing Agent CLI**（`jianying-blueprint-kit`）是一套零依赖的 Node.js 工具包（内核库 + 薄 CLI + 标准 MCP stdio Server），用于自动化驱动 macOS 剪映专业版（实测版本：**12.0.0 build 13700**）。

v0.4.0 起，默认编辑路径已从“把自然语言 prompt 提交给剪映内置 Studio Agent”切换为：**调用方自己的 Agent 决策，直接驱动剪映自带的本地 `videoeditor-service` 原生编辑运行时**，把结构化操作写成真实草稿并通过剪映原生导出 MP4。全程**不调用 `POST /editor/task`、不经过内置 Studio Agent、不消耗剪映 Agent 积分或模型额度**。

## 本次源码更新

当前 `main` 之后的这次源码更新，在保留 v0.4.0 直接编辑主路径的前提下，扩展了结构化操作与较长操作列表的落盘方式。包版本仍为 `0.4.0`；已发布的 v0.4.0 安装包仍从 [Release](https://github.com/bear-0329/JianYing-agent-CLI/releases/tag/v0.4.0) 下载。本次改动需要从本仓库源码安装后才能使用。

本次改动如下：

1. **新增 `set_canvas`**：显式设置草稿画布宽高（整数，均 ≥16），例如横屏 `1920×1080`、竖屏 `1080×1920`。写入 `<draft width height>` 后回读校验。
2. **新增 `add_audio`**：把本地音频追加到 `multi` 轨，支持 `startMs`、`durationMs`、`materialStartMs`、`volume`（默认 100，范围 0–1000）、`fadeInMs` / `fadeOutMs`，以及音量关键帧 `keyframes: [{timeMs, volume}]`。未传 `durationMs` 时使用素材时长；时长会按素材剩余长度裁剪。
3. **`add_image` 增加淡入淡出**：可选 `fadeInMs` / `fadeOutMs`，通过 alpha 关键帧实现（淡入 0→1，淡出 1→0）；单侧淡入/淡出时长不超过片段时长的一半。
4. **操作上限从 50 提高到 200**：`MAX_OPERATIONS` 与 MCP `operations.maxItems` 均为 200。
5. **较长操作列表走批量落盘**：真实 `DraftRuntimeClient` 在操作数大于 2 时，若草稿尚无片段且第一项是 `add_video`，先用该视频建主轨，再把其余操作交给 `applyBatch`：一次导入素材、一次改 `target_draft.xml`、一次 `applyBlueprintTarget` 提交。素材导入按每批最多 20 个路径分块，避免超长命令行参数。
6. **MCP schema 同步**：`jianying_edit_task` / `jianying_run_create_edit_and_export` 的 `operations` 现接受 `set_canvas`、`add_video`、`add_audio`、`add_image`、`add_text`。
7. **测试同步**：原先把 `add_audio` 当作非法 type 的断言，改为用 `add_sticker` 作为未知类型样例；MCP schema 断言改为 5 种操作。现有 63 项单元测试全部通过。

既有行为保持不变：后续 `add_video` 仍按顺序追加到主轨末尾，并继续支持可选 `materialStartMs` / `durationMs`。

## 核心特性

- **外部 Agent 直接编辑（v0.4.0 核心）**：`DraftRuntimeClient` 独立启动剪映自带的 `videoeditor-service`（Bun + `videoeditor_addon.node`，Unix socket JSONL），完成 `player/create` → `player/load` → `edit/syncBlueprint` → `edit/runLyraCommand`（`draft edit` / `draft blueprint resource` / `draft blueprint selection`）→ `edit/applyBlueprintTarget` → `draft/writeFile`（原生加密落盘）→ 回读校验。无内置 LLM、无积分。
- **五类结构化编辑操作**：`set_canvas`（设置画布宽高）、`add_video`（主轨视频，后续片段按顺序追加到主轨末尾）、`add_audio`（multi 轨独立音频，支持音量、淡入淡出与音量关键帧）、`add_image`（multi 轨图片/透明 PNG 贴图，可选淡入淡出）、`add_text`（绝对布局文字，绕过 `-100707 static-layout`）。支持 1–200 项按顺序执行；超过 2 项时真实运行时会批量提交。
- **一步出片**：`runDirectCreateEditAndExport` / CLI `run-create-export` / MCP `jianying_run_create_edit_and_export` 串联「新建草稿 → 原生运行时直接编辑落盘 → 在剪映中打开 → 校验 `preview.durationUs > 0` → 导出 MP4 并轮询完成」。
- **已有草稿直接编辑**：`runDirectEditTask` / `runDirectEditAndExport` / CLI `edit-task` / `run-export` / MCP `jianying_edit_task`。目标草稿必须在剪映中**未打开**（工作流先改 canonical `draft_info.json`，落盘后再打开；已打开会抛 `DRAFT_IS_OPEN_IN_EDITOR`）。
- **真实导出底座**：`NativeBridgeClient` 继续负责建草稿、打开/切换草稿、读取 `/editor/state` 与 `preview.durationUs`、`start_export` 导出与 `export_status` 轮询；空时间线默认以 `EMPTY_TIMELINE` 拦截。
- **零依赖 MCP stdio Server**：`jianying-mcp` 只暴露 5 个真实草稿工具；`jianying_edit_task` 与 `jianying_run_create_edit_and_export` 已改为外部直接编辑（`operations` 入参），不再接受 prompt / 内置 Studio 通道。
- **兼容分层**：`NativeBridgeClient` 的旧内置 Studio 方法（`submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`）仍保留用于兼容旧代码，但 MCP/CLI 不再调用；`BlueprintKit` 继续提供 shadow 蓝图护栏/模板作为辅助层。

## 架构

```mermaid
flowchart LR
    subgraph YOUR["你的外部 Agent（任意 LLM/规则/编排）"]
        A["决定操作: set_canvas / add_video / add_audio / add_image / add_text"]
    end

    subgraph WF["external-workflow.mjs · 直接编辑编排（无内置 Agent）"]
        W1["createDraft / resolveDraftDirectory"]
        W2["editDraftDirect / runDirect*"]
        W3["openDraft(confirmSwitch:true) → preview.durationUs>0 校验"]
        W4["startExport → 轮询 export_status"]
    end

    subgraph RT["draft-runtime.mjs · DraftRuntimeClient"]
        R1["自启独立 videoeditor-service<br/>bun + videoeditor_addon.node"]
        R2["Unix socket JSONL · protocolVersion 1<br/>player/create·load·destroy"]
        R3["edit job: syncBlueprint · runLyraCommand<br/>applyBlueprintTarget · previewBlueprint"]
        R4["draft/writeFile 原生加密落盘（cipherType 256）<br/>workspace/current_draft.xml 回读校验"]
    end

    subgraph APP["剪映专业版 12"]
        V["本地原生编辑运行时 / 草稿文件<br/>draft_info.json + workspace/current_draft.xml"]
        EX["剪映主程序：打开草稿 / preview / 导出引擎"]
    end

    A --> W1 --> W2 --> R1 --> R2 --> R3 --> R4 --> V
    W2 --> W3 --> EX --> W4 --> EX
```

### 模块职责

| 模块 | 职责 | 不做什么 |
|---|---|---|
| `src/draft-runtime.mjs`<br>`DraftRuntimeClient` / `VideoEditorGateway` | 拉起/连接剪映自带独立 `videoeditor-service`；握手、lane、job 协议、player 会话、blueprint workspace 初始化与 sync、嵌入命令、selection/apply、原生 `draft/writeFile` 落盘与回读校验 | 不调用剪映内置 LLM/Studio Agent；不写 lyra shadow |
| `src/external-workflow.mjs` | 参数校验（operations / exportOptions）、草稿目录解析、目标未打开检查、外部直接编辑编排、打开/预览校验/导出编排 | 不含 UI、不自己实现导出 |
| `src/native-bridge.mjs`<br>`NativeBridgeClient` | 真实草稿创建、打开、状态/预览读取、`startExport` 导出；另保留旧内置 Studio Agent 方法用于兼容 | MCP/CLI 不调用其内置 Agent 方法 |
| `src/blueprint-kit.mjs`<br>`BlueprintKit` | 辅助 lyra shadow 护栏、`err_code`+回读断言、选段/计划/模板构造 | 只写 shadow workspace，不能单独作为导出前落盘 |
| `src/cli.mjs` | 薄 CLI（JSON 输出）；直接编辑主命令 + 辅助 blueprint 命令 + `export` | 不再接受 `--prompt` 调用内置 Agent |
| `src/mcp.mjs` | 零依赖 MCP stdio Server；5 个真实草稿工具；编辑类工具用结构化 `operations` | 不暴露 shadow/blueprint 工具；不调用内置 Agent |

## 直接外部编辑工作原理（POC 实测协议）

1. `DraftRuntimeClient` 用剪映 App 自带的 `Contents/Frameworks/bun` 启动独立 `videoeditor-service.mjs`，注入 `CUSTOM_AGENT_NATIVE_ADDON_DIR`（定位 `videoeditor_addon.node`），Unix socket 默认 `$TMPDIR/jianying-kit-ve-<pid>.sock`（过长时 `/tmp/jianying-kit-ve-<pid>.sock`），日志 `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log`。
2. 每条连接先做 `system/health` 握手（`protocolVersion:1`，`persistent-jsonl-v1`，lane `control`/`bulk`/`observation`）；实测 health 返回 `ready:true, editOperationProtocol:1, draftWorkerProtocol:1, operationResultAckProtocol:1`。
3. `player/create {kind:"draft",serviceGeneration:1}` → `sessionId`；`player/load {draftPath, workspacePath}` 加载真实 App 草稿目录。
4. blueprint workspace 先写入 5 个模板文件（`blueprint.json` / `target_draft.xml` / `current_draft.xml` / `resource_map.json` / `id_map.json`）；`edit/syncBlueprint` job 把真实草稿读成 XML（`current_draft.xml` / `target_draft.xml`）并返回 `segment_count`、`revision`。
5. 编辑操作全部走 `edit` job 协议（`job/submitOperation` → 轮询 `job/getSummary` → `job/getOperationResult` → `job/ackOperationResult`）：
   - `add_video`：`runLyraCommand args:["draft","edit","--ref","local://<name>","--add","type=video;resource=local://<abs>"]` → 返回 `draftChanged:true, revision, draftSnapshot` → `draft/writeFile` 写回草稿 `draft_info.json`（原生自动加密，返回 `{accepted:true,cipherType:256,encrypted:true}`）；随后实现会 `refreshSession()`（destroy/create/load/sync）刷新 workspace。草稿已有片段时，后续 `add_video` 改为先 `draft blueprint resource --import` 导入素材，再用 `draft blueprint selection` 把 `<video>` 片段 `appendXml` 到 `<main>` 末尾（再次 `--add` 会把片段放到 `<multi>` 轨的 t=0），支持可选 `materialStartMs`/`durationMs`。
   - `add_image`：`runLyraCommand "draft blueprint resource --workspace <ws> --import '[{\"path\":\"<abs>\"}]'"` 绑定 `asset_id`（如 `image1`）→ `draft blueprint selection --workspace <ws> --ref local://<name> --selection 'draft.select("multi").appendXml(`<image .../>`);'` → `applyBlueprintTarget` → `draft/writeFile` → 从 `current_draft.xml` 校验 `ref="image1"`。可选 `fadeInMs`/`fadeOutMs` 会写入 alpha 关键帧。
   - `add_audio`：导入音频素材后，用 selection/apply 把 `<audio>` 片段追加到 `multi` 轨，可带 `volume`、`<fade in out>` 与音量关键帧 → `applyBlueprintTarget` → `draft/writeFile` → 回读校验 `ref`。
   - `set_canvas`：改写 `<draft>` 的 `width`/`height` 后 `applyBlueprintTarget` → `draft/writeFile` → 回读校验画布尺寸。
   - `add_text`：同一 selection/apply 路径，写入绝对布局 `<text>` 片段（`layout="absolute" x y scale rotation max_width=-1 max_height=-1`）→ `applyBlueprintTarget` → `draft/writeFile` → 解码回读 XML 校验文本内容。
   - 当操作数大于 2 且运行时提供 `applyBatch` 时：空草稿若第一项是 `add_video`，先单独建主轨；随后把剩余操作写入同一份 `target_draft.xml` 并一次提交。`applyBatch` 要求主轨已经存在。
6. 工作流随后用 `NativeBridgeClient.openDraft({projectId, confirmSwitch:true})` 让剪映打开已落盘草稿，读取 `/editor/state` 验证 `preview.durationUs > 0`，调用 `startExport` 并轮询到 `status:"completed"`。
7. 实测结果（2026-12-21，剪映 12.0.0 build 13700）：新建一次性草稿 `lyra-ext-poc-1221-220332`，主轨 2s 测试彩条视频 + 绝对布局文字 `EXT-POC-1797861877845`，剪映打开 `preview:{durationUs:2000000,width:1280,height:720}`，`activeTaskId:""`（内置 Agent 未参与），导出 480P/MP4/30fps 用时 **4.50s**，产出 630,156 B / 2.000s / 854×480 H.264+AAC，抽帧可见测试视频与黄色文字。正式模块 0.4.0 真机复测：对 `lyra-ext-poc2-1221-221000` 追加文字 `FORMAL-EXT-1797862444094`，`contentVerified:true`、`preview.durationUs:2000000`、导出 `status:"completed"`、总耗时 35.16s（含独立 service 启动）。证据留档在仓库外 `jianying-mcp-recon/poc-external-edit/`（`POC-RESULTS.md`、`exports/ext-poc.mp4`、`exports/ext-formal-poc.mp4`）。

## 快速开始

### 环境要求

- macOS，剪映专业版 12 已安装（默认 `/Applications/VideoFusion-macOS.app`，可用 `JIANYING_APP_PATH` 或 `appPath` 覆盖）；编辑/导出时剪映主程序运行中且 `/editor/state` `ready:true`（实测 12.0.0 build 13700）。
- Node.js ≥ 18.17（ESM）。
- 原生桥 discovery 文件：默认 `$TMPDIR/infinite-canvas-native-bridge.json`（`{port,token,...}`）；可用 `new NativeBridgeClient({ discoveryPath })` 或 `JIANYING_NATIVE_BRIDGE_DISCOVERY` 覆盖。
- 草稿根目录默认 `~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft`；可用 `JIANYING_DRAFTS_ROOT` 或 workflow `draftsRoot` / CLI `--drafts-root` / `--draft-dir` 覆盖。
- 可选 `ffmpeg`/`ffprobe`（BlueprintKit seed 占位视频、抽帧/成片检查）。

### 安装与分发

```bash
# 从 v0.4.0 Release 下载安装包
curl -L -o jianying-blueprint-kit-0.4.0.tgz https://github.com/bear-0329/JianYing-agent-CLI/releases/download/v0.4.0/jianying-blueprint-kit-0.4.0.tgz
npm install -g ./jianying-blueprint-kit-0.4.0.tgz   # 提供 jianying-blueprint-kit 与 jianying-mcp
jianying-blueprint-kit --help
which jianying-mcp

# 或从本仓库源码安装
git clone https://github.com/bear-0329/JianYing-agent-CLI.git
cd JianYing-agent-CLI
npm install -g .
# 作为项目依赖
npm install /path/to/JianYing-agent-CLI
```

### 30 秒上手：新草稿 → 外部直接编辑 → 导出（无内置 Agent）

```js
import { runDirectCreateEditAndExport } from 'jianying-blueprint-kit';

const run = await runDirectCreateEditAndExport({
  name: '我的外部 Agent 成片',
  operations: [
    { type: 'add_video', path: '/abs/main.mp4' },
    { type: 'add_image', path: '/abs/title-overlay.png', startMs: 0, durationMs: 3000 },
    { type: 'add_text', text: '标题文案', startMs: 0, durationMs: 3000, color: '#FFD400', y: 0.32 },
  ],
  exportOptions: {
    directory: '/abs/output', title: 'my-export', resolution: '480P',
    format: 'MP4', frameRate: 30, outputs: ['video'],
  },
});
console.log(run.projectId, run.edit.summary, run.preview.durationUs, run.export.result.videoPath, run.elapsedMs);
```

已有草稿（不能在剪映中打开）：

```js
import { runDirectEditAndExport, runDirectEditTask } from 'jianying-blueprint-kit';

const run = await runDirectEditAndExport({
  projectId: '4A8A4A90-409C-4E80-AAA5-4BA979BAD256',
  operations: [{ type: 'add_text', text: '新标题', durationMs: 2000 }],
  exportOptions: { directory: '/abs/output', title: 'existing-draft', resolution: '480P', format: 'MP4', frameRate: 30, outputs: ['video'] },
});
// 只编辑并打开预览：
const task = await runDirectEditTask({ projectId, operations: [{ type: 'add_text', text: 'hello' }], openAfter: true });
```

### 结构化操作 `operations`

| type | 必填 | 可选（默认值） | 说明 |
|---|---|---|---|
| `set_canvas` | `width`、`height`（整数 ≥16） | — | 设置草稿画布宽高，例如 `1920×1080` 或 `1080×1920` |
| `add_video` | `path` 绝对存在文件 | `materialStartMs`(0)、`durationMs`(素材时长) | 把源视频追加到主轨；后续 `add_video` 按顺序接到主轨末尾。可选参数用于后续追加的片段（空草稿的第一段用完整源视频建主轨）；`durationMs` 无法从素材判断且未安装 ffprobe 时需显式传入 |
| `add_audio` | `path` 绝对存在文件 | `startMs`(0)、`durationMs`(素材时长)、`materialStartMs`(0)、`volume`(100)、`fadeInMs`(0)、`fadeOutMs`(0)、`keyframes` | 追加到 `multi` 轨的独立音频。`volume` 范围 0–1000（100 为原声）；`keyframes` 为 `[{timeMs, volume}]`。未传时长时取素材时长，并按素材剩余长度裁剪 |
| `add_image` | `path` 绝对存在文件 | `startMs`(0)、`durationMs`(3000)、`fadeInMs`(0)、`fadeOutMs`(0) | 叠加到 `multi` 轨；透明标题建议整画布 PNG（如 1080×1920）；原生回读会归一化为居中铺满。淡入淡出通过 alpha 关键帧实现，单侧时长不超过片段时长的一半 |
| `add_text` | `text` 非空字符串 | `startMs`(0)、`durationMs`(3000)、`size`(12)、`color`("#FFFFFF")、`bold`(true)、`x`(0)、`y`(0.32)、`scale`(1)、`rotation`(0) | 绝对布局文字，避开 `-100707 static-layout`；原生回读归一化为 `offset_y="16%"`（`y=0.32`），按文本断言 |

限制：`operations` 为非空数组，最多 200 项；路径必须绝对且文件存在；未知 type/字段或非法数值抛 `INVALID_OPERATIONS`（MCP 层转为 `INVALID_ARGUMENTS`）。**素材文件请保持原地可达**（当前实现不搬迁素材到草稿目录，见限制）。

### 直接使用 `DraftRuntimeClient`

```js
import { DraftRuntimeClient } from 'jianying-blueprint-kit';

const runtime = new DraftRuntimeClient({ /* appPath?, endpoint?, workspaceRoot?, logPath?, pollMs?, jobTimeoutMs? */ });
try {
  const opened = await runtime.openDraft({ draftDir: '/Users/.../com.lveditor.draft/<draft>' });
  // opened: {sessionId, draftDir, draftInfoPath, workspaceDir, draftRef, revision, baseRevision, segmentCount, xml, sync}
  await runtime.addVideo({ path: '/abs/main.mp4' });
  await runtime.setCanvasSize({ width: 1080, height: 1920 });
  await runtime.addAudio({ path: '/abs/bgm.mp3', startMs: 0, volume: 40, fadeInMs: 500, fadeOutMs: 800 });
  await runtime.addImage({ path: '/abs/title.png', startMs: 0, durationMs: 3000, fadeInMs: 300, fadeOutMs: 300 });
  await runtime.addText({ text: '标题', durationMs: 3000, size: 12, color: '#FFFFFF', y: 0.32 });
  console.log(runtime.getSessionInfo(), runtime.readXml());
  await runtime.sync();
} finally {
  await runtime.close(); // 销毁 player 会话、关闭 gateway、SIGTERM/SIGKILL 子进程、清 socket
}
```

## CLI 速查

所有命令输出 JSON；错误打印 `{ok:false,code,message,errCode?,errMsg?}` 到 stderr 并用非 0 退出码。

### 直接外部编辑主命令（本机任意 shell，剪映运行中）

```bash
OPS='[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_image","path":"/abs/title.png","startMs":0,"durationMs":3000},{"type":"add_text","text":"标题文案","startMs":0,"durationMs":3000}]'
# 也可以用 --ops-file /abs/ops.json（避免 shell 引号问题）

jianying-blueprint-kit create-draft --name "AI成片-01" [--draft-id <id>] [--discovery <path>]

# 编辑已有草稿（必须未打开）：落盘后默认打开并返回 preview；--no-open 只落盘
jianying-blueprint-kit edit-task --project-id <id> --operations "$OPS" \
  [--no-open] [--draft-dir <abs>] [--workspace-dir <abs>] [--drafts-root <abs>] \
  [--app-path <abs>] [--workspace-root <abs>] [--endpoint <sock>] [--discovery <path>]

# 导出当前已打开草稿
jianying-blueprint-kit export --project-id <id> --directory /abs/out \
  [--title demo] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video] \
  [--request-id id] [--no-wait] [--allow-empty-timeline] [--discovery <path>]

# 已有草稿：直接编辑 → 打开 → 校验 → 导出
jianying-blueprint-kit run-export --project-id <id> --operations "$OPS" --directory /abs/out \
  [--title demo] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video] \
  [--draft-dir <abs>] [--workspace-dir <abs>] [--drafts-root <abs>] [--app-path <abs>] [--discovery <path>]

# 一步到位：新建 → 直接编辑 → 打开 → 校验 → 导出
jianying-blueprint-kit run-create-export --name "AI成片-01" --operations "$OPS" --directory /abs/out \
  [--draft-id <id>] [--title demo] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video] \
  [--workspace-dir <abs>] [--drafts-root <abs>] [--app-path <abs>] [--discovery <path>]
```

- `edit-task` / `run-export` / `run-create-export` **不再接受 `--prompt`**；缺少 `--operations`/`--ops-file` 会直接报错，不会回退到内置 Studio Agent。
- 返回：`edit-task` → `{projectId,draftDir,edit,opened,preview}`；`run-export` → `{projectId,draftDir,edit,opened,preview,export,elapsedMs}`；`run-create-export` → `{created,projectId,draftDir,edit,opened,preview,export,elapsedMs}`；`export` → `{started,result}`；`create-draft` → `{projectId,name,status,draftId,response}`。

### 辅助蓝图命令（需已授权 `lyra-cli` 的宿主 shell；只写 shadow workspace）

```bash
jianying-blueprint-kit prepare --ref local://my-draft [--workspaces ./.blueprint-workspaces] [--seed-video <mp4>]
jianying-blueprint-kit add-text --ref local://my-draft --text "标题" [--start-ms 0] [--duration-ms 3000] [--size 12] [--color #FFFFFF] [--bold true] [--x 0] [--y 0.32] [--scale 1] [--rotation 0]
jianying-blueprint-kit import-asset --ref local://my-draft --path ./title-overlay.png
jianying-blueprint-kit add-image --ref local://my-draft --asset-ref image1 [--start-ms 0] [--duration-ms 3000]
jianying-blueprint-kit status --ref local://my-draft
```

## 库 API

### `src/external-workflow.mjs`（推荐）

| 导出 | 说明 |
|---|---|
| `runDirectCreateEditAndExport(opts)` | 新建 → 直接编辑落盘 → 打开 → `preview.durationUs>0` 校验 → 导出；返回 `{created,projectId,draftDir,edit,opened,preview,export,elapsedMs}` |
| `runDirectEditAndExport(opts)` | 已有（未打开）草稿 → 直接编辑落盘 → 打开 → 校验 → 导出；返回 `{projectId,draftDir,edit,opened,preview,export,elapsedMs}` |
| `runDirectEditTask(opts)` | 仅编辑；`openAfter=true`（默认）则打开并返回 preview；返回 `{projectId,draftDir,edit,opened,preview}` |
| `editDraftDirect(opts)` | 仅编辑不打开；返回 `{projectId,draftDir,session,operations,summary,xml}` |
| `resolveDraftDirectory({projectId?,draftName?,draftsRoot?,bridge?})` | 解析草稿目录并校验 `draft_info.json` |
| `validateOperations(operations)` / `normalizeExportOptions(exportOptions)` | 校验/规范化；抛 `INVALID_OPERATIONS` / `INVALID_EXPORT_OPTIONS` |
| `defaultDraftsRoot()` / `DEFAULT_DRAFTS_ROOT` / `MAX_OPERATIONS` | 默认草稿根目录、常量 |

通用参数：`bridge?`（默认 `new NativeBridgeClient()`）、`draftsRoot?`（默认 `JIANYING_DRAFTS_ROOT` 或 `~/Movies/.../com.lveditor.draft`）、`draftDir?`/`draftName?`、`workspaceDir?`、`runtimeOptions?`、`runtimeFactory?`（测试注入）、`onProgress?`。`exportOptions` = `{directory（绝对必填）,title?,resolution?,format?='MP4',frameRate?,outputs?=['video']}`。

关键错误码：`INVALID_OPERATIONS`、`INVALID_EXPORT_OPTIONS`、`INVALID_PROJECT_ID`、`INVALID_DRAFT_NAME`、`DRAFT_DIRECTORY_INVALID`、`DRAFT_DIRECTORY_UNRESOLVED`、`DRAFT_NOT_FOUND`、`DRAFT_IS_OPEN_IN_EDITOR`、`EMPTY_TIMELINE`；运行时错误见下。

### `src/draft-runtime.mjs`（`DraftRuntimeClient` / `VideoEditorGateway`）

| 方法 / 导出 | 说明 |
|---|---|
| `new DraftRuntimeClient({appPath?, endpoint?, workspaceRoot?, workspaceDir?, gateway?, pollMs?, jobTimeoutMs?, startupTimeoutMs?, logPath?, onDebug?})` | `gateway` 可注入用于测试/复用；默认自启独立 `videoeditor-service` |
| `start()` / `close()` | 启动并等待 health `ready:true, editOperationProtocol:1`；关闭会话/gateway/子进程/socket |
| `openDraft({draftDir, workspaceDir?})` | 校验目录、初始化 workspace 5 文件、`player/create`、`player/load`、`syncBlueprint`；返回会话信息与 XML |
| `sync()` / `refreshSession()` / `closeSession()` | 重新 sync / destroy+reopen / 销毁会话 |
| `runCommand(args,{expectedRevision?,timeoutMs?})` / `setCanvasSize({width,height})` / `addVideo({path,materialStartMs?,durationMs?})` / `addAudio({path,startMs?,durationMs?,materialStartMs?,volume?,fadeInMs?,fadeOutMs?,keyframes?})` / `addImage({path,startMs?,durationMs?,fadeInMs?,fadeOutMs?})` / `addText({text,...})` / `applyBatch(ops)` | 嵌入 Lyra 命令与结构化操作（含落盘、回读校验）；`applyBatch` 在主轨已存在时一次提交多项操作 |
| `readXml()` / `readTargetXml()` / `getSessionInfo()` | 读取 `current_draft.xml` / `target_draft.xml` / `{sessionId,draftDir,draftRef,workspaceDir,revision,baseRevision,segmentCount,needsRefresh}` |
| `initBlueprintWorkspace(dir)`、`buildOverlayImageXml(...)`、`buildAudioXml(...)`、`buildAbsoluteTextXml(...)` | workspace 模板与 XML 片段构造 |
| `VideoEditorGateway(endpoint,{jobTimeoutMs?,pollMs?,onDebug?})` | 底层 Unix socket JSONL 客户端：`getHealth()` / `request(domain,operation,params,opts)` / `runEditJob(operation,targetId,params,opts)` / `close()` |

运行时错误码：`DRAFT_RUNTIME_UNAVAILABLE`、`DRAFT_RUNTIME_ENDPOINT_INVALID`、`DRAFT_RUNTIME_HANDSHAKE_FAILED`、`DRAFT_RUNTIME_HANDSHAKE_TIMEOUT`、`DRAFT_RUNTIME_PROTOCOL_ERROR`、`DRAFT_RUNTIME_DISCONNECTED`、`DRAFT_RUNTIME_TIMEOUT`、`DRAFT_RUNTIME_REQUEST_FAILED`、`DRAFT_RUNTIME_REQUEST_REJECTED`、`DRAFT_RUNTIME_JOB_SUBMIT_FAILED`、`DRAFT_RUNTIME_JOB_FAILED`、`DRAFT_RUNTIME_JOB_RESULT_FAILED`、`DRAFT_RUNTIME_JOB_SUMMARY_FAILED`、`DRAFT_RUNTIME_NOT_READY`、`DRAFT_RUNTIME_UNSUPPORTED`、`DRAFT_SESSION_NOT_OPEN`、`DRAFT_SESSION_UNAVAILABLE`、`DRAFT_DIRECTORY_INVALID`、`DRAFT_NOT_FOUND`、`DRAFT_WORKSPACE_INVALID`、`DRAFT_SYNC_FAILED`、`DRAFT_COMMAND_INVALID`、`DRAFT_COMMAND_FAILED`、`DRAFT_SNAPSHOT_INVALID`、`DRAFT_EDIT_FAILED`、`DRAFT_APPLY_FAILED`、`DRAFT_COMMIT_FAILED`、`DRAFT_RESOURCE_IMPORT_FAILED`、`DRAFT_READBACK_MISMATCH`、`DRAFT_BATCH_REQUIRES_SEEDED_MAIN`、`INVALID_OPERATION_PATH`、`INVALID_OPTIONS`。

### `NativeBridgeClient`（`src/native-bridge.mjs`）

直接编辑工作流依赖的真实草稿底座；对象入参、结构化返回、错误 `BlueprintKitError`：

| 方法 | 说明 |
|---|---|
| `createDraft({name,draftId?,timeoutMs?})` | `POST /editor/project/create`，返回 `{projectId,name,status,draftId,response}`（不打开编辑器） |
| `openDraft({projectId,confirmSwitch?,timeoutMs?,pollMs?})` | 打开/切换草稿；`confirmSwitch:false` 且已开其它草稿抛 `PROJECT_SWITCH_REQUIRED` |
| `getEditorState()` / `listProjects({pageSize?,cursor?,query?})` | `/editor/state` / `/editor/projects/query` |
| `getPreviewState({projectId?})` | `preview` 信息；不匹配/未就绪抛 `PROJECT_NOT_OPEN` |
| `startExport({projectId,directory,title?,resolution?,format?,frameRate?,outputs?,requestId?,wait?,pollMs?,timeoutMs?,allowEmptyTimeline?})` | 先校验 `preview.durationUs>0`（空则 `EMPTY_TIMELINE`），调用 `start_export` 并轮询 `export_status`；返回 `{started,result}` |
| **兼容旧内置 Studio Agent（不建议新代码用；MCP/CLI 不调用）** | `submitEditTask` / `getEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`（prompt 提交 `/editor/task`，消耗内置 Agent 积分/模型）；保留用于兼容旧调用方 |

导出选项：`resolution` ∈ `original|480P|720P|1080P|2K|4K|8K`；`format` ∈ `MP4|MOV`；`frameRate` ∈ `23.976|23.98|24|25|29.97|30|50|59.94|60|120`；`outputs` ∈ `video|audio|gif|subtitle` 非空唯一子集；`directory` 绝对路径；`title` ≤180 字符且不含 `<>:"/\|?*` / 首尾点或空格。

### `BlueprintKit`（辅助阴影层）

```js
import { BlueprintKit, LocalLyraExecutor } from 'jianying-blueprint-kit';
const kit = new BlueprintKit({ ref: 'local://my-draft', workspacesRoot: './.blueprint-workspaces', executor: new LocalLyraExecutor({ cwd: process.cwd() }), seedVideoPath: './assets/seed.mp4' });
const text = await kit.addText({ text: '标题文案', startMs: 0, durationMs: 3000, size: 12, color: '#FFFFFF' });
const imported = await kit.importAsset('./title-overlay.png');
const image = await kit.addImage({ assetRef: imported.assetId, startMs: 0, durationMs: 3000 });
const readback = await kit.readNative('local://my-draft');
```

护栏：先 `sync --include-tracks`、零轨道 seed 主轨、`trackCount>0` 无 main 轨抛 `MAIN_TRACK_MISSING_UNRECOVERABLE`、按 ref 隔离 workspace、`err_code===0` + 只读回读、按解码文本/ref/计数断言、`-100707` 触发回读并返回 `text_layout_partial`+`layoutDegraded:true`。**需已授权 `lyra-cli` 的宿主 shell，且只写 shadow，不产生剪映 UI 可见内容。**

## 作为 MCP Server 接入 Cursor / Claude Desktop

`jianying-mcp`（`src/mcp.mjs`，package `bin.jianying-mcp`）零第三方依赖，JSON-RPC 2.0，换行分隔消息；stdout 只输出合法 JSON-RPC；`JIANYING_MCP_DEBUG=1` 时调试日志写 stderr。支持 `initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`。

### 工具列表（5 个真实草稿工具）

| 工具 | 作用 | 必填参数 | 可选参数 |
|---|---|---|---|
| `jianying_create_draft` | 新建空草稿（不打开、不调内置 Agent） | `name` | `draftId`、`timeoutMs` |
| `jianying_get_preview_state` | 读取当前状态与 `preview.durationUs` | — | `projectId`（要求当前已打开并匹配） |
| `jianying_edit_task` | **外部 Agent 直接编辑**已有草稿：结构化 `operations` 经原生 `videoeditor-service` 直接落盘；目标必须未打开；随后可选打开并返回 preview | `projectId`、`operations` | `openAfter`（默认 true） |
| `jianying_export` | 对当前已打开草稿校验非空时间线后导出并轮询完成 | `projectId`、`directory` | `title`、`resolution`、`format`、`frameRate`、`outputs`、`timeoutMs`、`pollMs` |
| `jianying_run_create_edit_and_export` | 新建 → 原生运行时直接编辑落盘 → 打开 → 校验 `durationUs>0` → 导出并轮询 | `name`、`operations`、`directory` | `draftId`、`title`、`resolution`、`format`、`frameRate`、`outputs` |

`operations` 的 JSON Schema：`type:"array", minItems:1, maxItems:200`，`items.oneOf` 为五种对象（均 `additionalProperties:false`）：
- `{"type":"set_canvas","width":1080,"height":1920}`
- `{"type":"add_video","path":"/abs/main.mp4","materialStartMs":0,"durationMs":2000}`（`materialStartMs`/`durationMs` 可选）
- `{"type":"add_audio","path":"/abs/bgm.mp3","startMs":0,"durationMs":8000,"materialStartMs":0,"volume":40,"fadeInMs":500,"fadeOutMs":800,"keyframes":[{"timeMs":0,"volume":20},{"timeMs":2000,"volume":40}]}`（除 `path` 外均可选）
- `{"type":"add_image","path":"/abs/title.png","startMs":0,"durationMs":3000,"fadeInMs":300,"fadeOutMs":300}`（除 `path` 外均可选）
- `{"type":"add_text","text":"标题","startMs":0,"durationMs":3000,"size":12,"color":"#FFFFFF","bold":true,"x":0,"y":0.32,"scale":1,"rotation":0}`（除 `text` 外均可选）

返回：成功 `content[0].text` 为 `{"ok":true,...}` JSON；失败 `isError:true` 且 text 为 `{"ok":false,"code":"...","message":"..."}`。参数校验失败 `INVALID_ARGUMENTS`；业务/运行时错误保留原码（`DRAFT_IS_OPEN_IN_EDITOR`、`EMPTY_TIMELINE`、`DRAFT_COMMAND_FAILED`、`DRAFT_RUNTIME_UNAVAILABLE`、`INVALID_EXPORT_OPTIONS` 等）。

### MCP 客户端配置

```json
{
  "mcpServers": {
    "jianying": {
      "command": "jianying-mcp",
      "args": [],
      "env": {
        "JIANYING_NATIVE_BRIDGE_DISCOVERY": "/Users/<you>/Library/Caches/.../infinite-canvas-native-bridge.json",
        "JIANYING_DRAFTS_ROOT": "/Users/<you>/Movies/JianyingPro/User Data/Projects/com.lveditor.draft"
      }
    }
  }
}
```

`command` 用 `which jianying-mcp` 的绝对路径；开发环境可用 `"command":"/abs/node","args":["/abs/repo/src/mcp.mjs"]`。`JIANYING_NATIVE_BRIDGE_DISCOVERY` 默认 `$TMPDIR/infinite-canvas-native-bridge.json`，建议显式写绝对路径。

### 调用示例（tools/call）

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"jianying_edit_task","arguments":{"projectId":"<closed-project-id>","operations":[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_text","text":"标题文案","durationMs":3000}],"openAfter":true}}}
```

```json
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"jianying_run_create_edit_and_export","arguments":{"name":"AI成片-01","operations":[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_image","path":"/abs/title.png","startMs":0,"durationMs":3000}],"directory":"/abs/out","resolution":"480P","format":"MP4","frameRate":30,"outputs":["video"]}}}
```

运行时前提：macOS + 剪映已安装；除 `create_draft` 外，编辑/导出时剪映主程序运行中（`/editor/state` `ready:true`）。直接编辑会自启独立 `videoeditor-service` 并在完成后关闭，不需要用户另行启动服务。

## 已知限制与实测边界

1. **内部私有协议（版本敏感）**：`videoeditor-service` 的 socket 名、握手字段、`edit` 操作名均为剪映 12.0.0 build 13700 的实测实现；升级剪映可能变化。协议隔离在 `src/draft-runtime.mjs`，不匹配时抛 `DRAFT_RUNTIME_*` 错误，不会静默回退到内置 Agent。
2. **编辑期间草稿必须关闭**：外部服务的写入目标是 canonical `draft_info.json`（剪映打开时持有 `.locked` 并可能覆盖）。工作流要求目标草稿当前未在编辑器打开（否则 `DRAFT_IS_OPEN_IN_EDITOR`），先编辑落盘再用 `openDraft({confirmSwitch:true})` 打开，因此会切换当前打开的草稿；如需保留用户当前草稿，请先确认/切换或使用新建草稿流程。
3. **素材路径**：当前 `add_video`/`add_audio`/`add_image` 直接引用绝对路径素材，不搬迁到草稿目录、跳过宿主 `hge` 的 media prepare；本机路径有效时打开/导出正常。请保持素材文件原地可达；移动/删除源文件会使草稿离线媒体。后续可扩展资源归档导入。
4. **文本归一化**：绝对布局写入不触发 `-100707`，但原生回读会归一化为 `align-self/justify-self="center"`、`offset_y="16%"`（`y=0.32`）；不要按像素断言，按解码文本校验。透明 PNG 标题贴图是最稳的排版路线。
5. **空时间线**：`preview.durationUs<=0` 在调用 `start_export` 前被拦截为 `EMPTY_TIMELINE`（原生空时间线会 409 `window_not_ready` / 弹窗）。
6. **BlueprintKit shadow 存储**：`lyra-cli` 仅写 `<hub草稿>/.agent/w/<ref>/draft_info.json`，剪映 UI 看不到、不能直接导出；真实落盘走 `DraftRuntimeClient`/`runDirect*`。
7. **独立 service 与清理**：每个 `DraftRuntimeClient` 启动独立服务（不共享宿主 service socket）；`close()` 销毁会话并关闭子进程；默认日志 `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log`。测试草稿不要未确认就删除。
8. **平台**：仅 macOS（依赖剪映 App bundle 内 Bun/native addon 路径）。

## 测试

```bash
npm test   # node --test test/blueprint-kit.test.mjs test/draft-runtime.test.mjs test/external-workflow.test.mjs test/mcp.test.mjs
# 63 项全部通过（无需启动剪映）
```

- `test/blueprint-kit.test.mjs`（26 项）：`FakeExecutor` 模拟 `lyra-cli` 信封 + fake fetch 模拟原生桥 HTTP，覆盖 `BlueprintKit`、`NativeBridgeClient` 基础/旧内置 Agent 方法、`startExport`、空时间线拦截等。
- `test/draft-runtime.test.mjs`（8 项）：workspace 模板/XML builders；`VideoEditorGateway` 对 fake Unix socket 服务的 lane 握手、job submit/summary/result/ack 协议、失败/超时/连接错误；`DraftRuntimeClient` 用内存 gateway 模拟原生行为，覆盖 open/sync、`addVideo`+`addImage`+`addText` 落盘与回读、refreshSession、错误码/参数校验。
- `test/external-workflow.test.mjs`（10 项）：operations/exportOptions 校验、草稿目录解析（分页 projectId / 路径穿越拦截）、已打开草稿拒绝、按顺序应用并关闭 runtime、openAfter 分支、编辑+打开+预览+导出全流程、空时间线/非法导出参数前置拦截、create→edit→open→export。
- `test/mcp.test.mjs`（19 项）：MCP 协议（initialize/notifications/ping/tools list 全 schema/tools call）、直接编辑 runtime 注入测试（无内置 Agent 调用）、参数校验 `INVALID_ARGUMENTS`、运行时错误透传、JSON-RPC batch/error、内存流与真实子进程 stdio 往返。

## 项目结构

```text
assets/hero-banner.jpg         仓库顶部视觉横幅
src/draft-runtime.mjs          DraftRuntimeClient / VideoEditorGateway / workspace 模板与 XML builders
src/external-workflow.mjs      直接编辑 + 打开 + 导出编排；operations 校验；草稿目录解析
src/native-bridge.mjs          原生桥：建草稿、打开/切换、preview、listProjects、导出；兼保留旧内置 Agent 方法
src/blueprint-kit.mjs          蓝图状态机、XML / Selection 片段构造与护栏（shadow 辅助层）
src/index.mjs                  包统一导出入口
src/cli.mjs                    命令行薄外皮（直接编辑主命令；不再接受 --prompt）
src/mcp.mjs                    标准 MCP stdio Server（jianying-mcp；5 个真实草稿工具；零依赖）
src/errors.mjs                 BlueprintKitError 定义
test/blueprint-kit.test.mjs    26 项内核单元测试（NativeBridgeClient / BlueprintKit）
test/draft-runtime.test.mjs    8 项直接运行时/网关/客户端测试
test/external-workflow.test.mjs 10 项外部编辑工作流测试
test/mcp.test.mjs              19 项 MCP 协议、工具、参数校验与 stdio 往返测试
examples/                      透明 PNG 标题贴图生成器与示例
SKILL.md / AGENTS.md           给 AI Agent 的操作手册与入口指令
README.md / README_EN.md       中文 / 英文参考
```

## 许可证

[MIT](LICENSE) © 2026 bear-0329
