# jianying-blueprint-kit — agent instructions

本包用于自动化 macOS 剪映专业版（JianYing Pro 12）的建草稿、真实落盘编辑与 MP4 导出。

**先读 `SKILL.md`（完整操作手册）与 `README.md`（API/CLI/MCP 参考与实测边界）。**

核心分层（务必遵守）：

- **直接外部编辑（默认、推荐）**：`src/draft-runtime.mjs` 的 `DraftRuntimeClient` + `src/external-workflow.mjs` 的 `editDraftDirect` / `runDirectEditTask` / `runDirectEditAndExport` / `runDirectCreateEditAndExport`。直接驱动剪映自带的本地 `videoeditor-service`（Unix socket JSONL，`player/create`/`load`、`edit/syncBlueprint`、`edit/runLyraCommand`、`edit/applyBlueprintTarget`、`draft/writeFile`），对真实草稿写入结构化操作（`add_video` / `add_image` / `add_text`），**不调用 `POST /editor/task`、不经过剪映内置 Studio Agent、不消耗 Agent 积分/模型**。目标草稿在编辑期间必须未在剪映编辑器中打开；工作流落盘后再打开它做 preview 校验与导出。
- `NativeBridgeClient`（`src/native-bridge.mjs`）：真实草稿创建、打开、preview 读取、导出，以及为兼容保留的内置 Studio 编辑方法（`submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`）。**MCP 与 CLI 已不再调用这些内置 Agent 方法**；新代码不要用它们做默认编辑路径。导出前必须让编辑器时间线有内容（`preview.durationUs > 0`）。
- `BlueprintKit`（`src/blueprint-kit.mjs`）：蓝图层护栏与模板（`err_code` + 回读、主轨 seed、绝对布局文字模板、透明 PNG 贴图导入/叠加）。它只写 lyra shadow/workspace，**不能**让剪映编辑器 UI 看到内容，不能单独作为导出前最终落盘；且需在已授权 `lyra-cli` 的宿主 shell 中运行（裸终端 `-100015`）。辅助 CLI 命令保留，但不是编辑主路径。
- `src/cli.mjs` 是薄 CLI 外皮：`jianying-blueprint-kit <command>` 输出 JSON；成功/失败以返回码与错误 `code` 为准。支持 `create-draft` / `inspect-draft`（支持 `--only-subtitles`/`--start-ms`/`--end-ms`/`--offset`/`--limit`）/ `preflight` / `export-srt`（回读序列化，标明 `source:"serialized_from_readback"`）/ `edit-task` / `export` / `run-export` / `run-create-export`；编辑命令接受 `--operations '<json>'` 或 `--ops-file <path>`（不再接受 `--prompt`）。
- `src/mcp.mjs`（`jianying-mcp`）是薄 MCP stdio 外皮（零依赖 JSON-RPC 2.0）：只暴露 **6 个真实草稿工具** `jianying_create_draft`、`jianying_inspect_draft`（只读查询，支持字幕过滤与分页）、`jianying_get_preview_state`、`jianying_edit_task`（支持 `dryRun` 只读预检）、`jianying_export`、`jianying_run_create_edit_and_export`，不暴露 BlueprintKit 工具；编辑类工具参数是结构化 `operations`（**12 类操作**，外层上限 200 项，单条 `import_subtitles` / `replace_subtitles` 内部可携带任意条字幕如 600 条一次提交），由调用方 Agent 决策、由本机原生运行时执行。工具失败返回 `{isError:true, content:[{type:"text", text:"{\"ok\":false,\"code\":...,\"message\":...}"}]}`，进程不崩溃。

快速入口：

```js
import { NativeBridgeClient, runDirectCreateEditAndExport, runDirectEditAndExport, DraftRuntimeClient } from 'jianying-blueprint-kit';
const bridge = new NativeBridgeClient(); // 剪映运行中；读 $TMPDIR/infinite-canvas-native-bridge.json

// 新建 → 外部 Agent 直接编辑落盘 → 打开剪映 → 校验 preview.durationUs>0 → 导出 MP4（无内置 Agent/积分）
const run = await runDirectCreateEditAndExport({
  name: 'AI成片',
  operations: [
    { type: 'add_video', path: '/abs/main.mp4' },
    { type: 'add_image', path: '/abs/title-overlay.png', startMs: 0, durationMs: 3000 },
    { type: 'add_text', text: '标题文案', startMs: 0, durationMs: 3000, y: 0.32, color: '#FFFFFF' },
  ],
  exportOptions: { directory: '/abs/out', title: 'demo', resolution: '480P', format: 'MP4', frameRate: 30, outputs: ['video'] },
  bridge,
});
console.log(run.projectId, run.export.result.videoPath, run.edit.summary);
```

或 CLI：

```bash
jianying-blueprint-kit run-create-export --name "AI成片" \
  --operations '[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_text","text":"标题","durationMs":3000}]' \
  --directory /abs/out --title demo --resolution 480P --format MP4 --frame-rate 30 --outputs video
```

操作列表（外层 1–200 项，共 12 类，按顺序执行）：
- 基础 6 类：`set_canvas {width,height}` 画布尺寸；`add_video {path,materialStartMs?,durationMs?}` 主轨视频；`add_audio {path,startMs?,durationMs?,materialStartMs?,volume?,fadeInMs?,fadeOutMs?,keyframes?}` 独立音频轨；`add_image {path,startMs?,durationMs?,fadeInMs?,fadeOutMs?}` multi 轨透明 PNG/图片叠加；`add_text {text,startMs?,durationMs?,size?,color?,bold?,x?,y?,scale?,rotation?}` 绝对布局文字；`update_text {target:{segId?,xmlId?,text?},expectedText?,newText,expectedStateHash?}` 定点修改单条普通文字。
- R2 原生字幕 6 类（真实 `<subtitle>` 节点，绝不用 `<text>` 模拟，且不写 `time.speed`）：`import_subtitles {srtText?|cues?,style?,onDuplicate?,allowOverlap?,allowOutOfBounds?,expectedStateHash?}` 集合式批量导入（不受外层 200 项限制，支持 600+ 条一次落盘）；`update_subtitle {target:{segId?,xmlId?},expectedText?,expectedStartMs?,expectedEndMs?,text?,startMs?,endMs?,style?,expectedStateHash?}` 定点修改单条原生字幕；`shift_subtitles {segIds,offsetMs,allowOverlap?,allowOutOfBounds?,expectedStateHash?}` 批量时间平移；`delete_subtitles {segIds,expectedStateHash?}` 批量删除；`replace_subtitles {segIds,srtText?|cues?,style?,allowOverlap?,allowOutOfBounds?,expectedStateHash?}` 局部集合替换；`set_subtitle_style {segIds,style,expectedStateHash?}` 批量样式补丁。所有路径必须为已存在文件的绝对路径。

所有方法对象入参、结构化返回、错误抛带 `code` 的 `BlueprintKitError`，不依赖终端打印或全局状态。详细方法表、错误码与实测坑见 `SKILL.md`。

## Git 提交规范（硬规则）

- **后续每次修改源码（`src/`、`test/`、配置或文档）后，必须运行 `npm test` 验证通过，并及时执行 `git add` 与 `git commit` 提交到本地仓库**，禁止长期留存未提交的源码改动。
- 仅在用户明确要求时才执行 `git push`。
