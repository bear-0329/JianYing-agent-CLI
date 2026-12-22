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
import { timelineSchemas, checkSchema, searchSchema, inspectSchema } from './timeline-schema.mjs';
import { queryDraft, validateOperations, runDirectEditTask, runDirectCreateEditAndExport } from './external-workflow.mjs';

export const SERVER_NAME = 'jianying-mcp';
export const SERVER_VERSION = '0.4.0';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const EXPORT_RESOLUTIONS = ['original', '480P', '720P', '1080P', '2K', '4K', '8K'];
export const EXPORT_FORMATS = ['MP4', 'MOV'];
export const EXPORT_FRAME_RATES = [23.976, 23.98, 24, 25, 29.97, 30, 50, 59.94, 60, 120];
export const EXPORT_OUTPUTS = ['video', 'audio', 'gif', 'subtitle'];

const SERVER_INSTRUCTIONS = [
  'JianYing Agent CLI for macOS and JianYing Pro 12. Uses the local videoeditor-service and does NOT call Studio Agent.',
  'Close the target draft before editing, inspecting or searching. Use openAfter:false to keep editing.',
  'Use jianying_search_assets for tone or transition IDs. Use jianying_inspect_timeline before editing existing clips.',
  'add_srt with voiceId or speak_subtitles invokes native online text narration. Only use with authorized text.',
  'Results are JSON text with ok:true or isError:true with ok:false, code and message.',
  'Use absolute local paths. Operations commit sequentially. Inspect partial edits before retrying.',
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
      description: '将图片/透明 PNG 叠加到 multi 轨（透明标题建议使用整画布 PNG，如 1080×1920）。 / Overlay an image or transparent PNG on the multi track (use a full-canvas transparent PNG such as 1080×1920 for titles).',
      properties: {
        type: { type: 'string', const: 'add_image', description: '操作类型：add_image。 / Operation type: add_image.' },
        path: ABS_FILE_SCHEMA,
        startMs: START_MS_SCHEMA,
        durationMs: DURATION_MS_SCHEMA,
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
    ...timelineSchemas,
  ],
};
const OPERATIONS_SCHEMA = {
  type: 'array',
  description: '依次执行 1–50 个操作。建议先添加主轨素材。 / Ordered operations, 1–50. Seed the main track first.',
  items: OPERATION_SCHEMA,
  minItems: 1,
  maxItems: 50,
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

function optionalStringArray(args, key) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) throw invalidArguments(`"${key}" must be an array of non-empty strings`);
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
  if (error instanceof BlueprintKitError && ['INVALID_OPERATIONS', 'INVALID_EXPORT_OPTIONS', 'INVALID_DRAFT_NAME', 'INVALID_DRAFT_ID', 'INVALID_PROJECT_ID', 'INVALID_OPTIONS', 'DRAFT_DIRECTORY_INVALID'].includes(error.code)) {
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
    description: '直接编辑已关闭的剪映草稿，支持视频、画布、图片、文字、音轨、关键帧、转场、SRT 和已有字幕配音。逐项写入，默认完成后打开。原生朗读可能联网处理正文。 / Edit a closed draft directly without Studio Agent. Native narration may send text to JianYing.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        operations: OPERATIONS_SCHEMA,
        openAfter: OPEN_AFTER_SCHEMA,
      },
      required: ['projectId', 'operations'],
      additionalProperties: false,
    },
    async handler(args, client, context = {}) {
      assertArgsObject(args);
      rejectUnknownArguments(args, ['projectId', 'operations', 'openAfter']);
      const projectId = requireString(args, 'projectId');
      const operations = normalizeOperationsArgument(args.operations);
      const openAfter = optionalBoolean(args, 'openAfter');
      try {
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
    description: '建草稿、直接编辑并导出视频。支持 set_canvas、add_audio、add_keyframes、add_transition、add_srt 和 speak_subtitles。字幕配音可能联网。 / Create, edit, preview and export a draft. Native narration may use online services.',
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
  ...[
    ['jianying_search_assets', searchSchema, '搜索剪映自带音色 tone 或转场 transition，返回精确 resourceId 字符串。需提供已关闭的草稿 projectId。 / Search voices or transitions in a closed draft session.'],
    ['jianying_inspect_timeline', inspectSchema, '读取已关闭草稿的片段 ID、分组序号、时间、字幕配音关联、转场及关键帧。 Inspect the timeline of a closed draft.'],
  ].map(([name, inputSchema, description]) => ({
    name, inputSchema, description,
    async handler(args, client, context) {
      try { checkSchema(inputSchema, args, 'arguments'); }
      catch (e) { throw invalidArguments(e.message); }
      return queryDraft(args, client, context);
    },
  })),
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
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, code, message }) }],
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
  // Each stdio process owns one native service endpoint and editor. Never
  // let a second request replace the first request's socket or working copy.
  let activeTool;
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
        const exclusive = tool.name !== 'jianying_get_preview_state';
        if (exclusive && activeTool) return { jsonrpc: '2.0', id, result: toolErrorResult(
          new BlueprintKitError('NATIVE_EDITOR_BUSY', activeTool + ' is still running. Wait for it before retrying.')) };
        if (exclusive) activeTool = tool.name;
        try {
          const output = await tool.handler(params.arguments ?? {}, client, { runtimeFactory, runtimeOptions, workflowOptions });
          return { jsonrpc: '2.0', id, result: toolSuccessResult(output) };
        } catch (error) {
          // Tool execution failures are MCP tool results, never process crashes.
          return { jsonrpc: '2.0', id, result: toolErrorResult(error) };
        } finally {
          if (exclusive) activeTool = undefined;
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
