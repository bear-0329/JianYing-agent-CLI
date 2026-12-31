# jianying-blueprint-kit — agent instructions

本包用于自动化 macOS 剪映专业版（JianYing Pro 12）的建草稿、真实落盘编辑与 MP4 导出。

**先读 `SKILL.md`（完整操作手册）与 `README.md`（API/CLI/MCP 参考与实测边界）。**

核心分层（务必遵守）：

- **直接外部编辑（默认、推荐）**：`src/draft-runtime.mjs` 的 `DraftRuntimeClient` + `src/external-workflow.mjs` 的 `editDraftDirect` / `runDirectEditTask` / `runDirectEditAndExport` / `runDirectCreateEditAndExport`。直接驱动剪映自带的本地 `videoeditor-service`（Unix socket JSONL，`player/create`/`load`、`edit/syncBlueprint`、`edit/runLyraCommand`、`edit/applyBlueprintTarget`、`draft/writeFile`），对真实草稿写入结构化操作（`add_video` / `add_image` / `add_text`），**不调用 `POST /editor/task`、不经过剪映内置 Studio Agent、不消耗 Agent 积分/模型**。目标草稿在编辑期间必须未在剪映编辑器中打开；工作流落盘后再打开它做 preview 校验与导出。
- `NativeBridgeClient`（`src/native-bridge.mjs`）：真实草稿创建、打开、preview 读取、导出，以及为兼容保留的内置 Studio 编辑方法（`submitEditTask` / `waitForEditTask` / `runEditAndExport` / `runCreateEditAndExport`）。**MCP 与 CLI 已不再调用这些内置 Agent 方法**；新代码不要用它们做默认编辑路径。导出前必须让编辑器时间线有内容（`preview.durationUs > 0`）。
- `BlueprintKit`（`src/blueprint-kit.mjs`）：蓝图层护栏与模板（`err_code` + 回读、主轨 seed、绝对布局文字模板、透明 PNG 贴图导入/叠加）。它只写 lyra shadow/workspace，**不能**让剪映编辑器 UI 看到内容，不能单独作为导出前最终落盘；且需在已授权 `lyra-cli` 的宿主 shell 中运行（裸终端 `-100015`）。辅助 CLI 命令保留，但不是编辑主路径。
- `src/cli.mjs` 是薄 CLI 外皮：`jianying-blueprint-kit <command>` 输出 JSON；成功/失败以返回码与错误 `code` 为准。支持 `create-draft` / `inspect-draft`（支持 `--only-subtitles`/`--start-ms`/`--end-ms`/`--offset`/`--limit`）/ `list-materials` / `audit-materials`（`quick`/`deep`）/ `plan-relink`（只读 `dryRun`）/ `relink-material` / `search-resources` / `preflight` / `export-srt`（回读序列化，标明 `source:"serialized_from_readback"`）/ `edit-task` / `export` / `run-export` / `run-create-export`，以及 R6 工程归档与迁移 6 命令：`plan-archive` / `create-archive` / `verify-archive`（纯离线）/ `plan-restore` / `restore-archive` / `compare-archive`；编辑命令接受 `--operations '<json>'` 或 `--ops-file <path>`（不再接受 `--prompt`）。
- `src/mcp.mjs`（`jianying-mcp`）是薄 MCP stdio 外皮（零依赖 JSON-RPC 2.0）：暴露 **17 个真实草稿工具**（原有 6 工具 + R3 5 工具 + 新增 R6 6 工具：`jianying_plan_archive`、`jianying_create_archive`、`jianying_verify_archive`、`jianying_plan_restore`、`jianying_restore_archive`、`jianying_compare_archive`），不暴露 BlueprintKit 工具；编辑类工具参数是结构化 `operations`（**24 类操作**，外层上限 200 项，单条 `import_subtitles` / `replace_subtitles` 内部可携带任意条字幕如 600 条一次提交），由调用方 Agent 决策、由本机原生运行时执行。工具失败返回 `{isError:true, content:[{type:"text", text:"{\"ok\":false,\"code\":...,\"message\":...}"}]}`，进程不崩溃。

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

操作列表（外层 1–200 项，共 24 类，按顺序执行）：
- 基础 6 类：`set_canvas {width,height}` 画布尺寸；`add_video {path,materialStartMs?,durationMs?}` 主轨视频；`add_audio {path,startMs?,durationMs?,materialStartMs?,volume?,fadeInMs?,fadeOutMs?,keyframes?}` 独立音频轨；`add_image {path,startMs?,durationMs?,fadeInMs?,fadeOutMs?}` multi 轨透明 PNG/图片叠加；`add_text {text,startMs?,durationMs?,size?,color?,bold?,x?,y?,scale?,rotation?}` 绝对布局文字；`update_text {target:{segId?,xmlId?,text?},expectedText?,newText,expectedStateHash?}` 定点修改单条普通文字。
- R2 原生字幕 6 类（真实 `<subtitle>` 节点，绝不用 `<text>` 模拟，且不写 `time.speed`）：`import_subtitles {srtText?|cues?,style?,onDuplicate?,allowOverlap?,allowOutOfBounds?,expectedStateHash?}` 集合式批量导入（不受外层 200 项限制，支持 600+ 条一次落盘）；`update_subtitle {target:{segId?,xmlId?},expectedText?,expectedStartMs?,expectedEndMs?,text?,startMs?,endMs?,style?,expectedStateHash?}` 定点修改单条原生字幕；`shift_subtitles {segIds,offsetMs,allowOverlap?,allowOutOfBounds?,expectedStateHash?}` 批量时间平移；`delete_subtitles {segIds,expectedStateHash?}` 批量删除；`replace_subtitles {segIds,srtText?|cues?,style?,allowOverlap?,allowOutOfBounds?,expectedStateHash?}` 局部集合替换；`set_subtitle_style {segIds,style,expectedStateHash?}` 批量样式补丁。所有路径必须为已存在文件的绝对路径。
- R4 原生转场 3 类（真实 `<transition id="..." ref="..." duration="..."/>` 节点，位于左侧 `<video>` 直接子节点，不增加主轨总时长）：`add_transition {leftSegId,rightSegId,platformResourceId,resourceType?,keyword?,durationMs,expectedStateHash}`；`update_transition {leftSegId,rightSegId,durationMs?,platformResourceId?,resourceType?,keyword?,expectedDurationMs?,expectedPlatformResourceId?,expectedStateHash}`；`remove_transition {leftSegId,rightSegId,expectedDurationMs?,expectedPlatformResourceId?,expectedStateHash}`。`platformResourceId` 必须为字符串（严禁数字以防 19 位精度丢失）。批次内按 `(type, platformResourceId)` 去重绑定；**R5-0.1/0.2 已加固**：已有工程上的 R4/R5 写操作**强制**请求级唯一非空 `expectedStateHash`（缺失/空/冲突/manifest 冒用/过期均 0 写入拒绝），提交后完整核验左右真实身份/顺序/资源映射/按帧率容差时长并在回读异常时返回 `persisted:true`。剪映 12.1 打开 30fps 草稿时会将 `500ms` 对齐为 `466.666ms`（14 帧、13 过渡帧）、`350ms` 对齐为 `333.333ms`（10 帧、9 过渡帧），且付费/VIP 转场（如 `淡入淡出` `7647472397662063914`）导出返回 `export_cancelled`。
- R5 原生调色、滤镜与特效 9 类（请求级唯一非空 `expectedStateHash` 必填；独立 `<adjustment>` 只读保留）：
  - 调色 3 类：`set_adjustments {segIds,patch,expectedStateHash}`、`reset_adjustments {segIds,fields,expectedStateHash}`、`copy_adjustments {sourceSegId,targetSegIds,fields,missingFieldPolicy?,expectedStateHash}`。支持 12 个有符号字段（`-50..50`：`brightness`/`contrast`/`saturation`/`color_temperature`/`highlight`/`shadow`/`white`/`black`/`hue`/`natural_saturation`/`light_sensation`/`vignetting`）与 4 个无符号细节字段（`0..100`：`clarity`/`sharpening`/`fade`/`particle`），兼容视频及图片节点，显式保留嵌套 `<hsl>`；`exposure` 无官方 XML 映射，显式以 `UNSUPPORTED_ADJUST_FIELD` 拒绝。
  - 滤镜 3 类：`add_filter`、`update_filter`、`remove_filter`（区分 `scope:"clip"` 宿主子节点与 `scope:"range"` `<multi><filter>`，`intensity` 为 `0..100` 面板值；修改/删除滤镜保留 `<adjust>`/`<transition>`/`<hsl>`）。实测免费可导出：`默片`（`7127655037026848031`）、`复古`（`7102011933959785735`）；`黑白质感`（`7672046579385240870`）导出返回 `export_cancelled`。
  - 特效 3 类：`add_effect`、`update_effect`、`remove_effect`（禁用通用 `intensity`，仅接受绑定资源真实声明的 `sliderParams` 面板值；支持片段级 `<video><effect>` 可选 `<time start duration/>` 与独立 `<multi><effect apply_type="main|global">`）。**实测重要规则**：写入 `<slider_params>` 必须用**面板值**（如 `effects_adjust_blur: 50` 与手工 UI 导出误差 `0.0%`）；剪映 UI 手工保存的草稿在回读 XML 顶部可能携带 `<!-- lyra:effect-slider-values=engine;requires-resource-metadata -->`（引擎单位如 `0.5`），解析器自动标出 `sliderValueUnit:"engine"|"panel"` 与 `rawSliderParams`。剪映 12.1 中独立 `<multi><effect apply_type="main">` 与 `"global"` 实测均会模糊上层角标与标题，若需保持叠加层清晰须使用片段级 `<video><effect>`。实测免费可导出：`模糊`（`7399495140399746304`）、`像素画`（`7399494231573761315`）。

- R3/R4-A0/R6-0.5 素材管理与原生资源查询：三层只读关系查询 `listMaterials`（文件层/工程资源层/片段使用层及源区间并集，全稿建表后分页）、只读健康与内容去重 `auditMaterials`（默认 `quick` 仅 stat，`deep` 显式算 SHA-256 与 FFprobe，只报告不删除）、只读候选查找与计划 `planRelink`（限 `searchRoots`、`dryRun:true`）、显式字节一致改绑 `relinkMaterial`（R6-0.5 加固三元身份守卫：源指纹清单/活文件 + `projectId`/`timelineId` + 单一来源片段 + `searchRoots` + `expectedNewSha256` + `expectedStateHash`，全部 6 类负例零写入；剪映 12.1 改绑重分配新 UUID `segId` 并返回 `oldSegId`/`newSegId`/`segIdReassigned`）、无状态原生资源检索 `searchNativeResources`（校验 `ok`/`err_code`，自动脱敏签名 URL，显式标记疑似兜底 `fallbackSuspected`，`availabilityStatus` 恒为 `'unknown'`）与跨工作区精确绑定 `bindNativeResource`（移除 `|| assets[0]` 兜底，严格校验 `resource_id`/`lyra_resource`/`type`/`asset_id` 并交叉核对 `resource_map.json`）。
- R6-0 视觉与时间基准加固：
  - `UNSUPPORTED_EFFECT_SCOPE_ISOLATION`：剪映 12.1 原生 `edit/applyBlueprintTarget` 会在编译提交瞬间直接将独立 `<multi><effect apply_type="main">` 改写为 `"global"` 并模糊角标/叠加层；预检与提交均拒绝 `scope:"range", applyType:"main"`（零写入），提交后全字段回读校验 `applyType`/`sliderParams`/映射/时长并在异常时标出 `persisted:true`。
  - 片段级 `<video><effect><time start duration/>` 已实测为**相对片段起点偏移（clip-relative）**；分段片段级模糊可保持 `<image>` 角标误差 `≤0.33%`、原生 `<subtitle>` 误差 `≤0.83%`，但跨 `500ms` `叠化` 过渡柄窗口（约 12 帧）会混合未模糊的尾/头柄像素。
  - 真实工程时间基准：从工作区 `blueprint.json` 读取 `frame_rate_numerator` / `frame_rate_denominator`（实测 `60/1`、`25/1`、`30000/1001`），取消静默 30fps 默认。
- R6 工程归档、离线校验、幂等恢复与版本对比（`src/archive-{plan,store,verify,restore,compare}.mjs`）：
  - `planArchive`（只读 4 层依赖、去重、多时间线与空间预算，`quick`/`deep`）、`createArchive`（同卷暂存、SHA-256 流式校验、按内容去重存 `media/<sha8>/<sha256><ext>`、最后写 `COMPLETE` 原子发布，另保留只读 `project/native-backup/` 并在 `rebuild-spec.json` 记录 `supported_subset_rebuild`）、`verifyArchive`（纯离线零桥接依赖，拦截缺 `COMPLETE`/篡改/穿越/软链）、`planRestore`（只读冲突检查）、`restoreArchive`（5 阶段幂等/续作恢复：空草稿先 `rt.addVideo` 播种主轨、解码回读 `offset_x`/`offset_y` 百分比坐标还原绝对位置、保留字幕样式、重绑平台资源、执行独立性审计确认无旧路径/归档路径泄漏）、`compareArchive`（V1/V2 或源/恢复语义对比）。
  - 环境边界：L1 同机换目录/中文空格/双重路径隔离已验（M0 及 M1-base 通过，M1-edit 已落盘验证、导出待弹窗释放）；L2 临时 APFS `.dmg` 模拟卷（不同 `st_dev`）已恢复并卸载，物理外置盘未测；L3 无第二台 Mac，未测。

## Git 提交规范（硬规则）

- **后续每次修改源码（`src/`、`test/`、配置或文档）后，必须运行 `npm test` 验证通过，并及时执行 `git add` 与 `git commit` 提交到本地仓库**，禁止长期留存未提交的源码改动。
- 仅在用户明确要求时才执行 `git push`。
