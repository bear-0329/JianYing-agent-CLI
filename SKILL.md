---
name: jianying-blueprint-kit
description: 驱动 macOS 剪映专业版（JianYing Pro 12，实测 12.0.0 build 13700 至 12.1.7-beta1）自动化建草稿、真实落盘编辑与导出 MP4。默认且推荐的编辑路径是外部 Agent 直接驱动剪映本地 videoeditor-service 原生运行时（DraftRuntimeClient + external-workflow，不调用内置 Studio Agent、不消耗 Agent 积分/模型）；NativeBridgeClient 负责建草稿/打开/预览/导出（其内置 Studio Agent 方法仅作兼容保留）；BlueprintKit 为需要授权 shell 的 lyra shadow 蓝图护栏/模板层。另提供零依赖标准 MCP stdio Server（jianying-mcp）与薄 CLI。需要 Node ≥18.17、安装剪映 Pro 12。
---

# jianying-blueprint-kit — 给 AI 执行者的操作手册（v0.5.0）

## 何时使用哪个模块

| 目标 | 用哪个 | 说明 |
|---|---|---|
| 外部自研 Agent 直接编辑真实草稿（加主轨视频、透明 PNG 贴图、绝对布局文字）、打开预览、导出 MP4 | `src/draft-runtime.mjs`（`DraftRuntimeClient`）+ `src/external-workflow.mjs`（`runDirectCreateEditAndExport` / `runDirectEditAndExport` / `runDirectEditTask` / `editDraftDirect`） | 直接启动并驱动剪映 App 自带的本地 `videoeditor-service`（Unix socket JSONL，`player/create`/`load`、`edit/syncBlueprint`、`edit/runLyraCommand`、`edit/applyBlueprintTarget`、`draft/writeFile`）。**不调用 `POST /editor/task`、不经过内置 Studio Agent、不消耗 Agent 积分或模型额度**。草稿编辑期间必须未在剪映编辑器中打开；工作流落盘后再打开它校验 `preview.durationUs>0` 并导出 |
| 真实草稿的创建、打开、preview 读取、导出与原生桥 HTTP 契约 | `NativeBridgeClient`（`src/native-bridge.mjs`） | `createDraft` / `openDraft` / `getEditorState` / `getPreviewState` / `startExport` 是直接编辑工作流仍依赖的底座。其 `submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport` 是**兼容保留的旧内置 Studio Agent 路径**，MCP/CLI 不再调用；新代码不要作为默认编辑路径 |
| 蓝图层 shadow 护栏、主轨 seed、`err_code`+回读断言、绝对布局文字模板、透明 PNG 贴图叠加 | `BlueprintKit`（`src/blueprint-kit.mjs`） | 需要 `lyra-cli` 在**已授权宿主 shell** 中运行；裸终端返回 `-100015 unauthorized host process`。只写 lyra shadow/workspace，**不会**让剪映编辑器 UI 出现内容，不能单独作为导出前最终落盘 |

**硬规则**：
1. 真实落盘走 `runDirect*` / `DraftRuntimeClient`（外部 Agent 自己的编辑决策 + 原生运行时执行）；想一步出片用 `runDirectCreateEditAndExport`。
2. 直接编辑前目标草稿必须**未在编辑器中打开**（`editDraftDirect` 会检查 `/editor/state`，已打开则抛 `DRAFT_IS_OPEN_IN_EDITOR`）。工作流先改 canonical `draft_info.json`，再 `openDraft({confirmSwitch:true})` 打开它并校验/导出。
3. 导出前必须 `preview.durationUs > 0`；空时间线以 `EMPTY_TIMELINE` 拦截，不调用 `start_export`。
4. `BlueprintKit` 的 shadow 结果不能直接断言可导出。

## 环境要求

- macOS，剪映专业版已安装（默认 `/Applications/VideoFusion-macOS.app`；可用 `JIANYING_APP_PATH` 或 `DraftRuntimeClient` 的 `appPath` 覆盖）；编辑/导出时剪映主程序运行中，`GET /editor/state` `ready:true`。实测版本 12.0.0 build 13700 至 12.1.7-beta1。
- Node.js ≥ 18.17（ESM；实测 node v22/v25）。
- 原生桥 discovery 文件：默认 `$TMPDIR/infinite-canvas-native-bridge.json`（字段 `app,pid,port,token,version`）；可用 `new NativeBridgeClient({ discoveryPath })` 或环境变量 `JIANYING_NATIVE_BRIDGE_DISCOVERY` 覆盖。
- 原生运行时由包自动拉起：剪映自带 `Contents/Frameworks/bun`、`Contents/Resources/canvas_agent/runtime/videoeditor-service.mjs`、`agent-runtime-addon-preload.mjs`、`Contents/Frameworks/videoeditor_addon.node`。首次启动/每个 `DraftRuntimeClient` 实例约 2–5 秒；socket 位于 `$TMPDIR/jianying-kit-ve-<pid>.sock`（过长时 `/tmp/jianying-kit-ve-<pid>.sock`），日志在 `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log`。
- 草稿根目录默认 `~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft`；可用 `JIANYING_DRAFTS_ROOT` 或 workflow 的 `draftsRoot` 覆盖。
- 可选：`ffmpeg`/`ffprobe` 在 PATH（BlueprintKit seed 占位视频、成片校验、抽帧）。

## 安装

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

```js
import {
  DraftRuntimeClient, VideoEditorGateway, initBlueprintWorkspace,
  editDraftDirect, runDirectEditTask, runDirectEditAndExport, runDirectCreateEditAndExport,
  validateOperations,
  NativeBridgeClient, BlueprintKit, LocalLyraExecutor, BlueprintKitError,
} from 'jianying-blueprint-kit';
```

## 直接外部编辑（推荐主路径）

### 结构化操作 `operations`（外层 1–200 项，共 24 类，按顺序执行）

| type | 必填 | 可选 | 说明 |
|---|---|---|---|
| `set_canvas` | `width`、`height`（整数 ≥16） | — | 显式设置草稿画布尺寸 |
| `add_video` | `path`（绝对存在文件） | `materialStartMs`（≥0）、`durationMs`（≥1） | 首段建主轨，后续段按顺序追加到 `<main>` |
| `add_audio` | `path`（绝对存在文件） | `startMs`、`durationMs`、`materialStartMs`、`volume`（0..1000）、`fadeInMs`、`fadeOutMs`、`keyframes` | 添加独立音频轨到 `multi` |
| `add_image` | `path`（绝对存在文件） | `startMs`（整数 ≥0，默认 0）、`durationMs`（整数 ≥1，默认 3000）、`fadeInMs`、`fadeOutMs` | 原生 `draft blueprint resource --import` + `draft blueprint selection` 把图片/透明 PNG 叠加到 `multi` 轨；标题建议整画布透明 PNG（标准 8-bit RGBA 与索引色 PLTE+tRNS 均已实测兼容） |
| `add_text` | `text`（非空字符串） | `startMs` 默认 0、`durationMs` 默认 3000、`size` 默认 12、`color` 默认 `#FFFFFF`、`bold` 默认 true、`x` 默认 0、`y` 默认 0.32、`scale` 默认 1、`rotation` 默认 0 | 用绝对布局模板写入文字（`layout="absolute" x y scale rotation max_width=-1 max_height=-1`，不触发 `-100707 static-layout`）；原生回读归一化为 `align-self/justify-self=center; offset_y="16%"`（`y=0.32` → 16%） |
| `update_text` | `target`（`{segId?,xmlId?,text?}`）、`newText` | `expectedText`、`expectedStateHash`（主草稿文件 SHA-256，不接受 `manifest`） | 定点修改单条已有普通单 `sub` `<text>` 文案；对省略了尺寸上限的语义 `<transform>` 自动显式保留 `max_width="-1" max_height="-1"`，防止原生编译器补入默认 80%/20% 上限导致文字缩小 |
| `import_subtitles` | `srtText` 或 `cues`（二选一） | `style`、`onDuplicate`（`reject`\|`skip`）、`allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 集合式批量导入真实原生 `<subtitle>`（绝不用 `<text>` 模拟，不写 `time.speed`）；不受外层 200 项限制，支持 600+ 条单次 apply/write 落盘，自动回读映射 `sourceIndex -> segId` 与 `maxTimeDeltaMs` |
| `update_subtitle` | `target`（`{segId?,xmlId?}`）+ 至少一个修改项 | `text`、`startMs`、`endMs`、`style`、`expectedText`、`expectedStartMs`、`expectedEndMs`、`allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 原地 span 级修改单条原生 `<subtitle>`；严格拒绝 `<text>`/`<lyrics>`/模板/关键词/局部花字字幕，并自动保留未约束 `<transform>` 的 `max_width="-1" max_height="-1"` |
| `shift_subtitles` | `segIds`（非空唯一数组）、`offsetMs`（非 0 整数） | `allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 批量按 `segId` 平移多条原生字幕时间 |
| `delete_subtitles` | `segIds`（非空唯一数组） | `expectedStateHash` | 批量按 `segId` 删除原生字幕，不影响主视频/音频/普通文字 |
| `replace_subtitles` | `segIds`（非空唯一数组）+ `srtText` 或 `cues` | `style`、`allowOverlap`、`allowOutOfBounds`、`expectedStateHash` | 局部集合式替换指定原生字幕，允许条数变化 |
| `set_subtitle_style` | `segIds`（非空唯一数组）、`style`（非空样式对象） | `expectedStateHash` | 批量对原生字幕应用字号/颜色/粗斜下划线/透明度/对齐/描边/阴影/背景/位置/换行样式补丁 |
| `add_transition` | `leftSegId`、`rightSegId`、`platformResourceId`（字符串）、`durationMs`（正整数） | `resourceType`（`"transition"`）、`keyword`、`expectedStateHash` | 在主轨相邻 `<video>` 切点添加真实原生 `<transition>`（批次内按平台 ID 去重绑定，不增加主轨总时长） |
| `update_transition` | `leftSegId`、`rightSegId` + 至少一个修改项 | `durationMs`、`platformResourceId`、`resourceType`、`keyword`、`expectedDurationMs`、`expectedPlatformResourceId`、`expectedStateHash` | 修改已有原生转场的时长和/或资源 |
| `remove_transition` | `leftSegId`、`rightSegId` | `expectedDurationMs`、`expectedPlatformResourceId`、`expectedStateHash` | 移除切点原生转场，恢复硬切（R5-0.1 起已有工程 R4/R5 写操作均必填请求级唯一非空 `expectedStateHash`） |
| `set_adjustments` | `segIds`（非空唯一）、`patch`、`expectedStateHash` | — | 局部修改原生 `<adjust>`（12 有符号 `-50..50` + 4 无符号 `0..100`）；支持视频与图片，保留 `<hsl>`；`exposure` 显式抛 `UNSUPPORTED_ADJUST_FIELD` |
| `reset_adjustments` | `segIds`、`fields`、`expectedStateHash` | — | 定点将指定 `<adjust>` 字段清零，不删除未选字段或 `<hsl>` |
| `copy_adjustments` | `sourceSegId`、`targetSegIds`、`fields`、`expectedStateHash` | `missingFieldPolicy`（`preserve`\|`reset`） | 按字段白名单复制基础调色到多个目标片段，未选字段原样保留 |
| `add_filter` | `platformResourceId`（字符串）、`expectedStateHash` + `hostSegId`（clip）或 `startMs`/`durationMs`（range） | `scope`（`clip`\|`range`）、`intensity`（`0..100`）、`keyword` | 精确绑定并挂载原生 `<filter>`；保留 `<adjust>`/`<transition>`/`<hsl>` |
| `update_filter` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`intensity`、`platformResourceId`、`expectedPlatformResourceId`、`keyword`、`startMs`、`durationMs` | 更新原生滤镜强度、时段或替换为另一精确绑定资源 |
| `remove_filter` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`expectedPlatformResourceId` | 移除指定原生滤镜节点，不影响其他层 |
| `add_effect` | `platformResourceId`（字符串）、`expectedStateHash` + `hostSegId`（clip）或 `startMs`/`durationMs`（range） | `scope`（`clip`\|`range`）、`applyType`（`main`\|`global`）、`sliderParams`（仅接受资源声明的面板值）、`startMs`/`durationMs`（clip 可选）、`keyword` | 精确绑定并挂载原生 `<effect>`；禁用通用 `intensity`。实测剪映 12.1 中独立 `<multi><effect apply_type="main">` 与 `"global"` 都会模糊上层角标与标题，需保持叠加层清晰时用 `scope:"clip"` |
| `update_effect` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`applyType`、`sliderParams`、`platformResourceId`、`expectedPlatformResourceId`、`keyword`、`startMs`、`durationMs` | 更新原生特效滑杆、范围或替换资源 |
| `remove_effect` | `expectedStateHash` + 目标（`hostSegId` 或 `segId`） | `scope`、`expectedPlatformResourceId` | 移除指定特效实例，保留其余已叠加特效 |

路径必须绝对且文件存在；未知字段/未知 type/越界数值抛 `INVALID_OPERATIONS`。媒体文件请保持原地可达（当前 POC/实现不搬迁素材到草稿目录；见「已知实测坑」）。

### 高层工作流（`src/external-workflow.mjs`）

| 函数 | 用途 | 返回 |
|---|---|---|
| `runDirectCreateEditAndExport({name, draftId?, operations, exportOptions, bridge?, draftsRoot?, workspaceDir?, runtimeOptions?, runtimeFactory?, onProgress?})` | 新建草稿 → `DraftRuntimeClient` 直接编辑落盘 → `openDraft(confirmSwitch:true)` → 校验 `preview.durationUs>0` → `startExport` 导出并轮询完成 | `{created, projectId, draftDir, edit, opened, preview, export, elapsedMs}` |
| `runDirectEditAndExport({projectId, draftDir?/draftName?, operations, exportOptions, ...})` | 对**当前未打开**的已有草稿执行同样流程（编辑 → 打开 → 校验 → 导出） | `{projectId, draftDir, edit, opened, preview, export, elapsedMs}` |
| `runDirectEditTask({projectId, draftDir?/draftName?, operations, openAfter=true, ...})` | 只编辑已有草稿；`openAfter` 默认 true 时随后打开并返回 preview，`openAfter:false` 返回 `opened:null, preview:null` | `{projectId, draftDir, edit, opened, preview}` |
| `editDraftDirect({projectId, draftDir?/draftName?, operations, ...})` | 纯编辑（不打开/不导出）；检查目标未打开，解析草稿目录，启动运行时、应用操作、回读、关闭运行时 | `{projectId, draftDir, session:{sessionId,draftRef,workspaceDir,revision,segmentCount}, operations:[...], summary:{operationCount,counts,revision,segmentCount}, xml}` |
| `resolveDraftDirectory({projectId?, draftName?, draftsRoot?, bridge?})` | `draftName` 直接拼根目录；`projectId` 分页查询 `/editor/projects/query` 找 `draft_name` 后定位目录并校验 `draft_info.json` | 绝对目录 |
| `validateOperations(operations)` / `normalizeExportOptions(exportOptions)` | 参数校验/规范化（`INVALID_OPERATIONS` / `INVALID_EXPORT_OPTIONS`） | 规范化对象 |

`exportOptions`：`{directory（绝对必填）, title?, resolution?, format?（默认 MP4）, frameRate?, outputs?（默认 ['video']）}`；合法取值同 `NativeBridgeClient.startExport`。`runtimeOptions` 可传 `{appPath, endpoint, workspaceRoot, logPath, pollMs, jobTimeoutMs, startupTimeoutMs}`；`workspaceDir` 指定 blueprint workspace（默认 `$TMPDIR/jianying-blueprint-kit-workspaces/<draft>-<hash>`）。`onProgress({index,total,type,result})` 可选。

关键错误码：`INVALID_OPERATIONS` / `INVALID_EXPORT_OPTIONS` / `INVALID_PROJECT_ID` / `DRAFT_DIRECTORY_INVALID` / `DRAFT_DIRECTORY_UNRESOLVED` / `DRAFT_NOT_FOUND` / `DRAFT_IS_OPEN_IN_EDITOR` / `EMPTY_TIMELINE` / `DRAFT_RUNTIME_UNAVAILABLE` / `DRAFT_RUNTIME_HANDSHAKE_FAILED` / `DRAFT_RUNTIME_JOB_FAILED` / `DRAFT_RUNTIME_TIMEOUT` / `DRAFT_SYNC_FAILED` / `DRAFT_COMMAND_FAILED` / `DRAFT_APPLY_FAILED` / `DRAFT_COMMIT_FAILED` / `DRAFT_READBACK_MISMATCH` / `INVALID_OPERATION_PATH` / `INVALID_OPTIONS`。全部抛 `BlueprintKitError`（带 `.code` 与附加字段）。

```js
import { runDirectCreateEditAndExport } from 'jianying-blueprint-kit';

const run = await runDirectCreateEditAndExport({
  name: '我的外部 Agent 成片',
  operations: [
    { type: 'add_video', path: '/abs/main.mp4' },
    { type: 'add_image', path: '/abs/title-overlay.png', startMs: 0, durationMs: 3000 },
    { type: 'add_text', text: '标题文案', startMs: 0, durationMs: 3000, color: '#FFD400', y: 0.32 },
  ],
  exportOptions: { directory: '/abs/output', title: 'ext-demo', resolution: '480P', format: 'MP4', frameRate: 30, outputs: ['video'] },
});
console.log(run.projectId, run.edit.summary, run.preview.durationUs, run.export.result.videoPath);
```

已有草稿：`runDirectEditAndExport({ projectId, operations, exportOptions })`（草稿不能在剪映中打开）；只编辑：`runDirectEditTask({ projectId, operations, openAfter: true })`。

### `DraftRuntimeClient`（`src/draft-runtime.mjs`，底层直接驱动）

```js
import { DraftRuntimeClient } from 'jianying-blueprint-kit';
const runtime = new DraftRuntimeClient({ appPath?, endpoint?, workspaceRoot?, logPath?, pollMs?, jobTimeoutMs? });
try {
  const opened = await runtime.openDraft({ draftDir: '/abs/.../com.lveditor.draft/<draft>' }); // player/create + player/load + syncBlueprint
  await runtime.addVideo({ path: '/abs/main.mp4' });            // runLyraCommand draft edit --add + draft/writeFile（落盘后标记 needsRefresh）
  await runtime.addImage({ path: '/abs/title.png', durationMs: 3000 }); // 自动 refreshSession → resource import → selection → applyBlueprintTarget → writeFile → 回读 ref 校验
  await runtime.addText({ text: '标题', size: 12, color: '#FFFFFF', y: 0.32 }); // selection → applyBlueprintTarget → writeFile → 回读解码文本校验
  const info = runtime.getSessionInfo(); // {sessionId,draftDir,draftRef,workspaceDir,revision,baseRevision,segmentCount,needsRefresh}
  const xml = runtime.readXml();         // workspace/current_draft.xml
  await runtime.sync();                  // 重新 syncBlueprint，返回 {revision,baseRevision,segmentCount,xml,result}
  await runtime.runCommand(['draft','blueprint','resource', ...]); // 嵌入 Lyra 命令原始结果
} finally { await runtime.close(); } // destroy 会话 + 关闭 gateway + SIGTERM(1.8s 后 SIGKILL) standalone service + 清 socket
```

其他方法：`start()`、`openDraft({draftDir, workspaceDir?})`、`closeSession()`、`refreshSession()`、`readTargetXml()`、`sync()`、`runCommand(args,{expectedRevision?,timeoutMs?})`、`addVideo`、`addImage`、`addText`、`getSessionInfo`、`readXml`、`close`。构造时可注入 `gateway`（实现 `getHealth()` / `request(domain,operation,params,opts)` / `runEditJob(operation,targetId,params,opts)` / `close()`）用于测试或复用已有 `VideoEditorGateway(endpoint)`。

运行时内部协议（排查/二次集成用；实测剪映 12.0.0 build 13700）：
- Unix socket 换行分隔 JSON，`protocolVersion:1`；每连接先发 `system/health` 握手 `params:{controlTransport:"persistent-jsonl-v1",controlLane:<lane>}`；lane 分 `control` / `bulk` / `observation`。
- `player/create {kind:"draft",serviceGeneration:1}` → `result.sessionId`；`player/load {draftPath,workspacePath}`（`targetId=sessionId`）；`player/destroy`。
- `edit` 操作走 job 协议：`job/submitOperation {operationId, command:{id,domain:"edit",operation,targetId,params,protocolVersion:1,priority:"interactive"}, resultAckProtocol:1}` → 轮询 `job/getSummary {jobId}` 至 `succeeded` → `job/getOperationResult {jobId}` 取 `result.result` → `job/ackOperationResult {jobId}`。
- `syncBlueprint {workspaceRef, currentOnly:false, draftRef:"local://<draft dir name>", draftRootPath}` → `envelope.result.segment_count`、`revision`；workspace 需先含 5 个模板文件（`initBlueprintWorkspace` 负责写入：`blueprint.json` / `target_draft.xml` / `current_draft.xml` / `resource_map.json` / `id_map.json`）。
- `runLyraCommand {args, expectedRevision, draftRootPath}`：`draft edit --ref <ref> --add "type=video;resource=local://<abs>"`、`draft blueprint resource --workspace <ws> --import '[{"path":"<abs>"}]'`、`draft blueprint selection --workspace <ws> --ref <ref> --selection '<expr>'` 等；返回 `draftChanged/revision/envelope/draftSnapshot`。
- `applyBlueprintTarget {workspaceRef,draftDirectoryRef,baseCanonicalRevision,expectedRevision,draftRef,draftRootPath}` → `draftSnapshot`（权威草稿对象）；`draft/writeFile {rootPath,path,content}` 用原生 DraftIO 落盘（`{accepted:true,cipherType:256,encrypted:true}`）。
- 每次新建 player session 的 revision 从 0 开始；同一 session 内连续 `selection → applyBlueprintTarget` 可使 revision 0→1→2；`addVideo` 落盘后实现会 `refreshSession()`（destroy/create/load/sync）再进入 selection 阶段，与实测流程一致。

## NativeBridgeClient（真实草稿底座 + 兼容旧内置 Agent 方法）

| 方法 | 入参（对象） | 返回 / 错误 |
|---|---|---|
| `createDraft` | `{name, draftId?, timeoutMs?}` | `{projectId, name, status, draftId, response}`；`INVALID_DRAFT_NAME` / `INVALID_DRAFT_ID` / `DRAFT_CREATE_FAILED` |
| `openDraft` | `{projectId, confirmSwitch?, timeoutMs?, pollMs?}` | `{status:'already_open'|'opened'|'switched', projectId, switched, state}`；`PROJECT_SWITCH_REQUIRED`（已开其它草稿且未 confirmSwitch）/`DRAFT_OPEN_FAILED`/`DRAFT_OPEN_TIMEOUT` |
| `getEditorState` | 无 | 原生 `/editor/state` 原始对象 |
| `getPreviewState` | `{projectId?}` | `{ready, projectId, projectName, timelineId, timelineName, durationUs, width, height, title, preview, state}`；未就绪或不匹配抛 `PROJECT_NOT_OPEN` |
| `listProjects` | `{pageSize?, cursor?, query?}` | `/editor/projects/query` 的 `{projects:[{project_id,draft_name,kind,updated_at_ms,...}], hasMore, nextCursor, totalMatched, returnedCount}` |
| `startExport` | `{projectId, directory, title?, resolution?, format?, frameRate?, outputs?, requestId?, wait?, pollMs?, timeoutMs?, allowEmptyTimeline?}` | `{started:{jobId,draftId,exportOptions,...}, result:{status,terminal,videoPath,artifacts,...}}`；`EMPTY_TIMELINE`（`preview.durationUs<=0` 默认拦截，不发送 `start_export`）/`INVALID_EXPORT_OPTIONS`/`EXPORT_DIRECTORY_UNAVAILABLE`/`EXPORT_START_INVALID`/`EXPORT_TIMEOUT`/`EXPORT_FILE_INVALID` |
| **兼容旧内置 Agent（不建议新代码用；MCP/CLI 不调用）** | | |
| `submitEditTask` | `{projectId, prompt, channel='studio', requestId?, agentSessionId?, contextVersion?, attachmentPaths?, timeoutMs?}` | 发送 `POST /editor/task`（内置 Studio 编辑 Agent，消耗其积分/模型）；`{taskId, projectId, requestId, channel, agentSessionId, contextVersion, status, terminal, cursor, events, lastMessage, sectionId, response}`；`EDIT_AGENT_UNAVAILABLE`/`EDIT_AGENT_CHANNEL_MISMATCH`/`EDIT_SESSION_UNAVAILABLE`/`EDIT_TASK_SUBMIT_INVALID`/`PROJECT_NOT_OPEN` |
| `getEditTask` | `{taskId, timeoutMs?}` | 原生 `GET /editor/task?taskId=...` 对象 |
| `waitForEditTask` | `{taskId, timeoutMs=30min, pollMs?, onUpdate?}` | 终态任务；`EDIT_TASK_FAILED`/`EDIT_TASK_CANCELLED`/`EDIT_TASK_TIMEOUT` |
| `runEditAndExport` / `runCreateEditAndExport` | 旧 prompt 流水线（见 `src/native-bridge.mjs`） | 旧返回结构；**不是** `external-workflow` 的直接编辑流程 |

- 所有方法对象入参、结构化返回；错误统一抛 `BlueprintKitError`（带 `.code` 与附加字段）；库本身不打印日志、不依赖全局状态。
- `startExport` 合法导出选项：`resolution`: `original|480P|720P|1080P|2K|4K|8K`；`format`: `MP4|MOV`；`frameRate`: `23.976|23.98|24|25|29.97|30|50|59.94|60|120`；`outputs`: `video|audio|gif|subtitle` 的非空唯一子集；`directory` 必须绝对路径；`title` ≤180 字符且不含 `<>:"/\|?*` 控制字符/结尾点或空格。
- 原生桥 HTTP 契约：`GET /editor/state`；`POST /editor/project/create {name,draftId}`；`POST /editor/project/open {projectId}`；已开其它草稿时 `POST /editor/project/switch {projectId,fromProjectId,requestId,confirmed:true}`；`GET /editor/projects/query`；`POST /editor/control {projectId,operation:"start_export",...}` 与 `export_status`；旧内置 Agent 另有 `/editor/agent/sessions` 与 `/editor/task`（直接编辑不使用）。

## BlueprintKit（辅助协议护栏 + shadow 模板）

```js
import { BlueprintKit, LocalLyraExecutor } from 'jianying-blueprint-kit';
const kit = new BlueprintKit({ ref: 'local://my-draft', workspacesRoot: './.blueprint-workspaces', executor: new LocalLyraExecutor({ cwd: process.cwd() }), seedVideoPath: './assets/seed.mp4' });
// 在已授权 lyra-cli 的宿主 shell 中运行
const text = await kit.addText({ text: '标题文案', startMs: 0, durationMs: 3000, size: 12, color: '#FFFFFF' });
const imported = await kit.importAsset('./title-overlay.png');
const image = await kit.addImage({ assetRef: imported.assetId, startMs: 0, durationMs: 3000 });
const readback = await kit.readNative('local://my-draft');
```

硬护栏：动作前先 `sync --include-tracks`；零轨道自动 seed 主轨；`trackCount>0` 但无 main 轨抛 `MAIN_TRACK_MISSING_UNRECOVERABLE`；按 `--ref` 隔离 workspace；只信 `err_code===0` + 紧随只读回读；只按解码文本/`ref`/结构计数断言，不断言自定义 id 或像素坐标。**它只写 shadow 存储，真实落盘请使用上面的 `DraftRuntimeClient`/`runDirect*` 流程。**

## CLI 速查（`jianying-blueprint-kit <command> [options]`，输出 JSON）

```bash
# 直接外部编辑 + 导出（本机任意 shell，剪映运行中；不调用内置 Studio Agent）
OPS='[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_image","path":"/abs/title.png","startMs":0,"durationMs":3000},{"type":"add_text","text":"标题文案","startMs":0,"durationMs":3000}]'
jianying-blueprint-kit create-draft --name "AI成片-01"
jianying-blueprint-kit edit-task --project-id <id> --operations "$OPS"            # 编辑落盘并打开；--no-open 只落盘
jianying-blueprint-kit export --project-id <id> --directory /abs/out --title demo --resolution 480P --format MP4 --frame-rate 30 --outputs video
jianying-blueprint-kit run-export --project-id <id> --operations "$OPS" --directory /abs/out --title demo --resolution 480P --format MP4 --frame-rate 30 --outputs video
jianying-blueprint-kit run-create-export --name "AI成片-01" --operations "$OPS" --directory /abs/out --title demo --resolution 480P --format MP4 --frame-rate 30 --outputs video

# 蓝图层辅助命令（需 lyra-cli 授权宿主 shell；只写 shadow）
jianying-blueprint-kit prepare --ref local://my-draft --workspaces ./.blueprint-workspaces
jianying-blueprint-kit add-text --ref local://my-draft --text "标题文案" --duration-ms 3000 --size 12
jianying-blueprint-kit import-asset --ref local://my-draft --path ./title-overlay.png
jianying-blueprint-kit add-image --ref local://my-draft --asset-ref image1 --duration-ms 3000
jianying-blueprint-kit status --ref local://my-draft
```

- `edit-task` / `run-export` / `run-create-export` 用 `--operations '<json>'` 或 `--ops-file <path>`；**不再接受 `--prompt`**（help 会提示）。
- 直接编辑可选参数：`--draft-dir <abs>`（跳过按 projectId 解析草稿目录）、`--workspace-dir <abs>`、`--drafts-root <abs>`、`--app-path <abs>`、`--workspace-root <abs>`、`--endpoint <socket>`、`--discovery <path>`、`--no-open`（仅 `edit-task`）。
- `export` 保留旧参数：`--directory`、`--title`、`--resolution`、`--format`、`--frame-rate`、`--outputs`、`--request-id`、`--no-wait`、`--allow-empty-timeline`（不推荐）、`--discovery`。
- 错误输出：stderr 为 `{ok:false, code, message, errCode?, errMsg?}`，非 0 退出码；按 `code` 处理。

## MCP Server（`jianying-mcp`，stdio JSON-RPC 2.0）

- 入口：`src/mcp.mjs`（package `bin.jianying-mcp`、`exports["./mcp"]`），零第三方依赖；`stdin` 一行一条 JSON-RPC 2.0，`stdout` 只输出合法 JSON-RPC 消息，调试日志仅在 `JIANYING_MCP_DEBUG=1` 时写 `stderr`。
- 支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`；暴露 **17 个真实草稿工具**（原有 6 工具 + R3 5 工具 + R6 6 工具，**不暴露** BlueprintKit / shadow 工具）：
  1. `jianying_create_draft`（必填 `name`；可选 `draftId`、`timeoutMs`）——新建空草稿，不打开、不调用内置 Agent
  2. `jianying_inspect_draft`（必填 `projectId`；可选 `onlySubtitles`、`startMs`、`endMs`、`offset`、`limit`）——**只读查询**草稿画布、时长、素材、片段（含 `segId`/`xmlId`/文案与 `counts.subtitle`）及主草稿内容摘要 `stateHash`；零写入、不切换 UI
  3. `jianying_get_preview_state`（可选 `projectId`；返回 `preview.durationUs`）
  4. `jianying_edit_task`（必填 `projectId`、`operations`；可选 `openAfter` 默认 true、`dryRun` 默认 false）——**外部 Agent 直接编辑**：目标草稿必须未打开；**24 类结构化操作**（基础 6 类 + R2 原生字幕 6 类 + R4 转场 3 类 + R5 调色/滤镜/特效 9 类，外层 1–200 项）由原生 `videoeditor-service` 落盘，`dryRun:true` 时只做只读预检零写入；落盘后可选打开并返回 preview。不调用 `/editor/task`、不消耗内置 Agent 积分
  5. `jianying_export`（必填 `projectId`、`directory` 绝对路径；可选 `title`、`resolution`、`format`、`frameRate`、`outputs`、`timeoutMs`、`pollMs`）——先校验非空时间线，再导出并轮询
  6. `jianying_run_create_edit_and_export`（必填 `name`、`operations`、`directory`；可选 `draftId`、`title`、`resolution`、`format`、`frameRate`、`outputs`）——新建草稿 → 原生运行时直接编辑落盘 → 打开 → 校验 `preview.durationUs>0` → 导出 MP4 并轮询完成；返回 `{created,projectId,draftDir,edit,opened,preview,export,elapsedMs}`
  7. `jianying_list_materials`（必填 `projectId`；可选 `view`/`kind`/`status`/`filePath`/`assetRef`/`segId`/`offset`/`limit`/`expectedStateHash`）——**只读查询**文件/资源/使用三层关系及源区间并集
  8. `jianying_audit_materials`（必填 `projectId`；可选 `mode` 默认 `quick`、`baselineManifest`/`forceRehash`/`skipFfprobe`/`concurrency`）——**只读检查**健康状态与重复内容
  9. `jianying_plan_relink`（必填 `projectId`、`searchRoots`）——**只读规划**已移动素材的字节一致候选与受影响 `segIds`（`dryRun:true`）
  10. `jianying_relink_material`（必填 `projectId`、`targetSegIds`、`newFilePath`、`expectedNewSha256`、`expectedStateHash`；可选 `oldAssetRefs`/`searchRoots`/`openAfter` 默认 `false`）——**原生改绑写入**（剪映 12.1 替换 `ref` 时会为改绑片段分配新 UUID `segId`，返回 `oldSegId`/`newSegId`/`segIdReassigned`）
  11. `jianying_search_native_resources`（必填 `type`、`keyword`；可选 `limit` 1–20 默认 5）——**无状态只读检索**原生资源库（自动脱敏签名 URL，显式标注 `fallbackSuspected`）
  12. `jianying_plan_archive`（必填 `projectId` 或 `draftDir`；可选 `mode`、`destParentDir`）——**只读归档预演**（4 层依赖、去重与空间预算）
  13. `jianying_create_archive`（必填 `destParentDir`、`expectedStateHash` 与工程定位）——**原子目录归档**（目标草稿须关闭）
  14. `jianying_verify_archive`（必填 `archiveDir`）——**纯离线校验**（零桥接依赖，核查 `COMPLETE`/SHA-256/软链/穿越）
  15. `jianying_plan_restore`（必填 `archiveDir`、`newProjectName`、`managedMediaDir`）——**只读恢复预演**与冲突检查
  16. `jianying_restore_archive`（必填 `archiveDir`、`newProjectName`、`managedMediaDir`；可选 `requestId`/`expectedManifestSha256`）——**幂等 5 阶段恢复/续作**并审计无旧路径泄漏
  17. `jianying_compare_archive`（必填 `leftArchiveDir`、`rightArchiveDir`）——**语义差异对比**
- `operations` schema：`array`（外层 1–200 项），共 **24 类操作**（基础 6 + 字幕 6 + 转场 3 + 调色滤镜特效 9）；所有 `additionalProperties:false`。
- **串行复查要求**：在同一 MCP stdio 会话中先调用 `jianying_edit_task` 后调用 `jianying_inspect_draft` 复查时，必须等待编辑请求返回响应后再发送查询请求，避免并发流水线读到落盘前的旧状态。
- 成功返回 `content[0].text` 为 `{"ok":true,...}` JSON；参数校验失败或 `BlueprintKitError` 返回 `{"isError":true,"content":[{"type":"text","text":"{\"ok\":false,\"code\":\"...\",\"message\":\"...\"}"}]}`，MCP 进程不崩溃；参数校验错误码 `INVALID_ARGUMENTS`，运行时业务错误保留原码（如 `DRAFT_IS_OPEN_IN_EDITOR`、`EMPTY_TIMELINE`、`DRAFT_COMMAND_FAILED`）。
- 接入 Cursor / Claude Desktop：`npm install -g .` 后把 `which jianying-mcp` 绝对路径填入 `mcpServers.<name>.command`，`args: []`；或 `command:"/abs/node", args:["/abs/repo/src/mcp.mjs"]`；建议显式 `env.JIANYING_NATIVE_BRIDGE_DISCOVERY`。示例见 `README.md`。

## 实测验收与测试

```bash
npm test   # 131 项全通过（含 R6-0 守卫与 R6 归档/校验/恢复/对比测试）
```

- 单元测试用 fake Unix socket gateway、fake runtime、fake bridge 与 fake fetch，无需剪映运行。
- 真机实测（剪映 12.0.0 build 13700，2026-12-21）：外部进程独立启动 `videoeditor-service` → 新建一次性草稿 `lyra-ext-poc-1221-220332` → `syncBlueprint` → `draft edit --add` 加 2s 彩条测试主轨视频 → `draft/writeFile` 落盘（`encrypted:true,cipherType:256`）→ 重新加载 `durationUs:2000000` → `selection+applyBlueprintTarget` 加文字 `EXT-POC-1797861877845` → 落盘 → `project/switch` 打开 → `start_export` 480P/MP4/30 用时 4.50s，产出 2.000s 854×480 H.264+AAC 630,156 B，抽帧可见测试视频与黄色文字；全程无 `/editor/task`、无内置 Agent/积分。
- 正式模块真机复测（0.4.0 代码）：对已有 POC 草稿 `lyra-ext-poc2-1221-221000` 调 `runDirectEditAndExport` 追加文字 `FORMAL-EXT-1797862444094` → 原生落盘回读 `contentVerified:true` → 打开 `preview.durationUs:2000000` → 导出 `ext-formal-poc.mp4` `status:completed`，总耗时 35.16s（含独立 service 启动）。
- 记录与证据位于仓库外 `jianying-mcp-recon/poc-external-edit/POC-RESULTS.md`。

## 已知实测坑与边界

1. **内部私有协议**：`videoeditor-service` 的 socket 路径、握手字段、`edit` 操作名随剪映版本可能变化（实测 12.0.0 build 13700 至 12.1.7-beta1）。包内隔离在 `src/draft-runtime.mjs`；升级需回归，不匹配时抛 `DRAFT_RUNTIME_*` 错误而非静默降级。
2. **草稿打开状态**：外部编辑期间目标草稿必须在剪映中**未打开**（编辑的是 canonical `draft_info.json`，打开时 App 持有 `.locked` 并可能覆盖）；工作流编辑落盘后再 `openDraft({confirmSwitch:true})` 打开，因此会切走当前打开草稿。已打开目标会抛 `DRAFT_IS_OPEN_IN_EDITOR`（附 `projectId`/`openProjectId`）。
3. **媒体资源**：`add_video`/`add_audio`/`add_image` 引用绝对路径素材，当前实现不搬迁进草稿目录，跳过宿主 `hge` 的 media prepare；本机路径有效时剪映打开/导出正常。请保持素材文件原地可达；移动/删除源文件会导致草稿离线媒体。需要离线迁移时使用 R6 归档工作流。
4. **文本布局与定点修改无损保持**：语义布局（`justify-self/align-self/padding-bottom`）在 headless 触发 `-100707 static-layout`；绝对布局模板已实测绕过，原生回读会归一化为 `align-self/justify-self=center; offset_y=...` 并省略 `max_width="-1" max_height="-1"`。若原地更新文本时不显式保留 `-1`，剪映 12.1.0 编译器会按默认 `max_width="80%" max_height="20%"` 触发 `scale="0.867857"` 缩小；当前 `updatePlainTextInXml` 已对无显式尺寸/缩放约束的 `<transform>` 自动补回 `max_width="-1" max_height="-1"`（已有显式约束的节点原样保留），实测同文案修改与连续往返均为 0 px 误差。透明 PNG（标准 8-bit RGBA 与索引色 PLTE+tRNS 均实测兼容）仍是花字/复杂排版的首选路线。
5. **空时间线**：`start_export` 空时间线原生返回 409 `window_not_ready`/弹「无法导出，时间线为空」；内核在调用前用 `preview.durationUs<=0` 拦截为 `EMPTY_TIMELINE`。
6. **`BlueprintKit` shadow 限制**：通过 `lyra-cli` 写入只落在 `<hub草稿>/.agent/w/<ref>/draft_info.json`，剪映 UI 看不到，无法直接导出；真实落盘必须走 `DraftRuntimeClient`/`runDirect*`（或兼容保留的旧内置 Studio Agent 路径）。
7. **single-instance / 清理**：每个 `DraftRuntimeClient` 自启独立 `videoeditor-service`（不占用宿主 service socket）；`close()` 销毁会话、关闭 gateway、SIGTERM 子进程（1.8s 后 SIGKILL）并清理 socket。日志留在 `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log` 供排查。不要把 POC/测试草稿当用户草稿清理，删除草稿前先确认。
