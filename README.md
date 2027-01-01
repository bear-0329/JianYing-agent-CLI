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
  <img src="https://img.shields.io/badge/JianYing%20Pro-12.1%20tested-blue.svg?style=flat-square" alt="JianYing Pro 12.1 tested">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg?style=flat-square" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/tests-131%20passing-success.svg?style=flat-square" alt="131 tests passing">
  <img src="https://img.shields.io/badge/version-0.5.0-orange.svg?style=flat-square" alt="Version 0.5.0">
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

> npm 包名与 CLI 命令均为 `jianying-blueprint-kit`。目前尚未发布至 npm，请从本仓库/分发包安装使用。

## 简介

**JianYing Agent CLI**（`jianying-blueprint-kit`）是一套零依赖的 Node.js 工具包（内核库 + 薄 CLI + 标准 MCP stdio Server），用于自动化驱动 macOS 剪映专业版（实测版本：**12.0.0 build 13700** 至 **12.1.7-beta1**）。

v0.4.0 起，默认编辑路径已从“把自然语言 prompt 提交给剪映内置 Studio Agent”切换为：**调用方自己的 Agent 决策，直接驱动剪映自带的本地 `videoeditor-service` 原生编辑运行时**，把结构化操作写成真实草稿并通过剪映原生导出 MP4。全程**不调用 `POST /editor/task`、不经过内置 Studio Agent、不消耗剪映 Agent 积分或模型额度**。

**v0.5.0**（里程碑 R1–R6）将工具包扩展为 **17 个 MCP 工具**、**24 类结构化时间线操作**、**131 项单元测试**，并提供完整的工程归档、离线校验、可续作恢复与语义版本对比。

## 核心特性

- **外部 Agent 直接编辑（v0.4.0 核心）**：`DraftRuntimeClient` 独立启动剪映自带的 `videoeditor-service`（Bun + `videoeditor_addon.node`，Unix socket JSONL），完成 `player/create` → `player/load` → `edit/syncBlueprint` → `edit/runLyraCommand`（`draft edit` / `draft blueprint resource` / `draft blueprint selection`）→ `edit/applyBlueprintTarget` → `draft/writeFile`（原生加密落盘）→ 回读校验。无内置 LLM、无积分。
- **二十四类结构化编辑操作**：基础 6 类 `set_canvas`、`add_video`、`add_audio`、`add_image`、`add_text`、`update_text`；R2 原生字幕 6 类 `import_subtitles`、`update_subtitle`、`shift_subtitles`、`delete_subtitles`、`replace_subtitles`、`set_subtitle_style`（真实 `<subtitle>` 节点，支持单次集合导入 600+ 条、只读 `preflight`/`dryRun` 与回读 SRT 序列化）；R4 原生转场 3 类 `add_transition`、`update_transition`、`remove_transition`（真实 `<transition>` 子节点，批次去重绑定、相邻/时长/挤压校验，不增加主轨总时长；R5-0.1/0.2 强制请求级唯一 `expectedStateHash` 与切点全量回读校验）；以及 R5 原生调色、滤镜与特效 9 类 `set_adjustments`、`reset_adjustments`、`copy_adjustments`、`add_filter`、`update_filter`、`remove_filter`、`add_effect`、`update_effect`、`remove_effect`（16 个调色字段、`exposure` 显式拒绝、`<hsl>` 保留、动态资源声明 `sliderParams`、引擎/面板单位标识、`clip` 与 `range` 双范围）。外层 `operations` 支持 1–200 项，非空草稿批量提交走单次 `applyBlueprintTarget` + `draft/writeFile`。
- **一步出片**：`runDirectCreateEditAndExport` / CLI `run-create-export` / MCP `jianying_run_create_edit_and_export` 串联「新建草稿 → 原生运行时直接编辑落盘 → 在剪映中打开 → 校验 `preview.durationUs > 0` → 导出 MP4 并轮询完成」。
- **已有草稿直接编辑**：`runDirectEditTask` / `runDirectEditAndExport` / CLI `edit-task` / `run-export` / MCP `jianying_edit_task`。目标草稿必须在剪映中**未打开**（工作流先改 canonical `draft_info.json`，落盘后再打开；已打开会抛 `DRAFT_IS_OPEN_IN_EDITOR`）。
- **真实导出底座**：`NativeBridgeClient` 继续负责建草稿、打开/切换草稿、读取 `/editor/state` 与 `preview.durationUs`、`start_export` 导出与 `export_status` 轮询；空时间线默认以 `EMPTY_TIMELINE` 拦截。
- **零依赖 MCP stdio Server**：`jianying-mcp` 暴露 **17 个真实草稿工具**（原有 6 个草稿/字幕/导出工具 + R3 5 个素材管理/原生资源检索工具 + R6 6 个工程归档/校验/恢复/对比工具）；编辑类工具支持 24 类结构化 `operations`（外层上限 200 项），不再接受 prompt / 内置 Studio 通道。
- **R3/R4-A0/R6-0.5 素材管理与原生资源查询**：三层只读素材清单 `listMaterials`、健康检查与内容去重 `auditMaterials`、只读改绑计划 `planRelink`、三元身份守卫的显式 SHA-256 校验改绑 `relinkMaterial`，以及无状态脱敏原生资源库检索 `searchNativeResources`（校验 `ok`/`err_code`，`availabilityStatus` 恒为 `'unknown'`）与严格精确绑定 `bindNativeResource`（无 `|| assets[0]` 兜底，交叉核对 `resource_map.json`）。
- **R6 工程归档、离线校验、幂等恢复与版本对比**：`planArchive`（4 层依赖、去重、多时间线与空间预算）、`createArchive`（同卷暂存、流式 SHA-256、`media/<sha8>/<sha256><ext>` 去重、只读 `project/native-backup/`、最后写 `COMPLETE` 原子发布）、`verifyArchive`（纯离线零桥接依赖）、`planRestore`、`restoreArchive`（5 阶段幂等/续作恢复，空草稿先播种主轨、解码回读 `offset_x`/`offset_y` 百分比坐标、保留字幕样式、审计无旧路径泄漏）与 `compareArchive`（V1/V2 或源/恢复语义对比）；并包含 R6-0 加固（`UNSUPPORTED_EFFECT_SCOPE_ISOLATION`、`blueprint.json` 真实有理数帧率 `25/1`·`30/1`·`60/1`·`30000/1001`、视觉全字段回读校验）。
- **兼容分层**：`NativeBridgeClient` 的旧内置 Studio 方法（`submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`）仍保留用于兼容旧代码，但 MCP/CLI 不再调用；`BlueprintKit` 继续提供 shadow 蓝图护栏/模板作为辅助层。

## 架构

```mermaid
flowchart LR
    subgraph YOUR["你的外部 Agent（任意 LLM/规则/编排）"]
        A["决定操作: 24 类结构化 operations 或归档/恢复工作流"]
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
| `src/mcp.mjs` | 零依赖 MCP stdio Server；17 个真实草稿工具；编辑类工具用 24 类结构化 `operations` | 不暴露 shadow/blueprint 工具；不调用内置 Agent |
| `src/subtitle-srt.mjs` / `src/subtitle-xml.mjs` | 严格 UTF-8 SRT 解析/序列化与原生 `<subtitle>` XML 构造、定点修改、删除、样式校验和只读预检计划 | 不以 `<text>` 模拟字幕；不写 `time.speed`；不触碰模板/关键词/局部花字字幕 |
| `src/material-inventory.mjs` / `src/material-audit.mjs` / `src/native-catalog.mjs` | R3/R4-A0 三层素材关系解析、健康探测/内容去重、只读改绑计划、span 级 `ref` 改绑、严格精确资源绑定校验与脱敏原生资源检索 | 不删除/移动用户文件；不输出签名 URL；绝无 `assets[0]` 兜底；不凭 ID 宣称 `available` |
| `src/transition-xml.mjs` / `src/transition-plan.mjs` | R4 原生 `<transition>` 解析、切点表构造、span 级 add/update/remove、批次规划、请求级 `expectedStateHash` 护栏与去重绑定计算 | 不以预渲染/叠层冒充原生转场；不增加主轨总时长；不推断未验证的 `<multi>` 切点 |
| `src/color-adjustment.mjs` / `src/visual-effects.mjs` / `src/visual-plan.mjs` | R5 原生 `<adjust>`（16 字段 + 只读 `<hsl>`）、`<filter>`（clip/range）、`<effect>`（clip/range + 可选 `<time>` + 动态 `slider_params` + `lyra:effect-slider-values=engine` 检测）、span 级修改与批量规划 | 不映射未验证的 `exposure`；禁用特效通用 `intensity`；独立 `<adjustment>` 保持只读 |

## 直接外部编辑工作原理（POC 实测协议）

1. `DraftRuntimeClient` 用剪映 App 自带的 `Contents/Frameworks/bun` 启动独立 `videoeditor-service.mjs`，注入 `CUSTOM_AGENT_NATIVE_ADDON_DIR`（定位 `videoeditor_addon.node`），Unix socket 默认 `$TMPDIR/jianying-kit-ve-<pid>.sock`（过长时 `/tmp/jianying-kit-ve-<pid>.sock`），日志 `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log`。
2. 每条连接先做 `system/health` 握手（`protocolVersion:1`，`persistent-jsonl-v1`，lane `control`/`bulk`/`observation`）；实测 health 返回 `ready:true, editOperationProtocol:1, draftWorkerProtocol:1, operationResultAckProtocol:1`。
3. `player/create {kind:"draft",serviceGeneration:1}` → `sessionId`；`player/load {draftPath, workspacePath}` 加载真实 App 草稿目录。
4. blueprint workspace 先写入 5 个模板文件（`blueprint.json` / `target_draft.xml` / `current_draft.xml` / `resource_map.json` / `id_map.json`）；`edit/syncBlueprint` job 把真实草稿读成 XML（`current_draft.xml` / `target_draft.xml`）并返回 `segment_count`、`revision`。
5. 编辑操作全部走 `edit` job 协议（`job/submitOperation` → 轮询 `job/getSummary` → `job/getOperationResult` → `job/ackOperationResult`）：
   - `add_video`：`runLyraCommand args:["draft","edit","--ref","local://<name>","--add","type=video;resource=local://<abs>"]` → 返回 `draftChanged:true, revision, draftSnapshot` → `draft/writeFile` 写回草稿 `draft_info.json`（原生自动加密，返回 `{accepted:true,cipherType:256,encrypted:true}`）；随后实现会 `refreshSession()`（destroy/create/load/sync）刷新 workspace。
   - `add_image`：`runLyraCommand "draft blueprint resource --workspace <ws> --import '[{\"path\":\"<abs>\"}]'"` 绑定 `asset_id`（如 `image1`）→ `draft blueprint selection --workspace <ws> --ref local://<name> --selection 'draft.select("multi").appendXml(`<image .../>`);'` → `applyBlueprintTarget` → `draft/writeFile` → 从 `current_draft.xml` 校验 `ref="image1"`。
   - `add_text`：同一 selection/apply 路径，写入绝对布局 `<text>` 片段（`layout="absolute" x y scale rotation max_width=-1 max_height=-1`）→ `applyBlueprintTarget` → `draft/writeFile` → 解码回读 XML 校验文本内容。
6. 工作流随后用 `NativeBridgeClient.openDraft({projectId, confirmSwitch:true})` 让剪映打开已落盘草稿，读取 `/editor/state` 验证 `preview.durationUs > 0`，调用 `startExport` 并轮询到 `status:"completed"`。
7. 实测结果（2026-12-21，剪映 12.0.0 build 13700）：新建一次性草稿 `lyra-ext-poc-1221-220332`，主轨 2s 测试彩条视频 + 绝对布局文字 `EXT-POC-1797861877845`，剪映打开 `preview:{durationUs:2000000,width:1280,height:720}`，`activeTaskId:""`（内置 Agent 未参与），导出 480P/MP4/30fps 用时 **4.50s**，产出 630,156 B / 2.000s / 854×480 H.264+AAC，抽帧可见测试视频与黄色文字。正式模块 0.4.0 真机复测：对 `lyra-ext-poc2-1221-221000` 追加文字 `FORMAL-EXT-1797862444094`，`contentVerified:true`、`preview.durationUs:2000000`、导出 `status:"completed"`、总耗时 35.16s（含独立 service 启动）。证据留档在仓库外 `jianying-mcp-recon/poc-external-edit/`（`POC-RESULTS.md`、`exports/ext-poc.mp4`、`exports/ext-formal-poc.mp4`）。

## 快速开始

### 环境要求

- macOS，剪映专业版 12 已安装（默认 `/Applications/VideoFusion-macOS.app`，可用 `JIANYING_APP_PATH` 或 `appPath` 覆盖）；编辑/导出时剪映主程序运行中且 `/editor/state` `ready:true`（实测 12.0.0 build 13700 至 12.1.7-beta1）。纯离线 `verify-archive` 与单元测试不需要启动剪映。
- Node.js ≥ 18.17（ESM）。
- 原生桥 discovery 文件：默认 `$TMPDIR/infinite-canvas-native-bridge.json`（`{port,token,...}`）；可用 `new NativeBridgeClient({ discoveryPath })` 或 `JIANYING_NATIVE_BRIDGE_DISCOVERY` 覆盖。
- 草稿根目录默认 `~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft`；可用 `JIANYING_DRAFTS_ROOT` 或 workflow `draftsRoot` / CLI `--drafts-root` / `--draft-dir` 覆盖。
- 可选 `ffmpeg`/`ffprobe`（BlueprintKit seed 占位视频、抽帧/成片检查）。

### 安装与分发

仓库不包含 `dist/` 安装包。请从 [v0.5.0 Release](https://github.com/bear-0329/JianYing-agent-CLI/releases/tag/v0.5.0) 下载 `jianying-blueprint-kit-0.5.0.tgz`，或克隆本仓库后从源码安装。

```bash
# 从 v0.5.0 Release 下载安装包
curl -L -o jianying-blueprint-kit-0.5.0.tgz https://github.com/bear-0329/JianYing-agent-CLI/releases/download/v0.5.0/jianying-blueprint-kit-0.5.0.tgz
npm install -g ./jianying-blueprint-kit-0.5.0.tgz   # 提供 jianying-blueprint-kit 与 jianying-mcp
jianying-blueprint-kit --help
which jianying-mcp
# 或作为项目依赖
npm install ./jianying-blueprint-kit-0.5.0.tgz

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

外层 1–200 项，共 24 类，按顺序执行。完整参数说明与 `SKILL.md` 一致。

| type | 必填 | 可选（默认值） | 说明 |
|---|---|---|---|
| `set_canvas` | `width`、`height`（整数 ≥16） | — | 显式设置草稿画布尺寸 |
| `add_video` | `path` 绝对存在文件 | `materialStartMs`(0)、`durationMs`(素材时长) | 首段建主轨；后续段按顺序追加到 `<main>`。空草稿第一段默认使用完整源视频；若传入 `materialStartMs`/`durationMs` 会裁切该段。后续追加片段同样支持这两个可选参数。无法从素材判断时长且未安装 ffprobe 时需显式传入 `durationMs` |
| `add_audio` | `path` 绝对存在文件 | `startMs`(0)、`durationMs`(素材时长)、`materialStartMs`(0)、`volume`(100)、`fadeInMs`(0)、`fadeOutMs`(0)、`keyframes` | 添加到 `multi` 轨的独立音频。`volume` 范围 0–1000（100 为原声）；`keyframes` 为 `[{timeMs, volume}]`。未传时长时取素材时长，并按素材剩余长度裁剪 |
| `add_image` | `path` 绝对存在文件 | `startMs`(0)、`durationMs`(3000)、`fadeInMs`(0)、`fadeOutMs`(0) | 叠加到 `multi` 轨；透明标题建议整画布 PNG（如 1080×1920）；原生回读会归一化为居中铺满。淡入淡出通过 alpha 关键帧实现 |
| `add_text` | `text` 非空字符串 | `startMs`(0)、`durationMs`(3000)、`size`(12)、`color`("#FFFFFF")、`bold`(true)、`x`(0)、`y`(0.32)、`scale`(1)、`rotation`(0) | 绝对布局文字，避开 `-100707 static-layout`；原生回读归一化为 `offset_y="16%"`（`y=0.32`），按文本断言 |
| `update_text` | `target`（`{segId?,xmlId?,text?}`）、`newText` | `expectedText`、`expectedStateHash` | 定点修改单条已有普通单 `sub` `<text>` 文案；对省略了尺寸上限的语义 `<transform>` 自动保留 `max_width="-1" max_height="-1"` |
| `import_subtitles` | `srtText` 或 `cues`（二选一） | `style`、`onDuplicate`（`reject`\|`skip`）、`allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 集合式批量导入真实原生 `<subtitle>`；不受外层 200 项限制，支持 600+ 条一次落盘 |
| `update_subtitle` | `target`（`{segId?,xmlId?}`）+ 至少一个修改项 | `text`、`startMs`、`endMs`、`style`、`expectedText`、`expectedStartMs`、`expectedEndMs`、`allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 原地修改单条原生 `<subtitle>` |
| `shift_subtitles` | `segIds`、`offsetMs`（非 0 整数） | `allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 批量按 `segId` 平移多条原生字幕时间 |
| `delete_subtitles` | `segIds` | `expectedStateHash` | 批量按 `segId` 删除原生字幕 |
| `replace_subtitles` | `segIds` + `srtText` 或 `cues` | `style`、`allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 局部集合式替换指定原生字幕，允许条数变化 |
| `set_subtitle_style` | `segIds`、`style` | `expectedStateHash` | 批量对原生字幕应用样式补丁 |
| `add_transition` | `leftSegId`、`rightSegId`、`platformResourceId`（字符串）、`durationMs` | `resourceType`、`keyword`、`expectedStateHash` | 在主轨相邻 `<video>` 切点添加真实原生 `<transition>`，不增加主轨总时长 |
| `update_transition` | `leftSegId`、`rightSegId` + 至少一个修改项 | `durationMs`、`platformResourceId`、`resourceType`、`keyword`、`expectedDurationMs`、`expectedPlatformResourceId`、`expectedStateHash` | 修改已有原生转场的时长和/或资源 |
| `remove_transition` | `leftSegId`、`rightSegId` | `expectedDurationMs`、`expectedPlatformResourceId`、`expectedStateHash` | 移除切点原生转场。已有工程上的 R4/R5 写操作必填请求级唯一非空 `expectedStateHash` |
| `set_adjustments` | `segIds`、`patch`、`expectedStateHash` | — | 局部修改原生 `<adjust>`（16 个官方字段）；`exposure` 以 `UNSUPPORTED_ADJUST_FIELD` 拒绝 |
| `reset_adjustments` | `segIds`、`fields`、`expectedStateHash` | — | 将指定 `<adjust>` 字段清零 |
| `copy_adjustments` | `sourceSegId`、`targetSegIds`、`fields`、`expectedStateHash` | `missingFieldPolicy`（`preserve`\|`reset`） | 按字段白名单复制基础调色 |
| `add_filter` | `platformResourceId`、`expectedStateHash` + `hostSegId`（clip）或 `startMs`/`durationMs`（range） | `scope`、`intensity`(0–100)、`keyword` | 精确绑定并挂载原生 `<filter>` |
| `update_filter` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`intensity`、`platformResourceId`、`expectedPlatformResourceId`、`keyword`、`startMs`、`durationMs` | 更新原生滤镜强度、时段或资源 |
| `remove_filter` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`expectedPlatformResourceId` | 移除指定原生滤镜 |
| `add_effect` | `platformResourceId`、`expectedStateHash` + `hostSegId`（clip）或 `startMs`/`durationMs`（range） | `scope`、`applyType`、`sliderParams`、`startMs`/`durationMs`、`keyword` | 精确绑定并挂载原生 `<effect>`；禁用通用 `intensity`。剪映 12.1 中独立 `<multi><effect apply_type="main">` 会模糊叠加层，需保持清晰时用 `scope:"clip"` |
| `update_effect` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`applyType`、`sliderParams`、`platformResourceId`、`expectedPlatformResourceId`、`keyword`、`startMs`、`durationMs` | 更新原生特效滑杆、范围或资源 |
| `remove_effect` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`expectedPlatformResourceId` | 移除指定特效实例 |

限制：`operations` 为非空数组，外层最多 200 项；单条 `import_subtitles`/`replace_subtitles` 内可携带任意条字幕（如 600 条一次落盘）。路径必须绝对且文件存在；未知 type/字段或非法数值抛 `INVALID_OPERATIONS`（MCP 层转为 `INVALID_ARGUMENTS`）。需要离线迁移或跨目录搬运时，请使用 R6 归档工作流（`plan-archive` / `create-archive` / `verify-archive` / `restore-archive`）。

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

# 只读查询（支持字幕过滤与分页）、素材管理与原生资源检索、只读预检、回读序列化 SRT
jianying-blueprint-kit inspect-draft (--project-id <id> | --draft-dir <abs>) [--only-subtitles] [--start-ms 0] [--end-ms 12000] [--offset 0] [--limit 50]
jianying-blueprint-kit list-materials (--project-id <id> | --draft-dir <abs>) [--view all|files|resources|usages] [--file-path <abs>] [--offset 0] [--limit 50]
jianying-blueprint-kit audit-materials (--project-id <id> | --draft-dir <abs>) [--mode quick|deep] [--baseline-manifest <abs.json>] [--manifest-out <abs.json>]
jianying-blueprint-kit plan-relink (--project-id <id> | --draft-dir <abs>) --search-roots <dir1,dir2> --target-path <abs> --baseline-manifest <abs.json>
jianying-blueprint-kit relink-material --project-id <id> --target-seg-ids <id1,id2> --new-file <abs> --expected-sha256 <hex> --expected-state-hash <sha>
jianying-blueprint-kit search-resources --type transition --keyword "叠化" --limit 5
jianying-blueprint-kit preflight (--project-id <id> | --draft-dir <abs>) --ops-file /abs/ops.json
jianying-blueprint-kit export-srt (--project-id <id> | --draft-dir <abs>) [--out /abs/readback.srt]

# R6 工程归档、离线校验、幂等恢复与版本对比
jianying-blueprint-kit plan-archive (--project-id <id> | --draft-dir <abs>) [--mode quick|deep] [--dest-parent <abs>]
jianying-blueprint-kit create-archive (--project-id <id> | --draft-dir <abs>) --dest-parent <abs> --expected-state-hash <sha> [--parent-archive-id <id>]
jianying-blueprint-kit verify-archive --archive-dir <abs>   # 纯离线，无需剪映运行
jianying-blueprint-kit plan-restore --archive-dir <abs> --new-project-name <name> --managed-media-dir <abs>
jianying-blueprint-kit restore-archive --archive-dir <abs> --new-project-name <name> --managed-media-dir <abs> [--request-id <id>] [--expected-manifest-sha256 <sha>]
jianying-blueprint-kit compare-archive --left <abs> --right <abs>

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
| `runCommand(args,{expectedRevision?,timeoutMs?})` / `inspectDraft` / `setCanvasSize` / `addVideo` / `addAudio` / `addImage` / `addText` / `updateText` / `applyBatch` | 嵌入 Lyra 命令、只读查询与结构化操作（含真实 `commitStats`、落盘、镜像告警与回读校验）；完整 24 类操作由 `applyBatch` / 工作流执行 |
| `readXml()` / `readTargetXml()` / `getSessionInfo()` | 读取 `current_draft.xml` / `target_draft.xml` / `{sessionId,draftDir,draftRef,workspaceDir,revision,baseRevision,segmentCount,needsRefresh}` |
| `initBlueprintWorkspace(dir)`、`buildOverlayImageXml(...)`、`buildAbsoluteTextXml(...)` | workspace 模板与 XML 片段构造 |
| `VideoEditorGateway(endpoint,{jobTimeoutMs?,pollMs?,onDebug?})` | 底层 Unix socket JSONL 客户端：`getHealth()` / `request(domain,operation,params,opts)` / `runEditJob(operation,targetId,params,opts)` / `close()` |

运行时错误码：`DRAFT_RUNTIME_UNAVAILABLE`、`DRAFT_RUNTIME_ENDPOINT_INVALID`、`DRAFT_RUNTIME_HANDSHAKE_FAILED`、`DRAFT_RUNTIME_HANDSHAKE_TIMEOUT`、`DRAFT_RUNTIME_PROTOCOL_ERROR`、`DRAFT_RUNTIME_DISCONNECTED`、`DRAFT_RUNTIME_TIMEOUT`、`DRAFT_RUNTIME_REQUEST_FAILED`、`DRAFT_RUNTIME_REQUEST_REJECTED`、`DRAFT_RUNTIME_JOB_SUBMIT_FAILED`、`DRAFT_RUNTIME_JOB_FAILED`、`DRAFT_RUNTIME_JOB_RESULT_FAILED`、`DRAFT_RUNTIME_JOB_SUMMARY_FAILED`、`DRAFT_RUNTIME_NOT_READY`、`DRAFT_RUNTIME_UNSUPPORTED`、`DRAFT_SESSION_NOT_OPEN`、`DRAFT_SESSION_UNAVAILABLE`、`DRAFT_DIRECTORY_INVALID`、`DRAFT_NOT_FOUND`、`DRAFT_WORKSPACE_INVALID`、`DRAFT_SYNC_FAILED`、`DRAFT_COMMAND_INVALID`、`DRAFT_COMMAND_FAILED`、`DRAFT_SNAPSHOT_INVALID`、`DRAFT_EDIT_FAILED`、`DRAFT_APPLY_FAILED`、`DRAFT_COMMIT_FAILED`、`DRAFT_RESOURCE_IMPORT_FAILED`、`DRAFT_READBACK_MISMATCH`、`INVALID_OPERATION_PATH`、`INVALID_OPTIONS`。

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

### 工具列表（17 个真实草稿工具：原有 6 工具 + R3 5 工具 + R6 6 工具；支持 24 类编辑操作）

| 工具 | 作用 | 必填参数 | 可选参数 |
|---|---|---|---|
| `jianying_create_draft` | 新建空草稿（不打开、不调内置 Agent） | `name` | `draftId`、`timeoutMs` |
| `jianying_inspect_draft` | **只读查询**草稿画布、时长、素材引用、片段（含 `segId`/`xmlId`/文案与 `counts.subtitle`）及主草稿内容摘要 `stateHash`；零写入、不打开/切换 UI | `projectId` | `onlySubtitles`、`startMs`、`endMs`、`offset`、`limit` |
| `jianying_get_preview_state` | 读取当前状态与 `preview.durationUs` | — | `projectId`（要求当前已打开并匹配） |
| `jianying_edit_task` | **外部 Agent 直接编辑**已有草稿：结构化 `operations`（24 类操作，外层 1–200 项）经原生 `videoeditor-service` 直接落盘；目标必须未打开；`dryRun:true` 时只做预检零写入；落盘后可选打开并返回 preview | `projectId`、`operations` | `openAfter`（默认 true）、`dryRun`（默认 false） |
| `jianying_export` | 对当前已打开草稿校验非空时间线后导出并轮询完成 | `projectId`、`directory` | `title`、`resolution`、`format`、`frameRate`、`outputs`、`timeoutMs`、`pollMs` |
| `jianying_run_create_edit_and_export` | 新建 → 原生运行时直接编辑落盘 → 打开 → 校验 `durationUs>0` → 导出并轮询 | `name`、`operations`、`directory` | `draftId`、`title`、`resolution`、`format`、`frameRate`、`outputs` |
| `jianying_list_materials` | **只读查询**三层素材关系（本地文件/工程资源/片段使用与源区间并集），支持全稿建表后过滤分页 | `projectId` | `view`、`kind`、`status`、`filePath`、`assetRef`、`segId`、`offset`、`limit`、`expectedStateHash` |
| `jianying_audit_materials` | **只读检查**素材健康状态与重复内容；默认 `quick` 仅 stat，`deep` 显式算 SHA-256 与 FFprobe，只报告不删除 | `projectId` | `mode`、`baselineManifest`、`forceRehash`、`skipFfprobe`、`concurrency` |
| `jianying_plan_relink` | **只读规划**已移动素材的字节一致候选（限 `searchRoots`、`dryRun:true`、零写入） | `projectId`、`searchRoots` | `targetPath`、`targetAssetRef`、`targetSegIds`、`baselineManifest`、`expectedSha256`、`selectedCandidatePath`、`maxDepth` |
| `jianying_relink_material` | **原生改绑写入**（草稿须已关闭）：三元身份守卫（`baselineManifest`/活文件 SHA-256 + `projectId`/`timelineId` + 单一来源）并复核 `expectedNewSha256` 与 `expectedStateHash`，保留裁切/时间/字幕，默认 `openAfter:false` | `projectId`、`targetSegIds`、`newFilePath`、`expectedNewSha256`、`expectedStateHash` | `oldAssetRefs`、`searchRoots`、`baselineManifest`、`openAfter` |
| `jianying_search_native_resources` | **无状态只读检索**剪映原生资源库（转场/滤镜/特效/字体等），脱敏签名 URL 并标注 `fallbackSuspected` | `type`、`keyword` | `limit`（1–20，默认 5） |
| `jianying_plan_archive` | **只读归档预演**（4 层依赖、去重、多时间线与空间预算） | `projectId` 或 `draftDir` | `mode`、`destParentDir` |
| `jianying_create_archive` | **原子目录归档**（目标草稿须关闭；同卷暂存、SHA-256 去重、最后写 `COMPLETE`） | `destParentDir`、`expectedStateHash` 及工程定位 | `archiveId`、`parentArchiveId`、`projectName`、`resumeTempDir` |
| `jianying_verify_archive` | **纯离线校验**（零桥接依赖，拦截缺 `COMPLETE`/篡改/穿越/软链） | `archiveDir` | — |
| `jianying_plan_restore` | **只读恢复预演**与目标名称/托管目录冲突检查 | `archiveDir`、`newProjectName`、`managedMediaDir` | `draftsRoot` |
| `jianying_restore_archive` | **幂等 5 阶段恢复/续作**（播种主轨、解码 `offset_%` 坐标、重绑资源、独立性审计） | `archiveDir`、`newProjectName`、`managedMediaDir` | `requestId`、`expectedManifestSha256` |
| `jianying_compare_archive` | **语义差异对比**（V1/V2 或归档差异） | `leftArchiveDir`、`rightArchiveDir` | — |

`operations` 的 JSON Schema：`type:"array", minItems:1, maxItems:200`，`items.oneOf` 为 24 种对象（均 `additionalProperties:false`）：
- 基础 6 类：`set_canvas`、`add_video`、`add_audio`、`add_image`、`add_text`、`update_text`
- 原生字幕 6 类：`import_subtitles`（`srtText` 或 `cues` 集合，不限 200 条）、`update_subtitle`、`shift_subtitles`、`delete_subtitles`、`replace_subtitles`、`set_subtitle_style`
- 原生转场 3 类：`add_transition`、`update_transition`、`remove_transition`
- 调色/滤镜/特效 9 类：`set_adjustments`、`reset_adjustments`、`copy_adjustments`、`add_filter`、`update_filter`、`remove_filter`、`add_effect`、`update_effect`、`remove_effect`

> **MCP 串行调用提示**：在 stdio 会话中，如先调用 `jianying_edit_task` 修改草稿再调用 `jianying_inspect_draft` 复查结果，**请务必等待编辑请求返回响应后再发送查询请求**（JSON-RPC stdio 对同一批流水线消息并发派发，若不等待响应直接续发查询可能读到写入前的旧快照）。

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

1. **内部私有协议（版本敏感）**：`videoeditor-service` 的 socket 名、握手字段、`edit` 操作名已在剪映 12.0.0 build 13700 至 12.1.7-beta1 实测；升级剪映可能变化。协议隔离在 `src/draft-runtime.mjs`，不匹配时抛 `DRAFT_RUNTIME_*` 错误，不会静默回退到内置 Agent。
2. **编辑期间草稿必须关闭**：外部服务的写入目标是 canonical `draft_info.json`（剪映打开时持有 `.locked` 并可能覆盖）。工作流要求目标草稿当前未在编辑器打开（否则 `DRAFT_IS_OPEN_IN_EDITOR`），先编辑落盘再用 `openDraft({confirmSwitch:true})` 打开，因此会切换当前打开的草稿；如需保留用户当前草稿，请先确认/切换或使用新建草稿流程。
3. **素材路径**：当前 `add_video`/`add_audio`/`add_image` 直接引用绝对路径素材，不搬迁到草稿目录、跳过宿主 `hge` 的 media prepare；本机路径有效时打开/导出正常。请保持素材文件原地可达；移动/删除源文件会使草稿离线媒体。需要离线迁移或跨目录搬运时，使用 R6 归档工作流。
4. **文本归一化**：绝对布局写入不触发 `-100707`，但原生回读会归一化为 `align-self/justify-self="center"`、`offset_y="16%"`（`y=0.32`）；不要按像素断言，按解码文本校验。透明 PNG 标题贴图是最稳的排版路线。
5. **空时间线**：`preview.durationUs<=0` 在调用 `start_export` 前被拦截为 `EMPTY_TIMELINE`（原生空时间线会 409 `window_not_ready` / 弹窗）。
6. **BlueprintKit shadow 存储**：`lyra-cli` 仅写 `<hub草稿>/.agent/w/<ref>/draft_info.json`，剪映 UI 看不到、不能直接导出；真实落盘走 `DraftRuntimeClient`/`runDirect*`。
7. **独立 service 与清理**：每个 `DraftRuntimeClient` 启动独立服务（不共享宿主 service socket）；`close()` 销毁会话并关闭子进程；默认日志 `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log`。测试草稿不要未确认就删除。
8. **平台**：仅 macOS（依赖剪映 App bundle 内 Bun/native addon 路径）。

## 测试

```bash
npm test   # 13 个测试文件、131 项全部通过（无需启动剪映，含 R6-0 守卫与 R6 归档/校验/恢复/对比测试）
```

- `test/draft-xml.test.mjs`（5 项）：只读 blueprint XML 解析、`stateHash`、定点文字目标消歧与 `update_text` XML 改写。其中历史 `poc-blueprint2` 样本测试依赖仓库外的 `jianying-mcp-recon` 目录。
- `test/subtitle-r2.test.mjs`（8 项）：SRT 解析/序列化、原生 `<subtitle>` XML、批量导入/修改/平移/删除/替换/样式，以及 600 条规模边界。
- `test/material-r3.test.mjs`（9 项）：三层素材清单、健康检查与去重、改绑计划/执行、原生资源检索与精确绑定。其中历史 E1/E2 样本测试依赖仓库外的 `jianying-mcp-recon` 目录。
- `test/transition-r4-a0.test.mjs`（6 项）：19 位平台资源 ID 字符串校验、`availabilityStatus` 不凭 ID 宣称可用、精确绑定与负例零写入。
- `test/transition-r4.test.mjs`（6 项）：原生 `<transition>` 解析/改写、切点规划、混合批次提交与故障注入。
- `test/r5-closeout.test.mjs`（2 项）：R5-0.1 请求级 `expectedStateHash` 守卫，以及 R5-0.2 转场切点全量回读校验。
- `test/visual-r5.test.mjs`（5 项）：调色字段、滤镜/特效滑杆、视觉规划与混合批次提交。
- `test/r6-closeout.test.mjs`（4 项）：独立 `apply_type="main"` 特效隔离、滑杆单位换算、有理数帧率与改绑三元身份守卫。
- `test/archive-r6.test.mjs`（4 项）：归档去重与原子发布、离线校验、多时间线/缺素材拦截、恢复续作与版本对比。
- `test/blueprint-kit.test.mjs`（26 项）：`FakeExecutor` 模拟 `lyra-cli` 信封 + fake fetch 模拟原生桥 HTTP，覆盖 `BlueprintKit`、`NativeBridgeClient` 基础/旧内置 Agent 方法、`startExport`、空时间线拦截等。
- `test/draft-runtime.test.mjs`（17 项）：workspace 模板/XML builders；`VideoEditorGateway` 协议；`DraftRuntimeClient` 的 open/sync、画布/音视频/图片/文字落盘与回读、12.1 时间线路径、`stateHash` 与批量提交。
- `test/external-workflow.test.mjs`（15 项）：operations/exportOptions 校验、草稿目录解析、已打开草稿拒绝、直接编辑/打开/预览/导出全流程，以及 `update_text` 与批量路径。
- `test/mcp.test.mjs`（24 项）：MCP 协议、17 个工具 schema、直接编辑/检查/字幕/素材/归档工具、参数校验、运行时错误透传与 stdio 往返。

## 项目结构

```text
assets/hero-banner.jpg         仓库顶部视觉横幅
src/draft-runtime.mjs          DraftRuntimeClient / VideoEditorGateway / workspace 模板与 XML builders
src/draft-xml.mjs              只读 blueprint XML 解析、canonical stateHash、有理数帧率
src/subtitle-srt.mjs           严格 SRT 解析/序列化
src/subtitle-xml.mjs           原生 <subtitle> XML 构造、定点修改、规划与样式
src/material-inventory.mjs     三层素材清单（文件 / 资源 / 片段使用与源区间）
src/material-audit.mjs         quick/deep 健康检查、去重、改绑计划与三元身份守卫
src/native-catalog.mjs         无状态脱敏资源检索与严格精确绑定
src/transition-xml.mjs         原生 <transition> 解析与 span 级 XML 改写
src/transition-plan.mjs        转场切点校验与批次去重绑定规划
src/color-adjustment.mjs       16 字段 <adjust> 解析/校验，保留嵌套 <hsl>
src/visual-effects.mjs         <filter>/<effect> 解析、单位换算与声明滑杆校验
src/visual-plan.mjs            视觉规划（强制 UNSUPPORTED_EFFECT_SCOPE_ISOLATION）
src/external-workflow.mjs      直接编辑 + 打开 + 导出编排；operations 校验；草稿目录解析
src/native-bridge.mjs          原生桥：建草稿、打开/切换、preview、listProjects、导出；兼保留旧内置 Agent 方法
src/blueprint-kit.mjs          蓝图状态机、XML / Selection 片段构造与护栏（shadow 辅助层）
src/index.mjs                  包统一导出入口
src/cli.mjs                    命令行薄外皮（直接编辑主命令；不再接受 --prompt）
src/archive-plan.mjs           R6-A 只读 4 层依赖分析、多时间线与空间预算、rebuild-spec 生成
src/archive-store.mjs          R6-B 原子目录归档写入（内容去重、SHA-256 流式校验、COMPLETE 封口）
src/archive-verify.mjs         R6-B 纯离线归档完整性/防穿越/防软链校验（零桥接依赖）
src/archive-restore.mjs        R6-C/D 幂等 5 阶段恢复与续作（主轨播种、offset_% 解码、独立性审计）
src/archive-compare.mjs        R6-D/F 归档版本（V1/V2）与源/恢复工程语义差异对比
src/mcp.mjs                    标准 MCP stdio Server（jianying-mcp；17 个真实草稿工具；24 类编辑操作；零依赖）
src/errors.mjs                 BlueprintKitError 定义
test/draft-xml.test.mjs        5 项只读 XML / stateHash / 定点文字测试
test/subtitle-r2.test.mjs      8 项原生字幕测试
test/material-r3.test.mjs      9 项素材清单、审计、改绑与资源检索测试
test/transition-r4-a0.test.mjs 6 项原生资源精确绑定测试
test/transition-r4.test.mjs    6 项原生转场测试
test/r5-closeout.test.mjs      2 项 R5 状态哈希与切点回读测试
test/visual-r5.test.mjs        5 项调色/滤镜/特效测试
test/r6-closeout.test.mjs      4 项 R6-0 视觉范围、帧率与改绑守卫测试
test/archive-r6.test.mjs       4 项工程归档/校验/恢复/对比测试
test/blueprint-kit.test.mjs    26 项内核单元测试（NativeBridgeClient / BlueprintKit）
test/draft-runtime.test.mjs    17 项直接运行时/网关/客户端测试
test/external-workflow.test.mjs 15 项外部编辑工作流测试
test/mcp.test.mjs              24 项 MCP 协议、工具、参数校验与 stdio 往返测试
examples/                      透明 PNG 标题贴图生成器与示例
SKILL.md / AGENTS.md           给 AI Agent 的操作手册与入口指令
README.md / README_EN.md       中文 / 英文参考
```

## 许可证

[MIT](LICENSE) © 2026 bear-0329
