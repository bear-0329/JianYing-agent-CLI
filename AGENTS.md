# jianying-blueprint-kit — agent instructions

本包用于自动化 macOS 剪映专业版（JianYing Pro 12）的建草稿、真实落盘编辑与 MP4 导出。

**先读 `SKILL.md`（完整操作手册）与 `README.md`（API/CLI/MCP 参考与实测边界）。**

核心分层（务必遵守）：

- **直接外部编辑（默认、推荐）**：`src/draft-runtime.mjs` 的 `DraftRuntimeClient` + `src/external-workflow.mjs` 的 `editDraftDirect` / `runDirectEditTask` / `runDirectEditAndExport` / `runDirectCreateEditAndExport`。直接驱动剪映自带的本地 `videoeditor-service`（Unix socket JSONL，`player/create`/`load`、`edit/syncBlueprint`、`edit/runLyraCommand`、`edit/applyBlueprintTarget`、`draft/writeFile`），对真实草稿写入结构化操作（`set_canvas` / `add_video` / `add_audio` / `add_image` / `add_text`），**不调用 `POST /editor/task`、不经过剪映内置 Studio Agent、不消耗 Agent 积分/模型**。目标草稿在编辑期间必须未在剪映编辑器中打开；工作流落盘后再打开它做 preview 校验与导出。
- `NativeBridgeClient`（`src/native-bridge.mjs`）：真实草稿创建、打开、preview 读取、导出，以及为兼容保留的内置 Studio 编辑方法（`submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`）。**MCP 与 CLI 已不再调用这些内置 Agent 方法**；新代码不要用它们做默认编辑路径。导出前必须让编辑器时间线有内容（`preview.durationUs > 0`）。
- `BlueprintKit`（`src/blueprint-kit.mjs`）：蓝图层护栏与模板（`err_code` + 回读、主轨 seed、绝对布局文字模板、透明 PNG 贴图导入/叠加）。它只写 lyra shadow/workspace，**不能**让剪映编辑器 UI 看到内容，不能单独作为导出前最终落盘；且需在已授权 `lyra-cli` 的宿主 shell 中运行（裸终端 `-100015`）。辅助 CLI 命令保留，但不是编辑主路径。
- `src/cli.mjs` 是薄 CLI 外皮：`jianying-blueprint-kit <command>` 输出 JSON；成功/失败以返回码与错误 `code` 为准。`edit-task` / `run-export` / `run-create-export` 接受 `--operations '<json>'` 或 `--ops-file <path>`（不再接受 `--prompt`）。
- `src/mcp.mjs`（`jianying-mcp`）是薄 MCP stdio 外皮（零依赖 JSON-RPC 2.0）：只暴露 5 个真实草稿工具 `jianying_create_draft`、`jianying_get_preview_state`、`jianying_edit_task`、`jianying_export`、`jianying_run_create_edit_and_export`，不暴露 BlueprintKit 工具；编辑类工具参数是结构化 `operations`，由调用方 Agent 决策、由本机原生运行时执行。工具失败返回 `{isError:true, content:[{type:"text", text:"{\"ok\":false,\"code\":...,\"message\":...}"}]}`，进程不崩溃。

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

## 本次源码更新

包版本仍为 v0.4.0；已发布安装包继续从 GitHub Release 的 v0.4.0 下载。本次源码更新内容：

- 新增 `set_canvas {width,height}` 设置画布（整数 ≥16）。
- 新增 `add_audio {path,startMs?,durationMs?,materialStartMs?,volume?,fadeInMs?,fadeOutMs?,keyframes?}`，独立音频落到 `multi` 轨。
- `add_image` 新增可选 `fadeInMs` / `fadeOutMs`。
- 操作上限由 50 提高到 200；真实运行时在操作数大于 2 时对已建主轨的草稿走 `applyBatch` 批量落盘。
- 后续 `add_video` 仍按顺序追加到主轨末尾，并继续支持可选 `materialStartMs` / `durationMs`。

操作列表（1–200 项，按顺序执行）：`set_canvas {width,height}` 设置画布；`add_video {path,materialStartMs?,durationMs?}` 主轨视频（后续片段按顺序追加到主轨末尾）；`add_audio {path,startMs?,durationMs?,materialStartMs?,volume?,fadeInMs?,fadeOutMs?,keyframes?}` multi 轨独立音频；`add_image {path,startMs?,durationMs?,fadeInMs?,fadeOutMs?}` multi 轨透明 PNG/图片叠加（建议整画布透明标题图）；`add_text {text,startMs?,durationMs?,size?,color?,bold?,x?,y?,scale?,rotation?}` 绝对布局文字。所有路径必须为已存在文件的绝对路径。

所有方法对象入参、结构化返回、错误抛带 `code` 的 `BlueprintKitError`，不依赖终端打印或全局状态。详细方法表、错误码与实测坑见 `SKILL.md`。
