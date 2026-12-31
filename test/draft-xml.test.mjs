import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  parseBlueprintDraft,
  resolvePlainTextTarget,
  updatePlainTextInXml,
  diffDraftSegments,
} from '../src/draft-xml.mjs';
import { BlueprintKitError } from '../src/errors.mjs';

const HISTORICAL_POC_DIR = '/Users/wuyue/Documents/视频制作-deepseek/jianying-mcp-recon/poc-external-edit/poc-blueprint2';

const SAMPLE_TWO_SAME_TEXT_XML = `<draft width="1280" height="720">
  <main>
    <video id="v1" ref="video1"><time duration="4000" material_start="0" speed="1"></time></video>
    <video id="v2" ref="video1"><time duration="2000" material_start="1000" speed="1"></time></video>
  </main>
  <multi>
    <image id="i1" ref="image1"><time duration="1000" material_start="0" start="0"></time></image>
    <audio id="a1" ref="audio1" volume="100"><time duration="1000" material_start="0" start="1000"></time></audio>
    <text id="t1" text_alignment="center"><time duration="1000" start="500"></time><content><sub color="#FFFFFF" size="12" text="山城" text_alpha="1" text_bold="1"></sub></content><transform align-self="center" justify-self="center" offset_y="16%" scale="1"></transform></text>
    <text id="t2" text_alignment="center"><time duration="1000" start="2500"></time><content><sub color="#FFD400" size="12" text="山城" text_alpha="1" text_bold="1"></sub></content><transform align-self="center" justify-self="center" offset_y="24%" scale="1"></transform></text>
  </multi>
</draft>`;

const SAMPLE_ID_MAP = [
  { seg_id: 'SEG-V1', xml_id: 'v1' },
  { seg_id: 'SEG-V2', xml_id: 'v2' },
  { seg_id: 'SEG-I1', xml_id: 'i1' },
  { seg_id: 'SEG-A1', xml_id: 'a1' },
  { seg_id: 'SEG-T1', xml_id: 't1' },
  { seg_id: 'SEG-T2', xml_id: 't2' },
];

const SAMPLE_RESOURCE_MAP = [
  { asset_id: 'video1', path: '/abs/v1.mp4', type: 'video', metadata: { duration_us: 4000000 } },
  { asset_id: 'image1', path: '/abs/i1.png', type: 'image' },
  { asset_id: 'audio1', path: '/abs/a1.wav', type: 'audio', metadata: { duration_us: 1000000 } },
];

test('parseBlueprintDraft parses historical poc-blueprint2 XML with 4 segments, 2000ms and SEQ-ONE/SEQ-TWO', (t) => {
  const xmlPath = `${HISTORICAL_POC_DIR}/current_draft.xml`;
  if (!existsSync(xmlPath)) {
    t.skip('historical poc-blueprint2 sample not present on this machine');
    return;
  }
  const xml = readFileSync(xmlPath, 'utf8');
  const idMap = JSON.parse(readFileSync(`${HISTORICAL_POC_DIR}/id_map.json`, 'utf8'));
  const resourceMap = JSON.parse(readFileSync(`${HISTORICAL_POC_DIR}/resource_map.json`, 'utf8'));
  const selectionIndex = readFileSync(`${HISTORICAL_POC_DIR}/selection_index.txt`, 'utf8');

  const parsed = parseBlueprintDraft({ xml, idMap, resourceMap, selectionIndex, projectId: 'poc-2' });
  assert.equal(parsed.counts.total, 4);
  assert.equal(parsed.counts.video, 1);
  assert.equal(parsed.counts.image, 1);
  assert.equal(parsed.counts.text, 2);
  assert.equal(parsed.canvas.width, 1080);
  assert.equal(parsed.canvas.height, 1920);
  assert.equal(parsed.timing.durationMs, 2000);
  assert.equal(parsed.timing.durationUs, 2000000);
  assert.equal(parsed.state.manifest, 'e3ea06ca04adc9c5498659f5f8586f2e9ef688b4d9ea034f1f118b9e0d81adbe');
  assert.equal(parsed.state.draftInfoHash, null);
  assert.equal(parsed.state.stateHash, null);
  assert.equal(parsed.state.verifiable, false);
  assert.equal(parsed.state.stateSource, 'unavailable');

  const texts = parsed.segments.filter((s) => s.type === 'text');
  assert.deepEqual(texts.map((s) => [s.xmlId, s.segId, s.text]), [
    ['poc-SEQ-ONE', '3EABA686-F091-44F0-9958-8E9E5831DA04', 'SEQ-ONE'],
    ['poc-SEQ-TWO', 'B02A48ED-2CA2-4043-A5C8-5E5EC0242881', 'SEQ-TWO'],
  ]);
  assert.equal(texts.every((s) => s.editablePlainText === true), true);
  assert.equal(parsed.resources.length, 2);
});

test('parseBlueprintDraft distinguishes shared resource usages, derived main timing, and unknown nodes', () => {
  const xmlWithUnknown = SAMPLE_TWO_SAME_TEXT_XML.replace(
    '</multi>',
    '    <subtitle id="sub1"><time start="0" duration="1000"/><content><sub text="原生字幕"/></content></subtitle>\n    <compound_clip id="cc1"><time start="0" duration="500"/></compound_clip>\n  </multi>',
  );
  const parsed = parseBlueprintDraft({
    xml: xmlWithUnknown,
    idMap: SAMPLE_ID_MAP,
    resourceMap: SAMPLE_RESOURCE_MAP,
  });
  assert.equal(parsed.counts.video, 2);
  assert.equal(parsed.counts.subtitle, 1);
  assert.equal(parsed.counts.other, 1);
  assert.equal(parsed.timing.durationMs, 6000);
  assert.equal(parsed.timing.mainDurationMs, 6000);
  const v1 = parsed.segments.find((s) => s.xmlId === 'v1');
  const v2 = parsed.segments.find((s) => s.xmlId === 'v2');
  assert.equal(v1.startMs, 0);
  assert.equal(v1.endMs, 4000);
  assert.equal(v1.materialStartMs, 0);
  assert.equal(v2.startMs, 4000);
  assert.equal(v2.endMs, 6000);
  assert.equal(v2.materialStartMs, 1000);
  assert.equal(v2.timingSource, 'derived');

  const videoRes = parsed.resources.find((r) => r.assetRef === 'video1');
  assert.equal(videoRes.usageCount, 2);
  assert.deepEqual(videoRes.segmentIds, ['SEG-V1', 'SEG-V2']);

  const subSeg = parsed.segments.find((s) => s.xmlId === 'sub1');
  assert.equal(subSeg.editablePlainText, false);
  assert.equal(subSeg.editablePlainSubtitle, true);
  const ccSeg = parsed.segments.find((s) => s.xmlId === 'cc1');
  assert.ok(ccSeg.unknown.some((u) => u.field === 'segmentType'));
});

test('resolvePlainTextTarget disambiguates duplicate texts via segId and rejects ambiguous/unsupported targets', () => {
  const parsed = parseBlueprintDraft({
    xml: SAMPLE_TWO_SAME_TEXT_XML,
    idMap: SAMPLE_ID_MAP,
    resourceMap: SAMPLE_RESOURCE_MAP,
  });

  // Duplicate text-only lookup must fail with AMBIGUOUS_TEXT_TARGET
  assert.throws(
    () => resolvePlainTextTarget(parsed, { target: { text: '山城' }, expectedText: '山城' }),
    (e) => e instanceof BlueprintKitError && e.code === 'AMBIGUOUS_TEXT_TARGET' && e.candidates.length === 2,
  );

  // Disambiguated by stable segId resolves to T2 only
  const t2 = resolvePlainTextTarget(parsed, { target: { segId: 'SEG-T2' }, expectedText: '山城' });
  assert.equal(t2.xmlId, 't2');
  assert.equal(t2.startMs, 2500);
  assert.equal(t2.style.color, '#FFD400');

  // Wrong expectedText rejected
  assert.throws(
    () => resolvePlainTextTarget(parsed, { target: { segId: 'SEG-T2' }, expectedText: '旧值不对' }),
    (e) => e instanceof BlueprintKitError && e.code === 'TEXT_VALUE_MISMATCH',
  );

  // Missing target rejected
  assert.throws(
    () => resolvePlainTextTarget(parsed, { target: { segId: 'SEG-MISSING' } }),
    (e) => e instanceof BlueprintKitError && e.code === 'TARGET_SEGMENT_NOT_FOUND',
  );

  // Multi-sub rich text, template text, and subtitle rejected
  const specialXml = `<draft width="1280" height="720"><main></main><multi>
    <text id="rich"><time start="0" duration="1000"/><content><sub text="A"/><sub text="B"/></content></text>
    <text id="range"><time start="0" duration="1000"/><content><sub text="AB" range_start="0" range_end="1"/></content></text>
    <text id="tpl"><time start="0" duration="1000"/><template ref="tpl1"/><content><sub text="T"/></content></text>
    <subtitle id="sub"><time start="0" duration="1000"/><content><sub text="S"/></content></subtitle>
  </multi></draft>`;
  const specialParsed = parseBlueprintDraft({ xml: specialXml });
  assert.throws(() => resolvePlainTextTarget(specialParsed, { target: { xmlId: 'rich' } }), (e) => e.code === 'UNSUPPORTED_RICH_TEXT');
  assert.throws(() => resolvePlainTextTarget(specialParsed, { target: { xmlId: 'range' } }), (e) => e.code === 'UNSUPPORTED_RICH_TEXT');
  assert.throws(() => resolvePlainTextTarget(specialParsed, { target: { xmlId: 'tpl' } }), (e) => e.code === 'UNSUPPORTED_TEXT_TARGET');
  assert.throws(() => resolvePlainTextTarget(specialParsed, { target: { xmlId: 'sub' } }), (e) => e.code === 'UNSUPPORTED_TEXT_TARGET');
});

test('updatePlainTextInXml mutates only target sub@text, preserves T1/styles, and round-trips special characters', () => {
  const updated = updatePlainTextInXml(SAMPLE_TWO_SAME_TEXT_XML, {
    targetXmlId: 't2',
    expectedText: '山城',
    newText: '江边',
  });
  assert.equal(updated.previousText, '山城');
  assert.equal(updated.newText, '江边');

  const before = parseBlueprintDraft({ xml: SAMPLE_TWO_SAME_TEXT_XML, idMap: SAMPLE_ID_MAP, resourceMap: SAMPLE_RESOURCE_MAP });
  const after = parseBlueprintDraft({ xml: updated.xml, idMap: SAMPLE_ID_MAP, resourceMap: SAMPLE_RESOURCE_MAP });
  const diff = diffDraftSegments(before, after);
  assert.equal(diff.summary.addedCount, 0);
  assert.equal(diff.summary.removedCount, 0);
  assert.equal(diff.summary.changedCount, 1);
  assert.equal(diff.summary.unchangedCount, 5);
  assert.equal(diff.changed[0].segId, 'SEG-T2');
  assert.deepEqual(Object.keys(diff.changed[0].fields), ['text']);
  assert.deepEqual(diff.changed[0].fields.text, { before: '山城', after: '江边' });
  assert.equal(after.segments.find((s) => s.xmlId === 't1').text, '山城');

  // Special character round-trip: Chinese, quotes, &, <>, backticks, template interpolation, newline
  const tricky = '江边 "引号" & <尖括号> `反引号` ${interp}\n第二行';
  const updated2 = updatePlainTextInXml(updated.xml, {
    targetXmlId: 't2',
    expectedText: '江边',
    newText: tricky,
  });
  const after2 = parseBlueprintDraft({ xml: updated2.xml, idMap: SAMPLE_ID_MAP, resourceMap: SAMPLE_RESOURCE_MAP });
  assert.equal(after2.segments.find((s) => s.xmlId === 't2').text, tricky);
  assert.equal(after2.segments.find((s) => s.xmlId === 't1').text, '山城');
});

test('updatePlainTextInXml preserves unbounded max_width/max_height=-1 only when transform has no explicit size/scale constraint', () => {
  const unboundedXml = `<draft width="1280" height="720"><main></main><multi>
    <text id="t_unbounded"><time start="0" duration="1000"/><content><sub text="山城" size="16"/></content><transform align-self="center" justify-self="center" offset_y="17.5%"></transform></text>
    <text id="t_scaled"><time start="0" duration="1000"/><content><sub text="山城" size="16"/></content><transform align-self="center" justify-self="center" offset_y="17.5%" scale="0.75"></transform></text>
    <text id="t_boxed"><time start="0" duration="1000"/><content><sub text="山城" size="16"/></content><transform align-self="center" justify-self="center" max_width="60%" overflow="wrap"></transform></text>
  </multi></draft>`;

  const r1 = updatePlainTextInXml(unboundedXml, { targetXmlId: 't_unbounded', expectedText: '山城', newText: '江边' });
  assert.equal(r1.transformPreservedUnbounded, true);
  assert.match(r1.xml, /<text id="t_unbounded">[\s\S]*?<transform align-self="center" justify-self="center" offset_y="17.5%" max_width="-1" max_height="-1"><\/transform>/);

  const r2 = updatePlainTextInXml(unboundedXml, { targetXmlId: 't_scaled', expectedText: '山城', newText: '江边' });
  assert.equal(r2.transformPreservedUnbounded, false);
  assert.doesNotMatch(r2.xml, /<text id="t_scaled">[\s\S]*?max_width="-1"/);

  const r3 = updatePlainTextInXml(unboundedXml, { targetXmlId: 't_boxed', expectedText: '山城', newText: '江边' });
  assert.equal(r3.transformPreservedUnbounded, false);
  assert.doesNotMatch(r3.xml, /<text id="t_boxed">[\s\S]*?max_width="-1"/);
});
