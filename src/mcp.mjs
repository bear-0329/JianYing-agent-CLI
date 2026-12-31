#!/usr/bin/env node
// Thin, zero-dependency MCP (Model Context Protocol) stdio server exposing the
// stable NativeBridgeClient tools for real JianYing drafts and MP4 export.
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. stdout is reserved
// exclusively for JSON-RPC messages; diagnostics (if any) go to stderr.

import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlueprintKitError } from './errors.mjs';
import { NativeBridgeClient } from './native-bridge.mjs';
import {
  inspectDraft,
  preflightDraftOperations,
  listMaterials,
  auditMaterials,
  planRelink,
  relinkMaterial,
  searchNativeResources,
  planArchive,
  createArchive,
  verifyArchive,
  planRestore,
  restoreArchiveWorkflow,
  compareArchive,
  validateOperations,
  runDirectEditTask,
  runDirectCreateEditAndExport,
} from './external-workflow.mjs';
import { NATIVE_RESOURCE_TYPES } from './native-catalog.mjs';

export const SERVER_NAME = 'jianying-mcp';
export const SERVER_VERSION = '0.4.0';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const EXPORT_RESOLUTIONS = ['original', '480P', '720P', '1080P', '2K', '4K', '8K'];
export const EXPORT_FORMATS = ['MP4', 'MOV'];
export const EXPORT_FRAME_RATES = [23.976, 23.98, 24, 25, 29.97, 30, 50, 59.94, 60, 120];
export const EXPORT_OUTPUTS = ['video', 'audio', 'gif', 'subtitle'];

const SERVER_INSTRUCTIONS = [
  'JianYing Agent CLI MCP server (macOS + JianYing Pro 12 running).',
  'Tools operate on real JianYing drafts (11 tools): jianying_create_draft, jianying_inspect_draft, jianying_get_preview_state, jianying_edit_task,',
  'jianying_export, jianying_run_create_edit_and_export, jianying_list_materials, jianying_audit_materials, jianying_plan_relink, jianying_relink_material, jianying_search_native_resources.',
  'Use jianying_inspect_draft / jianying_list_materials (read-only, no UI switch, no writes) to read segments, material relations, segId locators, and canonical stateHash before targeted edits or relinks.',
  'Editing is done by YOUR agent: jianying_edit_task / jianying_run_create_edit_and_export apply 24 structured operation types',
  '(base 6 + R2 subtitles 6 + R4 transitions 3 + R5 color/filter/effect 9: set_adjustments, reset_adjustments, copy_adjustments, add_filter, update_filter, remove_filter, add_effect, update_effect, remove_effect) directly through the local native videoeditor-service runtime. They do NOT call',
  'POST /editor/task or the built-in Studio Agent and consume no JianYing agent credits or LLM quota.',
  'Direct editing and relinking require the target draft to be closed in the editor.',
  'All tool results are JSON text content: {ok:true,...} on success, or isError:true with {ok:false,code,message}.',
  'All file and output directory paths must be absolute. BlueprintKit/lyra-cli shadow tools are intentionally not exposed.',
].join(' ');

function s(description, extra = {}) {
  return { description, ...extra };
}

const PROJECT_ID_SCHEMA = s('剪映草稿 projectId（由 jianying_create_draft 或编辑器列表返回的字符串）。 / JianYing draft projectId string returned by jianying_create_draft or the editor project list.', { type: 'string', minLength: 1 });
const DIRECTORY_SCHEMA = s('导出目录的绝对路径（必须 / 开头，自动创建）。 / Absolute output directory path (must start with "/"; created if missing).', { type: 'string', minLength: 1, pattern: '^/' });
const ABS_FILE_SCHEMA = s('已存在文件的绝对路径（必须 / 开头）。 / Absolute path to an existing file (must start with "/").', { type: 'string', minLength: 1, pattern: '^/' });
const OPEN_AFTER_SCHEMA = s('编辑落盘后是否在剪映中打开该草稿并返回 preview 状态（默认 true）。 / Whether to open the edited draft in JianYing after committing, returning its preview state (default true).', { type: 'boolean', default: true });
const START_MS_SCHEMA = s('起始时间（毫秒，≥0，默认 0）。 / Start time in milliseconds (>=0, default 0).', { type: 'integer', minimum: 0, default: 0 });
const DURATION_MS_SCHEMA = s('持续时长（毫秒，>0，默认 3000）。 / Duration in milliseconds (>0, default 3000).', { type: 'integer', minimum: 1, default: 3000 });
const OPERATION_SCHEMA = {
  type: 'object',
  description: '单个结构化编辑操作，由外部 Agent 直接交给原生 videoeditor-service 运行时执行（不调用剪映内置 Studio Agent）。 / One structured edit operation executed directly by our native videoeditor-service runtime (no built-in Studio Agent).',
  oneOf: [
    {
      type: 'object',
      description: '显式设置草稿画布尺寸（如横屏 1920x1080 / 竖屏 1080x1920）。 / Set draft canvas width/height explicitly.',
      properties: {
        type: { type: 'string', const: 'set_canvas', description: '操作类型：set_canvas。 / Operation type: set_canvas.' },
        width: s('画布宽度像素（>=16）。 / Canvas width in pixels.', { type: 'integer', minimum: 16 }),
        height: s('画布高度像素（>=16）。 / Canvas height in pixels.', { type: 'integer', minimum: 16 }),
      },
      required: ['type', 'width', 'height'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '追加视频到主轨（首段自动建主轨，后续段按顺序追加到 <main> 末尾；可选 materialStartMs/durationMs）。 / Append a video to the main track sequentially (optional materialStartMs/durationMs).',
      properties: {
        type: { type: 'string', const: 'add_video', description: '操作类型：add_video。 / Operation type: add_video.' },
        path: ABS_FILE_SCHEMA,
        materialStartMs: s('可选：素材入点毫秒（默认 0）。 / Optional source material start offset in milliseconds (default 0).', { type: 'integer', minimum: 0 }),
        durationMs: DURATION_MS_SCHEMA,
      },
      required: ['type', 'path'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '添加独立音频轨到 multi 轨（支持淡入淡出与音量关键帧自动避让）。 / Add an independent audio track on multi with optional fades and volume keyframes.',
      properties: {
        type: { type: 'string', const: 'add_audio', description: '操作类型：add_audio。 / Operation type: add_audio.' },
        path: ABS_FILE_SCHEMA,
        startMs: START_MS_SCHEMA,
        durationMs: DURATION_MS_SCHEMA,
        materialStartMs: s('可选：音频素材入点毫秒（默认 0）。 / Optional audio source start offset in ms (default 0).', { type: 'integer', minimum: 0 }),
        volume: s('可选：音量 0-1000（100 为原声，22 为 22%）。 / Optional volume 0..1000.', { type: 'number', minimum: 0, maximum: 1000 }),
        fadeInMs: s('可选：淡入毫秒。 / Optional fade-in ms.', { type: 'integer', minimum: 0 }),
        fadeOutMs: s('可选：淡出毫秒。 / Optional fade-out ms.', { type: 'integer', minimum: 0 }),
        keyframes: {
          type: 'array',
          description: '可选：音量关键帧数组 [{timeMs, volume}]。 / Optional volume keyframes.',
          items: {
            type: 'object',
            properties: {
              timeMs: { type: 'integer', minimum: 0 },
              volume: { type: 'number', minimum: 0, maximum: 1000 },
            },
            required: ['timeMs', 'volume'],
            additionalProperties: false,
          },
        },
      },
      required: ['type', 'path'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '将图片/透明 PNG 叠加到 multi 轨（透明标题建议使用整画布 PNG，如 1080×1920）。 / Overlay an image or transparent PNG on the multi track (use a full-canvas transparent PNG such as 1080×1920 for titles).',
      properties: {
        type: { type: 'string', const: 'add_image', description: '操作类型：add_image。 / Operation type: add_image.' },
        path: ABS_FILE_SCHEMA,
        startMs: START_MS_SCHEMA,
        durationMs: DURATION_MS_SCHEMA,
        fadeInMs: s('可选：淡入毫秒（alpha 0→1 关键帧）。 / Optional alpha fade-in ms.', { type: 'integer', minimum: 0 }),
        fadeOutMs: s('可选：淡出毫秒（alpha 1→0 关键帧）。 / Optional alpha fade-out ms.', { type: 'integer', minimum: 0 }),
      },
      required: ['type', 'path'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '用绝对布局写入文字，避开 -100707 static-layout；原生会把定位归一化（如 y=0.32 → offset_y=16%）。 / Add text using the absolute-layout template that avoids -100707 static-layout; native readback normalizes placement (e.g. y=0.32 → offset_y=16%).',
      properties: {
        type: { type: 'string', const: 'add_text', description: '操作类型：add_text。 / Operation type: add_text.' },
        text: s('文字内容（非空字符串）。 / Text content (non-empty string).', { type: 'string', minLength: 1 }),
        startMs: START_MS_SCHEMA,
        durationMs: DURATION_MS_SCHEMA,
        size: s('字号（可选，默认 12）。 / Font size (optional, default 12).', { type: 'number', exclusiveMinimum: 0, default: 12 }),
        color: s('颜色（#RRGGBB，可选，默认 #FFFFFF）。 / Color hex string (optional, default #FFFFFF).', { type: 'string', minLength: 1, default: '#FFFFFF' }),
        bold: s('是否加粗（可选，默认 true）。 / Bold flag (optional, default true).', { type: 'boolean', default: true }),
        x: s('绝对布局 x（可选，默认 0）。 / Absolute-layout x (optional, default 0).', { type: 'number', default: 0 }),
        y: s('绝对布局 y（可选，默认 0.32；原生归一化为 offset_y 百分比）。 / Absolute-layout y (optional, default 0.32; normalized to percent offset_y).', { type: 'number', default: 0.32 }),
        scale: s('缩放（可选，默认 1）。 / Scale (optional, default 1).', { type: 'number', exclusiveMinimum: 0, default: 1 }),
        rotation: s('旋转角（可选，默认 0）。 / Rotation in degrees (optional, default 0).', { type: 'number', default: 0 }),
      },
      required: ['type', 'text'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '定点修改单条已有普通文字（仅支持单一 sub 的 <text>，拒绝模板/多 sub 富文本/字幕）。 / In-place text update for one existing plain single-sub <text> segment.',
      properties: {
        type: { type: 'string', const: 'update_text', description: '操作类型：update_text。 / Operation type: update_text.' },
        target: {
          type: 'object',
          description: '目标定位凭据（优先 segId，或 xmlId，或唯一 text）。 / Target locator (prefer segId, or xmlId, or unique text).',
          properties: {
            segId: s('持久片段 UUID（来自 inspectDraft / id_map.json）。 / Stable segment UUID.', { type: 'string', minLength: 1 }),
            xmlId: s('当前工作区 XML 节点 id。 / Current workspace XML node id.', { type: 'string', minLength: 1 }),
            text: s('仅当全文唯一时按旧文案匹配；多条同名会拒绝。 / Exact text match (rejected if ambiguous).', { type: 'string', minLength: 1 }),
          },
          additionalProperties: false,
        },
        expectedText: s('可选：期望的旧文案，不符时拒绝写入。 / Optional expected current text for optimistic check.', { type: 'string' }),
        newText: s('替换后的新文案（非空字符串）。 / Replacement text (non-empty string).', { type: 'string', minLength: 1 }),
        expectedStateHash: s('可选：上次只读查询的工程状态摘要（不符时抛 DRAFT_STATE_STALE）。 / Optional stateHash from inspectDraft to guard against concurrent edits.', { type: 'string', minLength: 1 }),
      },
      required: ['type', 'target', 'newText'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '批量导入原生 <subtitle> 字幕集合（srtText 或 cues 二选一；默认拒绝重复与重叠）。 / Import a collection of native <subtitle> cues (either srtText or cues).',
      properties: {
        type: { type: 'string', const: 'import_subtitles', description: '操作类型：import_subtitles。 / Operation type: import_subtitles.' },
        srtText: s('UTF-8 SRT 文本（与 cues 二选一）。 / Inline UTF-8 SRT string (mutually exclusive with cues).', { type: 'string', minLength: 1 }),
        cues: {
          type: 'array',
          description: '结构化字幕数组（与 srtText 二选一）。 / Structured cues array (mutually exclusive with srtText).',
          items: {
            type: 'object',
            properties: {
              startMs: { type: 'integer', minimum: 0 },
              endMs: { type: 'integer', minimum: 1 },
              durationMs: { type: 'integer', minimum: 1 },
              text: { type: 'string', minLength: 1 },
              sourceIndex: { type: 'integer', minimum: 1 },
            },
            required: ['startMs', 'text'],
            additionalProperties: false,
          },
          minItems: 1,
        },
        expectedStateHash: s('上次查询的主草稿摘要 stateHash。 / Expected canonical draft stateHash.', { type: 'string', minLength: 1 }),
        style: s('可选：导入字幕的统一原生样式补丁。 / Optional subtitle style object.', { type: 'object' }),
        onDuplicate: s('完全重复策略：reject（默认）或 skip（零写入跳过）。 / Duplicate policy: reject or skip.', { type: 'string', enum: ['reject', 'skip'], default: 'reject' }),
        allowOverlap: s('可选：允许重叠（默认 false）。 / Allow overlapping intervals.', { type: 'boolean', default: false }),
        allowOutOfBounds: s('可选：允许超出主轨时长（默认 false）。 / Allow endMs beyond main track duration.', { type: 'boolean', default: false }),
      },
      required: ['type'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '按 segId 定点修改单条原生字幕的文案或起止时间。 / Targeted in-place update of a single native <subtitle> cue.',
      properties: {
        type: { type: 'string', const: 'update_subtitle' },
        target: {
          type: 'object',
          properties: {
            segId: { type: 'string', minLength: 1 },
            xmlId: { type: 'string', minLength: 1 },
          },
          additionalProperties: false,
        },
        text: { type: 'string', minLength: 1 },
        startMs: { type: 'integer', minimum: 0 },
        endMs: { type: 'integer', minimum: 1 },
        expectedText: { type: 'string' },
        expectedStartMs: { type: 'integer', minimum: 0 },
        expectedEndMs: { type: 'integer', minimum: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
        allowOverlap: { type: 'boolean' },
        allowOutOfBounds: { type: 'boolean' },
      },
      required: ['type', 'target'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '按 segIds 选区批量平移原生字幕时间（保持持续时长和选区内间隔）。 / Shift selected native subtitles by signed offsetMs.',
      properties: {
        type: { type: 'string', const: 'shift_subtitles' },
        segIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        offsetMs: { type: 'integer' },
        expectedStateHash: { type: 'string', minLength: 1 },
        allowOverlap: { type: 'boolean' },
        allowOutOfBounds: { type: 'boolean' },
      },
      required: ['type', 'segIds', 'offsetMs'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '按 segIds 删除显式选中的原生字幕（不收缩主轨或影响其他轨道）。 / Delete explicitly selected native subtitles.',
      properties: {
        type: { type: 'string', const: 'delete_subtitles' },
        segIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'segIds'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '按 segIds 局部替换一组原生字幕为新的 srtText 或 cues。 / Replace selected native subtitles with new cues or srtText.',
      properties: {
        type: { type: 'string', const: 'replace_subtitles' },
        segIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        srtText: { type: 'string', minLength: 1 },
        cues: { type: 'array', items: { type: 'object' }, minItems: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
        style: { type: 'object' },
        allowOverlap: { type: 'boolean' },
        allowOutOfBounds: { type: 'boolean' },
      },
      required: ['type', 'segIds'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '对选中的原生字幕应用样式补丁（字号/颜色/粗体/对齐/纵向位置/描边/阴影/背景/换行边界等）。 / Patch style attributes on selected native subtitles.',
      properties: {
        type: { type: 'string', const: 'set_subtitle_style' },
        segIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        style: { type: 'object' },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'segIds', 'style'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '在主轨两个相邻视频片段切点处添加原生 <transition> 转场（同批次按平台资源 ID 去重绑定）。 / Add a native <transition> at an adjacent main-track video cutpoint.',
      properties: {
        type: { type: 'string', const: 'add_transition' },
        leftSegId: s('左侧相邻视频片段 segId。 / Left adjacent video segId.', { type: 'string', minLength: 1 }),
        rightSegId: s('右侧相邻视频片段 segId。 / Right adjacent video segId.', { type: 'string', minLength: 1 }),
        platformResourceId: s('19 位平台资源 ID 字符串（严禁数字）。 / Exact platform resource_id string.', { type: 'string', minLength: 1 }),
        resourceType: s('可选：资源类型（仅支持 "transition"）。 / Optional resource type ("transition").', { type: 'string', enum: ['transition'] }),
        keyword: s('可选：资源标题/关键词提示。 / Optional resource keyword/title hint.', { type: 'string' }),
        durationMs: s('转场时长（正整数毫秒；剪映可能按帧率对齐）。 / Positive integer duration in ms.', { type: 'integer', minimum: 1 }),
        expectedStateHash: s('可选：期望的 canonical draft stateHash。 / Optional expected stateHash.', { type: 'string', minLength: 1 }),
      },
      required: ['type', 'leftSegId', 'rightSegId', 'platformResourceId', 'durationMs'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '修改主轨切点处已有原生 <transition> 转场的时长和/或资源。 / Update duration and/or resource of an existing native <transition>.',
      properties: {
        type: { type: 'string', const: 'update_transition' },
        leftSegId: { type: 'string', minLength: 1 },
        rightSegId: { type: 'string', minLength: 1 },
        durationMs: { type: 'integer', minimum: 1 },
        platformResourceId: { type: 'string', minLength: 1 },
        resourceType: { type: 'string', enum: ['transition'] },
        keyword: { type: 'string' },
        expectedDurationMs: { type: 'number', exclusiveMinimum: 0 },
        expectedPlatformResourceId: { type: 'string', minLength: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'leftSegId', 'rightSegId'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '删除主轨切点处已有原生 <transition> 转场，恢复硬切。 / Remove an existing native <transition> (restore hard cut).',
      properties: {
        type: { type: 'string', const: 'remove_transition' },
        leftSegId: { type: 'string', minLength: 1 },
        rightSegId: { type: 'string', minLength: 1 },
        expectedDurationMs: { type: 'number', exclusiveMinimum: 0 },
        expectedPlatformResourceId: { type: 'string', minLength: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'leftSegId', 'rightSegId'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '修改视频/图片片段的原生基础调色（<adjust>；省略保留，0 显式写入，不支持 exposure）。 / Patch basic color <adjust> fields on video/image segments.',
      properties: {
        type: { type: 'string', const: 'set_adjustments' },
        segIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        patch: { type: 'object' },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'segIds', 'patch'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '将指定基础调色字段清零（保留未选字段和 <hsl>）。 / Reset specific <adjust> fields to 0 without erasing other fields or <hsl>.',
      properties: {
        type: { type: 'string', const: 'reset_adjustments' },
        segIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        fields: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'segIds', 'fields'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '复制源片段指定基础调色字段到目标片段列表。 / Copy whitelisted <adjust> fields from sourceSegId to targetSegIds.',
      properties: {
        type: { type: 'string', const: 'copy_adjustments' },
        sourceSegId: { type: 'string', minLength: 1 },
        targetSegIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        fields: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        missingFieldPolicy: { type: 'string', enum: ['preserve', 'reset'] },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'sourceSegId', 'targetSegIds', 'fields'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '添加原生滤镜（片段局部 clip 或独立时间段 range）。 / Add native <filter> (clip-local or standalone range).',
      properties: {
        type: { type: 'string', const: 'add_filter' },
        scope: { type: 'string', enum: ['clip', 'range'] },
        hostSegId: { type: 'string', minLength: 1 },
        startMs: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 1 },
        platformResourceId: { type: 'string', minLength: 1 },
        keyword: { type: 'string' },
        intensity: { type: 'number', minimum: 0, maximum: 100 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'platformResourceId'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '修改已有原生滤镜强度、时间范围或资源。 / Update existing native <filter>.',
      properties: {
        type: { type: 'string', const: 'update_filter' },
        scope: { type: 'string', enum: ['clip', 'range'] },
        hostSegId: { type: 'string', minLength: 1 },
        segId: { type: 'string', minLength: 1 },
        platformResourceId: { type: 'string', minLength: 1 },
        expectedPlatformResourceId: { type: 'string', minLength: 1 },
        keyword: { type: 'string' },
        intensity: { type: 'number', minimum: 0, maximum: 100 },
        startMs: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '移除已有原生滤镜。 / Remove existing native <filter>.',
      properties: {
        type: { type: 'string', const: 'remove_filter' },
        scope: { type: 'string', enum: ['clip', 'range'] },
        hostSegId: { type: 'string', minLength: 1 },
        segId: { type: 'string', minLength: 1 },
        expectedPlatformResourceId: { type: 'string', minLength: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '添加原生画面特效（仅接受对应资源声明的 sliderParams，不接受通用 intensity）。 / Add native <effect> with declared sliderParams only.',
      properties: {
        type: { type: 'string', const: 'add_effect' },
        scope: { type: 'string', enum: ['clip', 'range'] },
        hostSegId: { type: 'string', minLength: 1 },
        startMs: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 1 },
        applyType: { type: 'string', enum: ['global'] },
        platformResourceId: { type: 'string', minLength: 1 },
        keyword: { type: 'string' },
        sliderParams: { type: 'object' },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type', 'platformResourceId'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '修改已有原生画面特效的滑杆、时间或范围。 / Update existing native <effect>.',
      properties: {
        type: { type: 'string', const: 'update_effect' },
        scope: { type: 'string', enum: ['clip', 'range'] },
        hostSegId: { type: 'string', minLength: 1 },
        segId: { type: 'string', minLength: 1 },
        platformResourceId: { type: 'string', minLength: 1 },
        expectedPlatformResourceId: { type: 'string', minLength: 1 },
        keyword: { type: 'string' },
        sliderParams: { type: 'object' },
        startMs: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 1 },
        applyType: { type: 'string', enum: ['global'] },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type'],
      additionalProperties: false,
    },
    {
      type: 'object',
      description: '移除已有原生画面特效。 / Remove existing native <effect>.',
      properties: {
        type: { type: 'string', const: 'remove_effect' },
        scope: { type: 'string', enum: ['clip', 'range'] },
        hostSegId: { type: 'string', minLength: 1 },
        segId: { type: 'string', minLength: 1 },
        expectedPlatformResourceId: { type: 'string', minLength: 1 },
        expectedStateHash: { type: 'string', minLength: 1 },
      },
      required: ['type'],
      additionalProperties: false,
    },
  ],
};
const OPERATIONS_SCHEMA = {
  type: 'array',
  description: '按顺序执行的结构化编辑操作（1–200 项，共 24 类：基础 6 + 字幕 6 + 转场 3 + R5 调色/滤镜/特效 9；转场/视觉写入要求同批唯一 expectedStateHash）。 / Ordered structured edit operations (1–200 items across 24 types).',
  items: OPERATION_SCHEMA,
  minItems: 1,
  maxItems: 200,
};
const EXPORT_COMMON_PROPERTIES = {
  title: s('导出文件名（不含扩展名，≤180 字符，不能含 <>:"/\\|?* 或首尾点/空格）。 / Export title without extension (<=180 chars; no <>:"/\\|?*).', { type: 'string', minLength: 1, maxLength: 180 }),
  resolution: s('导出分辨率。 / Export resolution.', { type: 'string', enum: EXPORT_RESOLUTIONS }),
  format: s('导出格式，默认 MP4。 / Export container format; defaults to MP4.', { type: 'string', enum: EXPORT_FORMATS, default: 'MP4' }),
  frameRate: s('导出帧率（可选，透传原生导出）。 / Export frame rate (optional; passed to native export).', { type: 'number', enum: EXPORT_FRAME_RATES }),
  outputs: s('输出产物类型，非空且不重复，默认 ["video"]。 / Non-empty unique output kinds; defaults to ["video"].', { type: 'array', items: { type: 'string', enum: EXPORT_OUTPUTS }, minItems: 1, maxItems: 4, uniqueItems: true, default: ['video'] }),
};
const POLL_MS_SCHEMA = s('轮询间隔毫秒（可选）。 / Polling interval in milliseconds (optional).', { type: 'integer', minimum: 1 });
const TIMEOUT_MS_SCHEMA = s('导出轮询超时毫秒（可选）。 / Export polling timeout in milliseconds (optional).', { type: 'integer', minimum: 1 });

// ---------------------------------------------------------------------------
// Argument validation (keeps tool failures structured even if a client skips
// inputSchema validation)
// ---------------------------------------------------------------------------

function invalidArguments(message) {
  return new BlueprintKitError('INVALID_ARGUMENTS', message);
}

function assertArgsObject(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalidArguments('arguments must be a JSON object');
}

function rejectUnknownArguments(args, allowed) {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length) throw invalidArguments(`unknown argument(s): ${unknown.join(', ')}`);
}

function requireString(args, key) {
  if (typeof args[key] !== 'string' || !args[key].trim()) throw invalidArguments(`"${key}" is required and must be a non-empty string`);
  return args[key];
}

function optionalString(args, key) {
  if (args[key] === undefined) return undefined;
  if (typeof args[key] !== 'string' || !args[key].trim()) throw invalidArguments(`"${key}" must be a non-empty string when provided`);
  return args[key];
}

function optionalBoolean(args, key) {
  if (args[key] === undefined) return undefined;
  if (typeof args[key] !== 'boolean') throw invalidArguments(`"${key}" must be a boolean`);
  return args[key];
}

function optionalInteger(args, key, { min = 1 } = {}) {
  if (args[key] === undefined) return undefined;
  if (!Number.isInteger(args[key]) || args[key] < min) throw invalidArguments(`"${key}" must be an integer >= ${min}`);
  return args[key];
}

function optionalEnum(args, key, allowed, { label = key } = {}) {
  if (args[key] === undefined) return undefined;
  if (!allowed.includes(args[key])) throw invalidArguments(`"${label}" must be one of: ${allowed.join(', ')}`);
  return args[key];
}

function optionalOutputs(args) {
  const value = args.outputs;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > EXPORT_OUTPUTS.length || new Set(value).size !== value.length || value.some((v) => !EXPORT_OUTPUTS.includes(v))) {
    throw invalidArguments(`"outputs" must be a non-empty unique subset of: ${EXPORT_OUTPUTS.join(', ')}`);
  }
  return value;
}

function requireAbsolutePath(args, key) {
  const value = requireString(args, key);
  if (!isAbsolute(value)) throw invalidArguments(`"${key}" must be an absolute path starting with "/"`);
  return value;
}

function normalizeOperationsArgument(value) {
  try {
    return validateOperations(value);
  } catch (error) {
    if (error instanceof BlueprintKitError && error.code === 'INVALID_OPERATIONS') throw invalidArguments(error.message);
    throw error;
  }
}

function mapToolArgumentError(error) {
  if (error instanceof BlueprintKitError && [
    'INVALID_OPERATIONS', 'INVALID_EXPORT_OPTIONS', 'INVALID_DRAFT_NAME', 'INVALID_DRAFT_ID',
    'INVALID_PROJECT_ID', 'INVALID_OPTIONS', 'DRAFT_DIRECTORY_INVALID', 'INVALID_SUBTITLE_STYLE',
    'INVALID_SRT', 'INVALID_SRT_ENCODING', 'INVALID_SRT_TIMECODE', 'INVALID_SRT_DURATION',
    'INVALID_SRT_TEXT', 'INVALID_SRT_FORMAT_TAG', 'INVALID_SRT_DUPLICATE_INDEX',
    'SRT_OUT_OF_ORDER', 'SRT_OVERLAP',
  ].includes(error.code)) {
    return invalidArguments(error.message);
  }
  return error;
}

function readExportOptions(args) {
  return {
    directory: requireAbsolutePath(args, 'directory'),
    title: optionalString(args, 'title'),
    resolution: optionalEnum(args, 'resolution', EXPORT_RESOLUTIONS),
    format: optionalEnum(args, 'format', EXPORT_FORMATS) ?? 'MP4',
    frameRate: optionalEnum(args, 'frameRate', EXPORT_FRAME_RATES),
    outputs: optionalOutputs(args) ?? ['video'],
  };
}

// ---------------------------------------------------------------------------
// Tool definitions (only stable NativeBridgeClient operations on real drafts)
// ---------------------------------------------------------------------------

export const TOOL_DEFINITIONS = [
  {
    name: 'jianying_create_draft',
    description: '新建一个空的剪映草稿（不打开编辑器），返回 projectId。后续用 jianying_edit_task（传入 operations）由你的 Agent 直接编辑，避免使用内置 Studio Agent。 / Create a new empty JianYing draft via the native bridge (POST /editor/project/create) without opening it; returns {projectId, name, status, draftId}. Use jianying_edit_task with structured operations next; this does not invoke the built-in Studio Agent. Requires macOS and a running JianYing Pro app.',
    inputSchema: {
      type: 'object',
      properties: {
        name: s('新草稿名称（非空字符串）。 / Name of the new draft (non-empty string).', { type: 'string', minLength: 1 }),
        draftId: s('可选：调用方提供的草稿 ID（建议 UUID）；省略时自动生成。 / Optional caller-supplied draft ID (UUID recommended); generated when omitted.', { type: 'string', minLength: 1 }),
        timeoutMs: s('创建请求超时毫秒（可选，默认 30000）。 / Create request timeout in milliseconds (optional, default 30000).', { type: 'integer', minimum: 1 }),
      },
      required: ['name'],
      additionalProperties: false,
    },
    async handler(args, client) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['name', 'draftId', 'timeoutMs']);
      const name = requireString(args, 'name');
      const draftId = optionalString(args, 'draftId');
      const timeoutMs = optionalInteger(args, 'timeoutMs');
      return client.createDraft({ name, draftId, timeoutMs });
    },
  },
  {
    name: 'jianying_inspect_draft',
    description: '只读查询真实剪映草稿的画布、时长、素材引用、片段结构（含 segId/xmlId/起止时间/文案与原生字幕）及当前主草稿内容摘要 stateHash。支持只看字幕、时间过滤与分页；零写入、不打开或切换剪映 UI。 / Read-only inspection of a real JianYing draft with optional subtitle filter and pagination. Performs zero writes and never opens or switches the JianYing UI.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        onlySubtitles: s('可选：仅返回原生 <subtitle> 片段（默认 false）。 / Return only native <subtitle> segments.', { type: 'boolean', default: false }),
        startMs: s('可选：过滤时间下界毫秒。 / Optional filter start time ms.', { type: 'integer', minimum: 0 }),
        endMs: s('可选：过滤时间上界毫秒。 / Optional filter end time ms.', { type: 'integer', minimum: 1 }),
        offset: s('可选：分页起始偏移（默认 0）。 / Pagination offset.', { type: 'integer', minimum: 0, default: 0 }),
        limit: s('可选：单页最多返回片段数。 / Pagination page size.', { type: 'integer', minimum: 1, maximum: 500 }),
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'onlySubtitles', 'startMs', 'endMs', 'offset', 'limit']);
      const projectId = requireString(args, 'projectId');
      const onlySubtitles = optionalBoolean(args, 'onlySubtitles');
      const startMs = optionalInteger(args, 'startMs', { min: 0 });
      const endMs = optionalInteger(args, 'endMs', { min: 1 });
      const offset = optionalInteger(args, 'offset', { min: 0 });
      const limit = optionalInteger(args, 'limit', { min: 1 });
      if (limit !== undefined && limit > 500) throw invalidArguments('"limit" must be <= 500');
      try {
        return await inspectDraft({
          projectId,
          onlySubtitles: Boolean(onlySubtitles),
          startMs,
          endMs,
          offset: offset ?? 0,
          limit,
          bridge: client,
          runtimeFactory: context.runtimeFactory,
          runtimeOptions: context.runtimeOptions,
          draftsRoot: context.workflowOptions?.draftsRoot,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  {
    name: 'jianying_get_preview_state',
    description: '读取当前剪映编辑器状态与 preview.durationUs（0 表示时间线为空）。 / Read the current editor state and preview.durationUs via the native bridge. durationUs === 0 means the timeline is empty and export would be rejected. Optionally verify that a specific projectId is currently open.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: s('可选：要求当前编辑器已打开并 ready 的 projectId；不匹配或未就绪会返回 PROJECT_NOT_OPEN。 / Optional projectId that must be currently open and ready; otherwise PROJECT_NOT_OPEN is returned.', { type: 'string', minLength: 1 }),
      },
      additionalProperties: false,
    },
    async handler(args, client) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId']);
      const projectId = optionalString(args, 'projectId');
      return projectId === undefined ? client.getPreviewState() : client.getPreviewState({ projectId });
    },
  },
  {
    name: 'jianying_edit_task',
    description: '【外部 Agent 直接编辑；不调用剪映内置 Studio Agent，不消耗 Agent 积分/模型】用原生 videoeditor-service 运行时把结构化编辑操作（add_video / add_image / add_text）直接落盘到真实草稿；要求目标草稿当前未在剪映编辑器中打开，完成后可选打开草稿并返回 preview 状态。 / Direct external-agent editing of a real draft via the native videoeditor-service runtime (NOT the built-in Studio Agent; no LLM/credits). Applies structured operations (add_video / add_image / add_text) to a draft that is currently closed in the editor, then optionally opens it and returns its preview state. Returns {projectId, draftDir, edit, opened, preview}.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        operations: OPERATIONS_SCHEMA,
        openAfter: OPEN_AFTER_SCHEMA,
        dryRun: s('可选：仅执行只读预检规划（0 apply / 0 write / 0 mirror，不打开 UI），默认 false。 / Read-only preflight dry-run without writing or opening UI (default false).', { type: 'boolean', default: false }),
      },
      required: ['projectId', 'operations'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'operations', 'openAfter', 'dryRun']);
      const projectId = requireString(args, 'projectId');
      const operations = normalizeOperationsArgument(args.operations);
      const openAfter = optionalBoolean(args, 'openAfter');
      const dryRun = optionalBoolean(args, 'dryRun');
      try {
        if (dryRun === true) {
          return await preflightDraftOperations({
            projectId, operations, bridge: client,
            runtimeFactory: context.runtimeFactory, runtimeOptions: context.runtimeOptions,
            draftsRoot: context.workflowOptions?.draftsRoot,
          });
        }
        return await runDirectEditTask({
          projectId, operations, openAfter: openAfter !== false, bridge: client,
          runtimeFactory: context.runtimeFactory, runtimeOptions: context.runtimeOptions,
          draftsRoot: context.workflowOptions?.draftsRoot,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  {
    name: 'jianying_export',
    description: '检查目标草稿的时间线非空（preview.durationUs > 0）后，通过原生桥 start_export 导出 MP4 并轮询 export_status 直到完成。草稿必须已在剪映编辑器中打开。 / Export the currently opened draft via the native bridge after verifying a non-empty timeline: POST /editor/control start_export then poll export_status until terminal. Returns {started, result}; empty timelines fail with EMPTY_TIMELINE instead of calling start_export.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        directory: DIRECTORY_SCHEMA,
        ...EXPORT_COMMON_PROPERTIES,
        timeoutMs: TIMEOUT_MS_SCHEMA,
        pollMs: POLL_MS_SCHEMA,
      },
      required: ['projectId', 'directory'],
      additionalProperties: false,
    },
    async handler(args, client) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'directory', 'title', 'resolution', 'format', 'frameRate', 'outputs', 'timeoutMs', 'pollMs']);
      const projectId = requireString(args, 'projectId');
      const exportOptions = readExportOptions(args);
      const timeoutMs = optionalInteger(args, 'timeoutMs');
      const pollMs = optionalInteger(args, 'pollMs');
      return client.startExport({
        projectId,
        directory: exportOptions.directory,
        title: exportOptions.title,
        resolution: exportOptions.resolution,
        format: exportOptions.format,
        frameRate: exportOptions.frameRate,
        outputs: exportOptions.outputs,
        timeoutMs,
        pollMs,
      });
    },
  },
  {
    name: 'jianying_run_create_edit_and_export',
    description: '【外部 Agent 一站式；不调用剪映内置 Studio Agent，不消耗 Agent 积分/模型】新建草稿 → 原生 videoeditor-service 运行时直接应用结构化编辑操作并落盘 → 在剪映中打开 → 校验 preview.durationUs > 0 → 导出 MP4 并轮询完成。 / One-call external-agent pipeline: create a new draft, apply structured operations (add_video / add_image / add_text) directly via the native videoeditor-service runtime (no built-in agent/credits), open it in JianYing, verify a non-empty timeline, then export MP4 and wait for completion. Returns {created, projectId, draftDir, edit, opened, preview, export, elapsedMs}.',
    inputSchema: {
      type: 'object',
      properties: {
        name: s('新草稿名称（非空字符串）。 / Name of the new draft (non-empty string).', { type: 'string', minLength: 1 }),
        draftId: s('可选：调用方提供的草稿 ID（建议 UUID）；省略时自动生成。 / Optional caller-supplied draft ID (UUID recommended); generated when omitted.', { type: 'string', minLength: 1 }),
        operations: OPERATIONS_SCHEMA,
        directory: DIRECTORY_SCHEMA,
        ...EXPORT_COMMON_PROPERTIES,
      },
      required: ['name', 'operations', 'directory'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['name', 'draftId', 'operations', 'directory', 'title', 'resolution', 'format', 'frameRate', 'outputs']);
      const name = requireString(args, 'name');
      const draftId = optionalString(args, 'draftId');
      const operations = normalizeOperationsArgument(args.operations);
      const exportOptions = readExportOptions(args);
      try {
        return await runDirectCreateEditAndExport({
          name, draftId, operations, exportOptions, bridge: client,
          runtimeFactory: context.runtimeFactory, runtimeOptions: context.runtimeOptions,
          draftsRoot: context.workflowOptions?.draftsRoot,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  {
    name: 'jianying_list_materials',
    description: '只读查询真实草稿的三层素材关系（本地文件层、工程资源层、时间线片段使用层及源区间并集），支持按类别/状态/文件路径/assetRef/segId 过滤与分页；零写入、不切换剪映 UI。 / Read-only 3-layer material inventory (files, resources, usages & source interval unions) with filtering and pagination. Performs zero writes and never opens/switches JianYing UI.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        view: s('返回视图（all|files|resources|usages，默认 all）。 / Inventory view.', { type: 'string', enum: ['all', 'files', 'resources', 'usages'], default: 'all' }),
        kind: s('可选：按素材类别过滤（video|image|audio|transition|filter|effect|font|template|other）。 / Filter by normalized kind.', { type: 'string', minLength: 1 }),
        status: s('可选：按引用状态过滤（referenced|unreferenced）。 / Filter by reference status.', { type: 'string', enum: ['referenced', 'unreferenced'] }),
        filePath: s('可选：按绝对本地文件路径查询关联片段与源区间。 / Filter by absolute local file path.', { type: 'string', pattern: '^/' }),
        assetRef: s('可选：按工作区 assetRef 过滤。 / Filter by workspace assetRef.', { type: 'string', minLength: 1 }),
        segId: s('可选：按片段 segId 过滤。 / Filter by segment segId.', { type: 'string', minLength: 1 }),
        offset: s('可选：分页起始偏移（默认 0）。 / Pagination offset.', { type: 'integer', minimum: 0, default: 0 }),
        limit: s('可选：单页最多返回条数（1–500）。 / Page size (1–500).', { type: 'integer', minimum: 1, maximum: 500 }),
        expectedStateHash: s('可选：跨页一致性校验摘要；变化时返回 staleStateWarning。 / Optional stateHash to detect draft drift across pages.', { type: 'string', minLength: 1 }),
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'view', 'kind', 'status', 'filePath', 'assetRef', 'segId', 'offset', 'limit', 'expectedStateHash']);
      const projectId = requireString(args, 'projectId');
      const view = optionalEnum(args, 'view', ['all', 'files', 'resources', 'usages']) ?? 'all';
      const kind = optionalString(args, 'kind');
      const status = optionalEnum(args, 'status', ['referenced', 'unreferenced']);
      const filePath = args.filePath !== undefined ? requireAbsolutePath(args, 'filePath') : undefined;
      const assetRef = optionalString(args, 'assetRef');
      const segId = optionalString(args, 'segId');
      const offset = optionalInteger(args, 'offset', { min: 0 }) ?? 0;
      const limit = optionalInteger(args, 'limit', { min: 1 });
      if (limit !== undefined && limit > 500) throw invalidArguments('"limit" must be <= 500');
      const expectedStateHash = optionalString(args, 'expectedStateHash');
      try {
        return await listMaterials({
          projectId, view, kind, status, filePath, assetRef, segId, offset, limit, expectedStateHash,
          bridge: client,
          runtimeFactory: context.runtimeFactory,
          runtimeOptions: context.runtimeOptions,
          draftsRoot: context.workflowOptions?.draftsRoot,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  {
    name: 'jianying_audit_materials',
    description: '只读检查草稿素材健康状态（可读/缺失/无权限/卷离线/内容变化/未解析引用）与重复内容分析。默认 quick 模式仅做 stat，不计算大视频摘要；显式传 mode="deep" 才执行 SHA-256 与 FFprobe。只报告，不删除或移动任何文件。 / Read-only material health & deduplication audit. Quick mode (default) is stat-only; deep mode computes SHA-256 + FFprobe. Never deletes or moves files.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        mode: s('扫描模式：quick（默认，仅 stat）或 deep（显式计算 SHA-256 + FFprobe）。 / Scan mode: quick (default) or deep.', { type: 'string', enum: ['quick', 'deep'], default: 'quick' }),
        baselineManifest: s('可选：上次导出的素材清单对象，用于增量缓存与内容变化比对。 / Optional baseline manifest object for incremental cache & change detection.', { type: 'object' }),
        forceRehash: s('可选：deep 模式下强制重新计算摘要（默认 false）。 / Force rehash in deep mode.', { type: 'boolean', default: false }),
        skipFfprobe: s('可选：deep 模式下跳过 FFprobe（默认 false）。 / Skip FFprobe in deep mode.', { type: 'boolean', default: false }),
        concurrency: s('可选：并发探测上限（1–16，默认 4）。 / Max concurrent file probes (1–16).', { type: 'integer', minimum: 1, maximum: 16, default: 4 }),
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'mode', 'baselineManifest', 'forceRehash', 'skipFfprobe', 'concurrency']);
      const projectId = requireString(args, 'projectId');
      const mode = optionalEnum(args, 'mode', ['quick', 'deep']) ?? 'quick';
      const forceRehash = optionalBoolean(args, 'forceRehash') ?? false;
      const skipFfprobe = optionalBoolean(args, 'skipFfprobe') ?? false;
      const concurrency = optionalInteger(args, 'concurrency', { min: 1 }) ?? 4;
      if (concurrency > 16) throw invalidArguments('"concurrency" must be <= 16');
      if (args.baselineManifest !== undefined && (!args.baselineManifest || typeof args.baselineManifest !== 'object' || Array.isArray(args.baselineManifest))) {
        throw invalidArguments('"baselineManifest" must be an object when provided');
      }
      try {
        return await auditMaterials({
          projectId, mode, baselineManifest: args.baselineManifest ?? null, forceRehash, skipFfprobe, concurrency,
          bridge: client,
          runtimeFactory: context.runtimeFactory,
          runtimeOptions: context.runtimeOptions,
          draftsRoot: context.workflowOptions?.draftsRoot,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  {
    name: 'jianying_plan_relink',
    description: '只读查找已移动素材的字节一致候选并生成重新关联计划（dryRun:true，零写入）。只在指定 searchRoots 目录内递归查找，按 SHA-256 严格区分同名误判与多副本歧义，返回受影响 segIds 与源区间。 / Read-only candidate search and relink planner (dryRun:true, zero writes) restricted to searchRoots with SHA-256 verification.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        searchRoots: s('必填：允许扫描的绝对目录路径数组。 / Required array of absolute directories to search.', { type: 'array', items: { type: 'string', pattern: '^/' }, minItems: 1, maxItems: 20 }),
        targetPath: s('可选：待找回素材的原绝对路径。 / Original absolute path of target material.', { type: 'string', pattern: '^/' }),
        targetAssetRef: s('可选：待找回素材的 assetRef。 / Workspace assetRef of target material.', { type: 'string', minLength: 1 }),
        targetSegIds: s('可选：限定计划的片段 segId 数组。 / Specific target segment UUIDs.', { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 }),
        baselineManifest: s('可选：包含原文件 SHA-256 的基线清单对象。 / Baseline manifest containing original SHA-256.', { type: 'object' }),
        expectedSha256: s('可选：直接指定原文件 64 位 SHA-256 摘要。 / Expected 64-hex SHA-256 of the moved file.', { type: 'string', minLength: 64, maxLength: 64 }),
        selectedCandidatePath: s('可选：多副本一致时显式选定的候选绝对路径。 / Explicit candidate path when multiple exact copies exist.', { type: 'string', pattern: '^/' }),
        maxDepth: s('可选：最大递归深度（默认 6）。 / Max directory recursion depth.', { type: 'integer', minimum: 0, maximum: 20, default: 6 }),
      },
      required: ['projectId', 'searchRoots'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'searchRoots', 'targetPath', 'targetAssetRef', 'targetSegIds', 'baselineManifest', 'expectedSha256', 'selectedCandidatePath', 'maxDepth']);
      const projectId = requireString(args, 'projectId');
      if (!Array.isArray(args.searchRoots) || args.searchRoots.length === 0 || args.searchRoots.some((p) => typeof p !== 'string' || !isAbsolute(p))) {
        throw invalidArguments('"searchRoots" must be a non-empty array of absolute paths');
      }
      const targetPath = args.targetPath !== undefined ? requireAbsolutePath(args, 'targetPath') : undefined;
      const targetAssetRef = optionalString(args, 'targetAssetRef');
      const targetSegIds = args.targetSegIds;
      if (targetSegIds !== undefined && (!Array.isArray(targetSegIds) || targetSegIds.length === 0 || targetSegIds.some((id) => typeof id !== 'string' || !id.trim()))) {
        throw invalidArguments('"targetSegIds" must be a non-empty array of strings');
      }
      const expectedSha256 = optionalString(args, 'expectedSha256');
      const selectedCandidatePath = args.selectedCandidatePath !== undefined ? requireAbsolutePath(args, 'selectedCandidatePath') : undefined;
      const maxDepth = optionalInteger(args, 'maxDepth', { min: 0 }) ?? 6;
      try {
        return await planRelink({
          projectId, searchRoots: args.searchRoots, targetPath, targetAssetRef, targetSegIds,
          baselineManifest: args.baselineManifest ?? null, expectedSha256, selectedCandidatePath, maxDepth,
          bridge: client,
          runtimeFactory: context.runtimeFactory,
          runtimeOptions: context.runtimeOptions,
          draftsRoot: context.workflowOptions?.draftsRoot,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  {
    name: 'jianying_relink_material',
    description: '对已关闭草稿执行原生本地素材重新关联（写入操作）：必须显式提供 targetSegIds、候选绝对路径 newFilePath、64 位 SHA-256 摘要 expectedNewSha256 与当前草稿 expectedStateHash；保留原裁切/入点/速度/音量与未选字幕标题，落盘后回读校验。默认 openAfter=false。 / Native media relink on a closed draft. Requires explicit targetSegIds, newFilePath, verified expectedNewSha256, and expectedStateHash. Defaults to openAfter=false.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        targetSegIds: s('必填：要改绑的精确片段 segId 数组。 / Exact target segment UUIDs to relink.', { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 }),
        oldAssetRefs: s('可选：校验旧 assetRef 白名单。 / Optional expected old assetRef allowlist.', { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 }),
        newFilePath: s('必填：已核验的候选素材绝对路径。 / Verified replacement file absolute path.', { type: 'string', pattern: '^/' }),
        expectedNewSha256: s('必填：候选文件的 64 位 SHA-256 指纹（落盘前二次复核）。 / Required 64-hex SHA-256 fingerprint re-verified before commit.', { type: 'string', minLength: 64, maxLength: 64 }),
        expectedStateHash: s('必填：草稿当前主文件 stateHash，过期立即零写入拒绝。 / Required current draft stateHash.', { type: 'string', minLength: 1 }),
        searchRoots: s('可选：限制候选文件必须位于这些绝对目录内。 / Optional allowed searchRoots boundary.', { type: 'array', items: { type: 'string', pattern: '^/' }, minItems: 1 }),
        openAfter: s('可选：落盘后是否在剪映打开草稿（默认 false）。 / Open draft in JianYing after relink (default false).', { type: 'boolean', default: false }),
      },
      required: ['projectId', 'targetSegIds', 'newFilePath', 'expectedNewSha256', 'expectedStateHash'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'targetSegIds', 'oldAssetRefs', 'newFilePath', 'expectedNewSha256', 'expectedStateHash', 'searchRoots', 'openAfter']);
      const projectId = requireString(args, 'projectId');
      if (!Array.isArray(args.targetSegIds) || args.targetSegIds.length === 0 || args.targetSegIds.some((id) => typeof id !== 'string' || !id.trim())) {
        throw invalidArguments('"targetSegIds" must be a non-empty array of segment UUIDs');
      }
      const newFilePath = requireAbsolutePath(args, 'newFilePath');
      const expectedNewSha256 = requireString(args, 'expectedNewSha256');
      const expectedStateHash = requireString(args, 'expectedStateHash');
      const openAfter = optionalBoolean(args, 'openAfter') ?? false;
      try {
        return await relinkMaterial({
          projectId,
          targetSegIds: args.targetSegIds,
          oldAssetRefs: args.oldAssetRefs ?? null,
          newFilePath,
          expectedNewSha256,
          expectedStateHash,
          searchRoots: args.searchRoots ?? null,
          openAfter,
          bridge: client,
          runtimeFactory: context.runtimeFactory,
          runtimeOptions: context.runtimeOptions,
          draftsRoot: context.workflowOptions?.draftsRoot,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  {
    name: 'jianying_search_native_resources',
    description: '只读检索剪映原生资源库（转场 transition / 滤镜 filter / 特效 effect / 字体 font 等），使用隔离会话且默认不写入任何草稿或工作区；返回脱敏候选列表、真实平台 resource_id、滑杆参数声明与精确/疑似兜底标记。 / Read-only stateless search of JianYing native resource catalog (transition/filter/effect/font/etc.). Returns sanitized candidates with platform resource_id, sliderParams, and fallback detection.',
    inputSchema: {
      type: 'object',
      properties: {
        type: s('必填：原生资源类型。 / Native resource type.', { type: 'string', enum: [...NATIVE_RESOURCE_TYPES] }),
        keyword: s('必填：检索关键词（如“叠化”“黑白”“模糊”“黑体”）。 / Search keyword.', { type: 'string', minLength: 1 }),
        limit: s('可选：最多返回条数（1–20，默认 5）。 / Maximum results (1–20, default 5).', { type: 'integer', minimum: 1, maximum: 20, default: 5 }),
      },
      required: ['type', 'keyword'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['type', 'keyword', 'limit']);
      const type = optionalEnum(args, 'type', NATIVE_RESOURCE_TYPES);
      if (!type) throw invalidArguments(`"type" is required and must be one of: ${NATIVE_RESOURCE_TYPES.join(', ')}`);
      const keyword = requireString(args, 'keyword');
      const limit = optionalInteger(args, 'limit', { min: 1 }) ?? 5;
      if (limit > 20) throw invalidArguments('"limit" must be <= 20');
      try {
        return await searchNativeResources({
          type, keyword, limit,
          bridge: client,
          runtimeFactory: context.runtimeFactory,
          runtimeOptions: context.runtimeOptions,
        });
      } catch (error) {
        throw mapToolArgumentError(error);
      }
    },
  },
  // ---- R6 Archive / Verify / Restore / Compare (6 tools -> 17 total) ----
  {
    name: 'jianying_plan_archive',
    description: '只读分析剪映草稿完整依赖、时间线覆盖、外部资源与空间预算，不修改草稿或文件。 / Read-only archive dependency scan and space budget.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: s('草稿 projectId。', { type: 'string', minLength: 1 }),
        destParentDir: s('可选：归档输出父目录（用于检查可用磁盘空间）。', { type: 'string', minLength: 1 }),
        mode: s('quick 或 deep（默认 deep，计算完整 SHA-256）。', { type: 'string', enum: ['quick', 'deep'], default: 'deep' }),
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'destParentDir', 'mode']);
      const projectId = requireString(args, 'projectId');
      const destParentDir = optionalString(args, 'destParentDir');
      const mode = optionalEnum(args, 'mode', ['quick', 'deep']) ?? 'deep';
      return await planArchive({ projectId, destParentDir, mode, bridge: client, runtimeFactory: context.runtimeFactory, runtimeOptions: context.runtimeOptions });
    },
  },
  {
    name: 'jianying_create_archive',
    description: '将已关闭的草稿打包为可校验、可搬移的版本化目录归档包（不修改源草稿与源媒体）。 / Create atomic verifiable directory archive.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: s('源草稿 projectId。', { type: 'string', minLength: 1 }),
        destParentDir: s('归档包父目录绝对路径。', { type: 'string', minLength: 1 }),
        expectedStateHash: s('源草稿主文件 SHA-256。', { type: 'string', minLength: 1 }),
        archiveId: s('可选：自定义版本 ID。', { type: 'string', minLength: 1 }),
        parentArchiveId: s('可选：父归档版本 ID。', { type: 'string', minLength: 1 }),
        projectName: s('可选：归档显示名。', { type: 'string', minLength: 1 }),
      },
      required: ['projectId', 'destParentDir', 'expectedStateHash'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'destParentDir', 'expectedStateHash', 'archiveId', 'parentArchiveId', 'projectName']);
      return await createArchive({
        projectId: requireString(args, 'projectId'),
        destParentDir: requireString(args, 'destParentDir'),
        expectedStateHash: requireString(args, 'expectedStateHash'),
        archiveId: optionalString(args, 'archiveId'),
        parentArchiveId: optionalString(args, 'parentArchiveId'),
        projectName: optionalString(args, 'projectName'),
        bridge: client,
        runtimeFactory: context.runtimeFactory,
        runtimeOptions: context.runtimeOptions,
      });
    },
  },
  {
    name: 'jianying_verify_archive',
    description: '纯离线校验归档包完整性、SHA-256、路径安全与引用闭合（无需启动剪映）。 / Offline archive package integrity verification.',
    inputSchema: {
      type: 'object',
      properties: {
        archiveDir: s('归档包根目录绝对路径。', { type: 'string', minLength: 1 }),
      },
      required: ['archiveDir'],
      additionalProperties: false,
    },
    async handler(args) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['archiveDir']);
      return await verifyArchive(requireString(args, 'archiveDir'));
    },
  },
  {
    name: 'jianying_plan_restore',
    description: '只读预演从归档包恢复独立剪映工程（检查包完整性、目标重名、空间与依赖）。 / Read-only restore preflight.',
    inputSchema: {
      type: 'object',
      properties: {
        archiveDir: s('归档包根目录绝对路径。', { type: 'string', minLength: 1 }),
        newProjectName: s('目标新工程名称（严禁覆盖已有工程）。', { type: 'string', minLength: 1 }),
        managedMediaDir: s('目标长期托管媒体目录绝对路径。', { type: 'string', minLength: 1 }),
      },
      required: ['archiveDir', 'newProjectName', 'managedMediaDir'],
      additionalProperties: false,
    },
    async handler(args, client) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['archiveDir', 'newProjectName', 'managedMediaDir']);
      return await planRestore({
        archiveDir: requireString(args, 'archiveDir'),
        newProjectName: requireString(args, 'newProjectName'),
        managedMediaDir: requireString(args, 'managedMediaDir'),
        bridge: client,
      });
    },
  },
  {
    name: 'jianying_restore_archive',
    description: '从归档包幂等恢复或续作一个具有独立身份的新剪映工程（5 阶段并校验无旧路径泄漏）。 / Idempotent resumable 5-stage archive restore.',
    inputSchema: {
      type: 'object',
      properties: {
        archiveDir: s('归档包根目录绝对路径。', { type: 'string', minLength: 1 }),
        newProjectName: s('目标新工程名称。', { type: 'string', minLength: 1 }),
        managedMediaDir: s('目标长期托管媒体目录绝对路径。', { type: 'string', minLength: 1 }),
        requestId: s('可选：幂等/续作请求 ID。', { type: 'string', minLength: 1 }),
        expectedManifestSha256: s('可选：预期 manifest.json SHA-256。', { type: 'string', minLength: 1 }),
      },
      required: ['archiveDir', 'newProjectName', 'managedMediaDir'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['archiveDir', 'newProjectName', 'managedMediaDir', 'requestId', 'expectedManifestSha256']);
      return await restoreArchiveWorkflow({
        archiveDir: requireString(args, 'archiveDir'),
        newProjectName: requireString(args, 'newProjectName'),
        managedMediaDir: requireString(args, 'managedMediaDir'),
        requestId: optionalString(args, 'requestId'),
        expectedManifestSha256: optionalString(args, 'expectedManifestSha256'),
        bridge: client,
        runtimeFactory: context.runtimeFactory,
        runtimeOptions: context.runtimeOptions,
      });
    },
  },
  {
    name: 'jianying_compare_archive',
    description: '语义比较两个归档包（如 V1 与 V2）的片段、字幕、效果与配置差异。 / Semantically compare two archive packages.',
    inputSchema: {
      type: 'object',
      properties: {
        leftArchiveDir: s('左侧归档包绝对路径。', { type: 'string', minLength: 1 }),
        rightArchiveDir: s('右侧归档包绝对路径。', { type: 'string', minLength: 1 }),
      },
      required: ['leftArchiveDir', 'rightArchiveDir'],
      additionalProperties: false,
    },
    async handler(args) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['leftArchiveDir', 'rightArchiveDir']);
      return compareArchive(requireString(args, 'leftArchiveDir'), requireString(args, 'rightArchiveDir'));
    },
  },
];

const TOOLS_BY_NAME = new Map(TOOL_DEFINITIONS.map(({ name, description, inputSchema }) => [name, { name, description, inputSchema }]));
export const MCP_TOOLS = Object.freeze(TOOL_DEFINITIONS.map(({ name }) => TOOLS_BY_NAME.get(name)));

// ---------------------------------------------------------------------------
// MCP / JSON-RPC 2.0 handling
// ---------------------------------------------------------------------------

function toolSuccessResult(payload) {
  const body = payload && typeof payload === 'object' ? { ok: true, ...payload } : { ok: true, result: payload };
  return { content: [{ type: 'text', text: JSON.stringify(body) }] };
}

function toolErrorResult(error) {
  const code = error && typeof error.code === 'string' && error.code ? error.code : 'INTERNAL_ERROR';
  const message = error && typeof error.message === 'string' ? error.message : String(error);
  const body = { ok: false, code, message };
  if (error && typeof error === 'object') {
    const stage = error.stage !== undefined ? error.stage : error.trace?.stage;
    if (stage !== undefined) body.stage = stage;
    const persisted = error.persisted !== undefined ? error.persisted : error.trace?.persisted;
    if (persisted !== undefined) body.persisted = persisted;
    if (error.trace?.requestId) body.requestId = error.trace.requestId;
    if (error.trace) {
      body.commitStats = {
        applyAttempts: error.trace.applyAttempts,
        applySucceeded: error.trace.applySucceeded,
        writeAttempts: error.trace.writeAttempts,
        writeSucceeded: error.trace.writeSucceeded,
        mirrorAttempts: error.trace.mirrorAttempts,
        mirrorSucceeded: error.trace.mirrorSucceeded,
        mirrorStatus: error.trace.mirrorStatus,
        persisted: error.trace.persisted,
      };
    }
  }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(body) }],
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Create a stateful MCP handler bound to a NativeBridgeClient instance.
 * Returns null for notifications (no response must be written).
 * `client` is injectable for tests; defaults to a real NativeBridgeClient.
 */
export function createMcpHandler({ client = new NativeBridgeClient(), version = SERVER_VERSION, runtimeFactory, runtimeOptions, workflowOptions = {} } = {}) {
  async function handleMessage(message) {
    if (Array.isArray(message)) {
      if (message.length === 0) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
      const responses = (await Promise.all(message.map((item) => handleMessage(item)))).filter((r) => r !== null && r !== undefined);
      return responses.length ? responses : null;
    }
    if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      const hasId = isPlainObject(message) && Object.prototype.hasOwnProperty.call(message, 'id');
      return { jsonrpc: '2.0', id: hasId ? message.id ?? null : null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id');
    const { id, method, params } = message;
    if (isNotification) {
      // notifications/initialized, notifications/cancelled, etc. never receive replies.
      return null;
    }
    try {
      if (method === 'initialize') {
        const requested = isPlainObject(params) ? params.protocolVersion : undefined;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version },
            instructions: SERVER_INSTRUCTIONS,
          },
        };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      if (method === 'tools/call') {
        if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: tools/call requires a string "name"' } };
        }
        if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: "arguments" must be an object' } };
        }
        const tool = TOOL_DEFINITIONS.find((entry) => entry.name === params.name);
        if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params.name}` } };
        try {
          const output = await tool.handler(params.arguments ?? {}, client, { runtimeFactory, runtimeOptions, workflowOptions });
          return { jsonrpc: '2.0', id, result: toolSuccessResult(output) };
        } catch (error) {
          // Tool execution failures are MCP tool results, never process crashes.
          return { jsonrpc: '2.0', id, result: toolErrorResult(error) };
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (error) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: error && error.message ? error.message : 'Internal error' } };
    }
  }
  return handleMessage;
}

/**
 * Run the newline-delimited JSON-RPC 2.0 stdio transport.
 * Injected input/output streams make the transport testable without spawning.
 */
export function runStdioServer({ input = process.stdin, output = process.stdout, client, log } = {}) {
  const debug = typeof log === 'function' ? log : () => {};
  const handleMessage = createMcpHandler({ client });
  return new Promise((resolve) => {
    let buffer = '';
    let pending = 0;
    let ended = false;
    let resolved = false;
    const finishIfDone = () => {
      if (!resolved && ended && pending === 0) {
        resolved = true;
        resolve();
      }
    };
    const write = (obj) => {
      try {
        output.write(`${JSON.stringify(obj)}\n`);
      } catch (error) {
        debug(`[jianying-mcp] stdout write failed: ${error && error.message ? error.message : error}\n`);
      }
    };
    const processLine = (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      pending++;
      let responded = false;
      Promise.resolve()
        .then(() => handleMessage(message))
        .then((response) => {
          if (response !== null && response !== undefined) {
            responded = true;
            write(response);
          }
        })
        .catch((error) => {
          debug(`[jianying-mcp] internal error: ${error && error.stack ? error.stack : error}\n`);
          if (!responded && isPlainObject(message) && Object.prototype.hasOwnProperty.call(message, 'id')) {
            write({ jsonrpc: '2.0', id: message.id ?? null, error: { code: -32603, message: 'Internal error' } });
          }
        })
        .finally(() => {
          pending--;
          finishIfDone();
        });
    };
    const flushCompleteLines = (final = false) => {
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);
        processLine(line);
      }
      if (final && buffer.length) {
        processLine(buffer.replace(/\r$/, ''));
        buffer = '';
      }
    };
    if (input.setEncoding) input.setEncoding('utf8');
    input.on('data', (chunk) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      flushCompleteLines(false);
    });
    input.on('end', () => {
      flushCompleteLines(true);
      ended = true;
      finishIfDone();
    });
    input.on('error', (error) => {
      debug(`[jianying-mcp] stdin error: ${error && error.message ? error.message : error}\n`);
      ended = true;
      finishIfDone();
    });
    if (input.readableEnded) {
      ended = true;
      finishIfDone();
    }
  });
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMainModule) {
  const debugLog = process.env.JIANYING_MCP_DEBUG === '1' ? (line) => process.stderr.write(line) : undefined;
  runStdioServer({ log: debugLog }).catch((error) => {
    process.stderr.write(`[jianying-mcp] fatal: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}
