import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlueprintKitError } from '../src/errors.mjs';
import {
  createMcpHandler,
  runStdioServer,
  MCP_TOOLS,
  SERVER_NAME,
  SERVER_VERSION,
  EXPORT_RESOLUTIONS,
  EXPORT_FORMATS,
  EXPORT_FRAME_RATES,
  EXPORT_OUTPUTS,
} from '../src/mcp.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

class FakeClient {
  constructor(overrides = {}, options = {}) {
    this.calls = [];
    this.overrides = overrides;
    this.draftsRoot = options.draftsRoot;
    this.projects = options.projects ?? [];
    this.state = options.editorState ?? { ready: true, projectId: 'other-proj', projectName: 'Other Draft' };
  }
  async _call(method, args) {
    this.calls.push({ method, args });
    const override = this.overrides[method];
    if (override instanceof Error) throw override;
    if (typeof override === 'function') return override(args);
    if (override !== undefined) return override;
    switch (method) {
      case 'getEditorState': return this.state;
      case 'listProjects': return { projects: this.projects, hasMore: false, nextCursor: null };
      case 'createDraft': {
        if (this.draftsRoot) {
          const dir = join(this.draftsRoot, args.name);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'draft_info.json'), '{}');
        }
        return { projectId: 'proj-new', name: args.name, status: 'created', draftId: args.draftId ?? 'AUTO-ID', response: { accepted: true } };
      }
      case 'getPreviewState': return { ready: true, projectId: args?.projectId ?? 'proj-1', projectName: 'Demo', timelineId: 'tl-1', timelineName: '时间线01', durationUs: 4200000, width: 1920, height: 1080, title: 'Demo', preview: { durationUs: 4200000 }, state: { ready: true } };
      case 'openDraft':
        this.state = { ready: true, projectId: args.projectId, projectName: 'Opened' };
        return { status: 'opened', projectId: args.projectId, switched: true, state: this.state };
      case 'submitEditTask': return { taskId: 'task-1', projectId: args.projectId, channel: args.channel, status: 'running', terminal: false };
      case 'waitForEditTask': return { taskId: args.taskId, status: 'completed', terminal: true, lastMessage: 'done' };
      case 'startExport': return { started: { jobId: 'job-1', projectId: args.projectId }, result: { status: 'completed', terminal: true, videoPath: '/abs/out/demo.mp4' } };
      case 'runCreateEditAndExport': return { created: { projectId: 'proj-new', name: args.name }, projectId: 'proj-new', opened: { status: 'opened' }, submitted: { taskId: 'task-1' }, task: { status: 'completed', terminal: true }, preview: { durationUs: 4200000 }, export: { result: { status: 'completed', videoPath: '/abs/out/demo.mp4' } }, elapsedMs: 1234 };
      default: throw new Error(`unexpected method ${method}`);
    }
  }
  createDraft(args) { return this._call('createDraft', args); }
  getEditorState(args) { return this._call('getEditorState', args); }
  listProjects(args) { return this._call('listProjects', args); }
  getPreviewState(args) { return this._call('getPreviewState', args); }
  openDraft(args) { return this._call('openDraft', args); }
  submitEditTask(args) { return this._call('submitEditTask', args); }
  waitForEditTask(args) { return this._call('waitForEditTask', args); }
  startExport(args) { return this._call('startExport', args); }
  runCreateEditAndExport(args) { return this._call('runCreateEditAndExport', args); }
}

function makeFakeRuntimeFactory({ failOperation } = {}) {
  const state = { instances: [], factory: null, created: [] };
  state.factory = (options) => {
    const runtime = {
      options, calls: [], closed: false,
      async start() { this.calls.push(['start']); },
      async openDraft(args) { this.calls.push(['openDraft', args]); return { sessionId: 've-session-mcp', draftRef: 'local://fake', revision: 0 }; },
      async addVideo(args) {
        this.calls.push(['addVideo', args]);
        if (failOperation === 'addVideo') throw new BlueprintKitError('DRAFT_COMMAND_FAILED', 'native rejected add_video');
        return { type: 'add_video', path: args.path, revision: 1, segmentIds: ['seg-v1'] };
      },
      async addImage(args) { this.calls.push(['addImage', args]); return { type: 'add_image', path: args.path, assetRef: 'image1', revision: 2, refVerified: true }; },
      async addText(args) { this.calls.push(['addText', args]); return { type: 'add_text', text: args.text, revision: 3, contentVerified: true }; },
      getSessionInfo() { return { sessionId: 've-session-mcp', draftRef: 'local://fake', workspaceDir: '/tmp/ws', revision: 3, segmentCount: 2 }; },
      readXml() { return '<draft></draft>'; },
      async close() { this.closed = true; this.calls.push(['close']); },
    };
    state.instances.push(runtime);
    state.created.push(options);
    return runtime;
  };
  return state;
}

function makeTempDraftFixture(name = 'demo-draft') {
  const root = mkdtempSync(join(tmpdir(), 'jyj-mcp-'));
  const draftDir = join(root, name);
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, 'draft_info.json'), '{}');
  const video = join(root, 'main.mp4'); writeFileSync(video, 'fake-video');
  const image = join(root, 'title.png'); writeFileSync(image, 'fake-image');
  return { root, name, draftDir, video, image };
}

function parseText(result) {
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}

test('mcp server version matches package.json 0.5.0', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.5.0');
  assert.equal(SERVER_VERSION, '0.5.0');
  assert.equal(SERVER_NAME, 'jianying-mcp');
  assert.equal(pkg.bin['jianying-mcp'], 'src/mcp.mjs');
  assert.equal(pkg.exports['./mcp'], './src/mcp.mjs');
});

test('initialize negotiates protocol version and advertises tools capability', async () => {
  const handle = createMcpHandler({ client: new FakeClient() });
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 1);
  assert.equal(res.result.protocolVersion, '2024-11-05');
  assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(res.result.serverInfo, { name: 'jianying-mcp', version: '0.5.0' });
  assert.equal(typeof res.result.instructions, 'string');
  assert.match(res.result.instructions, /videoeditor-service/);
  assert.match(res.result.instructions, /not call|NOT call|does NOT call/);
  const fallback = await handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(fallback.result.protocolVersion, '2025-06-18');
});

test('notifications/initialized and other notifications produce no response', async () => {
  const handle = createMcpHandler({ client: new FakeClient() });
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), null);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'unknown/notification' }), null);
});

test('ping returns an empty result', async () => {
  const handle = createMcpHandler({ client: new FakeClient() });
  const res = await handle({ jsonrpc: '2.0', id: 'p-1', method: 'ping' });
  assert.deepEqual(res, { jsonrpc: '2.0', id: 'p-1', result: {} });
});

test('tools/list exposes all seventeen real-draft tools (6 R1/R2 + 5 R3 + 6 R6) with complete schemas', async () => {
  const handle = createMcpHandler({ client: new FakeClient() });
  const res = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = res.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    'jianying_create_draft',
    'jianying_inspect_draft',
    'jianying_get_preview_state',
    'jianying_edit_task',
    'jianying_export',
    'jianying_run_create_edit_and_export',
    'jianying_list_materials',
    'jianying_audit_materials',
    'jianying_plan_relink',
    'jianying_relink_material',
    'jianying_search_native_resources',
    'jianying_plan_archive',
    'jianying_create_archive',
    'jianying_verify_archive',
    'jianying_plan_restore',
    'jianying_restore_archive',
    'jianying_compare_archive',
  ]);
  assert.equal(MCP_TOOLS.length, 17);
  assert.equal(names.some((n) => /blueprint|add_text|lyra/i.test(n)), false, 'shadow-only blueprint tools must not be exposed');
  const byName = Object.fromEntries(res.result.tools.map((t) => [t.name, t]));
  for (const tool of res.result.tools) {
    assert.ok(tool.description.length > 30, `${tool.name} has a bilingual description`);
    assert.match(tool.description, /[\u4e00-\u9fff]/, 'description contains Chinese');
    assert.match(tool.description, /[A-Za-z]{4,}/, 'description contains English');
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.inputSchema.properties, 'object');
  }
  assert.deepEqual(byName.jianying_create_draft.inputSchema.required, ['name']);
  assert.deepEqual(byName.jianying_inspect_draft.inputSchema.required, ['projectId']);
  assert.deepEqual(Object.keys(byName.jianying_inspect_draft.inputSchema.properties), ['projectId', 'onlySubtitles', 'startMs', 'endMs', 'offset', 'limit']);
  assert.equal(byName.jianying_get_preview_state.inputSchema.required, undefined);
  assert.deepEqual(byName.jianying_edit_task.inputSchema.required, ['projectId', 'operations']);
  assert.equal(byName.jianying_edit_task.inputSchema.properties.prompt, undefined);
  assert.equal(byName.jianying_edit_task.inputSchema.properties.channel, undefined);
  assert.equal(byName.jianying_edit_task.inputSchema.properties.operations.type, 'array');
  assert.equal(byName.jianying_edit_task.inputSchema.properties.operations.items.oneOf.length, 24);
  assert.deepEqual(byName.jianying_edit_task.inputSchema.properties.operations.items.oneOf.map((o) => o.properties.type.const), [
    'set_canvas', 'add_video', 'add_audio', 'add_image', 'add_text', 'update_text',
    'import_subtitles', 'update_subtitle', 'shift_subtitles', 'delete_subtitles', 'replace_subtitles', 'set_subtitle_style',
    'add_transition', 'update_transition', 'remove_transition',
    'set_adjustments', 'reset_adjustments', 'copy_adjustments',
    'add_filter', 'update_filter', 'remove_filter',
    'add_effect', 'update_effect', 'remove_effect',
  ]);
  assert.equal(byName.jianying_edit_task.inputSchema.properties.operations.items.oneOf.every((o) => o.additionalProperties === false), true);
  assert.equal(byName.jianying_edit_task.inputSchema.properties.openAfter.type, 'boolean');
  assert.equal(byName.jianying_edit_task.inputSchema.properties.dryRun.type, 'boolean');
  assert.deepEqual(byName.jianying_export.inputSchema.required, ['projectId', 'directory']);
  assert.deepEqual(byName.jianying_export.inputSchema.properties.resolution.enum, EXPORT_RESOLUTIONS);
  assert.deepEqual(byName.jianying_export.inputSchema.properties.format.enum, EXPORT_FORMATS);
  assert.deepEqual(byName.jianying_export.inputSchema.properties.frameRate.enum, EXPORT_FRAME_RATES);
  assert.deepEqual(byName.jianying_export.inputSchema.properties.outputs.items.enum, EXPORT_OUTPUTS);
  assert.equal(byName.jianying_export.inputSchema.properties.directory.pattern, '^/');
  assert.match(byName.jianying_export.inputSchema.properties.directory.description, /Absolute|绝对路径/);
  assert.deepEqual(byName.jianying_run_create_edit_and_export.inputSchema.required, ['name', 'operations', 'directory']);
  assert.equal(byName.jianying_run_create_edit_and_export.inputSchema.properties.prompt, undefined);
  assert.equal(byName.jianying_run_create_edit_and_export.inputSchema.properties.operations.type, 'array');
  assert.equal(byName.jianying_run_create_edit_and_export.inputSchema.properties.directory.pattern, '^/');
  assert.deepEqual(byName.jianying_run_create_edit_and_export.inputSchema.properties.format.enum, EXPORT_FORMATS);
});

test('tools/call jianying_create_draft forwards args and returns JSON text content', async () => {
  const client = new FakeClient();
  const handle = createMcpHandler({ client });
  const res = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'jianying_create_draft', arguments: { name: 'My Draft', draftId: 'D-1', timeoutMs: 30000 } } });
  assert.equal(res.id, 3);
  assert.equal(res.result.isError, undefined);
  const payload = parseText(res.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.projectId, 'proj-new');
  assert.equal(payload.name, 'My Draft');
  assert.deepEqual(client.calls, [{ method: 'createDraft', args: { name: 'My Draft', draftId: 'D-1', timeoutMs: 30000 } }]);
});

test('tools/call jianying_get_preview_state returns preview.durationUs with or without projectId', async () => {
  const client = new FakeClient();
  const handle = createMcpHandler({ client });
  const withProject = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'jianying_get_preview_state', arguments: { projectId: 'proj-1' } } });
  const payload = parseText(withProject.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.durationUs, 4200000);
  assert.deepEqual(client.calls[0], { method: 'getPreviewState', args: { projectId: 'proj-1' } });
  const without = await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'jianying_get_preview_state' } });
  assert.equal(parseText(without.result).ok, true);
  assert.equal(client.calls[1].method, 'getPreviewState');
  assert.equal(client.calls[1].args, undefined);
});

test('tools/call jianying_edit_task directly edits via our runtime (no built-in Studio agent) and opens the draft', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root, projects: [{ project_id: 'proj-1', draft_name: fx.name }] });
  const runtimeState = makeFakeRuntimeFactory();
  const handle = createMcpHandler({ client, runtimeFactory: runtimeState.factory, workflowOptions: { draftsRoot: fx.root } });
  const res = await handle({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'jianying_edit_task', arguments: { projectId: 'proj-1', operations: [{ type: 'add_video', path: fx.video }, { type: 'add_text', text: 'MCP 标题', color: '#00FFFF', durationMs: 2000 }] } },
  });
  assert.equal(res.result.isError, undefined);
  const payload = parseText(res.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.projectId, 'proj-1');
  assert.equal(payload.draftDir, fx.draftDir);
  assert.equal(payload.edit.summary.operationCount, 2);
  assert.deepEqual(payload.edit.summary.counts, { add_video: 1, add_image: 0, add_text: 1 });
  assert.equal(payload.edit.operations[0].type, 'add_video');
  assert.equal(payload.edit.operations[1].text, 'MCP 标题');
  assert.equal(payload.opened.status, 'opened');
  assert.equal(payload.preview.durationUs, 4200000);
  assert.deepEqual(client.calls.map((c) => c.method), ['getEditorState', 'listProjects', 'openDraft', 'getPreviewState']);
  assert.deepEqual(client.calls[2].args, { projectId: 'proj-1', confirmSwitch: true });
  assert.equal(client.calls.some((c) => c.method === 'submitEditTask' || c.method === 'waitForEditTask'), false);
  const runtime = runtimeState.instances[0];
  assert.equal(runtime.closed, true);
  assert.deepEqual(runtime.calls.map((c) => c[0]), ['start', 'openDraft', 'addVideo', 'addText', 'close']);
  const addTextCall = runtime.calls.find((c) => c[0] === 'addText');
  assert.equal(addTextCall[1].text, 'MCP 标题');
  assert.equal(addTextCall[1].color, '#00FFFF');
  assert.equal(Object.prototype.hasOwnProperty.call(addTextCall[1], 'type'), false);
});

test('tools/call jianying_edit_task openAfter:false skips opening and preview', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root, projects: [{ project_id: 'proj-1', draft_name: fx.name }] });
  const runtimeState = makeFakeRuntimeFactory();
  const handle = createMcpHandler({ client, runtimeFactory: runtimeState.factory, workflowOptions: { draftsRoot: fx.root } });
  const res = await handle({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'jianying_edit_task', arguments: { projectId: 'proj-1', operations: [{ type: 'add_text', text: 'keep closed' }], openAfter: false } } });
  const payload = parseText(res.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.opened, null);
  assert.equal(payload.preview, null);
  assert.deepEqual(client.calls.map((c) => c.method), ['getEditorState', 'listProjects']);
  assert.equal(runtimeState.instances[0].closed, true);
});

test('tools/call jianying_export applies MP4/video defaults and forwards export options', async () => {
  const client = new FakeClient();
  const handle = createMcpHandler({ client });
  const res = await handle({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'jianying_export', arguments: { projectId: 'proj-1', directory: '/abs/out', title: 'demo', resolution: '480P', frameRate: 30, timeoutMs: 60000, pollMs: 250 } },
  });
  const payload = parseText(res.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.result.status, 'completed');
  assert.deepEqual(client.calls[0], {
    method: 'startExport',
    args: { projectId: 'proj-1', directory: '/abs/out', title: 'demo', resolution: '480P', format: 'MP4', frameRate: 30, outputs: ['video'], timeoutMs: 60000, pollMs: 250 },
  });
});

test('tools/call jianying_run_create_edit_and_export runs create → direct runtime edit → open → export', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root });
  const runtimeState = makeFakeRuntimeFactory();
  const handle = createMcpHandler({ client, runtimeFactory: runtimeState.factory, workflowOptions: { draftsRoot: fx.root } });
  const res = await handle({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'jianying_run_create_edit_and_export', arguments: { name: 'AI成片', draftId: 'D-123', operations: [{ type: 'add_video', path: fx.video }, { type: 'add_image', path: fx.image, durationMs: 1500 }], directory: fx.root, resolution: '1080P', frameRate: 30 } },
  });
  assert.equal(res.result.isError, undefined);
  const payload = parseText(res.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.created.projectId, 'proj-new');
  assert.equal(payload.projectId, 'proj-new');
  assert.equal(payload.draftDir, join(fx.root, 'AI成片'));
  assert.equal(payload.edit.summary.operationCount, 2);
  assert.deepEqual(payload.edit.summary.counts, { add_video: 1, add_image: 1, add_text: 0 });
  assert.equal(payload.opened.status, 'opened');
  assert.equal(payload.preview.durationUs, 4200000);
  assert.equal(payload.export.result.status, 'completed');
  assert.deepEqual(client.calls.map((c) => c.method), ['createDraft', 'getEditorState', 'openDraft', 'getPreviewState', 'startExport']);
  assert.deepEqual(client.calls[0].args, { name: 'AI成片', draftId: 'D-123' });
  assert.equal(client.calls[2].args.confirmSwitch, true);
  assert.deepEqual(client.calls[4].args, { directory: fx.root, format: 'MP4', outputs: ['video'], wait: true, resolution: '1080P', frameRate: 30, projectId: 'proj-new' });
  assert.equal(client.calls.some((c) => c.method === 'runCreateEditAndExport' || c.method === 'submitEditTask'), false);
  const runtime = runtimeState.instances[0];
  assert.equal(runtime.closed, true);
  assert.deepEqual(runtime.calls.map((c) => c[0]), ['start', 'openDraft', 'addVideo', 'addImage', 'close']);
  const addImageCall = runtime.calls.find((c) => c[0] === 'addImage');
  assert.equal(addImageCall[1].path, fx.image);
  assert.equal(addImageCall[1].durationMs, 1500);
});

test('argument validation failures return isError:true INVALID_ARGUMENTS without calling the client', async () => {
  const fx = makeTempDraftFixture();
  const cases = [
    ['jianying_create_draft', {}, /name/],
    ['jianying_create_draft', { name: '' }, /name/],
    ['jianying_create_draft', { name: 'ok', extra: 1 }, /unknown argument/],
    ['jianying_get_preview_state', { unexpected: true }, /unknown argument/],
    ['jianying_edit_task', { projectId: 'p1' }, /operations/],
    ['jianying_edit_task', { projectId: 'p1', prompt: 'x' }, /unknown argument/],
    ['jianying_edit_task', { projectId: 'p1', operations: [] }, /operations/],
    ['jianying_edit_task', { projectId: 'p1', operations: [{ type: 'add_text', text: '' }] }, /text/],
    ['jianying_edit_task', { projectId: 'p1', operations: [{ type: 'add_video', path: 'relative.mp4' }] }, /absolute path/],
    ['jianying_edit_task', { projectId: 'p1', operations: [{ type: 'add_video', path: '/abs/definitely-missing-video.mp4' }] }, /does not exist/],
    ['jianying_edit_task', { projectId: 'p1', operations: [{ type: 'add_sticker', path: fx.video }] }, /type/],
    ['jianying_edit_task', { projectId: 'p1', operations: [{ type: 'add_text', text: 'x' }], openAfter: 'yes' }, /openAfter/],
    ['jianying_export', { projectId: 'p1', directory: 'relative/out' }, /absolute path/],
    ['jianying_export', { projectId: 'p1', directory: '/abs/out', resolution: '999P' }, /resolution/],
    ['jianying_export', { projectId: 'p1', directory: '/abs/out', format: 'AVI' }, /format/],
    ['jianying_export', { projectId: 'p1', directory: '/abs/out', frameRate: 29 }, /frameRate/],
    ['jianying_export', { projectId: 'p1', directory: '/abs/out', outputs: [] }, /outputs/],
    ['jianying_export', { projectId: 'p1', directory: '/abs/out', outputs: ['video', 'video'] }, /outputs/],
    ['jianying_run_create_edit_and_export', { name: 'n', operations: [{ type: 'add_text', text: 'x' }] }, /directory/],
    ['jianying_run_create_edit_and_export', { name: 'n', operations: [{ type: 'add_text', text: 'x' }], directory: 'relative/out' }, /absolute path/],
    ['jianying_run_create_edit_and_export', { name: 'n', operations: [], directory: '/abs/out' }, /operations/],
    ['jianying_run_create_edit_and_export', { name: 'n', operations: [{ type: 'add_text', text: 'x' }], directory: '/abs/out', channel: 'legacy' }, /unknown argument/],
  ];
  for (const [tool, args, pattern] of cases) {
    const client = new FakeClient();
    const handle = createMcpHandler({ client });
    const res = await handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: tool, arguments: args } });
    assert.equal(res.result.isError, true, `${tool} should return isError`);
    const payload = parseText(res.result);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'INVALID_ARGUMENTS', `expected INVALID_ARGUMENTS for ${tool} ${JSON.stringify(args)}: ${JSON.stringify(payload)}`);
    assert.match(payload.message, pattern);
    assert.equal(client.calls.length, 0, `${tool} should fail before calling client for ${JSON.stringify(args)}`);
  }
});

test('runtime errors from our direct runtime surface as isError:true with original code and close runtime', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root, projects: [{ project_id: 'proj-1', draft_name: fx.name }] });
  const runtimeState = makeFakeRuntimeFactory({ failOperation: 'addVideo' });
  const handle = createMcpHandler({ client, runtimeFactory: runtimeState.factory, workflowOptions: { draftsRoot: fx.root } });
  const res = await handle({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'jianying_edit_task', arguments: { projectId: 'proj-1', operations: [{ type: 'add_video', path: fx.video }] } } });
  assert.equal(res.result.isError, true);
  const payload = parseText(res.result);
  assert.equal(payload.code, 'DRAFT_COMMAND_FAILED');
  assert.match(payload.message, /native rejected add_video/);
  assert.equal(runtimeState.instances[0].closed, true);
  assert.equal(client.calls.some((c) => c.method === 'openDraft'), false);
});

test('BlueprintKitError from client is returned as exact isError result and never crashes', async () => {
  const error = new BlueprintKitError('DRAFT_CREATE_FAILED', 'disk full');
  const client = new FakeClient({ createDraft: error });
  const handle = createMcpHandler({ client });
  const res = await handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'jianying_create_draft', arguments: { name: 'X' } } });
  assert.deepEqual(res.result, {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'DRAFT_CREATE_FAILED', message: 'disk full' }) }],
  });
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 10);
});

test('EMPTY_TIMELINE BlueprintKitError surfaces as isError:true with code', async () => {
  const client = new FakeClient({ startExport: new BlueprintKitError('EMPTY_TIMELINE', 'Editor preview reports an empty timeline (preview.durationUs=0)') });
  const handle = createMcpHandler({ client });
  const res = await handle({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'jianying_export', arguments: { projectId: 'p1', directory: '/abs/out' } } });
  assert.equal(res.result.isError, true);
  const payload = parseText(res.result);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'EMPTY_TIMELINE');
  assert.match(payload.message, /durationUs=0/);
});

test('generic errors are normalized to INTERNAL_ERROR tool result', async () => {
  const handle = createMcpHandler({ client: new FakeClient({ getPreviewState: new Error('socket closed') }) });
  const res = await handle({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'jianying_get_preview_state', arguments: {} } });
  assert.equal(res.result.isError, true);
  assert.deepEqual(parseText(res.result), { ok: false, code: 'INTERNAL_ERROR', message: 'socket closed' });
});

test('JSON-RPC protocol errors and batches follow JSON-RPC 2.0', async () => {
  const handle = createMcpHandler({ client: new FakeClient() });
  const unknownMethod = await handle({ jsonrpc: '2.0', id: 20, method: 'prompts/list' });
  assert.equal(unknownMethod.error.code, -32601);
  const invalid = await handle({ jsonrpc: '1.0', id: 21, method: 'ping' });
  assert.equal(invalid.error.code, -32600);
  const notObject = await handle('hello');
  assert.equal(notObject.error.code, -32600);
  const noName = await handle({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: {} });
  assert.equal(noName.error.code, -32602);
  const badArgs = await handle({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'jianying_create_draft', arguments: [] } });
  assert.equal(badArgs.error.code, -32602);
  const unknownTool = await handle({ jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'jianying_blueprint_add_text', arguments: {} } });
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool/);
  const batch = await handle([{ jsonrpc: '2.0', id: 25, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 25, result: {} }]);
  const emptyBatch = await handle([]);
  assert.equal(emptyBatch.error.code, -32600);
});

test('runStdioServer handles in-memory streams, parse errors and EOF ordering', async () => {
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks = [];
  output.on('data', (c) => outChunks.push(c.toString()));
  const server = runStdioServer({ input, output, client: new FakeClient() });
  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}\n');
  input.write('not json\n');
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"jianying_get_preview_state","arguments":{}}}\n');
  input.end();
  await server;
  const lines = outChunks.join('').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines.every((m) => m.jsonrpc === '2.0'), true);
  const byId = Object.fromEntries(lines.map((m) => [String(m.id), m]));
  assert.equal(byId['1'].result.protocolVersion, '2025-03-26');
  assert.equal(byId['null'].error.code, -32700);
  assert.equal(byId['null'].id, null);
  const payload = parseText(byId['2'].result);
  assert.equal(payload.ok, true);
  assert.equal(payload.durationUs, 4200000);
});

test('stdio child process: stdout contains only valid JSON-RPC 2.0 messages and server exits cleanly on EOF', async () => {
  const child = spawn(process.execPath, [join(ROOT, 'src/mcp.mjs')], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  const outChunks = [];
  const errChunks = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c) => outChunks.push(c));
  child.stderr.on('data', (c) => errChunks.push(c));
  const lines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'node-test', version: '1.0' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    'this-is-not-json',
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'jianying_create_draft', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'jianying_unknown_tool', arguments: {} } }),
  ];
  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('mcp child process did not exit on stdin EOF')); }, 5000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  for (const line of lines) child.stdin.write(`${line}\n`);
  child.stdin.end();
  const { code, signal } = await exitPromise;
  assert.equal(signal, null);
  assert.equal(code, 0);
  const rawOut = outChunks.join('');
  const outLines = rawOut.split('\n').filter((line) => line.length > 0);
  assert.equal(outLines.length, 6, 'one response per request (notifications and malformed JSON do not crash): ' + rawOut);
  const messages = outLines.map((line) => {
    let parsed;
    assert.doesNotThrow(() => { parsed = JSON.parse(line); }, 'every stdout line must be valid JSON');
    assert.equal(parsed.jsonrpc, '2.0');
    assert.equal(typeof parsed, 'object');
    assert.ok(Object.prototype.hasOwnProperty.call(parsed, 'id'));
    return parsed;
  });
  const byId = Object.fromEntries(messages.map((m) => [String(m.id), m]));
  assert.equal(byId['1'].result.protocolVersion, '2024-11-05');
  assert.equal(byId['1'].result.serverInfo.name, 'jianying-mcp');
  assert.equal(byId['1'].result.serverInfo.version, '0.5.0');
  assert.deepEqual(byId['2'].result.tools.map((t) => t.name), [
    'jianying_create_draft', 'jianying_inspect_draft', 'jianying_get_preview_state', 'jianying_edit_task', 'jianying_export', 'jianying_run_create_edit_and_export',
    'jianying_list_materials', 'jianying_audit_materials', 'jianying_plan_relink', 'jianying_relink_material', 'jianying_search_native_resources',
    'jianying_plan_archive', 'jianying_create_archive', 'jianying_verify_archive', 'jianying_plan_restore', 'jianying_restore_archive', 'jianying_compare_archive',
  ]);
  assert.deepEqual(byId['3'].result, {});
  assert.equal(byId['null'].error.code, -32700);
  assert.equal(byId['4'].result.isError, true);
  assert.equal(parseText(byId['4'].result).code, 'INVALID_ARGUMENTS');
  assert.equal(byId['5'].error.code, -32602);
});

test('tools/call jianying_edit_task validates and forwards update_text to runtime', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root, projects: [{ project_id: 'proj-1', draft_name: fx.name }] });
  const runtimeCalls = [];
  const runtimeFactory = () => ({
    async start() {},
    async openDraft() {},
    getSessionInfo() { return { sessionId: 've-1', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 1, segmentCount: 6 }; },
    async updateText(args) { runtimeCalls.push(args); return { type: 'update_text', segId: args.target.segId, newText: args.newText, contentVerified: true }; },
    readXml() { return '<draft></draft>'; },
    async close() {},
  });
  const handle = createMcpHandler({ client, runtimeFactory, workflowOptions: { draftsRoot: fx.root } });

  const bad = await handle({
    jsonrpc: '2.0',
    id: 301,
    method: 'tools/call',
    params: { name: 'jianying_edit_task', arguments: { projectId: 'proj-1', operations: [{ type: 'update_text', target: {}, newText: '江边' }] } },
  });
  assert.equal(bad.result.isError, true);
  assert.equal(parseText(bad.result).code, 'INVALID_ARGUMENTS');
  assert.equal(runtimeCalls.length, 0);

  const ok = await handle({
    jsonrpc: '2.0',
    id: 302,
    method: 'tools/call',
    params: {
      name: 'jianying_edit_task',
      arguments: {
        projectId: 'proj-1',
        openAfter: false,
        operations: [{ type: 'update_text', target: { segId: 'SEG-T2' }, expectedText: '山城', newText: '江边', expectedStateHash: 'h1' }],
      },
    },
  });
  assert.equal(ok.result.isError, undefined);
  const body = parseText(ok.result);
  assert.equal(body.ok, true);
  assert.equal(body.edit.summary.counts.update_text, 1);
  assert.equal(body.edit.summary.counts.add_text, 0);
  assert.equal(runtimeCalls[0].target.segId, 'SEG-T2');
  assert.equal(runtimeCalls[0].newText, '江边');
});

test('tools/call jianying_inspect_draft performs read-only inspection and rejects arbitrary path args', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root, projects: [{ project_id: 'proj-1', draft_name: fx.name }] });
  let closed = false;
  const runtimeFactory = () => ({
    async start() {},
    async inspectDraft({ projectId }) {
      return {
        projectId,
        canvas: { width: 1280, height: 720, source: 'direct' },
        timing: { unit: 'ms', durationMs: 6000, durationUs: 6000000, reliable: true },
        state: { stateHash: 'hash-abc', verifiable: true, stateSource: 'canonical_draft_info_sha256' },
        counts: { total: 1, video: 1, image: 0, audio: 0, text: 0, other: 0 },
        resources: [],
        segments: [{ type: 'video', segId: 'SEG-V1', xmlId: 'v1' }],
      };
    },
    async close() { closed = true; },
  });
  const handle = createMcpHandler({ client, runtimeFactory, workflowOptions: { draftsRoot: fx.root } });

  const bad = await handle({
    jsonrpc: '2.0',
    id: 401,
    method: 'tools/call',
    params: { name: 'jianying_inspect_draft', arguments: { projectId: 'proj-1', draftDir: '/etc' } },
  });
  assert.equal(bad.result.isError, true);
  assert.equal(parseText(bad.result).code, 'INVALID_ARGUMENTS');

  const ok = await handle({
    jsonrpc: '2.0',
    id: 402,
    method: 'tools/call',
    params: { name: 'jianying_inspect_draft', arguments: { projectId: 'proj-1' } },
  });
  assert.equal(ok.result.isError, undefined);
  const body = parseText(ok.result);
  assert.equal(body.ok, true);
  assert.equal(body.state.stateHash, 'hash-abc');
  assert.equal(body.segments[0].segId, 'SEG-V1');
  assert.equal(closed, true);
  assert.equal(client.calls.some((c) => c.method === 'openDraft'), false);
});

test('R1.1b-C: MCP surfaces mirror warnings on success and preserves persisted=unknown + requestId on write timeout error', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root, projects: [{ project_id: 'proj-1', draft_name: fx.name }] });

  // 1) Mirror warning surfaced on success
  const warnHandle = createMcpHandler({
    client,
    workflowOptions: { draftsRoot: fx.root },
    runtimeFactory: () => ({
      async start() {},
      async openDraft() {},
      getSessionInfo() { return { sessionId: 's1', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 1, segmentCount: 1 }; },
      async addText(args) {
        return {
          type: 'add_text', text: args.text, contentVerified: true,
          commitStats: { requestId: 'req-mirror-1', applyAttempts: 1, applySucceeded: 1, writeAttempts: 1, writeSucceeded: 1, mirrorAttempts: 1, mirrorSucceeded: 0, mirrorStatus: 'failed', persisted: true },
          warnings: [{ code: 'DRAFT_ROOT_MIRROR_FAILED', committed: true, message: 'root mirror failed' }],
        };
      },
      readXml() { return '<draft></draft>'; },
      async close() {},
    }),
  });
  const okRes = await warnHandle({
    jsonrpc: '2.0', id: 501, method: 'tools/call',
    params: { name: 'jianying_edit_task', arguments: { projectId: 'proj-1', openAfter: false, operations: [{ type: 'add_text', text: 'hi' }] } },
  });
  assert.equal(okRes.result.isError, undefined);
  const okBody = parseText(okRes.result);
  assert.equal(okBody.edit.commitStats.mirrorStatus, 'failed');
  assert.equal(okBody.edit.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');
  assert.equal(okBody.edit.warnings[0].committed, true);

  // 2) Unknown persistence error preserves persisted='unknown', requestId, commitStats
  const timeoutHandle = createMcpHandler({
    client,
    workflowOptions: { draftsRoot: fx.root },
    runtimeFactory: () => ({
      async start() {},
      async openDraft() {},
      getSessionInfo() { return { sessionId: 's2', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 1, segmentCount: 1 }; },
      async addText() {
        throw new BlueprintKitError('DRAFT_RUNTIME_TIMEOUT', 'writeFile timed out', {
          persisted: 'unknown',
          stage: 'write_canonical',
          trace: { requestId: 'req-timeout-2', applyAttempts: 1, applySucceeded: 1, writeAttempts: 1, writeSucceeded: 0, mirrorAttempts: 0, mirrorSucceeded: 0, mirrorStatus: 'not_applicable', persisted: 'unknown' },
        });
      },
      async close() {},
    }),
  });
  const errRes = await timeoutHandle({
    jsonrpc: '2.0', id: 502, method: 'tools/call',
    params: { name: 'jianying_edit_task', arguments: { projectId: 'proj-1', openAfter: false, operations: [{ type: 'add_text', text: 'hi' }] } },
  });
  assert.equal(errRes.result.isError, true);
  const errBody = parseText(errRes.result);
  assert.equal(errBody.code, 'DRAFT_RUNTIME_TIMEOUT');
  assert.equal(errBody.persisted, 'unknown');
  assert.equal(errBody.requestId, 'req-timeout-2');
  assert.equal(errBody.commitStats.writeAttempts, 1);
  assert.equal(errBody.commitStats.writeSucceeded, 0);

  // 3) Explicit write rejection preserves stage from trace, persisted=false, and requestId
  const rejectHandle = createMcpHandler({
    client,
    workflowOptions: { draftsRoot: fx.root },
    runtimeFactory: () => ({
      async start() {},
      async openDraft() {},
      getSessionInfo() { return { sessionId: 's3', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 1, segmentCount: 1 }; },
      async addText() {
        throw new BlueprintKitError('DRAFT_RUNTIME_REQUEST_REJECTED', 'draft/writeFile rejected snapshot write', {
          persisted: false,
          stage: 'write_canonical',
          trace: { requestId: 'req-reject-3', stage: 'write_canonical', applyAttempts: 1, applySucceeded: 1, writeAttempts: 1, writeSucceeded: 0, mirrorAttempts: 0, mirrorSucceeded: 0, mirrorStatus: 'not_applicable', persisted: false },
        });
      },
      async close() {},
    }),
  });
  const rejRes = await rejectHandle({
    jsonrpc: '2.0', id: 503, method: 'tools/call',
    params: { name: 'jianying_edit_task', arguments: { projectId: 'proj-1', openAfter: false, operations: [{ type: 'add_text', text: 'hi' }] } },
  });
  assert.equal(rejRes.result.isError, true);
  const rejBody = parseText(rejRes.result);
  assert.equal(rejBody.code, 'DRAFT_RUNTIME_REQUEST_REJECTED');
  assert.equal(rejBody.persisted, false);
  assert.equal(rejBody.stage, 'write_canonical');
  assert.equal(rejBody.requestId, 'req-reject-3');
  assert.equal(rejBody.commitStats.writeAttempts, 1);
  assert.equal(rejBody.commitStats.writeSucceeded, 0);
});

test('R2 MCP: jianying_inspect_draft forwards pagination/filter args and jianying_edit_task supports dryRun preflight & subtitle ops', async () => {
  const fx = makeTempDraftFixture();
  const client = new FakeClient({}, { draftsRoot: fx.root, projects: [{ project_id: 'proj-1', draft_name: fx.name }] });
  const inspectCalls = [];
  const preflightCalls = [];
  const batchCalls = [];
  const runtimeFactory = () => ({
    async start() {},
    async openDraft() {},
    async inspectDraft(args) {
      inspectCalls.push(args);
      return {
        projectId: args.projectId,
        counts: { total: 6, video: 1, subtitle: 5, text: 0, image: 0, audio: 0, other: 0 },
        pagination: { totalMatched: 5, offset: args.offset ?? 0, limit: args.limit ?? 5, returned: 2, hasMore: true },
        segments: [{ type: 'subtitle', segId: 'SUB-1', text: 'A' }, { type: 'subtitle', segId: 'SUB-2', text: 'B' }],
        state: { stateHash: 'hash-sub' },
      };
    },
    preflightOperations(ops) {
      preflightCalls.push(ops);
      return { dryRun: true, ok: true, stateHash: 'hash-sub', summary: { addedCount: 2, updatedCount: 0, deletedCount: 0, unchangedCount: 0 }, perOpPlans: [] };
    },
    getSessionInfo() { return { sessionId: 've-sub', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 1, segmentCount: 3 }; },
    inspect() {
      return {
        counts: { total: 1, video: 1, subtitle: 0, text: 0, image: 0, audio: 0, other: 0 },
        timing: { mainDurationMs: 12000, durationMs: 12000 },
        state: { stateHash: 'hash-sub', verifiable: true },
        segments: [{ type: 'video', segId: 'V1', xmlId: 'v1', startMs: 0, endMs: 12000, durationMs: 12000 }],
      };
    },
    async applyBatch(ops) {
      batchCalls.push(ops);
      return [{ type: 'import_subtitles', addedCount: 2, commitStats: { applyAttempts: 1, applySucceeded: 1, writeAttempts: 1, writeSucceeded: 1, mirrorAttempts: 0, mirrorSucceeded: 0, mirrorStatus: 'not_applicable', persisted: true } }];
    },
    readXml() { return '<draft></draft>'; },
    async close() {},
  });
  const handle = createMcpHandler({ client, runtimeFactory, workflowOptions: { draftsRoot: fx.root } });

  // 1) Filtered/paginated inspect
  const inspRes = await handle({
    jsonrpc: '2.0', id: 601, method: 'tools/call',
    params: { name: 'jianying_inspect_draft', arguments: { projectId: 'proj-1', onlySubtitles: true, startMs: 0, endMs: 10000, offset: 0, limit: 2 } },
  });
  assert.equal(inspRes.result.isError, undefined);
  const inspBody = parseText(inspRes.result);
  assert.equal(inspBody.ok, true);
  assert.equal(inspBody.pagination.hasMore, true);
  assert.equal(inspectCalls[0].onlySubtitles, true);
  assert.equal(inspectCalls[0].limit, 2);

  // 2) dryRun: true runs read-only preflight with zero writes and never opens UI
  const dryRes = await handle({
    jsonrpc: '2.0', id: 602, method: 'tools/call',
    params: {
      name: 'jianying_edit_task',
      arguments: {
        projectId: 'proj-1',
        dryRun: true,
        operations: [{ type: 'import_subtitles', srtText: '1\n00:00:00,500 --> 00:00:01,500\n山城\n' }],
      },
    },
  });
  assert.equal(dryRes.result.isError, undefined);
  const dryBody = parseText(dryRes.result);
  assert.equal(dryBody.ok, true);
  assert.equal(dryBody.dryRun, true);
  assert.equal(preflightCalls.length, 1);
  assert.equal(batchCalls.length, 0);
  assert.equal(client.calls.some((c) => c.method === 'openDraft'), false);

  // 3) Real import_subtitles through MCP routes to applyBatch
  const impRes = await handle({
    jsonrpc: '2.0', id: 603, method: 'tools/call',
    params: {
      name: 'jianying_edit_task',
      arguments: {
        projectId: 'proj-1',
        openAfter: false,
        operations: [{ type: 'import_subtitles', cues: [{ startMs: 500, endMs: 1500, text: '山城' }, { startMs: 2000, endMs: 3000, text: '灯亮了' }] }],
      },
    },
  });
  assert.equal(impRes.result.isError, undefined);
  const impBody = parseText(impRes.result);
  assert.equal(impBody.ok, true);
  assert.equal(impBody.edit.summary.counts.import_subtitles, 1);
  assert.equal(batchCalls.length, 1);
});

test('tools/call R6 archive tools validate arguments and perform offline verify/compare', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jy-mcp-r6-'));
  const client = new FakeClient({}, { draftsRoot: tmp, projects: [] });
  const handle = createMcpHandler({ client, workflowOptions: { draftsRoot: tmp } });

  const badVerify = await handle({
    jsonrpc: '2.0', id: 701, method: 'tools/call',
    params: { name: 'jianying_verify_archive', arguments: {} },
  });
  assert.equal(badVerify.result.isError, true);
  assert.equal(parseText(badVerify.result).code, 'INVALID_ARGUMENTS');

  const relVerify = await handle({
    jsonrpc: '2.0', id: 702, method: 'tools/call',
    params: { name: 'jianying_verify_archive', arguments: { archiveDir: 'relative/path' } },
  });
  const relBody = parseText(relVerify.result);
  assert.equal(relBody.valid, false);
  assert.equal(relBody.errors[0].code, 'INVALID_OPTIONS');

  const missingDir = join(tmp, 'no-such-archive');
  mkdirSync(missingDir);
  const incVerify = await handle({
    jsonrpc: '2.0', id: 703, method: 'tools/call',
    params: { name: 'jianying_verify_archive', arguments: { archiveDir: missingDir } },
  });
  const incBody = parseText(incVerify.result);
  assert.equal(incBody.valid, false);
  assert.equal(incBody.complete, false);
  assert.ok(incBody.errors.some((e) => e.code === 'ARCHIVE_INCOMPLETE'));

  const badCmp = await handle({
    jsonrpc: '2.0', id: 704, method: 'tools/call',
    params: { name: 'jianying_compare_archive', arguments: { leftArchiveDir: missingDir } },
  });
  assert.equal(badCmp.result.isError, true);
  assert.equal(parseText(badCmp.result).code, 'INVALID_ARGUMENTS');

  const badRestore = await handle({
    jsonrpc: '2.0', id: 705, method: 'tools/call',
    params: { name: 'jianying_restore_archive', arguments: { archiveDir: missingDir, newProjectName: 'copy', managedMediaDir: join(tmp, 'media'), expectedManifestSha256: 'abc' } },
  });
  assert.equal(badRestore.result.isError, true);
  assert.equal(parseText(badRestore.result).code, 'ARCHIVE_INVALID');
});
