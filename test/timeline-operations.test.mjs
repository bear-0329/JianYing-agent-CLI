import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateOperations, parseSrt, timeline } from '../src/index.mjs';
import { applyTimelineOperation, captionPlan, searchAssets } from '../src/timeline-operations.mjs';
import { createMcpHandler } from '../src/mcp.mjs';

const sample =
  '\uFEFF1\r\n00:00:00,400 --> 00:00:03,200\r\n第一行\r\n第二行\r\n\r\n2\r\n00:00:04.000 --> 00:00:07.200\r\nBoat & river';
const fixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timeline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, '字幕.srt');
  writeFileSync(path, sample);
  return path;
};
const xml =
  '<draft width="1280" height="720"><main><video id="v1" ref="video1"><time duration="3800"/>' +
  '<effect><time duration="2"/><keyframes><keyframe time="0"/></keyframes></effect>' +
  '<transition ref="transition1" duration="600"/></video><video id="v2"><time duration="3800"/></video></main>' +
  '<multi><subtitle id="cap1"><content><sub text="第一行&#10;第二行"/></content><time duration="2800" start="400"/></subtitle>' +
  '<audio id="a1" ref="text1"><time duration="2333" start="400"/><speech_origin_text text_id="cap1"/></audio>' +
  '<subtitle id="cap2"><time start="4100" duration="1100"/><content><sub text="abc &amp; xyz"/></content></subtitle></multi></draft>';

test('UTF-8 SRT preserves milliseconds, line breaks, symbols and strips BOM', () => {
  assert.deepEqual(parseSrt(sample), [
    { startMs: 400, durationMs: 2800, text: '第一行\n第二行' },
    { startMs: 4000, durationMs: 3200, text: 'Boat & river' },
  ]);
});
test('bad times, zero-length, unordered, empty and invalid UTF-8 cues fail before editing', () => {
  for (const bad of [
    '',
    sample.replace('03,200', '00,400'),
    sample.replace('04.000', '00.100'),
    sample.replace('03,200', '63,200'),
    sample.replace('Boat', '\ufffd'),
    '00:00:01,000 --> 00:00:02,000\n',
  ])
    assert.throws(() => parseSrt(bad), { code: 'INVALID_OPERATIONS' });
});
test('schema rejects invalid parameters even if MCP client skips schema checks', (t) => {
  const path = fixture(t);
  for (const op of [
    { type: 'add_srt', path, voiceId: 123 },
    { type: 'add_srt', path, speed: 1 },
    { type: 'add_audio', path, volume: 1001 },
    { type: 'add_audio', path, fadeInMs: 32, durationMs: 30 },
    {
      type: 'add_keyframes',
      target: 'main',
      index: 0,
      frames: [
        { timeMs: 5, scale: 1 },
        { timeMs: 2, scale: 2 },
      ],
    },
    { type: 'add_keyframes', target: 'audio', index: 0, frames: [{ timeMs: 0, x: 1 }] },
    { type: 'add_keyframes', target: 'text', index: 0, frames: [{ timeMs: 0, alpha: NaN }] },
    { type: 'add_transition', afterIndex: 0, transitionId: 'a1', durationMs: 1 },
    { type: 'speak_subtitles', voiceId: '1', segmentIds: ['a', 'a'] },
    { type: 'speak_subtitles', voiceId: '1', segmentIds: ['bad" id'] },
    { type: 'set_canvas', width: 0, height: 720 },
    { type: 'add_srt', path, extra: true },
  ])
    assert.throws(() => validateOperations([op]), { code: 'INVALID_OPERATIONS' });
  assert.equal(
    validateOperations([{ type: 'add_srt', path, voiceId: '6855151419503153672' }])[0].voiceId,
    '6855151419503153672'
  );
});
test('native timeline parser indexes only immediate child properties and decodes speech origin', () => {
  const data = timeline(xml);
  assert.deepEqual(data.canvas, { width: 1280, height: 720 });
  assert.equal(data.main[0].frames, undefined);
  assert.equal(data.main[0].transition.durationMs, 600);
  assert.equal(data.main[1].startMs, 3800);
  assert.equal(data.subtitle[1].text, 'abc & xyz');
  assert.equal(data.audio[0].originTextId, 'cap1');
});
test('existing speech is skipped, explicit conflicts and duplicate SRT are refused', (t) => {
  const state = timeline(xml);
  assert.deepEqual(
    captionPlan({ type: 'speak_subtitles' }, state).map((c) => c.id),
    ['cap2']
  );
  assert.throws(() => captionPlan({ type: 'speak_subtitles', segmentIds: ['cap1'] }, state), /already voiced/);
  assert.throws(() => captionPlan({ type: 'add_srt', path: fixture(t) }, state), /Duplicate caption/);
});
test('missing second clip, existing transition and out-of-range frames block before staging', async () => {
  const r = { async _ensureWorkspaceFresh() {}, readXml: () => xml };
  await assert.rejects(applyTimelineOperation(r, { type: 'add_transition', afterIndex: 1 }), /two adjacent/);
  await assert.rejects(applyTimelineOperation(r, { type: 'add_transition', afterIndex: 0 }), /already/);
  await assert.rejects(
    applyTimelineOperation(r, { type: 'add_keyframes', target: 'main', index: 0, frames: [{ timeMs: 4000, scale: 1 }] }),
    /exceed/
  );
});
test('source duration and fades are checked before staging native audio', async () => {
  const r = {
    async _ensureWorkspaceFresh() {},
    readXml: () => xml,
    async _importMediaResource() {
      return { entry: { type: 'audio' }, durationMs: 2000 };
    },
  };
  await assert.rejects(
    applyTimelineOperation(r, { type: 'add_audio', materialStartMs: 1000, durationMs: 1100 }),
    /exceeds source/
  );
  await assert.rejects(applyTimelineOperation(r, { type: 'add_audio', materialStartMs: 1000, fadeInMs: 1200 }), /fades/);
});
test('missing keyframe readback prevents commit, accurate values pass', async () => {
  let current = xml,
    committed = 0,
    stage;
  const op = {
    type: 'add_keyframes',
    target: 'main',
    index: 1,
    frames: [
      { timeMs: 0, scale: 1 },
      { timeMs: 3000, scale: 1.24 },
    ],
  };
  const r = {
    async _ensureWorkspaceFresh() {},
    readXml: () => current,
    async _stageSelection(s) {
      stage = s;
    },
    async _applyStagedEdit(check) {
      check();
      committed++;
      return { revision: 2 };
    },
  };
  await assert.rejects(applyTimelineOperation(r, op), { code: 'DRAFT_READBACK_MISMATCH' });
  assert.equal(committed, 0);
  assert.match(stage, /#v2/);
  r._applyStagedEdit = async (check) => {
    current = xml.replace(
      'duration="3800"/></video>',
      'duration="3800"/><keyframes><keyframe time="0" scale="1"/><keyframe time="3000" scale="1.24"/></keyframes></video>'
    );
    check();
    committed++;
    return { revision: 2 };
  };
  const res = await applyTimelineOperation(r, op);
  assert.equal(res.frames.length, 2);
  assert.equal(committed, 1);
});
test('SRT is encoded as literal data inside the native selector', async (t) => {
  const path = fixture(t);
  writeFileSync(path, '1\n00:00:00,000 --> 00:00:01,000\n\x60' + '$' + '{fake} <A> & "B"\\\n下一句');
  let command;
  const runtime = {
    async _ensureWorkspaceFresh() {},
    readXml: () => xml,
    async _stageSelection(s) {
      command = s;
      throw Error('stop before editing');
    },
  };
  await assert.rejects(applyTimelineOperation(runtime, { type: 'add_srt', path }), /stop before editing/);
  assert.match(command, /&#96;&#36;\{fake\} &lt;A&gt; &amp; &quot;B&quot;&#92;&#10;下一句/);
  assert.doesNotMatch(command, /<speech/);
});
test('search is read only and returns identifiers as strings without other metadata', async () => {
  const r = {
    async _runEmbedded(args) {
      assert.deepEqual(args.slice(0, 4), ['draft', 'blueprint', 'resource', '--search']);
      return {
        envelope: {
          result: { items: [{ type: 'tone', resource_id: '6855151419503153672', title: '小姐姐', other: 'extra' }] },
        },
      };
    },
  };
  const result = await searchAssets(r, { type: 'tone', keyword: '小姐姐' });
  assert.deepEqual(result.items, [{ type: 'tone', resourceId: '6855151419503153672', title: '小姐姐' }]);
});
test('MCP protects open drafts and rejects unsupported resource types', async () => {
  const handle = createMcpHandler({
    client: {
      async getEditorState() {
        return { projectId: 'current', ready: true };
      },
    },
  });
  const call = async (name, args) =>
    JSON.parse(
      (await handle({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } })).result.content[0].text
    );
  assert.equal(
    (await call('jianying_search_assets', { projectId: 'x', type: 'other', keyword: 'test' })).code,
    'INVALID_ARGUMENTS'
  );
  assert.equal((await call('jianying_inspect_timeline', { projectId: 'current' })).code, 'DRAFT_IS_OPEN_IN_EDITOR');
});
test('parallel tool requests do not share an active editor service', async () => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const handle = createMcpHandler({
    client: {
      async createDraft() {
        await pending;
        return { projectId: 'created' };
      },
    },
  });
  const msg = {
    id: 1,
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name: 'jianying_create_draft', arguments: { name: 'new draft' } },
  };
  const first = handle(msg);
  const second = await handle({ ...msg, id: 2 });
  assert.equal(JSON.parse(second.result.content[0].text).code, 'NATIVE_EDITOR_BUSY');
  release();
  assert.equal(JSON.parse((await first).result.content[0].text).projectId, 'created');
  assert.equal(JSON.parse((await handle(msg)).result.content[0].text).projectId, 'created');
});

// Use a real resource map file and simulate only the native apply/readback boundary.
function speechRuntime(t, origin) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'speech-'));
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  let current = xml;
  return {
    committed: 0,
    imports: 0,
    readXml: () => current,
    getSessionInfo: () => ({ workspaceDir }),
    async _ensureWorkspaceFresh() {},
    async _runEmbedded(args) {
      this.imports++;
      assert.deepEqual(args.slice(0, 6), ['draft', 'blueprint', 'resource', '--workspace', workspaceDir, '--import']);
      assert.deepEqual(JSON.parse(args[6]), [{ type: 'tone', id: '1234567890123456789' }]);
      writeFileSync(
        join(workspaceDir, 'resource_map.json'),
        JSON.stringify([
          { type: 'transition', resource_id: '1234567890123456789', asset_id: 'wrong1' },
          { type: 'tone', resource_id: '1234567890123456789', asset_id: 'tone3', title: 'Test voice' },
        ])
      );
    },
    async _stageSelection(command) {
      assert.match(command, /draft\.select\("#cap2"\).*<speech ref="tone3" speed="1\.05"\/>/);
      assert.doesNotMatch(command, /cap1/);
    },
    async _applyStagedEdit(verify) {
      const audio = '<audio id="a2"><time duration="1300" start="4100"/><speech_origin_text text_id="' + origin + '"/></audio>';
      current = xml.replace('</multi>', audio + '</multi>');
      verify();
      this.committed++;
      return { revision: 3 };
    },
  };
}

const narration = { type: 'speak_subtitles', voiceId: '1234567890123456789', speed: 1.05 };

test('existing subtitle narration binds by type and ID, reports overruns and skips a second run', async (t) => {
  const runtime = speechRuntime(t, 'cap2');
  const result = await applyTimelineOperation(runtime, narration);
  assert.equal(result.voice.title, 'Test voice');
  assert.deepEqual(result.cues, [
    {
      segmentId: 'cap2',
      startMs: 4100,
      durationMs: 1100,
      audioId: 'a2',
      audioStartMs: 4100,
      audioDurationMs: 1300,
      overrunMs: 200,
    },
  ]);
  const repeat = await applyTimelineOperation(runtime, narration);
  assert.equal(repeat.count, 0);
  assert.equal(runtime.imports, 1);
  assert.equal(runtime.committed, 1);
});

test('unrelated audio cannot satisfy the caption readback check', async (t) => {
  const runtime = speechRuntime(t, 'unrelated');
  await assert.rejects(applyTimelineOperation(runtime, narration), { code: 'DRAFT_READBACK_MISMATCH' });
  assert.equal(runtime.committed, 0);
});

test('SRT import with a voice creates one linked audio clip per caption in a single selection', async (t) => {
  const runtime = speechRuntime(t, 'unused');
  let current = '<draft><main></main><multi></multi></draft>';
  runtime.readXml = () => current;
  runtime._stageSelection = async (command) => {
    const ids = [...command.matchAll(/<subtitle id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, 2);
    assert.equal((command.match(/<speech ref="tone3" speed="1"\/>/g) || []).length, 2);
    const clips = command.slice(command.indexOf('<subtitle'), command.lastIndexOf('</subtitle>') + '</subtitle>'.length);
    const audio = ids
      .map(
        (id, i) =>
          '<audio id="audio' +
          i +
          '"><time start="' +
          [400, 4000][i] +
          '" duration="1200"/><speech_origin_text text_id="' +
          id +
          '"/></audio>'
      )
      .join('');
    current = current.replace('</multi>', clips + audio + '</multi>');
  };
  runtime._applyStagedEdit = async (verify) => {
    verify();
    return { revision: 1 };
  };
  const result = await applyTimelineOperation(runtime, { type: 'add_srt', path: fixture(t), voiceId: narration.voiceId });
  assert.deepEqual(
    result.cues.map((c) => [c.audioId, c.audioStartMs, c.overrunMs]),
    [
      ['audio0', 400, 0],
      ['audio1', 4000, 0],
    ]
  );
});
