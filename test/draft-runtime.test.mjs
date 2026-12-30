import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DraftRuntimeClient,
  VideoEditorGateway,
  initBlueprintWorkspace,
  buildOverlayImageXml,
  buildAbsoluteTextXml,
} from '../src/draft-runtime.mjs';
import { BlueprintKitError } from '../src/errors.mjs';

function tempDir(prefix = 'jyj-rt-') { return mkdtempSync(join(tmpdir(), prefix)); }

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('initBlueprintWorkspace writes the five native template files and is idempotent', () => {
  const ws = join(tempDir(), 'blueprint');
  assert.equal(initBlueprintWorkspace(ws), true);
  for (const file of ['blueprint.json', 'target_draft.xml', 'current_draft.xml', 'resource_map.json', 'id_map.json']) {
    assert.equal(existsSync(join(ws, file)), true, `${file} should exist`);
  }
  const bp = JSON.parse(readFileSync(join(ws, 'blueprint.json'), 'utf8'));
  assert.equal(bp.protocol, 'xmldraft');
  assert.equal(bp.target_state, 'uninitialized');
  writeFileSync(join(ws, 'custom.txt'), 'keep');
  assert.equal(initBlueprintWorkspace(ws), false);
  assert.equal(existsSync(join(ws, 'custom.txt')), true);
});

test('XML builders emit absolute-layout text and multi-track image fragments', () => {
  const text = buildAbsoluteTextXml({ id: 't1', text: 'A & "B"', color: '#FFD400', y: 0.5 });
  assert.match(text, /layout="absolute"/);
  assert.match(text, /x="0" y="0.5"/);
  assert.match(text, /max_width="-1" max_height="-1"/);
  assert.match(text, /text="A &amp; &quot;B&quot;"/);
  assert.equal(text.includes('justify-self'), false);
  const image = buildOverlayImageXml({ id: 'i1', assetRef: 'image1', startMs: 100, durationMs: 2500 });
  assert.match(image, /<image id="i1" ref="image1">/);
  assert.match(image, /start="100" duration="2500"/);
});

// ---------------------------------------------------------------------------
// VideoEditorGateway protocol against a fake Unix socket service
// ---------------------------------------------------------------------------

function startFakeService({ mode = 'success' } = {}) {
  const dir = tempDir('jyj-gw-');
  const endpoint = join(dir, 've.sock');
  const requests = [];
  const sockets = new Set();
  let uid = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        requests.push(msg);
        const write = (payload) => socket.write(`${JSON.stringify(payload)}\n`);
        if (msg.domain === 'system' && msg.operation === 'health') {
          write({ id: msg.id, ok: true, protocolVersion: 1, result: { pid: process.pid, ready: true, editOperationProtocol: 1, operationResultAckProtocol: 1, draftWorkerProtocol: 1, controlTransport: 'persistent-jsonl-v1', controlLane: msg.params.controlLane, controlLimits: {} } });
        } else if (msg.domain === 'player' && msg.operation === 'create') {
          write({ id: msg.id, ok: true, protocolVersion: 1, result: { sessionId: 've-session-test' } });
        } else if (msg.domain === 'player' && msg.operation === 'load') {
          write({ id: msg.id, ok: true, protocolVersion: 1, result: { accepted: true, sessionId: msg.targetId } });
        } else if (msg.domain === 'job' && msg.operation === 'submitOperation') {
          write({ id: msg.id, ok: true, protocolVersion: 1, result: { state: mode === 'fail' ? 'failed' : 'queued', ...(mode === 'fail' ? { error: { code: 'edit_rejected', message: 'native rejected edit' } } : {}) } });
        } else if (msg.domain === 'job' && msg.operation === 'getSummary') {
          uid++;
          if (mode === 'fail') write({ id: msg.id, ok: true, protocolVersion: 1, result: { state: 'failed', error: { code: 'edit_rejected', message: 'native rejected edit' } } });
          else if (mode === 'timeout') write({ id: msg.id, ok: true, protocolVersion: 1, result: { state: 'running' } });
          else if (mode === 'queued-success' && uid < 2) write({ id: msg.id, ok: true, protocolVersion: 1, result: { state: 'running' } });
          else write({ id: msg.id, ok: true, protocolVersion: 1, result: { state: 'succeeded' } });
        } else if (msg.domain === 'job' && msg.operation === 'getOperationResult') {
          write({ id: msg.id, ok: true, protocolVersion: 1, result: { result: { ok: true, revision: 7, envelope: { err_code: 0, result: { segment_count: 1 } } } } });
        } else if (msg.domain === 'job' && msg.operation === 'ackOperationResult') {
          write({ id: msg.id, ok: true, protocolVersion: 1, result: {} });
        } else {
          write({ id: msg.id, ok: false, protocolVersion: 1, error: { code: 'not_found', message: 'unexpected' } });
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(endpoint, () => resolve({
      endpoint, requests, close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
    }));
  });
}

test('VideoEditorGateway handshakes per lane and runs the job protocol', async () => {
  const svc = await startFakeService({ mode: 'success' });
  const gw = new VideoEditorGateway(svc.endpoint, { pollMs: 2, jobTimeoutMs: 1000 });
  try {
    const health = await gw.getHealth();
    assert.equal(health.ready, true);
    const created = await gw.request('player', 'create', { kind: 'draft', serviceGeneration: 1 });
    assert.equal(created.result.sessionId, 've-session-test');
    const result = await gw.runEditJob('syncBlueprint', 've-session-test', { workspaceRef: '/tmp/ws' });
    assert.equal(result.revision, 7);
    assert.equal(result.envelope.err_code, 0);
    const healthMsgs = svc.requests.filter((m) => m.domain === 'system' && m.operation === 'health');
    assert.ok(healthMsgs.some((m) => m.params.controlLane === 'bulk'));
    assert.ok(healthMsgs.some((m) => m.params.controlLane === 'control'));
    assert.ok(healthMsgs.some((m) => m.params.controlLane === 'observation'));
    const submit = svc.requests.find((m) => m.domain === 'job' && m.operation === 'submitOperation');
    assert.equal(submit.params.resultAckProtocol, 1);
    assert.equal(submit.params.command.domain, 'edit');
    assert.equal(submit.params.command.operation, 'syncBlueprint');
    assert.equal(submit.params.command.targetId, 've-session-test');
    const ops = svc.requests.filter((m) => m.domain === 'job').map((m) => m.operation);
    assert.deepEqual(ops, ['submitOperation', 'getSummary', 'getOperationResult', 'ackOperationResult']);
  } finally {
    gw.close();
    await svc.close();
  }
});

test('VideoEditorGateway surfaces job failure and timeout as structured errors', async () => {
  const failSvc = await startFakeService({ mode: 'fail' });
  const failGw = new VideoEditorGateway(failSvc.endpoint, { pollMs: 2, jobTimeoutMs: 500 });
  try {
    await assert.rejects(() => failGw.runEditJob('applyBlueprintTarget', 've-session-test', {}), (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_RUNTIME_JOB_FAILED' && e.state === 'failed');
  } finally { failGw.close(); await failSvc.close(); }

  const timeoutSvc = await startFakeService({ mode: 'timeout' });
  const timeoutGw = new VideoEditorGateway(timeoutSvc.endpoint, { pollMs: 4, jobTimeoutMs: 600 });
  try {
    await assert.rejects(() => timeoutGw.runEditJob('syncBlueprint', 've-session-test', {}, { timeoutMs: 30, pollMs: 4 }), (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_RUNTIME_TIMEOUT' && e.state === 'running');
  } finally { timeoutGw.close(); await timeoutSvc.close(); }
});

test('VideoEditorGateway reports connection failures without crashing', async () => {
  const endpoint = join(tempDir(), 'missing.sock');
  const gw = new VideoEditorGateway(endpoint);
  await assert.rejects(() => gw.getHealth(), (e) => e instanceof BlueprintKitError && String(e.code).startsWith('DRAFT_RUNTIME_'));
  gw.close();
});

// ---------------------------------------------------------------------------
// DraftRuntimeClient with an in-memory gateway that simulates native behavior
// ---------------------------------------------------------------------------

class FakeRuntimeGateway {
  constructor({ failSync = false, failApply = false, failCommand = false } = {}) {
    this.calls = [];
    this.draft = { videos: [], images: [], texts: [], resourceMap: [] };
    this.pendingSelection = null;
    this.serviceRev = 0;
    this.sessions = 0;
    this.failSync = failSync;
    this.failApply = failApply;
    this.failCommand = failCommand;
  }
  async getHealth() { return { ready: true, editOperationProtocol: 1, operationResultAckProtocol: 1, draftWorkerProtocol: 1 }; }
  async request(domain, operation, params, opts = {}) {
    this.calls.push({ kind: 'request', domain, operation, params, opts });
    if (domain === 'player' && operation === 'create') {
      this.sessions++;
      this.serviceRev = 0;
      this.pendingSelection = null;
      return { ok: true, result: { sessionId: `ve-session-${this.sessions}` } };
    }
    if (domain === 'player' && operation === 'load') {
      return { ok: true, result: { accepted: true, sessionId: opts.targetId, playerStateEvent: { state: { status: 'ready', durationUs: this.segmentCount() ? 2000000 : 0 } } } };
    }
    if (domain === 'player' && operation === 'destroy') return { ok: true, result: { destroyed: true } };
    if (domain === 'draft' && operation === 'writeFile') {
      mkdirSync(join(params.path, '..'), { recursive: true });
      writeFileSync(params.path, params.content);
      this.lastSnapshot = JSON.parse(params.content);
      return { ok: true, result: { accepted: true, encrypted: true, cipherType: 256 } };
    }
    return { ok: false, error: { code: 'unexpected', message: `unexpected ${domain}/${operation}` } };
  }
  _esc(v) { return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  segmentCount() { return this.draft.videos.length + this.draft.images.length + this.draft.texts.length; }
  _snapshot() {
    return { tracks: [{ id: 'track1', type: 'video', role: 'main', segments: this.draft.videos }, { id: 'track2', type: 'multi', segments: [...this.draft.images, ...this.draft.texts] }], segments: this.segmentCount() };
  }
  _xml() {
    const videos = this.draft.videos.map((v, i) => `    <video id="v${i + 1}" ref="video${i + 1}"><time material_start="0" duration="2000" speed="1" /></video>`).join('\n');
    const images = this.draft.images.map((im) => `    <image id="${im.id}" ref="${im.assetRef}"><time start="${im.startMs}" duration="${im.durationMs}" material_start="0" /></image>`).join('\n');
    const texts = this.draft.texts.map((t) => `    <text id="${t.id}"><content><sub text="${this._esc(t.text)}" /></content></text>`).join('\n');
    return `<draft width="1080" height="1920">\n  <main>\n${videos}\n  </main>\n  <multi>\n${images}\n${texts}\n  </multi>\n</draft>\n`;
  }
  _writeWs(ws) {
    mkdirSync(ws, { recursive: true });
    const xml = this._xml();
    writeFileSync(join(ws, 'current_draft.xml'), xml);
    writeFileSync(join(ws, 'target_draft.xml'), xml);
    writeFileSync(join(ws, 'resource_map.json'), JSON.stringify(this.draft.resourceMap, null, 2));
    const idMap = [
      ...this.draft.videos.map((_, i) => ({ seg_id: `SEG-V${i + 1}`, xml_id: `v${i + 1}` })),
      ...this.draft.images.map((im) => ({ seg_id: `SEG-${im.id}`, xml_id: im.id })),
      ...this.draft.texts.map((t) => ({ seg_id: `SEG-${t.id}`, xml_id: t.id })),
    ];
    writeFileSync(join(ws, 'id_map.json'), JSON.stringify(idMap, null, 2));
  }
  async runEditJob(operation, targetId, params, opts = {}) {
    this.calls.push({ kind: 'job', operation, targetId, params, opts });
    if (operation === 'syncBlueprint') {
      this._writeWs(params.workspaceRef);
      return { ok: true, revision: this.serviceRev, baseRevision: 0, envelope: { err_code: this.failSync ? -100702 : 0, err_msg: this.failSync ? 'sync failed' : 'success', result: { segment_count: this.segmentCount() } } };
    }
    if (operation === 'runLyraCommand') {
      if (params.expectedRevision !== this.serviceRev) return { ok: false, envelope: { err_code: -1, err_msg: `revision conflict expected ${params.expectedRevision} got ${this.serviceRev}` } };
      const args = params.args;
      if (this.failCommand) return { ok: false, envelope: { err_code: -100708, err_msg: 'command rejected' } };
      if (args[0] === 'draft' && args[1] === 'edit' && args.includes('--add')) {
        const add = args[args.indexOf('--add') + 1];
        const m = /^type=video;resource=local:\/\/(.*)$/.exec(add);
        if (!m) return { ok: false, envelope: { err_code: -1, err_msg: 'bad --add' } };
        this.draft.videos.push({ path: m[1] });
        this.serviceRev++;
        return { ok: true, draftChanged: true, revision: this.serviceRev, envelope: { err_code: 0, result: { segment_ids: [`seg-video-${this.draft.videos.length}`] } }, draftSnapshot: this._snapshot() };
      }
      if (args[1] === 'blueprint' && args[2] === 'resource') {
        const ws = args[args.indexOf('--workspace') + 1];
        const imported = JSON.parse(args[args.indexOf('--import') + 1]);
        for (const item of imported) {
          const p = item.path;
          let entry = this.draft.resourceMap.find((e) => e.path === p);
          if (!entry) {
            const kind = p.endsWith('.mp4') ? 'video' : (p.endsWith('.wav') || p.endsWith('.mp3') ? 'audio' : 'image');
            entry = { asset_id: `${kind}${this.draft.resourceMap.length + 1}`, path: p, type: kind, ...(kind !== 'image' ? { duration_ms: 2000 } : {}) };
            this.draft.resourceMap.push(entry);
          }
        }
        writeFileSync(join(ws, 'resource_map.json'), JSON.stringify(this.draft.resourceMap, null, 2));
        return { ok: true, draftChanged: false, revision: this.serviceRev, envelope: { err_code: 0, result: { imported_count: imported.length } } };
      }
      if (args[1] === 'blueprint' && args[2] === 'selection') {
        this.pendingSelection = args[args.indexOf('--selection') + 1].replace(/\\([`\\])/g, '$1');
        return { ok: true, draftChanged: false, revision: this.serviceRev, envelope: { err_code: 0, result: { selection: true } } };
      }
      return { ok: false, envelope: { err_code: -1, err_msg: `unexpected args ${JSON.stringify(args)}` } };
    }
    if (operation === 'applyBlueprintTarget') {
      if (this.failApply) return { ok: false, envelope: { err_code: -100707, err_msg: 'static-layout failed' } };
      if (params.expectedRevision !== this.serviceRev) return { ok: true, revision: this.serviceRev, envelope: { err_code: -1, err_msg: `revision conflict expected ${params.expectedRevision} got ${this.serviceRev}` } };
      const expr = this.pendingSelection || '';
      let matched = false;
      if (expr.includes('<image')) {
        const ref = /ref="([^"]+)"/.exec(expr)?.[1];
        const id = /<image[^>]*\bid="([^"]+)"/.exec(expr)?.[1] || `img${this.draft.images.length + 1}`;
        if (!ref) return { ok: false, envelope: { err_code: -1, err_msg: 'missing image ref' } };
        this.draft.images.push({ id, assetRef: ref, startMs: 0, durationMs: 3000 });
        matched = true;
      }
      if (expr.includes('<text')) {
        const raw = /<sub[^>]*\btext="([^"]*)"/.exec(expr)?.[1];
        const id = /<text[^>]*\bid="([^"]+)"/.exec(expr)?.[1] || `txt${this.draft.texts.length + 1}`;
        if (raw === undefined) return { ok: false, envelope: { err_code: -1, err_msg: 'missing text' } };
        this.draft.texts.push({ id, text: raw.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&') });
        matched = true;
      }
      if (!matched) {
        // Support direct target_draft.xml edits (e.g. seed video trimming, setCanvasSize, applyBatch)
        const targetXmlPath = join(params.workspaceRef, 'target_draft.xml');
        if (existsSync(targetXmlPath)) {
          const targetXml = readFileSync(targetXmlPath, 'utf8');
          if (/<draft\b/.test(targetXml)) {
            this.lastTargetXml = targetXml;
            this.serviceRev++;
            writeFileSync(join(params.workspaceRef, 'current_draft.xml'), targetXml);
            return { ok: true, revision: this.serviceRev, envelope: { err_code: 0, err_msg: 'success', result: {} }, draftSnapshot: this._snapshot() };
          }
        }
        return { ok: false, envelope: { err_code: -1, err_msg: 'no pending selection' } };
      }
      this.pendingSelection = null;
      this.serviceRev++;
      this._writeWs(params.workspaceRef);
      return { ok: true, revision: this.serviceRev, envelope: { err_code: 0, err_msg: 'success', result: {} }, draftSnapshot: this._snapshot() };
    }
    return { ok: false, envelope: { err_code: -1, err_msg: `unexpected job ${operation}` } };
  }
}

function makeClientFixture(overrides = {}) {
  const root = tempDir('jyj-client-');
  const draftDir = join(root, 'draft');
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, 'draft_info.json'), '{}');
  const videoFile = join(root, 'video.mp4'); writeFileSync(videoFile, 'fake-mp4');
  const imageFile = join(root, 'title.png'); writeFileSync(imageFile, 'fake-png');
  const gateway = new FakeRuntimeGateway(overrides);
  const client = new DraftRuntimeClient({ gateway, workspaceRoot: join(root, 'ws'), pollMs: 1 });
  return { root, draftDir, videoFile, imageFile, gateway, client };
}

test('DraftRuntimeClient opens a draft session, runs native sync and initializes its workspace', async () => {
  const { draftDir, gateway, client } = makeClientFixture();
  const opened = await client.openDraft({ draftDir });
  assert.equal(opened.sessionId, 've-session-1');
  assert.equal(opened.draftRef, 'local://draft');
  assert.equal(opened.revision, 0);
  assert.equal(opened.segmentCount, 0);
  assert.match(opened.xml, /<draft/);
  assert.equal(existsSync(join(opened.workspaceDir, 'blueprint.json')), true);
  assert.deepEqual(gateway.calls.map((c) => c.operation), ['create', 'load', 'syncBlueprint']);
  const info = client.getSessionInfo();
  assert.equal(info.revision, 0);
  assert.equal(info.needsRefresh, false);
  await client.closeSession();
  assert.equal(gateway.calls.at(-1).operation, 'destroy');
});

test('DraftRuntimeClient addVideo/addImage/addText commits snapshots and verifies readback', async () => {
  const { draftDir, videoFile, imageFile, gateway, client } = makeClientFixture();
  await client.openDraft({ draftDir });

  const video = await client.addVideo({ path: videoFile });
  assert.equal(video.type, 'add_video');
  assert.equal(video.revision, 1);
  assert.deepEqual(video.segmentIds, ['seg-video-1']);
  assert.equal(gateway.draft.videos[0].path, videoFile);
  assert.equal(client.getSessionInfo().needsRefresh, true);
  assert.equal(JSON.parse(readFileSync(join(draftDir, 'draft_info.json'), 'utf8')).segments, 1);

  const image = await client.addImage({ path: imageFile, startMs: 100, durationMs: 1500 });
  assert.equal(image.type, 'add_image');
  assert.equal(image.assetRef, 'image1');
  assert.equal(image.refVerified, true);
  assert.equal(image.revision, 1);
  assert.match(client.readXml(), /<image id="[^"]+" ref="image1">/);
  assert.equal(client.getSessionInfo().needsRefresh, false);
  assert.equal(client.getSessionInfo().segmentCount, 2);
  // addImage refreshes the session after addVideo (destroy + create + load + sync)
  const opsAfterVideo = gateway.calls.slice(5).map((c) => `${c.kind}:${c.operation}`);
  assert.deepEqual(opsAfterVideo.slice(0, 7), ['request:destroy', 'request:create', 'request:load', 'job:syncBlueprint', 'job:runLyraCommand', 'job:runLyraCommand', 'job:applyBlueprintTarget']);

  const textValue = 'Hello & <世界> `tick` \\ slash';
  const text = await client.addText({ text: textValue, startMs: 0, durationMs: 1200, size: 14, color: '#FFD400', bold: true, x: 0, y: 0.5 });
  assert.equal(text.type, 'add_text');
  assert.equal(text.contentVerified, true);
  assert.equal(text.revision, 2);
  assert.equal(client.getSessionInfo().segmentCount, 3);
  assert.equal(gateway.draft.texts.at(-1).text, textValue);
  const decodedXml = client.readXml().replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.equal(decodedXml.includes(textValue), true);
  const applyCalls = gateway.calls.filter((c) => c.operation === 'applyBlueprintTarget');
  assert.equal(applyCalls.length, 2);
  assert.deepEqual(applyCalls.map((c) => c.params.expectedRevision), [0, 1]);
  const snap = JSON.parse(readFileSync(join(draftDir, 'draft_info.json'), 'utf8'));
  assert.equal(snap.segments, 3);
  const sync = await client.sync();
  assert.equal(sync.xml.includes('Hello'), true);
  await client.close();
});

test('DraftRuntimeClient rejects invalid paths/options and wraps native failures with codes', async () => {
  const { draftDir, videoFile, imageFile, gateway, client } = makeClientFixture();
  await assert.rejects(() => client.openDraft({ draftDir: 'relative' }), (e) => e.code === 'DRAFT_DIRECTORY_INVALID');
  await assert.rejects(() => client.openDraft({ draftDir: join(draftDir, 'missing') }), (e) => e.code === 'DRAFT_NOT_FOUND');
  await client.openDraft({ draftDir });
  await assert.rejects(() => client.addVideo({ path: 'relative.mp4' }), (e) => e.code === 'INVALID_OPERATION_PATH');
  await assert.rejects(() => client.addVideo({ path: join(draftDir, 'missing.mp4') }), (e) => e.code === 'INVALID_OPERATION_PATH');
  await assert.rejects(() => client.addImage({ path: imageFile, durationMs: 0 }), (e) => e.code === 'INVALID_OPTIONS');
  await assert.rejects(() => client.addImage({ path: imageFile, startMs: -1 }), (e) => e.code === 'INVALID_OPTIONS');
  await assert.rejects(() => client.addText({ text: '' }), (e) => e.code === 'INVALID_OPTIONS');
  await assert.rejects(() => client.addText({ text: 'x', bold: 'yes' }), (e) => e.code === 'INVALID_OPTIONS');
  await assert.rejects(() => client.runCommand([]), (e) => e.code === 'DRAFT_COMMAND_INVALID');
  await client.close();

  const syncFail = makeClientFixture({ failSync: true });
  await assert.rejects(() => syncFail.client.openDraft({ draftDir: syncFail.draftDir }), (e) => e.code === 'DRAFT_SYNC_FAILED' && e.errCode === -100702);
  await syncFail.client.close();

  const cmdFail = makeClientFixture({ failCommand: true });
  await cmdFail.client.openDraft({ draftDir: cmdFail.draftDir });
  await assert.rejects(() => cmdFail.client.addVideo({ path: cmdFail.videoFile }), (e) => e.code === 'DRAFT_COMMAND_FAILED' && e.errCode === -100708);
  await cmdFail.client.close();

  const applyFail = makeClientFixture({ failApply: true });
  await applyFail.client.openDraft({ draftDir: applyFail.draftDir });
  // addText stages selection then apply fails with -100707
  await assert.rejects(() => applyFail.client.addText({ text: 'fail me' }), (e) => e.code === 'DRAFT_APPLY_FAILED' && e.errCode === -100707);
  await applyFail.client.close();
  // unused vars retained for clarity
  assert.ok(videoFile);
  assert.ok(gateway);
});

test('DraftRuntimeClient trims seed addVideo when materialStartMs or durationMs is specified', async () => {
  const { draftDir, videoFile, gateway, client } = makeClientFixture();
  await client.openDraft({ draftDir });
  const res = await client.addVideo({ path: videoFile, materialStartMs: 500, durationMs: 1200 });
  assert.equal(res.type, 'add_video');
  assert.equal(res.materialStartMs, 500);
  assert.equal(res.durationMs, 1200);
  assert.match(gateway.lastTargetXml, /material_start="500"/);
  assert.match(gateway.lastTargetXml, /duration="1200"/);
  await client.close();
});

test('DraftRuntimeClient applyBatch rejects out-of-range audio volume', async () => {
  const { draftDir, videoFile, client } = makeClientFixture();
  await client.openDraft({ draftDir });
  await client.addVideo({ path: videoFile });
  await assert.rejects(
    () => client.applyBatch([{ type: 'add_audio', path: videoFile, volume: 1500, durationMs: 1000 }]),
    (e) => e instanceof BlueprintKitError && e.code === 'INVALID_OPTIONS',
  );
  await client.close();
});

test('DraftRuntimeClient inspectDraft is strictly read-only and updateText enforces stateHash and disambiguation', async () => {
  const { draftDir, videoFile, gateway, client } = makeClientFixture();
  await client.openDraft({ draftDir });
  await client.addVideo({ path: videoFile });
  await client.addText({ text: '山城', startMs: 500, durationMs: 1000, color: '#FFFFFF' });
  await client.addText({ text: '山城', startMs: 2500, durationMs: 1000, color: '#FFD400' });
  await client.closeSession();

  const beforeDraftBytes = readFileSync(join(draftDir, 'draft_info.json'), 'utf8');
  const callsBeforeInspect = gateway.calls.length;
  const inspected = await client.inspectDraft({ draftDir, projectId: 'p-insp' });
  const inspectCalls = gateway.calls.slice(callsBeforeInspect);
  assert.equal(inspectCalls.some((c) => c.operation === 'applyBlueprintTarget' || c.operation === 'writeFile'), false);
  assert.equal(readFileSync(join(draftDir, 'draft_info.json'), 'utf8'), beforeDraftBytes);
  assert.equal(inspected.counts.text, 2);
  const texts = inspected.segments.filter((s) => s.type === 'text');
  assert.equal(texts[0].text, '山城');
  assert.equal(texts[1].text, '山城');

  // Stale stateHash rejected with zero writes
  const callsBeforeStale = gateway.calls.length;
  await assert.rejects(
    () => client.updateText({ target: { segId: texts[1].segId }, expectedText: '山城', newText: '江边', expectedStateHash: 'stale-hash' }),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE',
  );
  assert.equal(gateway.calls.slice(callsBeforeStale).some((c) => c.operation === 'writeFile'), false);

  // Ambiguous text-only rejected with zero writes
  await assert.rejects(
    () => client.updateText({ target: { text: '山城' }, expectedText: '山城', newText: '江边' }),
    (e) => e instanceof BlueprintKitError && e.code === 'AMBIGUOUS_TEXT_TARGET',
  );

  // Targeted update of T2 succeeds with 1 apply + 1 writeFile
  const callsBeforeUpdate = gateway.calls.length;
  const updated = await client.updateText({
    target: { segId: texts[1].segId },
    expectedText: '山城',
    newText: '江边',
    expectedStateHash: inspected.state.stateHash,
  });
  const updateCalls = gateway.calls.slice(callsBeforeUpdate);
  assert.equal(updateCalls.filter((c) => c.operation === 'applyBlueprintTarget').length, 1);
  assert.equal(updateCalls.filter((c) => c.operation === 'writeFile').length, 1);
  assert.equal(updated.type, 'update_text');
  assert.equal(updated.previousText, '山城');
  assert.equal(updated.newText, '江边');
  assert.equal(updated.contentVerified, true);

  const afterInspect = client.inspect();
  const afterTexts = afterInspect.segments.filter((s) => s.type === 'text');
  assert.equal(afterTexts[0].text, '山城');
  assert.equal(afterTexts[1].text, '江边');
  await client.close();
});

test('DraftRuntimeClient applyBatch mixes update_text with add_video/add_image/add_audio in 1 commit and rejects pre-commit errors with zero writes', async () => {
  const { root, draftDir, videoFile, imageFile, gateway, client } = makeClientFixture();
  const audioFile = join(root, 'tone.wav');
  writeFileSync(audioFile, 'fake-wav');
  await client.openDraft({ draftDir });
  await client.addVideo({ path: videoFile });
  await client.addText({ text: '山城', startMs: 500, durationMs: 1000 });
  await client.addText({ text: '山城', startMs: 2500, durationMs: 1000 });

  const inspected = client.inspect();
  const t2 = inspected.segments.filter((s) => s.type === 'text')[1];

  // Failure on last item (missing path) must reject BEFORE any resource import or writeFile
  const callsBeforeFail = gateway.calls.length;
  await assert.rejects(
    () => client.applyBatch([
      { type: 'update_text', target: { segId: t2.segId }, expectedText: '山城', newText: '江边', expectedStateHash: inspected.state.stateHash },
      { type: 'add_video', path: videoFile, durationMs: 2000 },
      { type: 'add_image', path: imageFile, startMs: 200, durationMs: 1000 },
      { type: 'add_audio', path: join(root, 'missing.wav'), startMs: 500, durationMs: 1000 },
    ]),
    (e) => e instanceof BlueprintKitError && e.code === 'INVALID_OPERATION_PATH',
  );
  assert.equal(gateway.calls.slice(callsBeforeFail).length, 0);

  // Valid 4-op mixed batch commits in 1 applyBlueprintTarget + 1 writeFile
  const callsBeforeBatch = gateway.calls.length;
  const results = await client.applyBatch([
    { type: 'update_text', target: { segId: t2.segId }, expectedText: '山城', newText: '江边', expectedStateHash: inspected.state.stateHash },
    { type: 'add_video', path: videoFile, durationMs: 2000 },
    { type: 'add_image', path: imageFile, startMs: 6200, durationMs: 1000 },
    { type: 'add_audio', path: audioFile, startMs: 6500, durationMs: 1000, volume: 100 },
  ]);
  const batchCalls = gateway.calls.slice(callsBeforeBatch);
  assert.equal(batchCalls.filter((c) => c.operation === 'applyBlueprintTarget').length, 1);
  assert.equal(batchCalls.filter((c) => c.operation === 'writeFile').length, 1);
  assert.deepEqual(results.map((r) => r.type), ['update_text', 'add_video', 'add_image', 'add_audio']);
  assert.equal(results[0].contentVerified, true);
  assert.equal(results[0].commitStats.applyCount, 1);
  assert.equal(results[0].commitStats.writeCount, 1);
  assert.equal(results[0].commitStats.applyAttempts, 1);
  assert.equal(results[0].commitStats.writeAttempts, 1);
  assert.equal(results[0].commitStats.mirrorAttempts, 0);
  assert.equal(results[0].commitStats.mirrorStatus, 'not_applicable');
  assert.match(gateway.lastTargetXml, /text="江边"/);
  assert.match(gateway.lastTargetXml, /text="山城"/);
  await client.close();
});

test('DraftRuntimeClient resolves Timelines/<main_timeline_id>/draft_info.json for JianYing 12.1+ drafts and mirrors to root', async () => {
  const { draftDir, videoFile, gateway, client } = makeClientFixture();
  const tid = 'TL-MAIN-1234';
  const tlDir = join(draftDir, 'Timelines', tid);
  mkdirSync(tlDir, { recursive: true });
  writeFileSync(join(draftDir, 'Timelines', 'project.json'), JSON.stringify({ main_timeline_id: tid, timelines: [{ id: tid, is_marked_delete: false }] }));
  writeFileSync(join(tlDir, 'draft_info.json'), '{"timeline":true}');

  const opened = await client.openDraft({ draftDir });
  assert.equal(opened.timelineId, tid);
  assert.equal(opened.draftInfoPath, join(tlDir, 'draft_info.json'));
  const loadCall = gateway.calls.find((c) => c.operation === 'load');
  assert.equal(loadCall.params.draftPath, join(tlDir, 'draft_info.json'));

  await client.addVideo({ path: videoFile });
  const writeCall = gateway.calls.find((c) => c.operation === 'writeFile');
  assert.equal(writeCall.params.path, join(tlDir, 'draft_info.json'));
  assert.equal(readFileSync(join(draftDir, 'draft_info.json'), 'utf8'), readFileSync(join(tlDir, 'draft_info.json'), 'utf8'));
  await client.close();
});

test('R1.1-01: manifest is rejected as expectedStateHash, malformed Timelines/project.json throws, and segId readback never falls back to reused xmlId', async () => {
  const { draftDir, videoFile, gateway, client } = makeClientFixture();
  await client.openDraft({ draftDir });
  await client.addVideo({ path: videoFile });
  await client.addText({ text: '山城', startMs: 500, durationMs: 1000 });
  const wsDir = client.getSessionInfo().workspaceDir;
  writeFileSync(join(wsDir, 'selection_index.txt'), 'xmldraft=xmldraft/v1 manifest=52177aaa111122223333444455556666\n');

  const inspected = client.inspect();
  assert.equal(inspected.state.manifest, '52177aaa111122223333444455556666');
  assert.equal(inspected.state.verifiable, true);
  assert.notEqual(inspected.state.stateHash, inspected.state.manifest);

  // Passing manifest as expectedStateHash must be rejected with zero writes
  const t1 = inspected.segments.find((s) => s.type === 'text');
  const callsBefore = gateway.calls.length;
  await assert.rejects(
    () => client.updateText({ target: { segId: t1.segId }, expectedText: '山城', newText: '江边', expectedStateHash: inspected.state.manifest }),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE',
  );
  assert.equal(gateway.calls.slice(callsBefore).filter((c) => c.operation === 'writeFile').length, 0);

  // Strict segId readback: if original segId disappears and another segment reuses xmlId, reject
  assert.throws(
    () => client._verifyUpdatedTextReadback(
      { segments: [{ segId: 'SEG-OTHER', xmlId: t1.xmlId, text: '江边' }] },
      { segId: t1.segId, xmlId: t1.xmlId, newText: '江边' },
    ),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_READBACK_MISMATCH',
  );
  await client.close();

  // Malformed Timelines/project.json must throw DRAFT_TIMELINE_INDEX_INVALID (never fall back to root)
  const badTl = makeClientFixture();
  mkdirSync(join(badTl.draftDir, 'Timelines'), { recursive: true });
  writeFileSync(join(badTl.draftDir, 'Timelines', 'project.json'), '{broken json');
  await assert.rejects(() => badTl.client.openDraft({ draftDir: badTl.draftDir }), (e) => e.code === 'DRAFT_TIMELINE_INDEX_INVALID');
  await badTl.client.close();

  // Missing main_timeline_id file must throw DRAFT_TIMELINE_INVALID
  const missingTl = makeClientFixture();
  mkdirSync(join(missingTl.draftDir, 'Timelines'), { recursive: true });
  writeFileSync(join(missingTl.draftDir, 'Timelines', 'project.json'), JSON.stringify({ main_timeline_id: 'TL-MISSING', timelines: [] }));
  await assert.rejects(() => missingTl.client.openDraft({ draftDir: missingTl.draftDir }), (e) => e.code === 'DRAFT_TIMELINE_INVALID');
  await missingTl.client.close();
});

test('R1.1-01/05: batch re-checks stateHash before writeFile and reports real commitStats across all failure/mirror/multi-write scenarios', async () => {
  // 1) Root-only mode (no Timelines): 1/1/0 mirrorStatus=not_applicable
  const rootFx = makeClientFixture();
  await rootFx.client.openDraft({ draftDir: rootFx.draftDir });
  await rootFx.client.addVideo({ path: rootFx.videoFile });
  await rootFx.client.addText({ text: '山城', startMs: 0, durationMs: 1000 });
  const rInsp = rootFx.client.inspect();
  const rText = rInsp.segments.find((s) => s.type === 'text');
  const rUpd = await rootFx.client.updateText({ target: { segId: rText.segId }, expectedText: '山城', newText: '江边', expectedStateHash: rInsp.state.stateHash });
  assert.equal(rUpd.commitStats.applyAttempts, 1);
  assert.equal(rUpd.commitStats.writeAttempts, 1);
  assert.equal(rUpd.commitStats.mirrorAttempts, 0);
  assert.equal(rUpd.commitStats.mirrorStatus, 'not_applicable');
  await rootFx.client.close();

  // 2) Multi-write control: seed addVideo with trim performs 1 apply + 2 writes (proving stats are not hardcoded to 1/1)
  const trimFx = makeClientFixture();
  await trimFx.client.openDraft({ draftDir: trimFx.draftDir });
  const trimmed = await trimFx.client.addVideo({ path: trimFx.videoFile, materialStartMs: 200, durationMs: 1000 });
  assert.equal(trimmed.commitStats.applyAttempts, 1);
  assert.equal(trimmed.commitStats.writeAttempts, 2);
  assert.equal(trimmed.commitStats.writeSucceeded, 2);
  await trimFx.client.close();

  // 3) Timeline + root mirror failure: canonical committed (1/1/1), mirrorStatus=failed, structured warning surfaced
  const mirrorFx = makeClientFixture();
  const tid = 'TL-MIRROR-1';
  const tlDir = join(mirrorFx.draftDir, 'Timelines', tid);
  mkdirSync(tlDir, { recursive: true });
  writeFileSync(join(mirrorFx.draftDir, 'Timelines', 'project.json'), JSON.stringify({ main_timeline_id: tid, timelines: [{ id: tid, is_marked_delete: false }] }));
  writeFileSync(join(tlDir, 'draft_info.json'), '{}');
  const mirrorClient = new DraftRuntimeClient({
    gateway: mirrorFx.gateway,
    workspaceRoot: join(mirrorFx.root, 'ws-mirror'),
    pollMs: 1,
    mirrorWriter: () => { throw new Error('EACCES root draft_info.json read-only'); },
  });
  await mirrorClient.openDraft({ draftDir: mirrorFx.draftDir });
  await mirrorClient.addVideo({ path: mirrorFx.videoFile });
  await mirrorClient.addText({ text: '山城', startMs: 0, durationMs: 1000 });
  const mInsp = mirrorClient.inspect();
  const mText = mInsp.segments.find((s) => s.type === 'text');
  const mUpd = await mirrorClient.updateText({ target: { segId: mText.segId }, expectedText: '山城', newText: '江边', expectedStateHash: mInsp.state.stateHash });
  assert.equal(mUpd.commitStats.applyAttempts, 1);
  assert.equal(mUpd.commitStats.writeAttempts, 1);
  assert.equal(mUpd.commitStats.writeSucceeded, 1);
  assert.equal(mUpd.commitStats.mirrorAttempts, 1);
  assert.equal(mUpd.commitStats.mirrorSucceeded, 0);
  assert.equal(mUpd.commitStats.mirrorStatus, 'failed');
  assert.equal(mUpd.commitStats.persisted, true);
  assert.equal(mUpd.warnings.length, 1);
  assert.equal(mUpd.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');
  assert.equal(mUpd.warnings[0].committed, true);
  await mirrorClient.close();

  // 4) Concurrent external change after applyBlueprintTarget, before draft/writeFile -> blocked with DRAFT_STATE_STALE and 0 writes
  const raceFx = makeClientFixture();
  await raceFx.client.openDraft({ draftDir: raceFx.draftDir });
  await raceFx.client.addVideo({ path: raceFx.videoFile });
  await raceFx.client.addText({ text: '山城', startMs: 0, durationMs: 1000 });
  const raceInsp = raceFx.client.inspect();
  const raceText = raceInsp.segments.find((s) => s.type === 'text');
  const origRunEditJob = raceFx.gateway.runEditJob.bind(raceFx.gateway);
  raceFx.gateway.runEditJob = async (op, tid2, params, opts) => {
    const res = await origRunEditJob(op, tid2, params, opts);
    if (op === 'applyBlueprintTarget') {
      // Simulate external write occurring right before writeFile
      writeFileSync(join(raceFx.draftDir, 'draft_info.json'), '{"external":"changed"}');
    }
    return res;
  };
  await assert.rejects(
    () => raceFx.client.updateText({ target: { segId: raceText.segId }, expectedText: '山城', newText: '江边', expectedStateHash: raceInsp.state.stateHash }),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE' && e.stage === 'before_write',
  );
  const lastTrace = raceFx.client.getLastCommitTrace();
  assert.equal(lastTrace.applyAttempts, 1);
  assert.equal(lastTrace.writeAttempts, 0);
  assert.equal(lastTrace.persisted, false);
  await raceFx.client.close();
});

test('R1.1b-A: openDraft and inspect reject external edits between load->sync, sync->inspect, and timeline switches', async () => {
  // 1) External modification between player/load and syncBlueprint
  const fx1 = makeClientFixture();
  const origReq1 = fx1.gateway.request.bind(fx1.gateway);
  fx1.gateway.request = async (d, o, p, opts) => {
    const res = await origReq1(d, o, p, opts);
    if (d === 'player' && o === 'load') {
      writeFileSync(join(fx1.draftDir, 'draft_info.json'), '{"changed":"between_load_and_sync"}');
    }
    return res;
  };
  await assert.rejects(
    () => fx1.client.openDraft({ draftDir: fx1.draftDir }),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE' && e.stage === 'load_to_sync',
  );
  await fx1.client.close();

  // 2) External modification between syncBlueprint and inspect() must NOT pair stale XML with new hash
  const fx2 = makeClientFixture();
  await fx2.client.openDraft({ draftDir: fx2.draftDir });
  writeFileSync(join(fx2.draftDir, 'draft_info.json'), '{"changed":"after_sync_before_inspect"}');
  assert.throws(
    () => fx2.client.inspect(),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE' && e.stage === 'sync_to_inspect',
  );
  await fx2.client.close();

  // 3) Main timeline switched after openDraft must reject in inspect()
  const fx3 = makeClientFixture();
  const tl1 = 'TL-1';
  const tl2 = 'TL-2';
  mkdirSync(join(fx3.draftDir, 'Timelines', tl1), { recursive: true });
  mkdirSync(join(fx3.draftDir, 'Timelines', tl2), { recursive: true });
  writeFileSync(join(fx3.draftDir, 'Timelines', tl1, 'draft_info.json'), '{"tl":1}');
  writeFileSync(join(fx3.draftDir, 'Timelines', tl2, 'draft_info.json'), '{"tl":2}');
  writeFileSync(join(fx3.draftDir, 'Timelines', 'project.json'), JSON.stringify({ main_timeline_id: tl1, timelines: [{ id: tl1, is_marked_delete: false }, { id: tl2, is_marked_delete: false }] }));
  await fx3.client.openDraft({ draftDir: fx3.draftDir });
  writeFileSync(join(fx3.draftDir, 'Timelines', 'project.json'), JSON.stringify({ main_timeline_id: tl2, timelines: [{ id: tl1, is_marked_delete: false }, { id: tl2, is_marked_delete: false }] }));
  assert.throws(
    () => fx3.client.inspect(),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE',
  );
  await fx3.client.close();

  // 4) Batch precheck passes, external edit occurs during resource import (before apply) -> 0 apply, 0 write
  const fx4 = makeClientFixture();
  await fx4.client.openDraft({ draftDir: fx4.draftDir });
  await fx4.client.addVideo({ path: fx4.videoFile });
  await fx4.client.addText({ text: '山城', startMs: 0, durationMs: 1000 });
  const insp4 = fx4.client.inspect();
  const t4 = insp4.segments.find((s) => s.type === 'text');
  const origJob4 = fx4.gateway.runEditJob.bind(fx4.gateway);
  fx4.gateway.runEditJob = async (op, tid, params, opts) => {
    const res = await origJob4(op, tid, params, opts);
    if (op === 'runLyraCommand' && Array.isArray(params?.args) && params.args[2] === 'resource') {
      writeFileSync(join(fx4.draftDir, 'draft_info.json'), '{"changed":"during_import"}');
    }
    return res;
  };
  const callsBefore4 = fx4.gateway.calls.length;
  await assert.rejects(
    () => fx4.client.applyBatch([
      { type: 'update_text', target: { segId: t4.segId }, expectedText: '山城', newText: '江边', expectedStateHash: insp4.state.stateHash },
      { type: 'add_image', path: fx4.imageFile, startMs: 0, durationMs: 1000 },
    ]),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_STATE_STALE' && e.stage === 'after_import',
  );
  const batchCalls4 = fx4.gateway.calls.slice(callsBefore4);
  assert.equal(batchCalls4.filter((c) => c.operation === 'applyBlueprintTarget').length, 0);
  assert.equal(batchCalls4.filter((c) => c.operation === 'writeFile').length, 0);
  const trace4 = fx4.client.getLastCommitTrace();
  assert.equal(trace4.applyAttempts, 0);
  assert.equal(trace4.writeAttempts, 0);
  assert.equal(trace4.persisted, false);
  await fx4.client.close();
});

test('R1.1b-C: all single-op save paths emit real commitStats/mirror warnings and distinguish write rejection vs response timeout', async () => {
  // 1) All single-op save paths (non-empty addVideo, setCanvasSize, addAudio, addImage, addText) surface commitStats + mirror warnings
  const fx = makeClientFixture();
  const tid = 'TL-ALL-OPS';
  const tlDir = join(fx.draftDir, 'Timelines', tid);
  mkdirSync(tlDir, { recursive: true });
  writeFileSync(join(fx.draftDir, 'Timelines', 'project.json'), JSON.stringify({ main_timeline_id: tid, timelines: [{ id: tid, is_marked_delete: false }] }));
  writeFileSync(join(tlDir, 'draft_info.json'), '{}');
  const audioFile = join(fx.root, 'a1.wav');
  writeFileSync(audioFile, 'fake-wav');
  let failMirror = false;
  const origWriteWs = fx.gateway._writeWs.bind(fx.gateway);
  fx.gateway._xml = function () {
    const videos = this.draft.videos.map((v, i) => `    <video id="v${i + 1}" ref="video${i + 1}"><time material_start="0" duration="2000" speed="1" /></video>`).join('\n');
    const images = this.draft.images.map((im) => `    <image id="${im.id}" ref="${im.assetRef}"><time start="${im.startMs}" duration="${im.durationMs}" material_start="0" /></image>`).join('\n');
    const audios = (this.draft.audios || []).map((a) => `    <audio id="${a.id}" ref="${a.assetRef}"><time start="0" duration="1000" material_start="0" /></audio>`).join('\n');
    const texts = this.draft.texts.map((t) => `    <text id="${t.id}"><content><sub text="${this._esc(t.text)}" /></content></text>`).join('\n');
    return `<draft width="${this.draft.width || 1080}" height="${this.draft.height || 1920}">\n  <main>\n${videos}\n  </main>\n  <multi>\n${images}\n${audios}\n${texts}\n  </multi>\n</draft>\n`;
  };
  const origJob = fx.gateway.runEditJob.bind(fx.gateway);
  fx.gateway.runEditJob = async (op, targetId, params, opts) => {
    if (op === 'applyBlueprintTarget' && fx.gateway.pendingSelection) {
      const expr = fx.gateway.pendingSelection;
      if (expr.includes('<video')) {
        const ref = /ref="([^"]+)"/.exec(expr)?.[1];
        fx.gateway.draft.videos.push({ path: ref });
        fx.gateway.pendingSelection = null;
        fx.gateway.serviceRev++;
        origWriteWs(params.workspaceRef);
        return { ok: true, revision: fx.gateway.serviceRev, envelope: { err_code: 0, err_msg: 'success', result: {} }, draftSnapshot: fx.gateway._snapshot() };
      }
      if (expr.includes('<audio')) {
        const ref = /ref="([^"]+)"/.exec(expr)?.[1];
        fx.gateway.draft.audios = fx.gateway.draft.audios || [];
        fx.gateway.draft.audios.push({ id: `aud${fx.gateway.draft.audios.length + 1}`, assetRef: ref });
        fx.gateway.pendingSelection = null;
        fx.gateway.serviceRev++;
        origWriteWs(params.workspaceRef);
        return { ok: true, revision: fx.gateway.serviceRev, envelope: { err_code: 0, err_msg: 'success', result: {} }, draftSnapshot: fx.gateway._snapshot() };
      }
    }
    return origJob(op, targetId, params, opts);
  };
  const client = new DraftRuntimeClient({
    gateway: fx.gateway,
    workspaceRoot: join(fx.root, 'ws-all'),
    pollMs: 1,
    mirrorWriter: (src, dst) => {
      if (failMirror) throw new Error('EPERM root mirror blocked');
      writeFileSync(dst, readFileSync(src));
    },
  });
  await client.openDraft({ draftDir: fx.draftDir });
  await client.addVideo({ path: fx.videoFile });
  failMirror = true;

  const rCanvas = await client.setCanvasSize({ width: 1280, height: 720 });
  assert.equal(rCanvas.commitStats.applyAttempts, 1);
  assert.equal(rCanvas.commitStats.writeAttempts, 1);
  assert.equal(rCanvas.commitStats.mirrorAttempts, 1);
  assert.equal(rCanvas.commitStats.mirrorStatus, 'failed');
  assert.equal(rCanvas.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');

  const rVid2 = await client.addVideo({ path: fx.videoFile, durationMs: 2000 });
  assert.equal(rVid2.commitStats.mirrorStatus, 'failed');
  assert.equal(rVid2.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');

  const rAud = await client.addAudio({ path: audioFile, durationMs: 1000 });
  assert.equal(rAud.commitStats.mirrorStatus, 'failed');
  assert.equal(rAud.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');

  const rImg = await client.addImage({ path: fx.imageFile, durationMs: 1000 });
  assert.equal(rImg.commitStats.mirrorStatus, 'failed');
  assert.equal(rImg.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');

  const rTxt = await client.addText({ text: '测试', durationMs: 1000 });
  assert.equal(rTxt.commitStats.mirrorStatus, 'failed');
  assert.equal(rTxt.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');
  await client.close();

  // 2) Explicit native write rejection (writeAttempts=1, writeSucceeded=0, persisted=false)
  const rejFx = makeClientFixture();
  await rejFx.client.openDraft({ draftDir: rejFx.draftDir });
  await rejFx.client.addVideo({ path: rejFx.videoFile });
  const origReqRej = rejFx.gateway.request.bind(rejFx.gateway);
  rejFx.gateway.request = async (d, o, p, opts) => {
    if (d === 'draft' && o === 'writeFile') return { ok: true, result: { accepted: false, reason: 'disk_full' } };
    return origReqRej(d, o, p, opts);
  };
  await assert.rejects(
    () => rejFx.client.addText({ text: 'reject-write' }),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_RUNTIME_REQUEST_REJECTED',
  );
  const rejTrace = rejFx.client.getLastCommitTrace();
  assert.equal(rejTrace.applyAttempts, 1);
  assert.equal(rejTrace.applySucceeded, 1);
  assert.equal(rejTrace.writeAttempts, 1);
  assert.equal(rejTrace.writeSucceeded, 0);
  assert.equal(rejTrace.persisted, false);
  await rejFx.client.close();

  // 3) Save response timeout/disconnect (persisted='unknown', writeAttempts=1, writeSucceeded=0)
  const toFx = makeClientFixture();
  await toFx.client.openDraft({ draftDir: toFx.draftDir });
  await toFx.client.addVideo({ path: toFx.videoFile });
  const origReqTo = toFx.gateway.request.bind(toFx.gateway);
  toFx.gateway.request = async (d, o, p, opts) => {
    if (d === 'draft' && o === 'writeFile') throw new BlueprintKitError('DRAFT_RUNTIME_TIMEOUT', 'writeFile timed out');
    return origReqTo(d, o, p, opts);
  };
  await assert.rejects(
    () => toFx.client.addText({ text: 'timeout-write' }),
    (e) => e instanceof BlueprintKitError && e.code === 'DRAFT_RUNTIME_TIMEOUT' && e.persisted === 'unknown' && e.trace?.writeAttempts === 1 && e.trace?.writeSucceeded === 0,
  );
  await toFx.client.close();
});
