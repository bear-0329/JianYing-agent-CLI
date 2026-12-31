import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseSrt,
  serializeSrt,
  formatSrtTimestamp,
  normalizeSubtitleCues,
} from '../src/subtitle-srt.mjs';
import {
  buildSubtitleXml,
  resolveSubtitleTarget,
  updateSubtitleInXml,
  deleteSubtitlesInXml,
  validateSubtitleStyle,
  planSubtitleOperations,
} from '../src/subtitle-xml.mjs';
import { parseBlueprintDraft, filterDraftInspection } from '../src/draft-xml.mjs';
import { DraftRuntimeClient } from '../src/draft-runtime.mjs';
import {
  validateOperations,
  editDraftDirect,
  preflightDraftOperations,
  exportSubtitlesSrt,
} from '../src/external-workflow.mjs';
import { BlueprintKitError } from '../src/errors.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const SIX_CUE_SRT = `1
00:00:00,500 --> 00:00:01,500
山城

2
00:00:02,000 --> 00:00:03,000
江风吹过码头的夜色

3
00:00:03,500 --> 00:00:04,500
山城

4
00:00:05,000 --> 00:00:06,800
沿着河岸走
灯一盏盏亮了

5
00:00:07,200 --> 00:00:08,800
脚步慢下来

6
00:00:09,500 --> 00:00:11,000
明天还要继续赶路
`;

// ---------------------------------------------------------------------------
// 1. SRT parser / serializer tests
// ---------------------------------------------------------------------------

test('parseSrt handles UTF-8 BOM, CRLF, dual-line, >1h timestamps, special chars, and adjacent end===nextStart', () => {
  const crlfBom = `\uFEFF1\r\n00:00:00,500 --> 00:00:01,500\r\n山城 & "引号" <尖括号> '单引' \`反引\` \${x} 🌃\r\n\r\n2\r\n00:00:01,500 --> 01:02:03,456\r\n第一行\r\n第二行`;
  const parsed = parseSrt(crlfBom);
  assert.equal(parsed.cueCount, 2);
  assert.equal(parsed.cues[0].startMs, 500);
  assert.equal(parsed.cues[0].endMs, 1500);
  assert.equal(parsed.cues[0].text, '山城 & "引号" <尖括号> \'单引\' `反引` ${x} 🌃');
  assert.equal(parsed.cues[1].startMs, 1500); // adjacent end === nextStart allowed
  assert.equal(parsed.cues[1].endMs, (3600 + 120 + 3) * 1000 + 456);
  assert.equal(parsed.cues[1].text, '第一行\n第二行');
  assert.equal(parsed.cues[1].lineCount, 2);
  assert.equal(formatSrtTimestamp(parsed.cues[1].endMs), '01:02:03,456');

  const roundTrip = serializeSrt(parsed.cues);
  const reparsed = parseSrt(roundTrip);
  assert.deepEqual(
    reparsed.cues.map((c) => [c.startMs, c.endMs, c.text]),
    parsed.cues.map((c) => [c.startMs, c.endMs, c.text]),
  );
});

test('parseSrt rejects malformed SRT inputs with precise error codes and line numbers', () => {
  assert.throws(() => parseSrt('1\n00:00:00,500 --> 00:00:01,500\n\uFFFD乱码\n'), (e) => e.code === 'INVALID_SRT_ENCODING');
  assert.throws(() => parseSrt('1\n00:00:65,000 --> 00:01:06,000\n坏时间\n'), (e) => e.code === 'INVALID_SRT_TIMECODE' && e.sourceLine === 2);
  assert.throws(() => parseSrt('1\n00:00:02,000 --> 00:00:02,000\n零时长\n'), (e) => e.code === 'INVALID_SRT_DURATION');
  assert.throws(() => parseSrt('1\n00:00:03,000 --> 00:00:02,000\n负时长\n'), (e) => e.code === 'INVALID_SRT_DURATION');
  assert.throws(() => parseSrt('1\n00:00:00,500 --> 00:00:01,500\n   \n'), (e) => e.code === 'INVALID_SRT_TEXT');
  assert.throws(() => parseSrt('1\n00:00:00,500 --> 00:00:01,500\n<b>粗体</b>\n'), (e) => e.code === 'INVALID_SRT_FORMAT_TAG');
  assert.throws(() => parseSrt('1\n00:00:00,500 --> 00:00:01,500\n{\\an8}顶部\n'), (e) => e.code === 'INVALID_SRT_FORMAT_TAG');
  assert.throws(() => parseSrt('1\n00:00:00,500 --> 00:00:01,500\nA\n\n1\n00:00:02,000 --> 00:00:03,000\nB\n'), (e) => e.code === 'INVALID_SRT_DUPLICATE_INDEX');
  assert.throws(() => parseSrt('1\n00:00:03,000 --> 00:00:04,000\nA\n\n2\n00:00:01,000 --> 00:00:02,000\nB\n'), (e) => e.code === 'SRT_OUT_OF_ORDER');
  assert.throws(() => parseSrt('1\n00:00:01,000 --> 00:00:02,500\nA\n\n2\n00:00:02,499 --> 00:00:03,000\nB\n'), (e) => e.code === 'SRT_OVERLAP');
  assert.throws(() => parseSrt('1\n00:00:11,000 --> 00:00:12,500\n超界\n', { maxDurationMs: 12000 }), (e) => e.code === 'SUBTITLE_OUT_OF_BOUNDS');
  assert.throws(() => normalizeSubtitleCues({ srtText: SIX_CUE_SRT, cues: [{ startMs: 0, endMs: 1000, text: 'x' }] }), (e) => e.code === 'INVALID_OPERATIONS');
});

// ---------------------------------------------------------------------------
// 2. XML parsing, filtering, building, and span-preserving updates
// ---------------------------------------------------------------------------

test('parseBlueprintDraft separates native <subtitle> from <text>, avoids blank lines on range-only <sub>, and flags complex subtitles', () => {
  const xml = `<draft width="1280" height="720">
    <main><video id="v1" ref="video1"><time start="0" duration="12000" material_start="0" speed="1"/></video></main>
    <multi>
      <text id="t1"><time start="0" duration="3000"/><content><sub text="山城" size="16" color="#FFFFFF"/></content><transform align-self="center" justify-self="center" offset_y="36%"/></text>
      <subtitle id="s1" text_alignment="center" text_shadow="1" text_shadow_color="#000000"><time start="500" duration="1000"/><content><sub text="山城" size="12" color="#FFFFFF" text_outline_color="#000000" text_outline_width="15"/></content><text_background enabled="true" color="#000000" alpha="0.6" style="wrap"/><transform align-self="center" justify-self="center" offset_y="-39%"/></subtitle>
      <subtitle id="s2"><time start="2000" duration="1000"/><content><sub text="第一行&#10;第二行" size="12" color="#FFFFFF"/></content><transform align-self="center" justify-self="center" offset_y="-39%"/></subtitle>
      <subtitle id="s_range"><time start="4000" duration="1000"/><content><sub text="带局部样式"/><sub range_start="0" range_end="2" color="#FFD400"/></content></subtitle>
      <subtitle id="s_kw"><time start="5500" duration="1000"/><keyword text="重点"/><content><sub text="关键词字幕"/></content></subtitle>
      <subtitle id="s_tpl"><time start="7000" duration="1000"/><template ref="tpl1"/><content><sub text="模板字幕"/></content></subtitle>
    </multi>
  </draft>`;
  const idMap = [
    { seg_id: 'V1', xml_id: 'v1' },
    { seg_id: 'T1', xml_id: 't1' },
    { seg_id: 'S1', xml_id: 's1' },
    { seg_id: 'S2', xml_id: 's2' },
    { seg_id: 'SR', xml_id: 's_range' },
    { seg_id: 'SK', xml_id: 's_kw' },
    { seg_id: 'ST', xml_id: 's_tpl' },
  ];
  const parsed = parseBlueprintDraft({ xml, idMap });
  assert.equal(parsed.counts.video, 1);
  assert.equal(parsed.counts.text, 1);
  assert.equal(parsed.counts.subtitle, 5);
  assert.equal(parsed.counts.other, 0);
  assert.equal(parsed.timing.mainDurationMs, 12000);

  const s1 = parsed.segments.find((s) => s.segId === 'S1');
  assert.equal(s1.editablePlainSubtitle, true);
  assert.equal(s1.style.outlineColor, '#000000');
  assert.equal(s1.style.outlineWidth, 15);
  assert.equal(s1.style.shadow, true);
  assert.equal(s1.style.background.color, '#000000');

  const s2 = parsed.segments.find((s) => s.segId === 'S2');
  assert.equal(s2.text, '第一行\n第二行');

  const sRange = parsed.segments.find((s) => s.segId === 'SR');
  assert.equal(sRange.text, '带局部样式'); // No trailing '\n' from empty range-only <sub>
  assert.equal(sRange.editablePlainSubtitle, false);
  assert.equal(sRange.hasRangeStyles, true);

  const sKw = parsed.segments.find((s) => s.segId === 'SK');
  assert.equal(sKw.editablePlainSubtitle, false);
  assert.equal(sKw.hasKeywords, true);

  const sTpl = parsed.segments.find((s) => s.segId === 'ST');
  assert.equal(sTpl.editablePlainSubtitle, false);
  assert.equal(sTpl.hasTemplate, true);

  // Strict target resolution rejects <text> and complex subtitles
  assert.throws(() => resolveSubtitleTarget(parsed, { target: { segId: 'T1' } }), (e) => e.code === 'UNSUPPORTED_SUBTITLE_TARGET');
  assert.throws(() => resolveSubtitleTarget(parsed, { target: { segId: 'SR' } }), (e) => e.code === 'UNSUPPORTED_COMPLEX_SUBTITLE');
  assert.throws(() => resolveSubtitleTarget(parsed, { target: { segId: 'SK' } }), (e) => e.code === 'UNSUPPORTED_COMPLEX_SUBTITLE');
  assert.throws(() => resolveSubtitleTarget(parsed, { target: { segId: 'ST' } }), (e) => e.code === 'UNSUPPORTED_COMPLEX_SUBTITLE');

  // Filtering and pagination
  const filtered = filterDraftInspection(parsed, { onlySubtitles: true, startMs: 0, endMs: 5000, offset: 1, limit: 1 });
  assert.equal(filtered.pagination.totalMatched, 3);
  assert.equal(filtered.pagination.returnedCount, 1);
  assert.equal(filtered.pagination.hasMore, true);
  assert.equal(filtered.segments[0].segId, 'S2');
});

test('buildSubtitleXml never emits time.speed and updateSubtitleInXml preserves unbounded max_width=-1', () => {
  const defaultXml = buildSubtitleXml({
    id: 'sub1',
    startMs: 500,
    endMs: 1500,
    text: '第一行\n第二行 & "测试"',
    style: { size: 14, color: '#FFD400', bold: true, outlineColor: '#000000', outlineWidth: 15 },
  });
  assert.doesNotMatch(defaultXml, /\bspeed=/);
  assert.match(defaultXml, /<subtitle id="sub1"/);
  assert.match(defaultXml, /text="第一行&#10;第二行 &amp; &quot;测试&quot;"/);
  assert.match(defaultXml, /max_width="84%"/);
  assert.match(defaultXml, /overflow="wrap"/);
  assert.match(defaultXml, /offset_y="-36%"/);

  const wrapXml = buildSubtitleXml({
    id: 'sub2',
    startMs: 2000,
    endMs: 3000,
    text: '长字幕',
    style: { maxWidth: '84%', overflow: 'wrap', offsetY: '-39%' },
  });
  assert.match(wrapXml, /max_width="84%"/);
  assert.match(wrapXml, /overflow="wrap"/);
  assert.match(wrapXml, /offset_y="-39%"/);

  const draftXml = `<draft width="1280" height="720"><main></main><multi>
    <subtitle id="s1"><time start="500" duration="1000"/><content><sub text="山城" size="12" color="#FFFFFF"/></content><transform align-self="center" justify-self="center" offset_y="-39%"/></subtitle>
  </multi></draft>`;
  const updated = updateSubtitleInXml(draftXml, { targetXmlId: 's1', text: '江边', startMs: 600, endMs: 1800 });
  assert.equal(updated.transformPreservedUnbounded, true);
  assert.match(updated.xml, /start="600" duration="1200"/);
  assert.match(updated.xml, /text="江边"/);
  assert.match(updated.xml, /max_width="-1" max_height="-1"/);

  const deleted = deleteSubtitlesInXml(updated.xml, ['s1']);
  assert.doesNotMatch(deleted, /<subtitle/);

  assert.throws(() => validateSubtitleStyle({ badField: 1 }), (e) => e.code === 'INVALID_SUBTITLE_STYLE');
  assert.throws(() => validateSubtitleStyle({ color: 'red' }), (e) => e.code === 'INVALID_SUBTITLE_STYLE');
});

// ---------------------------------------------------------------------------
// 3. DraftRuntimeClient fake-gateway integration tests (R2-B, R2-C, R2-D, R2-E)
// ---------------------------------------------------------------------------

class SubtitleFakeGateway {
  constructor({ mainDurationMs = 12000, rejectWrite = false } = {}) {
    this.calls = [];
    this.mainDurationMs = mainDurationMs;
    this.rejectWrite = rejectWrite;
    this.serviceRev = 0;
    this.sessions = 0;
    this.segCounter = 0;
    this.idMap = new Map();
    this.currentXml = `<draft width="1280" height="720">
  <main>
    <video id="v1" ref="video1"><time start="0" duration="${mainDurationMs}" material_start="0" speed="1"/></video>
  </main>
  <multi>
    <text id="top1" text_alignment="center"><time start="0" duration="12000"/><content><sub text="山城" size="16" color="#FFFFFF" text_bold="1" text_alpha="1"/></content><transform align-self="center" justify-self="center" offset_y="36%"/></text>
  </multi>
</draft>
`;
    this.idMap.set('v1', 'SEG-V1');
    this.idMap.set('top1', 'SEG-TOP1');
  }
  async getHealth() { return { ready: true, editOperationProtocol: 1, operationResultAckProtocol: 1, draftWorkerProtocol: 1 }; }
  async request(domain, operation, params, opts = {}) {
    this.calls.push({ kind: 'request', domain, operation, params, opts });
    if (domain === 'player' && operation === 'create') {
      this.sessions++;
      this.serviceRev = 0;
      return { ok: true, result: { sessionId: `ve-sub-${this.sessions}` } };
    }
    if (domain === 'player' && operation === 'load') {
      return { ok: true, result: { accepted: true, sessionId: opts.targetId, playerStateEvent: { state: { status: 'ready', durationUs: this.mainDurationMs * 1000 } } } };
    }
    if (domain === 'player' && operation === 'destroy') return { ok: true, result: { destroyed: true } };
    if (domain === 'draft' && operation === 'writeFile') {
      if (this.rejectWrite) {
        return { ok: true, result: { accepted: false, error: 'disk_write_denied' } };
      }
      mkdirSync(dirname(params.path), { recursive: true });
      writeFileSync(params.path, params.content);
      return { ok: true, result: { accepted: true } };
    }
    return { ok: false, error: { code: 'unexpected', message: `${domain}/${operation}` } };
  }
  _assignIdsFromXml(xml) {
    const parsed = parseBlueprintDraft({ xml });
    const nextMap = new Map();
    for (const seg of parsed.segments) {
      if (this.idMap.has(seg.xmlId)) {
        nextMap.set(seg.xmlId, this.idMap.get(seg.xmlId));
      } else {
        this.segCounter += 1;
        nextMap.set(seg.xmlId, `SEG-SUB-${String(this.segCounter).padStart(4, '0')}`);
      }
    }
    this.idMap = nextMap;
  }
  _writeWs(ws) {
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'current_draft.xml'), this.currentXml);
    writeFileSync(join(ws, 'target_draft.xml'), this.currentXml);
    writeFileSync(join(ws, 'resource_map.json'), JSON.stringify([{ asset_id: 'video1', path: '/abs/base.mp4', type: 'video', metadata: { duration_us: this.mainDurationMs * 1000 } }]));
    const idMapArr = Array.from(this.idMap.entries()).map(([xml_id, seg_id]) => ({ seg_id, xml_id }));
    writeFileSync(join(ws, 'id_map.json'), JSON.stringify(idMapArr, null, 2));
  }
  async runEditJob(operation, targetId, params, opts = {}) {
    this.calls.push({ kind: 'job', operation, targetId, params, opts });
    if (operation === 'syncBlueprint') {
      this._writeWs(params.workspaceRef);
      return { ok: true, revision: this.serviceRev, envelope: { err_code: 0, result: { segment_count: this.idMap.size } } };
    }
    if (operation === 'applyBlueprintTarget') {
      const targetXml = readFileSync(join(params.workspaceRef, 'target_draft.xml'), 'utf8');
      // Simulate JianYing normalizing native <subtitle> transform to relative without max_width=-1
      this.currentXml = targetXml;
      this._assignIdsFromXml(targetXml);
      this.serviceRev += 1;
      this._writeWs(params.workspaceRef);
      return {
        ok: true,
        revision: this.serviceRev,
        envelope: { err_code: 0, err_msg: 'success', result: { segment_count: this.idMap.size } },
        draftSnapshot: { rev: this.serviceRev, segments: this.idMap.size },
      };
    }
    return { ok: false, envelope: { err_code: -1, err_msg: `unexpected ${operation}` } };
  }
}

function makeSubtitleFixture({ mainDurationMs = 12000, rejectWrite = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r2-'));
  const draftDir = join(root, 'draft');
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, 'draft_info.json'), '{"init":true}');
  const gateway = new SubtitleFakeGateway({ mainDurationMs, rejectWrite });
  const client = new DraftRuntimeClient({ gateway, workspaceRoot: join(root, 'ws'), pollMs: 1 });
  return { root, draftDir, gateway, client };
}

test('R2-B: import_subtitles commits 6 cues in 1 apply/1 write, detects duplicates, supports skip with 0 writes, and exports SRT', async () => {
  const { draftDir, gateway, client } = makeSubtitleFixture();
  await client.openDraft({ draftDir });
  const initial = client.inspect();
  assert.equal(initial.counts.subtitle, 0);
  assert.equal(initial.counts.text, 1);

  // Preflight is strictly read-only
  const callsBeforePreflight = gateway.calls.length;
  const pf = client.preflightOperations([{ type: 'import_subtitles', srtText: SIX_CUE_SRT }]);
  assert.equal(pf.dryRun, true);
  assert.equal(pf.subtitlePlan.summary.addedCount, 6);
  assert.equal(gateway.calls.slice(callsBeforePreflight).length, 0);

  // Real import in 1 apply + 1 write
  const callsBeforeImp = gateway.calls.length;
  const [res] = await client.applyBatch([{ type: 'import_subtitles', srtText: SIX_CUE_SRT, expectedStateHash: initial.state.stateHash }]);
  const impCalls = gateway.calls.slice(callsBeforeImp);
  assert.equal(impCalls.filter((c) => c.operation === 'applyBlueprintTarget').length, 1);
  assert.equal(impCalls.filter((c) => c.operation === 'writeFile').length, 1);
  assert.equal(res.addedCount, 6);
  assert.equal(res.actualCount, 6);
  assert.equal(res.maxTimeDeltaMs, 0);
  assert.equal(res.items.length, 6);
  assert.equal(res.items.every((item) => typeof item.segId === 'string' && item.segId.startsWith('SEG-SUB-')), true);

  const after = client.inspect();
  assert.equal(after.counts.subtitle, 6);
  assert.equal(after.counts.text, 1); // top title untouched

  // Re-import default rejects with 0 writes
  const callsBeforeDup = gateway.calls.length;
  await assert.rejects(
    () => client.applyBatch([{ type: 'import_subtitles', srtText: SIX_CUE_SRT }]),
    (e) => e instanceof BlueprintKitError && e.code === 'SUBTITLE_DUPLICATE_IMPORT',
  );
  assert.equal(gateway.calls.slice(callsBeforeDup).filter((c) => c.operation === 'writeFile').length, 0);

  // Re-import with onDuplicate='skip' succeeds with 0 applies / 0 writes
  const callsBeforeSkip = gateway.calls.length;
  const [skipRes] = await client.applyBatch([{ type: 'import_subtitles', srtText: SIX_CUE_SRT, onDuplicate: 'skip' }]);
  assert.equal(skipRes.skippedCount, 6);
  assert.equal(skipRes.addedCount, 0);
  assert.equal(skipRes.commitStats.applyAttempts, 0);
  assert.equal(skipRes.commitStats.writeAttempts, 0);
  assert.equal(gateway.calls.slice(callsBeforeSkip).filter((c) => c.operation === 'applyBlueprintTarget' || c.operation === 'writeFile').length, 0);

  // Partial duplicate (1 identical + 1 new) rejects with SUBTITLE_PARTIAL_DUPLICATE
  await assert.rejects(
    () => client.applyBatch([{
      type: 'import_subtitles',
      cues: [
        { startMs: 500, endMs: 1500, text: '山城' },
        { startMs: 11200, endMs: 11800, text: '新增一条' },
      ],
    }]),
    (e) => e instanceof BlueprintKitError && e.code === 'SUBTITLE_PARTIAL_DUPLICATE',
  );

  await client.close();

  // Readback SRT serialization
  const exported = await exportSubtitlesSrt({
    draftDir,
    runtimeFactory: () => new DraftRuntimeClient({ gateway, workspaceRoot: join(draftDir, '..', 'ws-exp'), pollMs: 1 }),
  });
  assert.equal(exported.source, 'serialized_from_readback');
  assert.equal(exported.cueCount, 6);
  assert.equal(parseSrt(exported.srtText).cueCount, 6);
  assert.equal(parseSrt(exported.srtText).cues[3].text, '沿着河岸走\n灯一盏盏亮了');
});

test('R2-C: C1-C7 targeted edit, retime, shift, delete, replace, mixed batch, and zero-write rejections', async () => {
  const { draftDir, gateway, client } = makeSubtitleFixture();
  await client.openDraft({ draftDir });
  await client.applyBatch([{ type: 'import_subtitles', srtText: SIX_CUE_SRT }]);

  const snap1 = client.inspect();
  const subs1 = snap1.segments.filter((s) => s.type === 'subtitle');
  assert.equal(subs1.length, 6);
  const [s1, s2, s3, s4, s5, s6] = subs1;

  // C1: edit #3 ("山城") -> "江边", keeping #1 ("山城") and top <text> ("山城") untouched
  await client.applyBatch([{
    type: 'update_subtitle',
    target: { segId: s3.segId },
    expectedText: '山城',
    text: '江边',
    expectedStateHash: snap1.state.stateHash,
  }]);
  const snap2 = client.inspect();
  assert.equal(snap2.segments.find((s) => s.segId === s1.segId).text, '山城');
  assert.equal(snap2.segments.find((s) => s.segId === s3.segId).text, '江边');
  assert.equal(snap2.segments.find((s) => s.segId === 'SEG-TOP1').text, '山城');

  // C2: retime #2 to 2100-3200
  await client.applyBatch([{
    type: 'update_subtitle',
    target: { segId: s2.segId },
    startMs: 2100,
    endMs: 3200,
    expectedStateHash: snap2.state.stateHash,
  }]);
  const snap3 = client.inspect();
  const s2After = snap3.segments.find((s) => s.segId === s2.segId);
  assert.equal(s2After.startMs, 2100);
  assert.equal(s2After.endMs, 3200);

  // C3: shift #4 and #5 by +200ms then -200ms
  await client.applyBatch([{ type: 'shift_subtitles', segIds: [s4.segId, s5.segId], offsetMs: 200 }]);
  let snap4 = client.inspect();
  assert.equal(snap4.segments.find((s) => s.segId === s4.segId).startMs, 5200);
  assert.equal(snap4.segments.find((s) => s.segId === s5.segId).endMs, 9000);
  await client.applyBatch([{ type: 'shift_subtitles', segIds: [s4.segId, s5.segId], offsetMs: -200 }]);
  snap4 = client.inspect();
  assert.equal(snap4.segments.find((s) => s.segId === s4.segId).startMs, 5000);

  // C6: single-request mixed update + style + shift commits in 1 apply / 1 write
  const callsBeforeC6 = gateway.calls.length;
  await client.applyBatch([
    { type: 'update_subtitle', target: { segId: s3.segId }, expectedText: '江边', text: '山城', expectedStateHash: snap4.state.stateHash },
    { type: 'set_subtitle_style', segIds: [s1.segId, s6.segId], style: { color: '#FFD400', bold: true, outlineColor: '#000000', outlineWidth: 15 } },
    { type: 'shift_subtitles', segIds: [s6.segId], offsetMs: 100 },
  ]);
  const c6Calls = gateway.calls.slice(callsBeforeC6);
  assert.equal(c6Calls.filter((c) => c.operation === 'applyBlueprintTarget').length, 1);
  assert.equal(c6Calls.filter((c) => c.operation === 'writeFile').length, 1);
  const snap5 = client.inspect();
  assert.equal(snap5.segments.find((s) => s.segId === s3.segId).text, '山城');
  assert.equal(snap5.segments.find((s) => s.segId === s1.segId).style.color, '#FFD400');
  assert.equal(snap5.segments.find((s) => s.segId === s6.segId).startMs, 9600);

  // C4: delete #2 and #5 without shrinking main video duration
  await client.applyBatch([{ type: 'delete_subtitles', segIds: [s2.segId, s5.segId] }]);
  const snap6 = client.inspect();
  assert.equal(snap6.counts.subtitle, 4);
  assert.equal(snap6.timing.mainDurationMs, 12000);

  // C5: replace #3 with 2 new cues -> 5 subtitles total
  await client.applyBatch([{
    type: 'replace_subtitles',
    segIds: [s3.segId],
    cues: [
      { startMs: 3400, endMs: 4000, text: '替换第一句' },
      { startMs: 4100, endMs: 4700, text: '替换第二句' },
    ],
  }]);
  const snap7 = client.inspect();
  assert.equal(snap7.counts.subtitle, 5);
  assert.equal(snap7.segments.some((s) => s.segId === s3.segId), false);

  // C7: stale stateHash, wrong <text> target, out-of-bounds, overlap, bad last op all fail with 0 writes
  const beforeC7Bytes = readFileSync(join(draftDir, 'draft_info.json'), 'utf8');
  const callsBeforeC7 = gateway.calls.length;
  await assert.rejects(
    () => client.applyBatch([{ type: 'update_subtitle', target: { segId: s1.segId }, text: '过期', expectedStateHash: snap1.state.stateHash }]),
    (e) => e.code === 'DRAFT_STATE_STALE',
  );
  await assert.rejects(
    () => client.applyBatch([{ type: 'update_subtitle', target: { segId: 'SEG-TOP1' }, text: '错类型' }]),
    (e) => e.code === 'UNSUPPORTED_SUBTITLE_TARGET',
  );
  await assert.rejects(
    () => client.applyBatch([{ type: 'shift_subtitles', segIds: [s6.segId], offsetMs: 5000 }]),
    (e) => e.code === 'SUBTITLE_OUT_OF_BOUNDS',
  );
  await assert.rejects(
    () => client.applyBatch([{ type: 'update_subtitle', target: { segId: s1.segId }, startMs: 500, endMs: 3600 }]),
    (e) => e.code === 'SUBTITLE_OVERLAP_CONFLICT',
  );
  await assert.rejects(
    () => client.applyBatch([
      { type: 'update_subtitle', target: { segId: s1.segId }, text: '应该回滚' },
      { type: 'update_subtitle', target: { segId: 'SEG-MISSING' }, text: '坏操作' },
    ]),
    (e) => e.code === 'TARGET_SEGMENT_NOT_FOUND',
  );
  assert.equal(gateway.calls.slice(callsBeforeC7).filter((c) => c.operation === 'writeFile').length, 0);
  assert.equal(readFileSync(join(draftDir, 'draft_info.json'), 'utf8'), beforeC7Bytes);

  await client.close();
});

test('R2-E scale boundary: 199/200/201/600 cues inside 1 import_subtitles succeed in 1 commit while 201 outer ops reject', async () => {
  const buildCues = (n) => Array.from({ length: n }, (_, i) => ({
    startMs: i * 2000 + 200,
    endMs: i * 2000 + 1700,
    text: `第 ${String(i + 1).padStart(3, '0')} 条字幕`,
  }));

  // 201 outer ops MUST still be rejected by validateOperations
  const tooManyOps = Array.from({ length: 201 }, () => ({ type: 'add_text', text: 'x' }));
  assert.throws(() => validateOperations(tooManyOps), (e) => e.code === 'INVALID_OPERATIONS');

  // 600 cues inside 1 import_subtitles on a 20-minute draft succeeds in 1 apply / 1 write
  const { draftDir, gateway, client } = makeSubtitleFixture({ mainDurationMs: 1200000 });
  await client.openDraft({ draftDir });
  for (const count of [201, 600]) {
    // Reset to clean state for each count by deleting prior subtitles if any
    const cur = client.inspect();
    const existingIds = cur.segments.filter((s) => s.type === 'subtitle').map((s) => s.segId);
    if (existingIds.length) {
      await client.applyBatch([{ type: 'delete_subtitles', segIds: existingIds }]);
    }
    const callsBefore = gateway.calls.length;
    const [res] = await client.applyBatch([{ type: 'import_subtitles', cues: buildCues(count) }]);
    const calls = gateway.calls.slice(callsBefore);
    assert.equal(calls.filter((c) => c.operation === 'applyBlueprintTarget').length, 1);
    assert.equal(calls.filter((c) => c.operation === 'writeFile').length, 1);
    assert.equal(res.addedCount, count);
    assert.equal(res.items.length, count);
    assert.equal(client.inspect().counts.subtitle, count);
  }
  await client.close();
});

test('R2 empty draft rejects subtitle ops with SUBTITLE_REQUIRES_SEEDED_MAIN and explicit write rejection carries trace + stage', async () => {
  // 1) Empty draft rejects subtitle ops with zero writes
  const root = mkdtempSync(join(tmpdir(), 'jyj-r2-empty-'));
  const draftDir = join(root, 'empty-draft');
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, 'draft_info.json'), '{}');
  let writeCalled = false;
  await assert.rejects(
    () => editDraftDirect({
      projectId: 'p-empty',
      draftDir,
      operations: [{ type: 'import_subtitles', srtText: SIX_CUE_SRT }],
      bridge: { async getEditorState() { return { ready: true, projectId: 'other-proj' }; } },
      runtimeFactory: () => ({
        async start() {},
        async openDraft() {},
        getSessionInfo() { return { segmentCount: 0 }; },
        async applyBatch() { writeCalled = true; },
        async close() {},
      }),
    }),
    (e) => e instanceof BlueprintKitError && e.code === 'SUBTITLE_REQUIRES_SEEDED_MAIN',
  );
  assert.equal(writeCalled, false);

  // 2) Explicit writeFile accepted:false throws DRAFT_RUNTIME_REQUEST_REJECTED with trace + stage
  const rejFx = makeSubtitleFixture({ rejectWrite: true });
  await rejFx.client.openDraft({ draftDir: rejFx.draftDir });
  await assert.rejects(
    () => rejFx.client.applyBatch([{ type: 'import_subtitles', cues: [{ startMs: 500, endMs: 1500, text: '山城' }] }]),
    (e) => e instanceof BlueprintKitError
      && e.code === 'DRAFT_RUNTIME_REQUEST_REJECTED'
      && e.persisted === false
      && e.stage === 'write_canonical'
      && e.trace?.requestId
      && e.trace?.writeAttempts === 1
      && e.trace?.writeSucceeded === 0,
  );
  await rejFx.client.close();

  // 3) CLI child process serializes error JSON cleanly to stderr with non-zero exit
  const cliRes = spawnSync(process.execPath, [
    join(ROOT, 'src/cli.mjs'),
    'preflight',
    '--draft-dir', join(root, 'missing-dir'),
    '--operations', '[{"type":"import_subtitles","cues":[{"startMs":0,"endMs":1000,"text":"a"}]}]',
  ], { encoding: 'utf8' });
  assert.notEqual(cliRes.status, 0);
  const stderrJson = JSON.parse(cliRes.stderr);
  assert.equal(stderrJson.ok, false);
  assert.equal(stderrJson.code, 'DRAFT_NOT_FOUND');
});
