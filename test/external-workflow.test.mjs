import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  inspectDraft,
  validateOperations,
  normalizeExportOptions,
  resolveDraftDirectory,
  editDraftDirect,
  runDirectEditTask,
  runDirectEditAndExport,
  runDirectCreateEditAndExport,
  MAX_OPERATIONS,
} from '../src/external-workflow.mjs';
import { BlueprintKitError } from '../src/errors.mjs';

function tempDir(prefix = 'jyj-wf-') { return mkdtempSync(join(tmpdir(), prefix)); }
function makeDraft(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'draft_info.json'), '{}');
  return dir;
}
function makeAssets() {
  const root = tempDir('jyj-wf-assets-');
  const video = join(root, 'main.mp4'); writeFileSync(video, 'fake-video');
  const image = join(root, 'title.png'); writeFileSync(image, 'fake-image');
  return { root, video, image };
}

class FakeBridge {
  constructor({ openProjectId = 'other-proj', projects = [], draftsRoot, previewDurationUs = 2000000 } = {}) {
    this.calls = [];
    this.state = { ready: Boolean(openProjectId), projectId: openProjectId || '', projectName: openProjectId === 'other-proj' ? 'Other Draft' : 'Draft' };
    this.projects = projects;
    this.draftsRoot = draftsRoot;
    this.previewDurationUs = previewDurationUs;
    this.exportError = null;
  }
  async getEditorState() { this.calls.push({ method: 'getEditorState' }); return this.state; }
  async listProjects({ pageSize = 50, cursor } = {}) {
    this.calls.push({ method: 'listProjects', pageSize, cursor });
    const start = cursor ? Number(String(cursor).replace('page-', '')) : 0;
    const items = this.projects.slice(start, start + Math.min(pageSize, 2)); // 2 per page to exercise pagination
    const next = start + items.length;
    return { projects: items, hasMore: next < this.projects.length, nextCursor: next < this.projects.length ? `page-${next}` : null };
  }
  async createDraft({ name, draftId, timeoutMs } = {}) {
    this.calls.push({ method: 'createDraft', name, draftId, timeoutMs });
    const dir = join(this.draftsRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'draft_info.json'), '{}');
    // Real POST /editor/project/create creates on disk without switching the open editor project.
    return { projectId: 'new-project-id', name, status: 'created', draftId: draftId ?? 'AUTO', response: {} };
  }
  async openDraft({ projectId, confirmSwitch } = {}) {
    this.calls.push({ method: 'openDraft', projectId, confirmSwitch });
    this.state = { ready: true, projectId, projectName: 'Opened' };
    return { status: 'opened', projectId, switched: true, state: this.state };
  }
  async getPreviewState({ projectId } = {}) {
    this.calls.push({ method: 'getPreviewState', projectId });
    return { ready: true, projectId, durationUs: this.previewDurationUs, width: 1920, height: 1080, timelineId: 'tl-1', preview: { durationUs: this.previewDurationUs } };
  }
  async startExport(options) {
    this.calls.push({ method: 'startExport', options });
    if (this.exportError) throw this.exportError;
    return { started: { jobId: 'job-1', projectId: options.projectId }, result: { status: 'completed', terminal: true, videoPath: '/abs/out/demo.mp4' } };
  }
}

function makeFakeRuntimeFactory() {
  const state = { created: [], instances: [] };
  state.runtimeFactory = (options) => {
    const runtime = {
      options,
      calls: [],
      opened: null,
      closed: false,
      async start() { this.calls.push(['start']); },
      async openDraft(args) { this.opened = args; this.calls.push(['openDraft', args]); return { sessionId: 've-session-fake', draftRef: 'local://fake', revision: 0 }; },
      async addVideo(args) { this.calls.push(['addVideo', args]); return { type: 'add_video', path: args.path, revision: 1, segmentIds: ['seg-v1'] }; },
      async addImage(args) { this.calls.push(['addImage', args]); return { type: 'add_image', path: args.path, assetRef: 'image1', revision: 2, refVerified: true }; },
      async addText(args) { this.calls.push(['addText', args]); return { type: 'add_text', text: args.text, revision: 3, contentVerified: true }; },
      getSessionInfo() { return { sessionId: 've-session-fake', draftRef: 'local://fake', workspaceDir: '/tmp/ws-fake', revision: 3, segmentCount: 3 }; },
      readXml() { return '<draft></draft>'; },
      async close() { this.closed = true; this.calls.push(['close']); },
    };
    state.instances.push(runtime);
    state.created.push(options);
    return runtime;
  };
  return state;
}

test('validateOperations accepts the three structured operations and normalizes paths', () => {
  const { video, image } = makeAssets();
  const ops = validateOperations([
    { type: 'add_video', path: video },
    { type: 'add_image', path: image, startMs: 100, durationMs: 2500 },
    { type: 'add_text', text: '标题', startMs: 0, durationMs: 3000, size: 14, color: '#FFD400', bold: true, x: 0, y: 0.32, scale: 1, rotation: 0 },
  ]);
  assert.equal(ops.length, 3);
  assert.deepEqual(ops[0], { type: 'add_video', path: resolve(video) });
  assert.deepEqual(ops[1], { type: 'add_image', path: resolve(image), startMs: 100, durationMs: 2500 });
  assert.equal(ops[2].type, 'add_text');
  assert.equal(ops[2].text, '标题');
  for (const bad of [
    undefined, [], 'x', [null], [{}],
    [{ type: 'add_sticker', path: video }],
    [{ type: 'add_video', path: 'relative.mp4' }],
    [{ type: 'add_video', path: video, extra: 1 }],
    [{ type: 'add_video', path: join(video, 'missing.mp4') }],
    [{ type: 'add_image', path: image, durationMs: 0 }],
    [{ type: 'add_image', path: image, startMs: -1 }],
    [{ type: 'add_text', text: '' }],
    [{ type: 'add_text', text: 'x', bold: 'true' }],
    [{ type: 'add_text', text: 'x', color: '' }],
    [{ type: 'add_text', text: 'x', y: 'top' }],
    [{ type: 'add_audio', path: video, volume: 1001 }],
    [{ type: 'add_audio', path: video, volume: -1 }],
    Array.from({ length: MAX_OPERATIONS + 1 }, () => ({ type: 'add_text', text: 'x' })),
  ]) {
    assert.throws(() => validateOperations(bad), (e) => e instanceof BlueprintKitError && e.code === 'INVALID_OPERATIONS', `expected INVALID_OPERATIONS for ${JSON.stringify(bad)?.slice(0, 80)}`);
  }
});

test('normalizeExportOptions applies MP4/video defaults and validates options', () => {
  const dir = tempDir('jyj-wf-out-');
  const normalized = normalizeExportOptions({ directory: dir, resolution: '480P', frameRate: 30 });
  assert.equal(normalized.directory, resolve(dir));
  assert.equal(normalized.format, 'MP4');
  assert.deepEqual(normalized.outputs, ['video']);
  assert.equal(normalized.wait, true);
  assert.equal(normalized.resolution, '480P');
  for (const bad of [undefined, {}, { directory: 'relative/out' }, { directory: dir, resolution: '999P' }, { directory: dir, format: 'AVI' }, { directory: dir, frameRate: 29 }, { directory: dir, outputs: [] }, { directory: dir, wait: false }]) {
    assert.throws(() => normalizeExportOptions(bad), (e) => e instanceof BlueprintKitError && e.code === 'INVALID_EXPORT_OPTIONS', `expected INVALID_EXPORT_OPTIONS for ${JSON.stringify(bad)}`);
  }
});

test('resolveDraftDirectory resolves by name, rejects traversal, and pages project list for projectId', async () => {
  const root = tempDir('jyj-wf-drafts-');
  const dirA = makeDraft(root, 'Draft A');
  makeDraft(root, 'Draft B');
  makeDraft(root, 'Draft C');
  assert.equal(await resolveDraftDirectory({ draftName: 'Draft A', draftsRoot: root }), dirA);
  await assert.rejects(() => resolveDraftDirectory({ draftName: '../escape', draftsRoot: root }), (e) => e.code === 'DRAFT_DIRECTORY_INVALID');
  await assert.rejects(() => resolveDraftDirectory({ draftName: 'Missing', draftsRoot: root }), (e) => e.code === 'DRAFT_NOT_FOUND');
  const bridge = new FakeBridge({ projects: [
    { project_id: 'p-a', draft_name: 'Draft A' },
    { project_id: 'p-b', draft_name: 'Draft B' },
    { project_id: 'p-c', draft_name: 'Draft C' },
  ] });
  const resolved = await resolveDraftDirectory({ projectId: 'p-c', draftsRoot: root, bridge });
  assert.equal(resolved, join(root, 'Draft C'));
  assert.ok(bridge.calls.filter((c) => c.method === 'listProjects').length >= 2);
  await assert.rejects(() => resolveDraftDirectory({ projectId: 'p-missing', draftsRoot: root, bridge }), (e) => e.code === 'DRAFT_DIRECTORY_UNRESOLVED');
});

test('editDraftDirect rejects drafts currently open in the editor before creating a runtime', async () => {
  const { video } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Open Draft');
  const bridge = new FakeBridge({ openProjectId: 'p-open', projects: [{ project_id: 'p-open', draft_name: 'Open Draft' }] });
  const factory = makeFakeRuntimeFactory();
  await assert.rejects(() => editDraftDirect({ projectId: 'p-open', draftDir, operations: [{ type: 'add_video', path: video }], bridge, runtimeFactory: factory.runtimeFactory }), (e) => e.code === 'DRAFT_IS_OPEN_IN_EDITOR' && e.openProjectId === 'p-open');
  assert.equal(factory.instances.length, 0);
});

test('editDraftDirect applies operations in order, closes runtime, and resolves draftDir via projectId', async () => {
  const { video, image } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Project Draft');
  const bridge = new FakeBridge({ openProjectId: 'other-proj', projects: [{ project_id: 'p-1', draft_name: 'Project Draft' }] });
  const factory = makeFakeRuntimeFactory();
  const progress = [];
  const result = await editDraftDirect({
    projectId: 'p-1',
    draftsRoot: root,
    operations: [
      { type: 'add_video', path: video },
      { type: 'add_image', path: image, startMs: 250, durationMs: 2500 },
      { type: 'add_text', text: '正式集成', durationMs: 2000, color: '#00FFFF' },
    ],
    workspaceDir: '/tmp/explicit-ws',
    bridge,
    runtimeFactory: factory.runtimeFactory,
    onProgress: (p) => progress.push(`${p.index + 1}/${p.total}:${p.type}`),
  });
  assert.equal(result.projectId, 'p-1');
  assert.equal(result.draftDir, draftDir);
  assert.equal(result.operations.length, 3);
  assert.deepEqual(result.summary.counts, { add_video: 1, add_image: 1, add_text: 1 });
  assert.equal(result.summary.operationCount, 3);
  assert.equal(result.session.sessionId, 've-session-fake');
  assert.equal(result.xml, '<draft></draft>');
  assert.deepEqual(progress, ['1/3:add_video', '2/3:add_image', '3/3:add_text']);
  assert.equal(factory.instances.length, 1);
  const runtime = factory.instances[0];
  assert.equal(runtime.closed, true);
  assert.equal(runtime.opened.draftDir, draftDir);
  assert.equal(factory.created[0].workspaceDir, '/tmp/explicit-ws');
  assert.deepEqual(runtime.calls.map((c) => c[0]), ['start', 'openDraft', 'addVideo', 'addImage', 'addText', 'close']);
  const addTextCall = runtime.calls.find((c) => c[0] === 'addText');
  assert.equal(addTextCall[1].text, '正式集成');
  assert.equal(Object.prototype.hasOwnProperty.call(addTextCall[1], 'type'), false);
  assert.ok(bridge.calls.some((c) => c.method === 'listProjects'));
  assert.equal(bridge.calls.some((c) => c.method === 'openDraft'), false);
});

test('runDirectEditTask opens the edited draft and returns preview; openAfter:false skips opening', async () => {
  const { video } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Task Draft');
  const factory = makeFakeRuntimeFactory();
  const bridge = new FakeBridge({ openProjectId: 'other-proj' });
  const result = await runDirectEditTask({ projectId: 'p-task', draftDir, operations: [{ type: 'add_video', path: video }], bridge, runtimeFactory: factory.runtimeFactory, openAfter: true });
  assert.equal(result.edit.operations.length, 1);
  assert.equal(result.opened.status, 'opened');
  assert.equal(result.opened.projectId, 'p-task');
  assert.equal(result.preview.durationUs, 2000000);
  assert.deepEqual(bridge.calls.map((c) => c.method), ['getEditorState', 'openDraft', 'getPreviewState']);
  assert.equal(bridge.calls[1].confirmSwitch, true);

  const factory2 = makeFakeRuntimeFactory();
  const bridge2 = new FakeBridge({ openProjectId: 'other-proj' });
  const result2 = await runDirectEditTask({ projectId: 'p-task', draftDir, operations: [{ type: 'add_video', path: video }], bridge: bridge2, runtimeFactory: factory2.runtimeFactory, openAfter: false });
  assert.equal(result2.opened, null);
  assert.equal(result2.preview, null);
  assert.equal(bridge2.calls.some((c) => c.method === 'openDraft'), false);
});

test('runDirectEditAndExport edits, opens, verifies preview then exports', async () => {
  const { video } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Export Draft');
  const factory = makeFakeRuntimeFactory();
  const bridge = new FakeBridge({ openProjectId: 'other-proj' });
  const result = await runDirectEditAndExport({
    projectId: 'p-exp', draftDir,
    operations: [{ type: 'add_video', path: video }],
    exportOptions: { directory: root, title: 'demo', resolution: '480P', format: 'MP4', frameRate: 30, outputs: ['video'] },
    bridge, runtimeFactory: factory.runtimeFactory,
  });
  assert.equal(result.projectId, 'p-exp');
  assert.equal(result.edit.operations[0].type, 'add_video');
  assert.equal(result.preview.durationUs, 2000000);
  assert.equal(result.export.result.status, 'completed');
  assert.equal(typeof result.elapsedMs, 'number');
  assert.deepEqual(bridge.calls.map((c) => c.method), ['getEditorState', 'openDraft', 'getPreviewState', 'startExport']);
  const exportCall = bridge.calls.find((c) => c.method === 'startExport');
  assert.equal(exportCall.options.projectId, 'p-exp');
  assert.equal(exportCall.options.format, 'MP4');
  assert.deepEqual(exportCall.options.outputs, ['video']);
  assert.equal(exportCall.options.wait, true);
});

test('runDirectEditAndExport blocks empty timelines and invalid export options before editing', async () => {
  const { video } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Empty Draft');
  const factory = makeFakeRuntimeFactory();
  const emptyBridge = new FakeBridge({ openProjectId: 'other-proj', previewDurationUs: 0 });
  await assert.rejects(() => runDirectEditAndExport({
    projectId: 'p-empty', draftDir, operations: [{ type: 'add_video', path: video }],
    exportOptions: { directory: root }, bridge: emptyBridge, runtimeFactory: factory.runtimeFactory,
  }), (e) => e.code === 'EMPTY_TIMELINE');
  assert.equal(emptyBridge.calls.some((c) => c.method === 'startExport'), false);
  assert.equal(factory.instances[0].closed, true);

  const factory2 = makeFakeRuntimeFactory();
  const bridge2 = new FakeBridge({ openProjectId: 'other-proj' });
  await assert.rejects(() => runDirectEditAndExport({
    projectId: 'p-invalid', draftDir, operations: [{ type: 'add_video', path: video }],
    exportOptions: { directory: 'relative/out' }, bridge: bridge2, runtimeFactory: factory2.runtimeFactory,
  }), (e) => e.code === 'INVALID_EXPORT_OPTIONS');
  assert.equal(factory2.instances.length, 0);
  assert.equal(bridge2.calls.length, 0);
});

test('runDirectCreateEditAndExport creates, edits via runtime, opens, verifies and exports', async () => {
  const { video, image } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const factory = makeFakeRuntimeFactory();
  const bridge = new FakeBridge({ openProjectId: 'other-proj', draftsRoot: root });
  const result = await runDirectCreateEditAndExport({
    name: 'AI External Draft', draftsRoot: root,
    operations: [{ type: 'add_video', path: video }, { type: 'add_image', path: image }],
    exportOptions: { directory: root, title: 'ext', resolution: '480P', format: 'MP4', frameRate: 30, outputs: ['video'] },
    bridge, runtimeFactory: factory.runtimeFactory,
  });
  assert.equal(result.created.projectId, 'new-project-id');
  assert.equal(result.projectId, 'new-project-id');
  assert.equal(result.draftDir, join(root, 'AI External Draft'));
  assert.equal(result.edit.operations.length, 2);
  assert.equal(result.edit.summary.counts.add_video, 1);
  assert.equal(result.edit.summary.counts.add_image, 1);
  assert.equal(result.preview.durationUs, 2000000);
  assert.equal(result.export.result.status, 'completed');
  assert.deepEqual(bridge.calls.map((c) => c.method), ['createDraft', 'getEditorState', 'openDraft', 'getPreviewState', 'startExport']);
  assert.equal(factory.instances[0].closed, true);
});

test('runDirectCreateEditAndExport validates operations/options before creating a draft', async () => {
  const root = tempDir('jyj-wf-drafts-');
  const factory = makeFakeRuntimeFactory();
  const bridge = new FakeBridge({ openProjectId: 'other-proj', draftsRoot: root });
  await assert.rejects(() => runDirectCreateEditAndExport({ name: 'Bad', draftsRoot: root, operations: [], exportOptions: { directory: root }, bridge, runtimeFactory: factory.runtimeFactory }), (e) => e.code === 'INVALID_OPERATIONS');
  await assert.rejects(() => runDirectCreateEditAndExport({ name: 'Bad', draftsRoot: root, operations: [{ type: 'add_text', text: 'x' }], exportOptions: { directory: 'rel' }, bridge, runtimeFactory: factory.runtimeFactory }), (e) => e.code === 'INVALID_EXPORT_OPTIONS');
  assert.equal(bridge.calls.length, 0);
  assert.equal(factory.instances.length, 0);
});

test('editDraftDirect seeds first add_video even when set_canvas precedes it in batch mode', async () => {
  const { video, image } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Batch Canvas First Draft');
  const bridge = new FakeBridge({ openProjectId: 'other-proj' });
  const calls = [];
  let segmentCount = 0;
  const runtimeFactory = () => ({
    async start() { calls.push('start'); },
    async openDraft() { calls.push('openDraft'); return { sessionId: 've-batch', revision: 0 }; },
    getSessionInfo() { return { sessionId: 've-batch', draftRef: 'local://batch', workspaceDir: '/tmp/ws', revision: 2, segmentCount }; },
    async addVideo(args) { calls.push(['addVideo', args.path]); segmentCount = 1; return { type: 'add_video', path: args.path, revision: 1 }; },
    async applyBatch(batchOps) {
      assert.equal(segmentCount > 0, true, 'main track must be seeded before applyBatch');
      calls.push(['applyBatch', batchOps.map((o) => o.type)]);
      segmentCount += batchOps.length;
      return batchOps.map((o) => ({ type: o.type, revision: 2 }));
    },
    readXml() { return '<draft width="1920" height="1080"></draft>'; },
    async close() { calls.push('close'); },
  });

  const result = await editDraftDirect({
    projectId: 'p-batch',
    draftDir,
    operations: [
      { type: 'set_canvas', width: 1920, height: 1080 },
      { type: 'add_video', path: video },
      { type: 'add_image', path: image, startMs: 0, durationMs: 2000 },
    ],
    bridge,
    runtimeFactory,
  });
  assert.deepEqual(result.operations.map((o) => [o.index, o.type]), [
    [0, 'set_canvas'],
    [1, 'add_video'],
    [2, 'add_image'],
  ]);
  assert.deepEqual(calls, ['start', 'openDraft', ['addVideo', resolve(video)], ['applyBatch', ['set_canvas', 'add_image']], 'close']);
});

test('editDraftDirect falls back to sequential mode on empty draft with no add_video', async () => {
  const { image } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'No Video Draft');
  const bridge = new FakeBridge({ openProjectId: 'other-proj' });
  const calls = [];
  const runtimeFactory = () => ({
    async start() { calls.push('start'); },
    async openDraft() { calls.push('openDraft'); return { sessionId: 've-seq', revision: 0 }; },
    getSessionInfo() { return { sessionId: 've-seq', draftRef: 'local://seq', workspaceDir: '/tmp/ws', revision: 3, segmentCount: 0 }; },
    async setCanvasSize(args) { calls.push('setCanvasSize'); return { type: 'set_canvas', ...args }; },
    async addImage() { calls.push('addImage'); return { type: 'add_image' }; },
    async addText() { calls.push('addText'); return { type: 'add_text' }; },
    async applyBatch() { throw new Error('applyBatch must not be called on unseeded empty draft'); },
    readXml() { return '<draft></draft>'; },
    async close() { calls.push('close'); },
  });

  const result = await editDraftDirect({
    projectId: 'p-seq',
    draftDir,
    operations: [
      { type: 'set_canvas', width: 1080, height: 1920 },
      { type: 'add_image', path: image },
      { type: 'add_text', text: '仅图文' },
    ],
    bridge,
    runtimeFactory,
  });
  assert.equal(result.operations.length, 3);
  assert.deepEqual(calls, ['start', 'openDraft', 'setCanvasSize', 'addImage', 'addText', 'close']);
});

test('inspectDraft performs read-only inspection without opening UI and validateOperations accepts update_text', async () => {
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Inspect Draft');
  const ops = validateOperations([
    { type: 'update_text', target: { segId: 'SEG-T2' }, expectedText: '山城', newText: '江边', expectedStateHash: 'abc123' },
  ]);
  assert.equal(ops[0].type, 'update_text');
  assert.deepEqual(ops[0].target, { segId: 'SEG-T2' });

  for (const bad of [
    [{ type: 'update_text', target: {}, newText: 'x' }],
    [{ type: 'update_text', target: { segId: 'S1', unknown: '1' }, newText: 'x' }],
    [{ type: 'update_text', target: { segId: 'S1' }, newText: '' }],
  ]) {
    assert.throws(() => validateOperations(bad), (e) => e instanceof BlueprintKitError && e.code === 'INVALID_OPERATIONS');
  }

  const bridge = new FakeBridge({ openProjectId: 'other-proj' });
  let closed = false;
  const runtimeFactory = () => ({
    async start() {},
    async inspectDraft({ draftDir: d }) {
      return { draftDir: d, counts: { total: 2, video: 1, text: 1 }, segments: [] };
    },
    async close() { closed = true; },
  });
  const res = await inspectDraft({ draftDir, bridge, runtimeFactory });
  assert.equal(res.draftDir, draftDir);
  assert.equal(res.counts.total, 2);
  assert.equal(closed, true);
  assert.equal(bridge.calls.length, 0);
});

test('editDraftDirect routes 1-4 ops with update_text without miscounting it as add_text', async () => {
  const { video, image } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Update Batch Draft');
  const bridge = new FakeBridge({ openProjectId: 'other-proj' });

  // 1-op sequential route
  const seqCalls = [];
  const seqFactory = () => ({
    async start() {},
    async openDraft() {},
    getSessionInfo() { return { sessionId: 's1', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 1, segmentCount: 6 }; },
    async updateText(args) { seqCalls.push(['updateText', args]); return { type: 'update_text', newText: args.newText }; },
    readXml() { return '<draft></draft>'; },
    async close() {},
  });
  const r1 = await editDraftDirect({
    projectId: 'p1',
    draftDir,
    operations: [{ type: 'update_text', target: { segId: 'SEG-T2' }, expectedText: '山城', newText: '江边' }],
    bridge,
    runtimeFactory: seqFactory,
  });
  assert.equal(r1.summary.counts.update_text, 1);
  assert.equal(r1.summary.counts.add_text, 0);
  assert.equal(seqCalls.length, 1);

  // 3-op batch route
  const batchCalls = [];
  const batchFactory = () => ({
    async start() {},
    async openDraft() {},
    getSessionInfo() { return { sessionId: 's2', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 2, segmentCount: 6 }; },
    async applyBatch(ops) { batchCalls.push(ops.map((o) => o.type)); return ops.map((o) => ({ type: o.type })); },
    readXml() { return '<draft></draft>'; },
    async close() {},
  });
  const r3 = await editDraftDirect({
    projectId: 'p1',
    draftDir,
    operations: [
      { type: 'update_text', target: { segId: 'SEG-T2' }, expectedText: '山城', newText: '江边' },
      { type: 'add_video', path: video },
      { type: 'add_image', path: image },
    ],
    bridge,
    runtimeFactory: batchFactory,
  });
  assert.deepEqual(batchCalls, [['update_text', 'add_video', 'add_image']]);
  assert.equal(r3.summary.counts.update_text, 1);
  assert.equal(r3.summary.counts.add_text, 0);
  assert.equal(r3.summary.counts.add_video, 1);
  assert.equal(r3.summary.counts.add_image, 1);
});

test('R1.1b-A3: pre-flight rejects stale/invalid 2-op and empty-draft requests before first write, and 2-op valid mix batches cleanly', async () => {
  const { video, image } = makeAssets();
  const root = tempDir('jyj-wf-drafts-');
  const draftDir = makeDraft(root, 'Preflight Draft');
  const bridge = new FakeBridge({ openProjectId: 'other-proj' });

  const makeMockRuntime = ({ segmentCount, stateHash = 'H2', texts = [{ type: 'text', segId: 'SEG-T2', xmlId: 't2', text: '山城', subCount: 1, hasTemplate: false, hasRangeStyles: false }] }) => {
    const writes = [];
    const runtime = {
      writes,
      async start() {},
      async openDraft() {},
      getSessionInfo() { return { sessionId: 's', draftRef: 'local://d', workspaceDir: '/tmp/ws', revision: 1, segmentCount }; },
      inspect() {
        return {
          state: { stateHash, verifiable: true, stateSource: 'canonical_draft_info_sha256' },
          segments: texts,
        };
      },
      async addVideo() { writes.push('addVideo'); return { type: 'add_video' }; },
      async addImage() { writes.push('addImage'); return { type: 'add_image' }; },
      async updateText() { writes.push('updateText'); return { type: 'update_text' }; },
      async applyBatch(batchOps) {
        writes.push(['applyBatch', batchOps.map((o) => o.type)]);
        const sharedStats = { requestId: 'req-2op', applyAttempts: 1, applySucceeded: 1, writeAttempts: 1, writeSucceeded: 1, mirrorAttempts: 0, mirrorSucceeded: 0, mirrorStatus: 'not_applicable', persisted: true };
        return batchOps.map((o) => ({ type: o.type, commitStats: sharedStats }));
      },
      readXml() { return '<draft></draft>'; },
      async close() {},
    };
    return runtime;
  };

  // 1) [add_image, update_text(old H1)] -> rejected BEFORE addImage writes
  const rt1 = makeMockRuntime({ segmentCount: 6, stateHash: 'H2' });
  await assert.rejects(
    () => editDraftDirect({
      projectId: 'p1', draftDir, bridge, runtimeFactory: () => rt1,
      operations: [
        { type: 'add_image', path: image, startMs: 0, durationMs: 1000 },
        { type: 'update_text', target: { segId: 'SEG-T2' }, expectedText: '山城', newText: '江边', expectedStateHash: 'H1' },
      ],
    }),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE' && e.stage === 'preflight',
  );
  assert.equal(rt1.writes.length, 0);

  // 2) Empty draft [add_video, update_text(nonexistent)] -> rejected BEFORE addVideo seeds main track
  const rt2 = makeMockRuntime({ segmentCount: 0, stateHash: 'H0', texts: [] });
  await assert.rejects(
    () => editDraftDirect({
      projectId: 'p1', draftDir, bridge, runtimeFactory: () => rt2,
      operations: [
        { type: 'add_video', path: video },
        { type: 'update_text', target: { segId: 'SEG-MISSING' }, newText: '江边' },
      ],
    }),
    (e) => e instanceof BlueprintKitError && e.code === 'TARGET_SEGMENT_NOT_FOUND',
  );
  assert.equal(rt2.writes.length, 0);

  // 3) Valid 2-op [add_image, update_text(H2)] on non-empty draft -> single applyBatch, deduplicated commitStats (no double counting)
  const rt3 = makeMockRuntime({ segmentCount: 6, stateHash: 'H2' });
  const r3 = await editDraftDirect({
    projectId: 'p1', draftDir, bridge, runtimeFactory: () => rt3,
    operations: [
      { type: 'add_image', path: image, startMs: 0, durationMs: 1000 },
      { type: 'update_text', target: { segId: 'SEG-T2' }, expectedText: '山城', newText: '江边', expectedStateHash: 'H2' },
    ],
  });
  assert.deepEqual(rt3.writes, [['applyBatch', ['add_image', 'update_text']]]);
  assert.equal(r3.commitStats.requestCount, 1);
  assert.equal(r3.commitStats.applyAttempts, 1);
  assert.equal(r3.commitStats.writeAttempts, 1);
});
