import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseBlueprintDraft, diffDraftSegments } from '../src/draft-xml.mjs';
import {
  validateAdjustPatch,
  validateAdjustFieldList,
  applyAdjustXmlMutations,
} from '../src/color-adjustment.mjs';
import {
  validateSliderParamsAgainstMetadata,
  applyVisualEffectXmlMutations,
} from '../src/visual-effects.mjs';
import { planVisualOperations } from '../src/visual-plan.mjs';
import { DraftRuntimeClient } from '../src/draft-runtime.mjs';
import { validateOperations } from '../src/external-workflow.mjs';

const BW_FILTER_ID = '7672046579385240870';
const BLUR_EFFECT_ID = '7399495140399746304';
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

const RICH_XML = `<draft width="1280" height="720">
  <main>
    <video id="v1" ref="video1">
      <time material_start="0" duration="3000" speed="1" />
      <adjust contrast="15" saturation="-10"><hsl color="red" hue="10" saturation="20" lightness="0" /></adjust>
    </video>
    <video id="v2" ref="video2">
      <time material_start="0" duration="3000" speed="1" />
    </video>
  </main>
  <multi>
    <adjustment id="adj1"><time start="0" duration="3000" /><adjust brightness="5" /></adjustment>
    <text id="t1"><time start="0" duration="3000" /><transform layout="absolute" x="0" y="0.3" /><content><sub text="Title" color="#FFFFFF" size="12" /></content></text>
  </multi>
</draft>`;

const RICH_IDS = [
  { seg_id: 'V1', xml_id: 'v1' },
  { seg_id: 'V2', xml_id: 'v2' },
  { seg_id: 'ADJ1', xml_id: 'adj1' },
  { seg_id: 'T1', xml_id: 't1' },
];
const RICH_RES = [
  { asset_id: 'video1', type: 'video', path: '/a.mp4' },
  { asset_id: 'video2', type: 'video', path: '/b.mp4' },
];

test('R5-A: adjust parser, exposure rejection, range check, partial patch/reset preserves HSL', () => {
  assert.throws(() => validateAdjustPatch({ exposure: 10 }), (e) => e.code === 'UNSUPPORTED_ADJUST_FIELD');
  assert.throws(() => validateAdjustPatch({ brightness: 51 }), (e) => e.code === 'ADJUST_VALUE_OUT_OF_RANGE');
  assert.throws(() => validateAdjustPatch({ clarity: -1 }), (e) => e.code === 'ADJUST_VALUE_OUT_OF_RANGE');
  assert.throws(() => validateAdjustFieldList(['exposure']), (e) => e.code === 'UNSUPPORTED_ADJUST_FIELD');

  const parsed = parseBlueprintDraft({ xml: RICH_XML, idMap: RICH_IDS, resourceMap: RICH_RES, draftInfoHash: 'h1' });
  const v1 = parsed.segments.find((s) => s.segId === 'V1');
  assert.equal(v1.adjust.present, true);
  assert.equal(v1.adjust.explicit.contrast, 15);
  assert.equal(v1.adjust.explicit.saturation, -10);
  assert.equal(v1.adjust.hsl.length, 1);
  assert.equal(v1.adjust.hsl[0].color, 'red');
  assert.equal(parsed.adjustments.length, 1);
  assert.equal(parsed.adjustments[0].readOnly, true);

  // Patch brightness=20 -> contrast=15, saturation=-10, hsl preserved!
  const patched = applyAdjustXmlMutations(RICH_XML, [{ hostXmlId: 'v1', patch: { brightness: 20 } }]);
  assert.match(patched.xml, /brightness="20"/);
  assert.match(patched.xml, /contrast="15"/);
  assert.match(patched.xml, /saturation="-10"/);
  assert.match(patched.xml, /<hsl color="red" hue="10" saturation="20" lightness="0" \/>/);

  // Reset brightness=0 keeps HSL and contrast/saturation
  const reset = applyAdjustXmlMutations(patched.xml, [{ hostXmlId: 'v1', patch: { brightness: 0 } }]);
  assert.match(reset.xml, /brightness="0"/);
  assert.match(reset.xml, /contrast="15"/);
  assert.match(reset.xml, /<hsl color="red"/);

  // Read-only <adjustment> rejected
  assert.throws(() => applyAdjustXmlMutations(RICH_XML, [{ hostXmlId: 'adj1', patch: { brightness: 5 } }]), (e) => e.code === 'READONLY_ADJUSTMENT');
});

test('R5-B/C: slider validation rejects undeclared keys/generic intensity; XML mutations preserve siblings', () => {
  const blurMeta = [{ key: 'effects_adjust_blur', description: '模糊度', valueRange: [0, 100], engineValueRange: [0, 1] }];
  assert.deepEqual(validateSliderParamsAgainstMetadata({ effects_adjust_blur: 50 }, blurMeta, { resourceId: BLUR_EFFECT_ID }), { effects_adjust_blur: 50 });
  assert.throws(() => validateSliderParamsAgainstMetadata({ intensity: 50 }, blurMeta, { resourceId: BLUR_EFFECT_ID }), (e) => e.code === 'UNDECLARED_SLIDER_PARAM');
  assert.throws(() => validateSliderParamsAgainstMetadata({ effects_adjust_blur: 120 }, blurMeta, { resourceId: BLUR_EFFECT_ID }), (e) => e.code === 'SLIDER_VALUE_OUT_OF_RANGE');

  const added = applyVisualEffectXmlMutations(RICH_XML, [
    { kind: 'filter', scope: 'clip', action: 'add', hostXmlId: 'v2', assetRef: 'filter1', intensity: 70 },
    { kind: 'effect', scope: 'range', action: 'add', xmlId: 'ef1', assetRef: 'effect1', applyType: 'main', startMs: 2000, durationMs: 2000, sliderParams: { effects_adjust_blur: 50 } },
  ]);
  assert.match(added.xml, /<filter ref="filter1" intensity="70" \/>/);
  assert.match(added.xml, /<effect id="ef1" ref="effect1" apply_type="main"><time start="2000" duration="2000" \/><slider_params effects_adjust_blur="50" \/><\/effect>/);
  assert.match(added.xml, /<hsl color="red"/);

  const updated = applyVisualEffectXmlMutations(added.xml, [
    { kind: 'filter', scope: 'clip', action: 'update', hostXmlId: 'v2', intensity: 25 },
    { kind: 'effect', scope: 'range', action: 'update', xmlId: 'ef1', sliderParams: { effects_adjust_blur: 80 } },
  ]);
  assert.match(updated.xml, /intensity="25"/);
  assert.match(updated.xml, /effects_adjust_blur="80"/);

  const removed = applyVisualEffectXmlMutations(updated.xml, [
    { kind: 'filter', scope: 'clip', action: 'remove', hostXmlId: 'v2' },
    { kind: 'effect', scope: 'range', action: 'remove', xmlId: 'ef1' },
  ]);
  assert.doesNotMatch(removed.xml, /<filter\b/);
  assert.doesNotMatch(removed.xml, /<effect\b/);
  assert.match(removed.xml, /<hsl color="red"/);
});

test('R5-D: planner enforces stateHash, readonly adjustment, conflicts, effect intensity ban, noop, and 200/201 limit', () => {
  const parsed = parseBlueprintDraft({ xml: RICH_XML, idMap: RICH_IDS, resourceMap: RICH_RES, draftInfoHash: 'h-r5' });
  assert.throws(() => planVisualOperations(parsed, [{ type: 'set_adjustments', segIds: ['V1'], patch: { brightness: 10 } }], { requireStateHash: true }), (e) => e.code === 'DRAFT_STATE_HASH_REQUIRED');
  assert.throws(() => planVisualOperations(parsed, [{ type: 'set_adjustments', segIds: ['ADJ1'], patch: { brightness: 10 }, expectedStateHash: 'h-r5' }], { requireStateHash: true }), (e) => e.code === 'READONLY_ADJUSTMENT');
  assert.throws(() => planVisualOperations(parsed, [
    { type: 'set_adjustments', segIds: ['V1'], patch: { brightness: 10 }, expectedStateHash: 'h-r5' },
    { type: 'reset_adjustments', segIds: ['V1'], fields: ['brightness'], expectedStateHash: 'h-r5' },
  ], { requireStateHash: true }), (e) => e.code === 'VISUAL_CONFLICT');
  assert.throws(() => planVisualOperations(parsed, [{ type: 'add_effect', scope: 'range', startMs: 0, durationMs: 1000, platformResourceId: BLUR_EFFECT_ID, intensity: 50, expectedStateHash: 'h-r5' }], { requireStateHash: true }), (e) => e.code === 'UNSUPPORTED_EFFECT_INTENSITY');

  // Idempotent adjust -> noop
  const pNoop = planVisualOperations(parsed, [{ type: 'set_adjustments', segIds: ['V1'], patch: { contrast: 15 }, expectedStateHash: 'h-r5' }], { requireStateHash: true });
  assert.equal(pNoop.noop, true);

  // Copy whitelisted fields preserves unrequested fields
  const pCopy = planVisualOperations(parsed, [{ type: 'copy_adjustments', sourceSegId: 'V1', targetSegIds: ['V2'], fields: ['contrast'], expectedStateHash: 'h-r5' }], { requireStateHash: true });
  assert.deepEqual(pCopy.steps[0].targets[0].patch, { contrast: 15 });

  // Outer 200 accepted, 201 rejected
  const ops200 = Array.from({ length: 200 }, (_, i) => ({ type: 'set_adjustments', segIds: [`S${i}`], patch: { brightness: 10 }, expectedStateHash: 'h-r5' }));
  assert.equal(validateOperations(ops200).length, 200);
  assert.throws(() => validateOperations([...ops200, ops200[0]]), (e) => e.code === 'INVALID_OPERATIONS');
});

test('R5 runtime: mixed batch (adjust + filter + blur effect + update_text) uses deduplicated bind, 1 apply, 1 write; bad slider aborts with 0 writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r5-rt-'));
  const draftDir = join(root, 'draft');
  const wsDir = join(root, 'ws');
  mkdirSync(draftDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const draftInfoPath = join(draftDir, 'draft_info.json');
  writeFileSync(draftInfoPath, '{"v":1}');
  writeFileSync(join(wsDir, 'current_draft.xml'), RICH_XML);
  writeFileSync(join(wsDir, 'target_draft.xml'), RICH_XML);
  writeFileSync(join(wsDir, 'id_map.json'), JSON.stringify(RICH_IDS));
  writeFileSync(join(wsDir, 'resource_map.json'), JSON.stringify(RICH_RES));
  writeFileSync(join(wsDir, 'selection_index.txt'), 'manifest=0123456789abcdef0123456789abcdef\n');

  const calls = [];
  const gateway = {
    async request(domain, op, params) {
      calls.push({ domain, op });
      if (domain === 'draft' && op === 'writeFile') { writeFileSync(params.path, params.content); return { ok: true, result: { accepted: true } }; }
      return { ok: true, result: { accepted: true } };
    },
    async runEditJob(op, _sid, params) {
      calls.push({ domain: 'edit', op });
      if (op === 'runLyraCommand') {
        const idIdx = params.args.indexOf('--import');
        const typeIdx = params.args.indexOf('--type');
        const reqId = params.args[idIdx + 1];
        const reqType = params.args[typeIdx + 1];
        const mapPath = join(wsDir, 'resource_map.json');
        const curMap = JSON.parse(readFileSync(mapPath, 'utf8'));
        const assetId = `${reqType}1`;
        const meta = reqType === 'effect' ? { slider_params: [{ key: 'effects_adjust_blur', desc: '模糊度', value_range: [0, 100], engine_value_range: [0, 1] }] } : {};
        if (!curMap.some((e) => e.asset_id === assetId)) {
          curMap.push({ asset_id: assetId, type: reqType, resource_id: reqId, lyra_resource: `vimo://${reqId}`, title: reqType, metadata: meta });
          writeFileSync(mapPath, JSON.stringify(curMap));
        }
        return { ok: true, revision: 2, envelope: { err_code: 0, result: { persisted: true, resolved_assets: [{ asset_id: assetId, type: reqType, resource_id: reqId, lyra_resource: `vimo://${reqId}`, title: reqType, metadata: meta }] } } };
      }
      if (op === 'applyBlueprintTarget') {
        const staged = readFileSync(join(wsDir, 'target_draft.xml'), 'utf8');
        writeFileSync(join(wsDir, 'current_draft.xml'), staged);
        return { ok: true, revision: 2, draftSnapshot: { tracks: [] }, envelope: { err_code: 0, result: { segment_count: 4 } } };
      }
      return { ok: true, revision: 2, envelope: { err_code: 0, result: {} } };
    },
    async close() {},
  };
  const client = new DraftRuntimeClient({ gateway, workspaceDir: wsDir });
  client._health = { ready: true, editOperationProtocol: 'v2' };
  client._session = {
    sessionId: 's-r5', draftDir, draftInfoPath, rootDraftInfoPath: draftInfoPath, timelineDraftInfoPath: null,
    canonicalSource: 'root', timelineId: null, draftRef: 'local://r5', workspaceDir: wsDir,
    revision: 1, baseRevision: 1, segmentCount: 4, needsRefresh: false, syncedDraftInfoHash: sha(draftInfoPath),
  };

  try {
    const h = sha(draftInfoPath);
    // Bad slider key fails AFTER bind BEFORE apply/write!
    await assert.rejects(
      () => client.applyBatch([
        { type: 'add_effect', scope: 'range', startMs: 1000, durationMs: 1000, applyType: 'global', platformResourceId: BLUR_EFFECT_ID, sliderParams: { wrong_slider: 50 }, expectedStateHash: h },
      ]),
      (e) => e.code === 'UNDECLARED_SLIDER_PARAM',
    );
    assert.equal(calls.filter((c) => c.op === 'applyBlueprintTarget' || c.op === 'writeFile').length, 0);

    // Valid mixed batch: 1 apply / 1 write!
    calls.length = 0;
    const res = await client.applyBatch([
      { type: 'set_adjustments', segIds: ['V1'], patch: { brightness: 20 }, expectedStateHash: h },
      { type: 'add_filter', scope: 'clip', hostSegId: 'V2', platformResourceId: BW_FILTER_ID, intensity: 70 },
      { type: 'add_effect', scope: 'range', startMs: 500, durationMs: 1500, applyType: 'global', platformResourceId: BLUR_EFFECT_ID, sliderParams: { effects_adjust_blur: 50 } },
      { type: 'update_text', target: { segId: 'T1' }, expectedText: 'Title', newText: 'New Title' },
    ]);
    assert.equal(res.length, 4);
    assert.equal(res[0].visualVerified, true);
    assert.equal(res[1].visualVerified, true);
    assert.equal(res[2].visualVerified, true);
    assert.equal(res[3].contentVerified, true);
    assert.equal(calls.filter((c) => c.op === 'applyBlueprintTarget').length, 1);
    assert.equal(calls.filter((c) => c.op === 'writeFile').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R5-C: parses real JianYing engine-unit comment & clip-local effect <time> / id', () => {
  const realUiXml = `<!-- lyra:effect-slider-values=engine;requires-resource-metadata -->
<draft height="720" width="1280">
  <main>
    <video id="v1" ref="video1">
      <time duration="6000" material_start="0" speed="1"></time>
      <effect id="3B1C49BD-2815-44C1-BEAA-3D6B80F123A8" ref="effect1">
        <time duration="4000" start="0"></time>
        <slider_params effects_adjust_blur="0.5"></slider_params>
      </effect>
    </video>
  </main>
</draft>`;
  const parsed = parseBlueprintDraft({
    xml: realUiXml,
    idMap: [{ seg_id: 'V1', xml_id: 'v1' }],
    resourceMap: [
      { asset_id: 'video1', type: 'video', path: '/calib.mp4' },
      { asset_id: 'effect1', type: 'effect', resource_id: BLUR_EFFECT_ID, lyra_resource: `vimo://${BLUR_EFFECT_ID}`, title: '模糊' },
    ],
    draftInfoHash: 'h-ui',
  });
  assert.equal(parsed.effects.length, 1);
  const ef = parsed.effects[0];
  assert.equal(ef.scope, 'clip');
  assert.equal(ef.segId, '3B1C49BD-2815-44C1-BEAA-3D6B80F123A8');
  assert.equal(ef.startMs, 0);
  assert.equal(ef.durationMs, 4000);
  assert.equal(ef.endMs, 4000);
  assert.equal(ef.sliderValueUnit, 'engine');
  assert.deepEqual(ef.sliderParams, { effects_adjust_blur: 0.5 });
  assert.deepEqual(ef.rawSliderParams, { effects_adjust_blur: 0.5 });

  // Clip-local add with optional startMs/durationMs emits <time ... /> + <slider_params ... />
  const added = applyVisualEffectXmlMutations(RICH_XML, [
    { kind: 'effect', scope: 'clip', action: 'add', hostXmlId: 'v2', assetRef: 'effect1', startMs: 0, durationMs: 4000, sliderParams: { effects_adjust_blur: 50 } },
  ]);
  assert.match(added.xml, /<effect ref="effect1"><time start="0" duration="4000" \/><slider_params effects_adjust_blur="50" \/><\/effect>/);
});
