<p align="center">
  <img src="./assets/hero-banner.jpg" width="100%" alt="JianYing Agent CLI">
</p>

<h1 align="center">JianYing Agent CLI</h1>

<p align="center">Let your own external agent edit real JianYing drafts and export MP4 — without invoking JianYing's built-in Studio Agent or consuming its agent credits/model quota.</p>

<p align="center"><a href="README.md">中文</a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18.17-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 18.17">
  <img src="https://img.shields.io/badge/platform-macOS-lightgrey.svg?style=flat-square&logo=apple&logoColor=white" alt="Platform: macOS">
  <img src="https://img.shields.io/badge/JianYing%20Pro-12.0.0%20tested-blue.svg?style=flat-square" alt="JianYing Pro 12.0.0 tested">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg?style=flat-square" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/tests-78%20passing-success.svg?style=flat-square" alt="78 tests passing">
  <img src="https://img.shields.io/badge/version-0.4.0-orange.svg?style=flat-square" alt="Version 0.4.0">
  <img src="https://img.shields.io/badge/MCP-stdio%20server-purple.svg?style=flat-square" alt="MCP stdio server">
</p>

---

> Package, CLI and MCP names: `jianying-blueprint-kit`, `jianying-blueprint-kit`, `jianying-mcp`. Not yet published to npm; install from this repository or the release tarball.

## Introduction

**JianYing Agent CLI** (`jianying-blueprint-kit`) is a zero-dependency Node.js toolkit (kernel library + thin CLI + standard MCP stdio server) for automating JianYing Pro on macOS (verified against **12.0.0 build 13700**).

Starting with v0.4.0, the default editing path is no longer "send a natural-language prompt to JianYing's built-in Studio Agent". Instead, **your own external agent decides the edits and directly drives JianYing's bundled local `videoeditor-service` native runtime**, writes structured operations into the real draft and exports MP4 through JianYing's export engine. It never calls `POST /editor/task`, never goes through the built-in Studio Agent, and consumes no JianYing agent credits or LLM quota.

## Features

- **Direct external-agent editing (v0.4.0 core)**: `DraftRuntimeClient` launches JianYing's own `videoeditor-service` (`Contents/Frameworks/bun` + `videoeditor_addon.node`, Unix-socket JSONL) and performs `player/create` → `player/load` → `edit/syncBlueprint` → `edit/runLyraCommand` (`draft edit` / `draft blueprint resource` / `draft blueprint selection`) → `edit/applyBlueprintTarget` → `draft/writeFile` (native encrypted persistence) → readback verification. No built-in LLM, no credits.
- **Nine structured operations** cover video, images, text, canvas dimensions, audio, keyframes, transitions, SRT import and native narration.
- **One-call output**: `runDirectCreateEditAndExport` / CLI `run-create-export` / MCP `jianying_run_create_edit_and_export` chains "create draft → direct runtime edit & commit → open in JianYing → verify `preview.durationUs > 0` → export MP4 and poll completion".
- **Edit existing drafts**: `runDirectEditTask` / `runDirectEditAndExport` / CLI `edit-task` / `run-export` / MCP `jianying_edit_task`. The target draft must be **closed** in the editor (the workflow edits canonical `draft_info.json` while closed, then opens it; an open target fails with `DRAFT_IS_OPEN_IN_EDITOR`).
- **Real export foundation**: `NativeBridgeClient` still handles draft creation, open/switch, `/editor/state` + `preview.durationUs`, `start_export` and `export_status` polling; empty timelines are blocked with `EMPTY_TIMELINE` before calling the native exporter.
- **Zero-dependency MCP stdio server**: `jianying-mcp` exposes 7 real-draft tools. `jianying_edit_task` and `jianying_run_create_edit_and_export` now take structured `operations` for direct external editing; they no longer accept `prompt`/built-in Studio channel.
- **Compatibility layers**: `NativeBridgeClient` keeps legacy built-in Studio methods (`submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`) for old callers, but MCP/CLI never call them. `BlueprintKit` remains as the auxiliary lyra shadow guardrail/template layer.

## Architecture

```mermaid
flowchart LR
    subgraph YOUR["Your external agent (any LLM/rules/orchestration)"]
        A["Decide operations: add_video / add_image / add_text"]
    end

    subgraph WF["external-workflow.mjs · direct editing orchestration (no built-in agent)"]
        W1["createDraft / resolveDraftDirectory"]
        W2["editDraftDirect / runDirect*"]
        W3["openDraft(confirmSwitch:true) → preview.durationUs>0 check"]
        W4["startExport → poll export_status"]
    end

    subgraph RT["draft-runtime.mjs · DraftRuntimeClient"]
        R1["Launch standalone videoeditor-service<br/>bun + videoeditor_addon.node"]
        R2["Unix socket JSONL · protocolVersion 1<br/>player/create·load·destroy"]
        R3["edit job: syncBlueprint · runLyraCommand<br/>applyBlueprintTarget · previewBlueprint"]
        R4["draft/writeFile native encrypted commit (cipherType 256)<br/>workspace/current_draft.xml readback verification"]
    end

    subgraph APP["JianYing Pro 12"]
        V["Local native editing runtime / draft files<br/>draft_info.json + workspace/current_draft.xml"]
        EX["JianYing app: open draft / preview / export engine"]
    end

    A --> W1 --> W2 --> R1 --> R2 --> R3 --> R4 --> V
    W2 --> W3 --> EX --> W4 --> EX
```

### Module Responsibilities

| Module | Responsibility | What it does NOT do |
|---|---|---|
| `src/draft-runtime.mjs`<br>`DraftRuntimeClient` / `VideoEditorGateway` | Launch/connect JianYing's standalone `videoeditor-service`; handshake, lanes, job protocol, player session, blueprint workspace init/sync, embedded commands, selection/apply, native `draft/writeFile` commit and readback verification | Does not call the built-in LLM/Studio Agent; does not write lyra shadow storage |
| `src/external-workflow.mjs` | Argument validation (`operations` / `exportOptions`), draft directory resolution, closed-draft check, direct edit orchestration, open/preview-check/export orchestration | No UI, no export engine reimplementation |
| `src/native-bridge.mjs`<br>`NativeBridgeClient` | Draft creation, open/switch, editor state/preview, `startExport`; legacy built-in Studio methods kept for compatibility | MCP/CLI never call its built-in Agent methods |
| `src/blueprint-kit.mjs`<br>`BlueprintKit` | Auxiliary shadow guardrails, `err_code`+readback assertions, selection/plan/template builders | Shadow workspace only; cannot be the final draft write for export |
| `src/cli.mjs` | Thin JSON CLI: direct editing commands + auxiliary blueprint commands + `export` | No longer accepts `--prompt` to drive the built-in Agent |
| `src/mcp.mjs` | Zero-dependency MCP stdio server; 7 real-draft tools; structured `operations` for edit tools | No shadow/blueprint tools; no built-in Agent calls |

## How direct external editing works (verified protocol)

1. `DraftRuntimeClient` spawns a standalone `videoeditor-service.mjs` using JianYing's bundled Bun, setting `CUSTOM_AGENT_NATIVE_ADDON_DIR` (locating `videoeditor_addon.node`) and `VIDEOEDITOR_SERVICE_ENDPOINT`. Default socket: `$TMPDIR/jianying-kit-ve-<pid>.sock` (or `/tmp/jianying-kit-ve-<pid>.sock` when the path would be too long); log: `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log`.
2. Each connection starts with a `system/health` handshake (`protocolVersion:1`, `persistent-jsonl-v1`, lanes `control`/`bulk`/`observation`). Observed health: `ready:true, editOperationProtocol:1, draftWorkerProtocol:1, operationResultAckProtocol:1`.
3. `player/create {kind:"draft",serviceGeneration:1}` → `sessionId`; `player/load {draftPath, workspacePath}` loads the real App draft folder.
4. The blueprint workspace is seeded with 5 template files (`blueprint.json` / `target_draft.xml` / `current_draft.xml` / `resource_map.json` / `id_map.json`). An `edit/syncBlueprint` job returns the draft as XML (`current_draft.xml` / `target_draft.xml`) plus `segment_count` and `revision`.
5. All edit operations run as `edit` jobs (`job/submitOperation` → poll `job/getSummary` → `job/getOperationResult` → `job/ackOperationResult`):
   - `add_video`: `runLyraCommand args:["draft","edit","--ref","local://<name>","--add","type=video;resource=local://<abs>"]` → returns `draftChanged:true, revision, draftSnapshot` → `draft/writeFile` commits the draft `draft_info.json` (native encrypted persistence: `{accepted:true,cipherType:256,encrypted:true}`). The client then refreshes the session (`destroy/create/load/sync`).
   - `add_image`: `runLyraCommand "draft blueprint resource --workspace <ws> --import '[{\"path\":\"<abs>\"}]'"` binds an `asset_id` (e.g. `image1`) → `draft blueprint selection --workspace <ws> --ref local://<name> --selection 'draft.select("multi").appendXml(`<image .../>`);'` → `applyBlueprintTarget` → `draft/writeFile` → verify `ref="image1"` in `current_draft.xml`.
   - `add_text`: same selection/apply path with an absolute-layout `<text>` fragment (`layout="absolute" x y scale rotation max_width=-1 max_height=-1`) → `applyBlueprintTarget` → `draft/writeFile` → verify decoded text in readback XML.
6. The workflow then calls `NativeBridgeClient.openDraft({projectId, confirmSwitch:true})` so JianYing opens the committed draft, verifies `preview.durationUs > 0`, calls `startExport` and polls until `status:"completed"`.
7. Verified results (2026-12-21, JianYing 12.0.0 build 13700): a throwaway draft `lyra-ext-poc-1221-220332` with a 2s test-pattern main video + absolute-layout text `EXT-POC-1797861877845` opened with `preview:{durationUs:2000000,width:1280,height:720}` and `activeTaskId:""` (built-in agent idle); export at 480P/MP4/30fps took **4.50s** and produced 630,156 B / 2.000s / 854×480 H.264+AAC; an extracted 1.0s frame shows the test video and yellow text. A live check of the 0.4.0 module on draft `lyra-ext-poc2-1221-221000` appended `FORMAL-EXT-1797862444094` (`contentVerified:true`, `preview.durationUs:2000000`, export `status:"completed"`, total 35.16s including standalone service startup). Artifacts live outside the repo under `jianying-mcp-recon/poc-external-edit/` (`POC-RESULTS.md`, `exports/ext-poc.mp4`, `exports/ext-formal-poc.mp4`).

## Quick Start

### Requirements

- macOS with JianYing Pro 12 installed (default `/Applications/VideoFusion-macOS.app`; override with `JIANYING_APP_PATH` or `appPath`). JianYing must be running for editing/export with `/editor/state` `ready:true` (verified 12.0.0 build 13700).
- Node.js ≥ 18.17 (ESM).
- Native-bridge discovery file: default `$TMPDIR/infinite-canvas-native-bridge.json` (`{port,token,...}`); override with `new NativeBridgeClient({ discoveryPath })` or `JIANYING_NATIVE_BRIDGE_DISCOVERY`.
- Drafts root: default `~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft`; override via `JIANYING_DRAFTS_ROOT`, workflow `draftsRoot`, CLI `--drafts-root`, or pass `--draft-dir`.
- Optional `ffmpeg`/`ffprobe` (BlueprintKit seed placeholder video, frame extraction/checks).

### Install

```bash
npm install -g ./dist/jianying-blueprint-kit-0.4.0.tgz   # provides jianying-blueprint-kit and jianying-mcp
jianying-blueprint-kit --help
which jianying-mcp
# or as a project dependency
npm install ./dist/jianying-blueprint-kit-0.4.0.tgz
```

### 30-second start: new draft → direct external edit → export (no built-in agent)

```js
import { runDirectCreateEditAndExport } from 'jianying-blueprint-kit';

const run = await runDirectCreateEditAndExport({
  name: 'My External Agent Video',
  operations: [
    { type: 'add_video', path: '/abs/main.mp4' },
    { type: 'add_image', path: '/abs/title-overlay.png', startMs: 0, durationMs: 3000 },
    { type: 'add_text', text: 'Title copy', startMs: 0, durationMs: 3000, color: '#FFD400', y: 0.32 },
  ],
  exportOptions: {
    directory: '/abs/output', title: 'my-export', resolution: '480P',
    format: 'MP4', frameRate: 30, outputs: ['video'],
  },
});
console.log(run.projectId, run.edit.summary, run.preview.durationUs, run.export.result.videoPath, run.elapsedMs);
```

Existing draft (must be closed in the editor):

```js
import { runDirectEditAndExport, runDirectEditTask } from 'jianying-blueprint-kit';

const run = await runDirectEditAndExport({
  projectId: '4A8A4A90-409C-4E80-AAA5-4BA979BAD256',
  operations: [{ type: 'add_text', text: 'New title', durationMs: 2000 }],
  exportOptions: { directory: '/abs/output', title: 'existing-draft', resolution: '480P', format: 'MP4', frameRate: 30, outputs: ['video'] },
});
// Edit only and open for preview:
const task = await runDirectEditTask({ projectId, operations: [{ type: 'add_text', text: 'hello' }], openAfter: true });
```

### Structured `operations`

| type | Required | Optional (default) | Notes |
|---|---|---|---|
| `add_video` | `path` existing absolute file | — | Append full source video to the main track |
| `add_image` | `path` existing absolute file | `startMs` (0), `durationMs` (3000) | Overlay on `multi` track; use a full-canvas transparent PNG (e.g. 1080×1920) for titles; native readback normalizes it to centered full-frame |
| `add_text` | `text` non-empty string | `startMs` (0), `durationMs` (3000), `size` (12), `color` ("#FFFFFF"), `bold` (true), `x` (0), `y` (0.32), `scale` (1), `rotation` (0) | Absolute-layout text avoiding `-100707 static-layout`; native readback normalizes `y=0.32` to `offset_y="16%"`; assert decoded text, not pixels |
| `set_canvas` | `width`, `height` | — | Set canvas dimensions in pixels |
| `add_audio` | `path` | `startMs`, `materialStartMs`, `durationMs`, `volume`, `fadeInMs`, `fadeOutMs` | Add independent audio. The default range runs from the source offset to the end. Volume 100 preserves the source level. |
| `add_keyframes` | `target`, `index`, `frames` | — | Select a clip by group and zero-based index. Order frames by increasing clip-relative `timeMs`. |
| `add_transition` | `afterIndex`, `transitionId`, `durationMs` | — | Index of the main clip to the left of the cut. Use 0 for the first cut. |
| `add_srt` | `path` | `voiceId`, `speed`, `size`, `color`, `y` | Import UTF-8 SRT. Only an explicit voice ID requests narration. |
| `speak_subtitles` | `voiceId` | `speed`, `segmentIds` | By default, narrate unvoiced subtitles. Explicit IDs can also select ordinary text. |

**Native narration and timeline edits**

1. Keep JianYing running and close the target draft. Call `jianying_search_assets` with e.g. `{"projectId":"<id>","type":"tone","keyword":"小姐姐","limit":20}`. Use `type="transition"` for transitions. Pass the returned `resourceId` as a string. Several assets may have the same title.
2. Use `add_srt` for new captions or `speak_subtitles` for existing ones in `jianying_edit_task.operations`. Native speech may send text to JianYing. Only use authorized text. Voice availability and charges depend on the service. Each spoken cue reports its actual audio start, duration and `overrunMs`. Unlinked recordings cannot be detected automatically.
3. Set `openAfter:false` for further edits. Inspect the closed draft with `jianying_inspect_timeline` to get indices and segment IDs in `main`, `image`, `text`, `subtitle` and `audio`. Visual keyframes accept `x`, `y`, `scale`, `rotation` and `alpha`. Use `volume` separately. Existing transitions and keyframes are protected.
4. Operations commit individually. Inspect the timeline before retrying after a partial failure. If the server returns `NATIVE_EDITOR_BUSY`, wait for the previous call to finish.

Limits: non-empty array, max 50 items; absolute existing file paths; unknown types/fields or invalid numbers fail with `INVALID_OPERATIONS` (MCP maps to `INVALID_ARGUMENTS`). **Keep source media files in place** (current implementation does not relocate assets into the draft folder; see Limitations).

### Directly using `DraftRuntimeClient`

```js
import { DraftRuntimeClient } from 'jianying-blueprint-kit';

const runtime = new DraftRuntimeClient({ /* appPath?, endpoint?, workspaceRoot?, logPath?, pollMs?, jobTimeoutMs? */ });
try {
  const opened = await runtime.openDraft({ draftDir: '/Users/.../com.lveditor.draft/<draft>' });
  // opened: {sessionId, draftDir, draftInfoPath, workspaceDir, draftRef, revision, baseRevision, segmentCount, xml, sync}
  await runtime.addVideo({ path: '/abs/main.mp4' });
  await runtime.addImage({ path: '/abs/title.png', startMs: 0, durationMs: 3000 });
  await runtime.addText({ text: 'Title', durationMs: 3000, size: 12, color: '#FFFFFF', y: 0.32 });
  console.log(runtime.getSessionInfo(), runtime.readXml());
  await runtime.sync();
} finally {
  await runtime.close(); // destroy player session, close gateway, SIGTERM/SIGKILL child, remove socket
}
```

## CLI Reference

All commands print JSON; failures print `{ok:false,code,message,errCode?,errMsg?}` to stderr with a non-zero exit code.

### Direct editing commands (any local shell, JianYing running)

```bash
OPS='[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_image","path":"/abs/title.png","startMs":0,"durationMs":3000},{"type":"add_text","text":"Title copy","startMs":0,"durationMs":3000}]'
# Or use --ops-file /abs/ops.json

jianying-blueprint-kit create-draft --name "AI video 01" [--draft-id <id>] [--discovery <path>]

# Edit an existing (closed) draft; default opens it and returns preview; --no-open only commits
jianying-blueprint-kit edit-task --project-id <id> --operations "$OPS" \
  [--no-open] [--draft-dir <abs>] [--workspace-dir <abs>] [--drafts-root <abs>] \
  [--app-path <abs>] [--workspace-root <abs>] [--endpoint <sock>] [--discovery <path>]

# Export the currently open draft
jianying-blueprint-kit export --project-id <id> --directory /abs/out \
  [--title demo] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video] \
  [--request-id id] [--no-wait] [--allow-empty-timeline] [--discovery <path>]

# Existing draft: direct edit → open → verify → export
jianying-blueprint-kit run-export --project-id <id> --operations "$OPS" --directory /abs/out \
  [--title demo] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video] \
  [--draft-dir <abs>] [--workspace-dir <abs>] [--drafts-root <abs>] [--app-path <abs>] [--discovery <path>]

# All-in-one: create → direct edit → open → verify → export
jianying-blueprint-kit run-create-export --name "AI video 01" --operations "$OPS" --directory /abs/out \
  [--draft-id <id>] [--title demo] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video] \
  [--workspace-dir <abs>] [--drafts-root <abs>] [--app-path <abs>] [--discovery <path>]
```

- `edit-task` / `run-export` / `run-create-export` **no longer accept `--prompt`**; missing `--operations`/`--ops-file` fails immediately and never falls back to the built-in Studio Agent.
- Returns: `edit-task` → `{projectId,draftDir,edit,opened,preview}`; `run-export` → `{projectId,draftDir,edit,opened,preview,export,elapsedMs}`; `run-create-export` → `{created,projectId,draftDir,edit,opened,preview,export,elapsedMs}`; `export` → `{started,result}`; `create-draft` → `{projectId,name,status,draftId,response}`.

### Auxiliary blueprint commands (require a `lyra-cli`-authorized host shell; shadow workspace only)

```bash
jianying-blueprint-kit prepare --ref local://my-draft [--workspaces ./.blueprint-workspaces] [--seed-video <mp4>]
jianying-blueprint-kit add-text --ref local://my-draft --text "Title" [--start-ms 0] [--duration-ms 3000] [--size 12] [--color #FFFFFF] [--bold true] [--x 0] [--y 0.32] [--scale 1] [--rotation 0]
jianying-blueprint-kit import-asset --ref local://my-draft --path ./title-overlay.png
jianying-blueprint-kit add-image --ref local://my-draft --asset-ref image1 [--start-ms 0] [--duration-ms 3000]
jianying-blueprint-kit status --ref local://my-draft
```

## Library API

### `src/external-workflow.mjs` (recommended)

| Export | Description |
|---|---|
| `runDirectCreateEditAndExport(opts)` | Create → direct edit & commit → open → `preview.durationUs>0` check → export; returns `{created,projectId,draftDir,edit,opened,preview,export,elapsedMs}` |
| `runDirectEditAndExport(opts)` | Existing (closed) draft → direct edit & commit → open → check → export; returns `{projectId,draftDir,edit,opened,preview,export,elapsedMs}` |
| `runDirectEditTask(opts)` | Edit only; with `openAfter=true` (default) opens draft and returns preview; returns `{projectId,draftDir,edit,opened,preview}` |
| `editDraftDirect(opts)` | Edit without opening; returns `{projectId,draftDir,session,operations,summary,xml}` |
| `resolveDraftDirectory({projectId?,draftName?,draftsRoot?,bridge?})` | Resolve draft folder and verify `draft_info.json` |
| `validateOperations(operations)` / `normalizeExportOptions(exportOptions)` | Validation/normalization (`INVALID_OPERATIONS` / `INVALID_EXPORT_OPTIONS`) |
| `defaultDraftsRoot()` / `DEFAULT_DRAFTS_ROOT` / `MAX_OPERATIONS` | Defaults/constants |

Common options: `bridge?` (defaults to `new NativeBridgeClient()`), `draftsRoot?` (defaults to `JIANYING_DRAFTS_ROOT` or `~/Movies/.../com.lveditor.draft`), `draftDir?`/`draftName?`, `workspaceDir?`, `runtimeOptions?`, `runtimeFactory?` (test injection), `onProgress?`. `exportOptions` = `{directory (absolute, required), title?, resolution?, format?='MP4', frameRate?, outputs?=['video']}`.

Key error codes: `INVALID_OPERATIONS`, `INVALID_EXPORT_OPTIONS`, `INVALID_PROJECT_ID`, `INVALID_DRAFT_NAME`, `DRAFT_DIRECTORY_INVALID`, `DRAFT_DIRECTORY_UNRESOLVED`, `DRAFT_NOT_FOUND`, `DRAFT_IS_OPEN_IN_EDITOR`, `EMPTY_TIMELINE`; runtime errors below.

### `src/draft-runtime.mjs` (`DraftRuntimeClient` / `VideoEditorGateway`)

| Method / export | Description |
|---|---|
| `new DraftRuntimeClient({appPath?, endpoint?, workspaceRoot?, workspaceDir?, gateway?, pollMs?, jobTimeoutMs?, startupTimeoutMs?, logPath?, onDebug?})` | `gateway` injectable for tests/reuse; by default launches a standalone `videoeditor-service` |
| `start()` / `close()` | Start and wait for health `ready:true, editOperationProtocol:1`; close session/gateway/child/socket |
| `openDraft({draftDir, workspaceDir?})` | Validate folder, initialize workspace template files, `player/create`, `player/load`, `syncBlueprint`; returns session info + XML |
| `sync()` / `refreshSession()` / `closeSession()` | Re-sync / destroy+reopen / destroy session |
| `runCommand(args,{expectedRevision?,timeoutMs?})` / `addVideo({path})` / `addImage({path,startMs?,durationMs?})` / `addText({text,...})` | Embedded Lyra commands and structured operations (commit + readback verification) |
| `readXml()` / `readTargetXml()` / `getSessionInfo()` | `current_draft.xml` / `target_draft.xml` / `{sessionId,draftDir,draftRef,workspaceDir,revision,baseRevision,segmentCount,needsRefresh}` |
| `initBlueprintWorkspace(dir)`, `buildOverlayImageXml(...)`, `buildAbsoluteTextXml(...)` | Workspace template and XML fragment builders |
| `VideoEditorGateway(endpoint,{jobTimeoutMs?,pollMs?,onDebug?})` | Low-level Unix-socket JSONL client: `getHealth()` / `request(domain,operation,params,opts)` / `runEditJob(operation,targetId,params,opts)` / `close()` |

Runtime error codes: `DRAFT_RUNTIME_UNAVAILABLE`, `DRAFT_RUNTIME_ENDPOINT_INVALID`, `DRAFT_RUNTIME_HANDSHAKE_FAILED`, `DRAFT_RUNTIME_HANDSHAKE_TIMEOUT`, `DRAFT_RUNTIME_PROTOCOL_ERROR`, `DRAFT_RUNTIME_DISCONNECTED`, `DRAFT_RUNTIME_TIMEOUT`, `DRAFT_RUNTIME_REQUEST_FAILED`, `DRAFT_RUNTIME_REQUEST_REJECTED`, `DRAFT_RUNTIME_JOB_SUBMIT_FAILED`, `DRAFT_RUNTIME_JOB_FAILED`, `DRAFT_RUNTIME_JOB_RESULT_FAILED`, `DRAFT_RUNTIME_JOB_SUMMARY_FAILED`, `DRAFT_RUNTIME_NOT_READY`, `DRAFT_RUNTIME_UNSUPPORTED`, `DRAFT_SESSION_NOT_OPEN`, `DRAFT_SESSION_UNAVAILABLE`, `DRAFT_DIRECTORY_INVALID`, `DRAFT_NOT_FOUND`, `DRAFT_WORKSPACE_INVALID`, `DRAFT_SYNC_FAILED`, `DRAFT_COMMAND_INVALID`, `DRAFT_COMMAND_FAILED`, `DRAFT_SNAPSHOT_INVALID`, `DRAFT_EDIT_FAILED`, `DRAFT_APPLY_FAILED`, `DRAFT_COMMIT_FAILED`, `DRAFT_RESOURCE_IMPORT_FAILED`, `DRAFT_READBACK_MISMATCH`, `INVALID_OPERATION_PATH`, `INVALID_OPTIONS`.

### `NativeBridgeClient` (`src/native-bridge.mjs`)

Real-draft foundation used by direct workflows; object args, structured results, `BlueprintKitError` errors:

| Method | Description |
|---|---|
| `createDraft({name,draftId?,timeoutMs?})` | `POST /editor/project/create`; returns `{projectId,name,status,draftId,response}` without opening |
| `openDraft({projectId,confirmSwitch?,timeoutMs?,pollMs?})` | Open/switch draft; `PROJECT_SWITCH_REQUIRED` if another draft is open and `confirmSwitch` is false |
| `getEditorState()` / `listProjects({pageSize?,cursor?,query?})` | `/editor/state` / `/editor/projects/query` |
| `getPreviewState({projectId?})` | Preview info; `PROJECT_NOT_OPEN` if not ready/mismatched |
| `startExport({projectId,directory,title?,resolution?,format?,frameRate?,outputs?,requestId?,wait?,pollMs?,timeoutMs?,allowEmptyTimeline?})` | Checks `preview.durationUs>0` (`EMPTY_TIMELINE`), calls `start_export`, polls `export_status`; returns `{started,result}` |
| **Legacy built-in Studio Agent (not for new code; not called by MCP/CLI)** | `submitEditTask` / `getEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport` (prompt via `/editor/task`, consumes built-in agent credits/model) kept for old callers |

Export options: `resolution` ∈ `original|480P|720P|1080P|2K|4K|8K`; `format` ∈ `MP4|MOV`; `frameRate` ∈ `23.976|23.98|24|25|29.97|30|50|59.94|60|120`; `outputs` ∈ `video|audio|gif|subtitle` non-empty unique subset; `directory` absolute; `title` ≤180 chars without `<>:"/\|?*` or leading/trailing dot/space.

### `BlueprintKit` (auxiliary shadow layer)

```js
import { BlueprintKit, LocalLyraExecutor } from 'jianying-blueprint-kit';
const kit = new BlueprintKit({ ref: 'local://my-draft', workspacesRoot: './.blueprint-workspaces', executor: new LocalLyraExecutor({ cwd: process.cwd() }), seedVideoPath: './assets/seed.mp4' });
const text = await kit.addText({ text: 'Title copy', startMs: 0, durationMs: 3000, size: 12, color: '#FFFFFF' });
const imported = await kit.importAsset('./title-overlay.png');
const image = await kit.addImage({ assetRef: imported.assetId, startMs: 0, durationMs: 3000 });
const readback = await kit.readNative('local://my-draft');
```

Guardrails: `sync --include-tracks` first, zero-track main seed, `MAIN_TRACK_MISSING_UNRECOVERABLE`, workspace isolation per ref, `err_code===0` + read-only readback, assertions by decoded text/ref/count, `-100707` readback with `text_layout_partial`+`layoutDegraded:true`. **Requires a host shell authorized for `lyra-cli`; writes shadow storage only, never visible in JianYing UI.**

## Using as an MCP Server (Cursor / Claude Desktop)

`jianying-mcp` (`src/mcp.mjs`, package `bin.jianying-mcp`) is a zero-third-party-dependency JSON-RPC 2.0 stdio server (newline-delimited messages); stdout carries only valid JSON-RPC, debug logs go to stderr when `JIANYING_MCP_DEBUG=1`. Supports `initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`.

### Tools (7 real-draft tools)

| Tool | Purpose | Required | Optional |
|---|---|---|---|
| `jianying_create_draft` | Create an empty draft (not opened, no built-in agent) | `name` | `draftId`, `timeoutMs` |
| `jianying_get_preview_state` | Read current state and `preview.durationUs` | — | `projectId` (must match currently open/ready project) |
| `jianying_edit_task` | **Direct external-agent edit** of an existing draft: structured `operations` committed by the native `videoeditor-service` runtime; target must be closed; optionally opens it and returns preview | `projectId`, `operations` | `openAfter` (default true) |
| `jianying_export` | Verify non-empty timeline, then export the currently open draft and poll completion | `projectId`, `directory` | `title`, `resolution`, `format`, `frameRate`, `outputs`, `timeoutMs`, `pollMs` |
| `jianying_run_create_edit_and_export` | Create → native runtime direct edit/commit → open → verify `durationUs>0` → export and poll | `name`, `operations`, `directory` | `draftId`, `title`, `resolution`, `format`, `frameRate`, `outputs` |
| `jianying_search_assets` | Find voices or transitions in a closed draft session | `projectId`, `type`, `keyword` | `limit` (20) |
| `jianying_inspect_timeline` | Inspect clips, cues and speech links in a closed draft | `projectId` | — |

`operations` JSON Schema: `type:"array", minItems:1, maxItems:50`, `items.oneOf` with nine object shapes (all `additionalProperties:false`):
- `{"type":"add_video","path":"/abs/main.mp4"}`
- `{"type":"add_image","path":"/abs/title.png","startMs":0,"durationMs":3000}` (`startMs`/`durationMs` optional)
- `{"type":"add_text","text":"Title","startMs":0,"durationMs":3000,"size":12,"color":"#FFFFFF","bold":true,"x":0,"y":0.32,"scale":1,"rotation":0}` (all except `text` optional)
- `{"type":"set_canvas","width":1280,"height":720}`
- `{"type":"add_audio","path":"/abs/music.wav","volume":55,"fadeInMs":250,"fadeOutMs":1000}`
- `{"type":"add_keyframes","target":"main","index":0,"frames":[{"timeMs":0,"scale":1},{"timeMs":1000,"scale":1.2}]}`
- `{"type":"add_transition","afterIndex":0,"transitionId":"6724845717472416269","durationMs":600}`
- `{"type":"add_srt","path":"/abs/captions.srt","voiceId":"6855151419503153672"}`
- `{"type":"speak_subtitles","voiceId":"6855151419503153672","speed":1.05}`

Results: success `content[0].text` is `{"ok":true,...}` JSON; failure `isError:true` with `{"ok":false,"code":"...","message":"..."}`. Argument validation errors are `INVALID_ARGUMENTS`; runtime/business errors keep their codes (`DRAFT_IS_OPEN_IN_EDITOR`, `EMPTY_TIMELINE`, `DRAFT_COMMAND_FAILED`, `DRAFT_RUNTIME_UNAVAILABLE`, `INVALID_EXPORT_OPTIONS`, ...).

### MCP client configuration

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

Use the absolute path from `which jianying-mcp`, or in a dev checkout `"command":"/abs/node","args":["/abs/repo/src/mcp.mjs"]`. `JIANYING_NATIVE_BRIDGE_DISCOVERY` defaults to `$TMPDIR/infinite-canvas-native-bridge.json`; setting it explicitly is recommended.

### Example calls (`tools/call`)

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"jianying_edit_task","arguments":{"projectId":"<closed-project-id>","operations":[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_text","text":"Title copy","durationMs":3000}],"openAfter":true}}}
```

```json
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"jianying_run_create_edit_and_export","arguments":{"name":"AI video 01","operations":[{"type":"add_video","path":"/abs/main.mp4"},{"type":"add_image","path":"/abs/title.png","startMs":0,"durationMs":3000}],"directory":"/abs/out","resolution":"480P","format":"MP4","frameRate":30,"outputs":["video"]}}}
```

Runtime prerequisites: macOS + JianYing installed; for editing/export (everything except `create_draft`) JianYing must be running with `/editor/state` `ready:true`. Direct editing launches its own standalone `videoeditor-service` and closes it afterwards; no manual service startup is needed.

## Known Limitations and Verified Boundaries

1. **Private internal protocol (version-sensitive)**: socket naming, handshake fields and `edit` operation names are verified against JianYing 12.0.0 build 13700 and may change in app updates. The protocol is isolated in `src/draft-runtime.mjs`; mismatches raise `DRAFT_RUNTIME_*` errors and never silently fall back to the built-in Agent.
2. **Target draft must be closed while editing**: the standalone service writes canonical `draft_info.json` (an open app holds `.locked` and may overwrite). The workflow requires the target to be closed (`DRAFT_IS_OPEN_IN_EDITOR` otherwise), commits first and then opens it with `openDraft({confirmSwitch:true})`, which switches away from whatever draft is currently open. Use the create-new-draft workflow or confirm before switching an existing user draft.
3. **Media paths**: `add_video`/`add_image`/`add_audio` reference absolute source paths directly, do not copy them into the draft folder, and skip the host's `hge` media preparation. Export works while source paths remain valid; moving/deleting sources leaves offline media. Future versions may add asset archiving/import.
4. **Text normalization**: the absolute-layout template avoids `-100707`, but native readback normalizes to `align-self/justify-self="center"` and `offset_y="16%"` (`y=0.32`). Assert decoded text, not pixels. Full-canvas transparent PNG overlays are the most reliable title/typography route.
5. **Empty timeline**: `preview.durationUs<=0` is blocked before `start_export` with `EMPTY_TIMELINE` (native empty timeline returns 409 `window_not_ready` / a dialog).
6. **BlueprintKit shadow storage**: `lyra-cli` writes only `<hub draft>/.agent/w/<ref>/draft_info.json`, invisible to the JianYing UI and unusable for export. Real persistence goes through `DraftRuntimeClient`/`runDirect*`.
7. **Standalone service and cleanup**: each `DraftRuntimeClient` launches its own service (not the host's service socket); `close()` destroys sessions and terminates the child. Default log `$TMPDIR/jianying-blueprint-kit-videoeditor-<pid>.log`. Do not delete test drafts without confirmation.
8. **Platform**: macOS only (depends on the Bun/native addon paths inside the JianYing app bundle).

## Tests

```bash
npm test   # node --test test/blueprint-kit.test.mjs test/draft-runtime.test.mjs test/external-workflow.test.mjs test/mcp.test.mjs
# 78 tests pass (JianYing does not need to be running)
```

- `test/blueprint-kit.test.mjs` (26): `FakeExecutor` simulates `lyra-cli` envelopes and fake fetch simulates native-bridge HTTP, covering `BlueprintKit`, base/legacy `NativeBridgeClient` methods, `startExport`, empty-timeline interception, etc.
- `test/draft-runtime.test.mjs` (8): workspace template/XML builders; `VideoEditorGateway` against a fake Unix-socket service for lane handshakes, job submit/summary/result/ack protocol, failures/timeouts/connection errors; `DraftRuntimeClient` against an in-memory gateway covering open/sync, `addVideo`+`addImage`+`addText` commit/readback, `refreshSession`, errors/validation.
- `test/external-workflow.test.mjs` (10): operations/exportOptions validation, draft directory resolution (paged projectId / traversal guard), open-draft rejection, ordered application and runtime close, `openAfter` branches, edit+open+preview+export pipeline, empty timeline/invalid export pre-checks, create→edit→open→export.
- `test/mcp.test.mjs` (19): MCP protocol (`initialize`/notifications/ping/tools list full schema/tools call), direct edit runtime injection tests (no built-in agent calls), `INVALID_ARGUMENTS` validation, runtime error propagation, JSON-RPC batch/errors, in-memory and real child-process stdio round trips.

## Project Structure

```text
assets/hero-banner.jpg         Banner image at the top of the repository
src/draft-runtime.mjs          DraftRuntimeClient / VideoEditorGateway / workspace template & XML builders
src/external-workflow.mjs      Direct edit + open + export orchestration; operations validation; draft dir resolution
src/native-bridge.mjs          Native bridge: create/open/switch, preview, listProjects, export; legacy built-in Agent methods
src/blueprint-kit.mjs          Blueprint state machine, XML/Selection builders and guardrails (shadow auxiliary layer)
src/index.mjs                  Unified package entry point
src/cli.mjs                    Thin CLI wrapper (direct edit commands; no --prompt)
src/mcp.mjs                    Standard MCP stdio server (jianying-mcp; 7 real-draft tools; zero dependencies)
src/errors.mjs                 BlueprintKitError definition
test/blueprint-kit.test.mjs    26 kernel unit tests (NativeBridgeClient / BlueprintKit)
test/draft-runtime.test.mjs    8 direct runtime/gateway/client tests
test/external-workflow.test.mjs 10 external workflow tests
test/mcp.test.mjs              19 MCP protocol, tools, validation and stdio round-trip tests
examples/                      Transparent PNG title overlay generator and sample
SKILL.md / AGENTS.md           Operating manual and entry instructions for AI agents
README.md / README_EN.md       Chinese / English reference
```

## License

[MIT](LICENSE) © 2026 bear-0329
