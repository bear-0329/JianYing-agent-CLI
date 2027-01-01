<p align="center">
  <img src="./assets/hero-banner.jpg" width="100%" alt="JianYing Agent CLI">
</p>

<h1 align="center">JianYing Agent CLI</h1>

<p align="center">Let your own external agent edit real JianYing drafts, archive/migrate projects offline, and export MP4 — without invoking JianYing's built-in Studio Agent or consuming its agent credits/model quota.</p>

<p align="center"><a href="README.md">中文</a></p>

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

---

> Package, CLI and MCP names: `jianying-blueprint-kit`, `jianying-blueprint-kit`, `jianying-mcp`. Not yet published to npm; install from this repository or the release tarball.

## Introduction

**JianYing Agent CLI** (`jianying-blueprint-kit`) is a zero-dependency Node.js toolkit (kernel library + thin CLI + standard MCP stdio server) for automating JianYing Pro on macOS (verified against **12.0.0 build 13700** through **12.1.7-beta1**).

Starting with v0.4.0, the default editing path switched from submitting natural-language prompts to JianYing's built-in Studio Agent to **directly driving JianYing's bundled local `videoeditor-service` native runtime**. In **v0.5.0** (milestones R1–R6), the toolkit expands to **17 MCP tools**, **24 structured timeline operations**, **131 passing unit tests**, and full portable project archiving, offline verification, resumable restoration, and semantic version comparison. It never calls `POST /editor/task` and consumes no JianYing agent credits or LLM quota.

## Features

- **Direct external-agent editing**: `DraftRuntimeClient` launches JianYing's own `videoeditor-service` (`Contents/Frameworks/bun` + `videoeditor_addon.node`, Unix-socket JSONL) and performs `player/create` → `player/load` → `edit/syncBlueprint` → `edit/runLyraCommand` → `edit/applyBlueprintTarget` → `draft/writeFile` (native encrypted persistence) → readback verification. No built-in LLM, no credits.
- **24 structured timeline operations** (outer limit 1–200 items, single-commit batching on seeded drafts):
  - **Base (6)**: `set_canvas`, `add_video` (with optional `materialStartMs`/`durationMs`), `add_audio` (`volume`/`fadeInMs`/`fadeOutMs`/`keyframes`), `add_image` (transparent PNG overlay), `add_text` (absolute layout), and targeted `update_text` (preserves unbounded `max_width="-1" max_height="-1"` to prevent JianYing 12.1 `scale="0.867857"` shrinking).
  - **R2 Native subtitles (6)**: `import_subtitles` (supports 600+ cues in a single commit), `update_subtitle`, `shift_subtitles`, `delete_subtitles`, `replace_subtitles`, and `set_subtitle_style` — real `<subtitle>` nodes, never simulated with `<text>`, no `time.speed` written. Includes read-only `preflight` and readback `export-srt`.
  - **R4 Native transitions (3)**: `add_transition`, `update_transition`, `remove_transition` — real `<transition>` child nodes with exact 19-digit string `platformResourceId`, deduplicated binding per batch, request-level `expectedStateHash`, and full cutpoint readback verification.
  - **R5 Native color, filters & effects (9)**: `set_adjustments`, `reset_adjustments`, `copy_adjustments` (16 official `<adjust>` fields, preserves nested `<hsl>`, rejects unmapped `exposure` with `UNSUPPORTED_ADJUST_FIELD`); `add_filter`, `update_filter`, `remove_filter` (`clip`/`range`, panel `intensity` 0–100); `add_effect`, `update_effect`, `remove_effect` (forbids generic `intensity`, validates declared `sliderParams` panel values, auto-detects JianYing's `lyra:effect-slider-values=engine` readback comment).
- **R1/R1.1 Read-only inspection & concurrency protection**: `inspectDraft` / `jianying_inspect_draft` resolves JianYing 12.1+ `Timelines/<main_timeline_id>/draft_info.json`, computes canonical `stateHash` (rejecting manifest spoofing and stale writes with 0 mutations), supports pagination/subtitle filtering, and reports exact `commitStats`.
- **R3/R4-A0/R6-0.5 Material governance & native catalog**: 3-layer `listMaterials` (file / resource / segment usage with source-interval unions), `auditMaterials` (`quick` stat or `deep` SHA-256 + FFprobe), read-only `planRelink`, triple-identity-guarded byte-exact `relinkMaterial` (source manifest or live file + `projectId`/`timelineId` + single-source segments + `searchRoots` + `expectedNewSha256` + `expectedStateHash`), stateless `searchNativeResources` (signed URL redaction, `fallbackSuspected`, `availabilityStatus: "unknown"`), and strict exact `bindNativeResource` (no `|| assets[0]` fallback).
- **R6-0 Guardrails & real timebase**: Pre-commit and post-commit rejection of standalone `<multi><effect apply_type="main">` (`UNSUPPORTED_EFFECT_SCOPE_ISOLATION` — JianYing 12.1 rewrites it to `"global"` inside `edit/applyBlueprintTarget`, blurring overlays), full post-commit visual readback verification, empirically verified clip-relative `<video><effect><time>` origin, and real rational timebase read from workspace `blueprint.json` (`25/1`, `30/1`, `60/1`, `30000/1001`).
- **R6 Portable project archiving, offline verification & resumable restore**:
  - `planArchive`: read-only 4-layer dependency scan, SHA-256 deduplication, multi-timeline check, and disk budget.
  - `createArchive`: same-volume staging, streaming SHA-256 copy, content-addressed `media/<sha8>/<sha256><ext>` dedup, read-only `project/native-backup/`, portable `project/rebuild-spec.json` (`supported_subset_rebuild`), atomic publish with `COMPLETE` written last, version lineage (`parentArchiveId`), and resumable temp dir support.
  - `verifyArchive`: pure offline verifier (zero JianYing/bridge dependency) catching missing `COMPLETE`, 1-byte tampering, path traversal, and symlink escapes.
  - `planRestore` / `restoreArchive`: conflict preflight + 5-stage idempotent/resumable restoration (seeds empty draft main track via `rt.addVideo`, decodes readback `offset_x`/`offset_y` percent coordinates to absolute `x`/`y`, preserves subtitle styles, rebinds platform resources, and audits path independence to guarantee zero old/archive path leaks).
  - `compareArchive`: semantic segment-by-segment diff between archive versions (e.g. V1 vs V2) or archive vs restored draft inspection.
- **Zero-dependency MCP stdio server**: `jianying-mcp` exposes **17 real-draft tools** (6 core/subtitle/export + 5 R3 material/catalog + 6 R6 archive/restore/compare).
- **Compatibility layers**: `NativeBridgeClient` keeps legacy built-in Studio methods (`submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`) for old callers, never called by MCP/CLI. `BlueprintKit` remains as the auxiliary lyra shadow layer.

## Architecture

```mermaid
flowchart LR
    subgraph YOUR["Your external agent (any LLM / rules / orchestration)"]
        A["Decide 24-type operations or archive/restore workflows"]
    end

    subgraph WF["external-workflow.mjs · direct editing & R6 orchestration"]
        W1["createDraft / inspectDraft / preflight"]
        W2["editDraftDirect / runDirect*"]
        W3["planArchive / createArchive / verifyArchive / restoreArchive / compareArchive"]
        W4["openDraft(confirmSwitch:true) → preview.durationUs>0 → startExport"]
    end

    subgraph RT["draft-runtime.mjs · DraftRuntimeClient"]
        R1["Launch standalone videoeditor-service<br/>bun + videoeditor_addon.node"]
        R2["Unix socket JSONL · protocolVersion 1"]
        R3["syncBlueprint · runLyraCommand · applyBlueprintTarget"]
        R4["draft/writeFile (cipherType 256) · XML/stateHash/visual readback"]
    end

    subgraph APP["JianYing Pro 12"]
        V["Canonical draft_info.json + Timelines/ + workspace/"]
        EX["JianYing app: open draft / preview / native export engine"]
    end

    A --> W1 --> W2 --> R1 --> R2 --> R3 --> R4 --> V
    A --> W3 --> R1
    W2 --> W4 --> EX
```

## Quick Start

### Requirements

- macOS with JianYing Pro 12 installed (default `/Applications/VideoFusion-macOS.app`; override with `JIANYING_APP_PATH` or `appPath`). JianYing must be running for editing/export/UI operations with `/editor/state` `ready:true`. Pure offline `verifyArchive` and unit tests do not require JianYing.
- Node.js ≥ 18.17 (ESM).
- Native-bridge discovery file: default `$TMPDIR/infinite-canvas-native-bridge.json`; override via `discoveryPath` or `JIANYING_NATIVE_BRIDGE_DISCOVERY`.
- Drafts root: default `~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft`; override via `JIANYING_DRAFTS_ROOT`, `draftsRoot`, `--drafts-root`, or `--draft-dir`.
- Optional `ffmpeg`/`ffprobe` (deep media audit, frame checks, audio verification).

### Install

The repository does not include a `dist/` package. Download `jianying-blueprint-kit-0.5.0.tgz` from the [v0.5.0 Release](https://github.com/bear-0329/JianYing-agent-CLI/releases/tag/v0.5.0), or clone this repository and install from source.

```bash
# download the v0.5.0 release package
curl -L -o jianying-blueprint-kit-0.5.0.tgz https://github.com/bear-0329/JianYing-agent-CLI/releases/download/v0.5.0/jianying-blueprint-kit-0.5.0.tgz
npm install -g ./jianying-blueprint-kit-0.5.0.tgz   # provides jianying-blueprint-kit and jianying-mcp
jianying-blueprint-kit --help
which jianying-mcp
# or as a project dependency
npm install ./jianying-blueprint-kit-0.5.0.tgz

# or install from this repository's source
git clone https://github.com/bear-0329/JianYing-agent-CLI.git
cd JianYing-agent-CLI
npm install -g .
# as a project dependency
npm install /path/to/JianYing-agent-CLI
```

### 30-second start: new draft → direct external edit → export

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
console.log(run.projectId, run.edit.summary, run.preview.durationUs, run.export.result.videoPath);
```

### Structured `operations`

Outer list of 1–200 items, 24 types, applied in order. Parameter details match `SKILL.md`.

| type | Required | Optional (default) | Notes |
|---|---|---|---|
| `set_canvas` | `width`, `height` (integers ≥16) | — | Set draft canvas size |
| `add_video` | `path` existing absolute file | `materialStartMs` (0), `durationMs` (source duration) | First clip seeds the main track; later clips append to the end of `<main>`. The first clip on an empty draft uses the full source unless `materialStartMs`/`durationMs` are passed. Later appended clips also accept those optional fields. Pass `durationMs` explicitly if it cannot be determined and ffprobe is not installed |
| `add_audio` | `path` existing absolute file | `startMs` (0), `durationMs` (source duration), `materialStartMs` (0), `volume` (100), `fadeInMs` (0), `fadeOutMs` (0), `keyframes` | Independent audio on `multi`. `volume` is 0–1000 (100 = original). `keyframes` is `[{timeMs, volume}]`. Omitted duration uses the source length and is clamped to the remaining material |
| `add_image` | `path` existing absolute file | `startMs` (0), `durationMs` (3000), `fadeInMs` (0), `fadeOutMs` (0) | Overlay on `multi`; use a full-canvas transparent PNG for titles. Fades use alpha keyframes |
| `add_text` | `text` non-empty string | `startMs` (0), `durationMs` (3000), `size` (12), `color` ("#FFFFFF"), `bold` (true), `x` (0), `y` (0.32), `scale` (1), `rotation` (0) | Absolute-layout text avoiding `-100707 static-layout`; native readback normalizes `y=0.32` to `offset_y="16%"` |
| `update_text` | `target` (`{segId?,xmlId?,text?}`), `newText` | `expectedText`, `expectedStateHash` | In-place update of one existing plain single-sub `<text>` segment |
| `import_subtitles` | `srtText` or `cues` | `style`, `onDuplicate`, `allowOverlap`, `allowOutOfBounds`, `expectedStateHash` | Batch-import native `<subtitle>` cues; not limited by the outer 200-item cap |
| `update_subtitle` | `target` + at least one change | `text`, `startMs`, `endMs`, `style`, expected-* fields, `expectedStateHash` | In-place edit of one native subtitle |
| `shift_subtitles` | `segIds`, `offsetMs` | `allowOverlap`, `allowOutOfBounds`, `expectedStateHash` | Shift native subtitle timing |
| `delete_subtitles` | `segIds` | `expectedStateHash` | Delete native subtitles by `segId` |
| `replace_subtitles` | `segIds` + `srtText` or `cues` | `style`, `allowOverlap`, `allowOutOfBounds`, `expectedStateHash` | Replace selected native subtitles |
| `set_subtitle_style` | `segIds`, `style` | `expectedStateHash` | Apply a style patch to native subtitles |
| `add_transition` | `leftSegId`, `rightSegId`, `platformResourceId` (string), `durationMs` | `resourceType`, `keyword`, `expectedStateHash` | Add a native `<transition>` at an adjacent main-track cut; does not increase total duration |
| `update_transition` | `leftSegId`, `rightSegId` + at least one change | duration/resource/expected fields, `expectedStateHash` | Update an existing native transition |
| `remove_transition` | `leftSegId`, `rightSegId` | `expectedDurationMs`, `expectedPlatformResourceId`, `expectedStateHash` | Remove a native transition. Existing-project R4/R5 writes require a unique non-empty `expectedStateHash` |
| `set_adjustments` | `segIds`, `patch`, `expectedStateHash` | — | Patch native `<adjust>` fields; `exposure` is rejected |
| `reset_adjustments` | `segIds`, `fields`, `expectedStateHash` | — | Zero selected `<adjust>` fields |
| `copy_adjustments` | `sourceSegId`, `targetSegIds`, `fields`, `expectedStateHash` | `missingFieldPolicy` | Copy selected adjustment fields |
| `add_filter` | `platformResourceId`, `expectedStateHash` + `hostSegId` or range `startMs`/`durationMs` | `scope`, `intensity`, `keyword` | Bind and attach a native `<filter>` |
| `update_filter` | `expectedStateHash` + target | `scope`, `intensity`, resource/time fields | Update a native filter |
| `remove_filter` | `expectedStateHash` + target | `scope`, `expectedPlatformResourceId` | Remove a native filter |
| `add_effect` | `platformResourceId`, `expectedStateHash` + `hostSegId` or range `startMs`/`durationMs` | `scope`, `applyType`, `sliderParams`, time fields, `keyword` | Bind and attach a native `<effect>`; generic `intensity` is rejected. On JianYing 12.1, standalone `<multi><effect apply_type="main">` blurs overlays; use `scope:"clip"` to keep them sharp |
| `update_effect` | `expectedStateHash` + target | `scope`, `applyType`, `sliderParams`, resource/time fields | Update a native effect |
| `remove_effect` | `expectedStateHash` + target | `scope`, `expectedPlatformResourceId` | Remove a native effect instance |

Limits: non-empty array, max 200 outer items. Paths must be absolute existing files. Unknown types/fields or invalid numbers fail with `INVALID_OPERATIONS` (MCP maps to `INVALID_ARGUMENTS`). Use the R6 archive workflow for offline migration.

## CLI Reference

All commands print JSON; failures print `{ok:false,code,message,errCode?,errMsg?,stage?,persisted?}` to stderr with a non-zero exit code.

```bash
# Draft creation & read-only inspection / subtitles / materials / catalog
jianying-blueprint-kit create-draft --name "AI video 01" [--draft-id <id>]
jianying-blueprint-kit inspect-draft (--project-id <id> | --draft-dir <abs>) [--only-subtitles] [--start-ms 0] [--end-ms 12000] [--offset 0] [--limit 50]
jianying-blueprint-kit list-materials (--project-id <id> | --draft-dir <abs>) [--view all|files|resources|usages] [--file-path <abs>] [--offset 0] [--limit 50]
jianying-blueprint-kit audit-materials (--project-id <id> | --draft-dir <abs>) [--mode quick|deep] [--baseline-manifest <abs.json>]
jianying-blueprint-kit plan-relink (--project-id <id> | --draft-dir <abs>) --search-roots <dir1,dir2> --target-path <abs> --baseline-manifest <abs.json>
jianying-blueprint-kit relink-material --project-id <id> --target-seg-ids <id1,id2> --new-file <abs> --expected-sha256 <hex> --expected-state-hash <sha>
jianying-blueprint-kit search-resources --type transition --keyword "叠化" --limit 5
jianying-blueprint-kit preflight (--project-id <id> | --draft-dir <abs>) --ops-file /abs/ops.json
jianying-blueprint-kit export-srt (--project-id <id> | --draft-dir <abs>) [--out /abs/readback.srt]

# Direct edit & export (edit commands require --operations or --ops-file; --prompt is rejected)
jianying-blueprint-kit edit-task --project-id <id> --operations "$OPS" [--no-open]
jianying-blueprint-kit export --project-id <id> --directory /abs/out [--title demo] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video]
jianying-blueprint-kit run-export --project-id <id> --operations "$OPS" --directory /abs/out
jianying-blueprint-kit run-create-export --name "AI video 01" --operations "$OPS" --directory /abs/out

# R6 portable archive, offline verification, resumable restore & version compare
jianying-blueprint-kit plan-archive (--project-id <id> | --draft-dir <abs>) [--mode quick|deep] [--dest-parent <abs>]
jianying-blueprint-kit create-archive (--project-id <id> | --draft-dir <abs>) --dest-parent <abs> --expected-state-hash <sha> [--parent-archive-id <id>]
jianying-blueprint-kit verify-archive --archive-dir <abs>   # pure offline; zero JianYing required
jianying-blueprint-kit plan-restore --archive-dir <abs> --new-project-name <name> --managed-media-dir <abs>
jianying-blueprint-kit restore-archive --archive-dir <abs> --new-project-name <name> --managed-media-dir <abs> [--request-id <id>] [--expected-manifest-sha256 <sha>]
jianying-blueprint-kit compare-archive --left <abs> --right <abs>
```

Auxiliary shadow blueprint commands (`prepare`, `add-text`, `import-asset`, `add-image`, `status`) remain available for `lyra-cli`-authorized host shells only.

## Using as an MCP Server (`jianying-mcp`)

`jianying-mcp` (`src/mcp.mjs`, package `bin.jianying-mcp`) is a zero-dependency JSON-RPC 2.0 stdio server (newline-delimited messages); stdout carries only valid JSON-RPC, debug logs go to stderr when `JIANYING_MCP_DEBUG=1`.

### Tools (17 real-draft tools)

| Tool | Purpose | Required | Optional |
|---|---|---|---|
| `jianying_create_draft` | Create an empty draft (not opened, no built-in agent) | `name` | `draftId`, `timeoutMs` |
| `jianying_inspect_draft` | Read-only inspection of canvas, timing, media, segments (`segId`/`xmlId`/text/`counts.subtitle`), and canonical `stateHash` | `projectId` | `onlySubtitles`, `startMs`, `endMs`, `offset`, `limit` |
| `jianying_get_preview_state` | Read current state and `preview.durationUs` | — | `projectId` |
| `jianying_edit_task` | Direct external-agent edit (24 operation types, 1–200 outer items) on a closed draft; `dryRun:true` performs read-only preflight | `projectId`, `operations` | `openAfter` (default true), `dryRun` (default false) |
| `jianying_export` | Verify non-empty timeline, export the open draft, and poll completion | `projectId`, `directory` | `title`, `resolution`, `format`, `frameRate`, `outputs`, `timeoutMs`, `pollMs` |
| `jianying_run_create_edit_and_export` | Create → direct edit/commit → open → verify `durationUs>0` → export and poll | `name`, `operations`, `directory` | `draftId`, `title`, `resolution`, `format`, `frameRate`, `outputs` |
| `jianying_list_materials` | Read-only 3-layer material inventory (files / resources / segment usages & source-interval unions) | `projectId` | `view`, `kind`, `status`, `filePath`, `assetRef`, `segId`, `offset`, `limit`, `expectedStateHash` |
| `jianying_audit_materials` | Read-only material health & dedup audit (`quick` stat or `deep` SHA-256 + FFprobe) | `projectId` | `mode`, `baselineManifest`, `forceRehash`, `skipFfprobe`, `concurrency` |
| `jianying_plan_relink` | Read-only byte-exact relink candidate plan (`dryRun:true`) | `projectId`, `searchRoots` | `targetPath`, `targetAssetRef`, `targetSegIds`, `baselineManifest`, `expectedSha256`, `selectedCandidatePath`, `maxDepth` |
| `jianying_relink_material` | Triple-identity-guarded native relink (draft closed; verifies `expectedNewSha256` & `expectedStateHash`) | `projectId`, `targetSegIds`, `newFilePath`, `expectedNewSha256`, `expectedStateHash` | `oldAssetRefs`, `searchRoots`, `baselineManifest`, `openAfter` |
| `jianying_search_native_resources` | Stateless read-only native catalog search (signed URLs redacted, `fallbackSuspected` flagged) | `type`, `keyword` | `limit` (1–20, default 5) |
| `jianying_plan_archive` | Read-only 4-layer archive dependency plan, dedup, multi-timeline & space budget | `projectId` or `draftDir` | `mode`, `destParentDir` |
| `jianying_create_archive` | Atomic portable directory archive creation (closed draft; streaming SHA-256, `COMPLETE` written last) | `destParentDir`, `expectedStateHash`, draft locator | `archiveId`, `parentArchiveId`, `projectName`, `resumeTempDir` |
| `jianying_verify_archive` | Pure offline integrity verification (zero bridge/JianYing dependency) | `archiveDir` | — |
| `jianying_plan_restore` | Read-only restore preflight & target name/media collision check | `archiveDir`, `newProjectName`, `managedMediaDir` | `draftsRoot` |
| `jianying_restore_archive` | Idempotent 5-stage restore/resume (main-track seed, `offset_%` decode, resource rebind, independence audit) | `archiveDir`, `newProjectName`, `managedMediaDir` | `requestId`, `expectedManifestSha256` |
| `jianying_compare_archive` | Semantic diff between two archive packages (e.g. V1 vs V2) | `leftArchiveDir`, `rightArchiveDir` | — |

> **Sequential stdio calls**: When chaining a mutating call (e.g. `jianying_edit_task`) followed by `jianying_inspect_draft`, wait for the first JSON-RPC response before sending the next request so the read never races ahead of disk persistence.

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

## Known Limitations and Verified Boundaries

1. **Private internal protocol (version-sensitive)**: socket naming, handshake fields, and `edit` operation names are verified against JianYing Pro 12.0.0–12.1.7-beta1 and may change in app updates.
2. **Closed draft requirement**: external runtime edits and `createArchive` require the target draft to be closed in the editor (`DRAFT_IS_OPEN_IN_EDITOR`).
3. **Standalone `apply_type="main"` effect scope**: JianYing 12.1's `edit/applyBlueprintTarget` rewrites standalone `<multi><effect apply_type="main">` to `"global"` and blurs overlays. Both preflight and commit reject it (`UNSUPPORTED_EFFECT_SCOPE_ISOLATION`); use split clip-local `<video><effect>` (`scope:"clip"`) to keep `<image>` badges crisp (`≤0.33%` delta) and native `<subtitle>` sharp (`≤0.83%`). Across a `500ms` `叠化` transition, clip-local blur mixes unblurred handle pixels inside the 12-frame dissolve window.
4. **Effect slider units & paid resources**: write panel values in `<slider_params>` (auto-detecting JianYing UI engine-unit readback comments). Paid/VIP transitions/filters (e.g. `淡入淡出` `7647472397662063914`, `黑白质感` `7672046579385240870`) fail native export with `export_cancelled`.
5. **Migration environment boundaries**: **L1** (same Mac, Chinese/space paths, double path isolation) verified on M0 and M1-base (M1-edit committed & disk-verified, UI export pending modal dismissal). **L2** (temporary APFS `.dmg` simulated removable volume, distinct `st_dev`) restored and detached; physical external drive not tested. **L3** (second Mac / cross-device) not tested.
6. **Platform**: macOS only. Standalone `<adjustment>` nodes remain read-only.

## Tests

```bash
npm test   # 13 test files, 131 tests passing (JianYing does not need to be running)
```

- `test/draft-xml.test.mjs` (5): read-only XML parse, `stateHash`, text-target disambiguation, `update_text` rewrite. The historical `poc-blueprint2` sample test depends on the `jianying-mcp-recon` directory outside this repository.
- `test/subtitle-r2.test.mjs` (8): SRT parse/serialize and native subtitle import/edit/shift/delete/replace/style, including the 600-cue boundary.
- `test/material-r3.test.mjs` (9): 3-layer inventory, audit/dedup, relink plan/execute, catalog search and exact bind. The historical E1/E2 sample test depends on the `jianying-mcp-recon` directory outside this repository.
- `test/transition-r4-a0.test.mjs` (6): 19-digit platform IDs, availability status, exact bind, negative cases with zero writes.
- `test/transition-r4.test.mjs` (6): native transition parse/mutate, cutpoint planning, mixed-batch commit, fault injection.
- `test/r5-closeout.test.mjs` (2): request-level `expectedStateHash` guards and full transition cutpoint readback.
- `test/visual-r5.test.mjs` (5): adjustments, filter/effect sliders, visual planning, mixed-batch commit.
- `test/r6-closeout.test.mjs` (4): standalone `apply_type="main"` isolation, slider-unit conversion, rational timebase, relink identity guards.
- `test/archive-r6.test.mjs` (4): archive dedup/atomic publish, offline verify, restore resume, version compare.
- `test/blueprint-kit.test.mjs` (26): `BlueprintKit` and `NativeBridgeClient` with fake executor/fetch.
- `test/draft-runtime.test.mjs` (17): gateway protocol and `DraftRuntimeClient` commit/readback, including 12.1 timeline paths and batching.
- `test/external-workflow.test.mjs` (15): operations validation, closed-draft checks, edit/open/export pipeline, `update_text` and batch paths.
- `test/mcp.test.mjs` (24): MCP protocol, 17-tool schema, edit/inspect/subtitle/material/archive tools, stdio round trips.

## Project Structure

```text
assets/hero-banner.jpg         Repository banner image
src/draft-runtime.mjs          DraftRuntimeClient / VideoEditorGateway / XML & session runtime
src/draft-xml.mjs              Read-only blueprint XML parser, canonical stateHash, fractional timebase
src/subtitle-srt.mjs           Strict SRT parser/serializer
src/subtitle-xml.mjs           Native <subtitle> XML builders, mutators, planner & styles
src/material-inventory.mjs     3-layer material inventory (files / resources / usages & intervals)
src/material-audit.mjs         Quick/deep audit, dedup, relink planner & triple-identity guards
src/native-catalog.mjs         Stateless redacted search & strict exact resource binding
src/transition-xml.mjs         Native <transition> parser & span-preserving XML mutator
src/transition-plan.mjs        Transition cutpoint validation & deduplicated batch planner
src/color-adjustment.mjs       16-field <adjust> parser/validator preserving nested <hsl>
src/visual-effects.mjs         <filter>/<effect> parser, unit conversion & declared slider validation
src/visual-plan.mjs            Visual planner (enforces UNSUPPORTED_EFFECT_SCOPE_ISOLATION)
src/archive-plan.mjs           R6-A read-only 4-layer dependency scan, space budget & rebuild-spec
src/archive-store.mjs          R6-B atomic directory archive writer with SHA-256 dedup & COMPLETE
src/archive-verify.mjs         R6-B pure offline verifier (traversal/symlink/checksum guards)
src/archive-restore.mjs        R6-C/D idempotent 5-stage restorer (seed, offset_% decode, audit)
src/archive-compare.mjs        R6-D/F semantic diff across archive versions & inspections
src/external-workflow.mjs      Direct edit, subtitle, material, archive & export orchestration
src/native-bridge.mjs          Native bridge HTTP client (create/open/preview/export + legacy methods)
src/blueprint-kit.mjs          Auxiliary lyra shadow guardrails & templates
src/cli.mjs                    Thin JSON CLI wrapper (R1–R6 commands)
src/mcp.mjs                    Zero-dependency MCP stdio server (17 tools, 24 edit operations)
src/errors.mjs                 BlueprintKitError definition
src/index.mjs                  Unified package exports
test/*.test.mjs                13 unit test suites (131 tests passing)
SKILL.md / AGENTS.md           AI agent operating manual & repository rules
README.md / README_EN.md       Chinese / English documentation
```

## License

[MIT](LICENSE) © 2026 bear-0329
