import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseBlueprintDraft } from '../src/draft-xml.mjs';
import { convertSliderParamsToPanel } from '../src/visual-effects.mjs';
import { planVisualOperations } from '../src/visual-plan.mjs';
import { DraftRuntimeClient } from '../src/draft-runtime.mjs';

const BLUR_ID = '7399495140399746304';
const DIEHUA_ID = '6724845717472416269';
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function makeFixture({
  xml,
  idMap,
  resourceMap,
  blueprintMeta = { frame_rate_numerator: 30, frame_rate_denominator: 1 },
  onApply,
  onSearch,
  extraFiles = {},
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jy-r6-0-'));
  const draftDir = join(root, 'draft');
  const wsDir = join(root, 'ws');
  mkdirSync(draftDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const draftInfoPath = join(draftDir, 'draft_info.json');
  writeFileSync(draftInfoPath, JSON.stringify({ seed: 1 }));
  writeFileSync(join(wsDir, 'blueprint.json'), JSON.stringify(blueprintMeta));
  writeFileSync(join(wsDir, 'current_draft.xml'), xml);
  writeFileSync(join(wsDir, 'target_draft.xml'), xml);
  writeFileSync(join(wsDir, 'id_map.json'), JSON.stringify(idMap));
  writeFileSync(join(wsDir, 'resource_map.json'), JSON.stringify(resourceMap));
  for (const [k, v] of Object.entries(extraFiles)) {
    const p = join(root, k);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, v);
  }
  const calls = [];
  const gateway = {
    async request(domain, op, params) {
      calls.push({ domain, op, params });
      if (domain === 'draft' && op === 'writeFile') {
        const nextContent = JSON.stringify({ rev: calls.length });
        writeFileSync(draftInfoPath, nextContent);
        return { ok: true, result: { accepted: true, encrypted: true, cipherType: 256, bytes: nextContent.length } };
      }
      return { ok: true, result: { accepted: true } };
    },
    async runEditJob(op, _tid, params) {
      calls.push({ domain: 'edit', op, params });
      if (op === 'runLyraCommand') {
        const args = params?.args || [];
        if (args.includes('--import')) {
          const importVal = args[args.indexOf('--import') + 1];
          const rm = JSON.parse(readFileSync(join(wsDir, 'resource_map.json'), 'utf8'));
          if (importVal && importVal.startsWith('[')) {
            const item = JSON.parse(importVal)[0] || {};
            const aid = `video_new_${rm.length + 1}`;
            rm.push({ asset_id: aid, type: 'video', path: item.path, lyra_resource: `local://${item.path}`, metadata: { duration_us: 6000000 } });
            writeFileSync(join(wsDir, 'resource_map.json'), JSON.stringify(rm));
            return { ok: true, exitCode: 0, envelope: { err_code: 0, result: { assets: [{ asset_id: aid, path: item.path, type: 'video' }] } } };
          }
          const reqId = importVal;
          const reqType = args[args.indexOf('--type') + 1];
          const aid = `${reqType}1`;
          const meta = reqType === 'effect' ? { slider_params: [{ key: 'effects_adjust_blur', desc: '模糊度', value_range: [0, 100], engine_value_range: [0, 1] }] } : {};
          if (!rm.some((x) => x.asset_id === aid)) {
            rm.push({ asset_id: aid, type: reqType, resource_id: reqId, lyra_resource: `vimo://${reqId}`, title: reqType, metadata: meta });
            writeFileSync(join(wsDir, 'resource_map.json'), JSON.stringify(rm));
          }
          return { ok: true, exitCode: 0, revision: 2, envelope: { err_code: 0, result: { persisted: true, resolved_assets: [{ asset_id: aid, type: reqType, resource_id: reqId, lyra_resource: `vimo://${reqId}`, title: reqType, metadata: meta }] } } };
        }
        return { ok: true, exitCode: 0, envelope: { err_code: 0, result: { items: [] } } };
      }
      if (op === 'applyBlueprintTarget') {
        const nextXml = readFileSync(join(wsDir, 'target_draft.xml'), 'utf8');
        const outXml = onApply ? onApply(nextXml, wsDir) : nextXml;
        writeFileSync(join(wsDir, 'current_draft.xml'), outXml);
        writeFileSync(join(wsDir, 'target_draft.xml'), outXml);
        return { ok: true, envelope: { err_code: 0 }, revision: 2, draftSnapshot: { content: outXml, version: 2 } };
      }
      if (op === 'syncBlueprint') {
        const cur = readFileSync(join(wsDir, 'current_draft.xml'), 'utf8');
        writeFileSync(join(wsDir, 'target_draft.xml'), cur);
        return { ok: true, envelope: { err_code: 0, result: { segment_count: 2 } }, revision: 2 };
      }
      return { ok: true, envelope: { err_code: 0 } };
    },
  };
  const client = new DraftRuntimeClient({ gateway, workspaceDir: wsDir });
  client._health = { ready: true, editOperationProtocol: 'v2' };
  client._session = {
    sessionId: 's-r6', draftDir, draftInfoPath, rootDraftInfoPath: draftInfoPath, timelineDraftInfoPath: null,
    canonicalSource: 'root', timelineId: null, draftRef: 'local://r6', workspaceDir: wsDir,
    revision: 1, baseRevision: 1, segmentCount: 2, needsRefresh: false,
    syncedDraftInfoHash: sha(draftInfoPath), syncedDraftInfoPath: draftInfoPath, syncedTimelineId: null,
  };
  return { root, draftDir, wsDir, draftInfoPath, calls, client, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const TWO_CLIP_XML = `<draft width="1280" height="720">
  <main>
    <video id="v1" ref="video1"><time material_start="0" duration="3000" speed="1" /></video>
    <video id="v2" ref="video2"><time material_start="0" duration="3000" speed="1" /></video>
  </main>
  <multi></multi>
</draft>`;

test('R6-0.1: rejects range applyType="main" before write & fails readback with persisted:true when native rewrites scope to global', async () => {
  const parsed = parseBlueprintDraft({
    xml: TWO_CLIP_XML,
    idMap: [{ seg_id: 'V1', xml_id: 'v1' }, { seg_id: 'V2', xml_id: 'v2' }],
    resourceMap: [{ asset_id: 'video1', type: 'video', path: '/a.mp4' }, { asset_id: 'video2', type: 'video', path: '/b.mp4' }],
    draftInfoHash: 'h-1',
  });
  assert.throws(
    () => planVisualOperations(parsed, [{
      type: 'add_effect', scope: 'range', startMs: 1000, durationMs: 2000, applyType: 'main',
      platformResourceId: BLUR_ID, sliderParams: { effects_adjust_blur: 50 }, expectedStateHash: 'h-1',
    }], { requireStateHash: true }),
    (e) => e.code === 'UNSUPPORTED_EFFECT_SCOPE_ISOLATION',
  );

  // Simulate post-commit readback where slider value was silently ignored (50 -> 10)
  const fx = makeFixture({
    xml: TWO_CLIP_XML,
    idMap: [{ seg_id: 'V1', xml_id: 'v1' }, { seg_id: 'V2', xml_id: 'v2' }],
    resourceMap: [{ asset_id: 'video1', type: 'video', path: '/a.mp4' }, { asset_id: 'video2', type: 'video', path: '/b.mp4' }],
    onApply: (x) => x.replace('effects_adjust_blur="50"', 'effects_adjust_blur="10"'),
  });
  try {
    await assert.rejects(
      () => fx.client.applyBatch([{
        type: 'add_effect', scope: 'range', startMs: 1000, durationMs: 2000, applyType: 'global',
        platformResourceId: BLUR_ID, sliderParams: { effects_adjust_blur: 50 }, expectedStateHash: sha(fx.draftInfoPath),
      }]),
      (e) => e.code === 'DRAFT_READBACK_MISMATCH' && e.persisted === true && e.diff && e.diff['sliderParams.effects_adjust_blur']?.actual === 10,
    );
  } finally { fx.cleanup(); }
});

test('R6-0.1: convertSliderParamsToPanel converts engine values linearly using declared metadata only', () => {
  const meta = [{ key: 'maxCellSize', valueRange: [0, 100], engineValueRange: [0, 0.2] }];
  assert.deepEqual(convertSliderParamsToPanel({ maxCellSize: 0.1 }, 'engine', meta), { maxCellSize: 50 });
  assert.throws(
    () => convertSliderParamsToPanel({ maxCellSize: 0.1 }, 'engine', [{ key: 'maxCellSize', valueRange: [0, 100] }]),
    (e) => e.code === 'UNVERIFIED_SLIDER_UNIT_CONVERSION',
  );
});

test('R6-0.3: fractional NTSC/25/30/60 timebase parsed from blueprint.json & 60fps rejects 2-frame drift', async () => {
  for (const [num, den, expectedFps] of [[25, 1, 25], [30, 1, 30], [60, 1, 60], [30000, 1001, 30000 / 1001]]) {
    const p = parseBlueprintDraft({
      xml: TWO_CLIP_XML, idMap: [{ seg_id: 'V1', xml_id: 'v1' }, { seg_id: 'V2', xml_id: 'v2' }],
      resourceMap: [], blueprintMeta: { frame_rate_numerator: num, frame_rate_denominator: den },
    });
    assert.equal(p.timebase.verified, true);
    assert.equal(p.timebase.fraction, `${num}/${den}`);
    assert.ok(Math.abs(p.timebase.fps - expectedFps) < 1e-6);
  }

  // At 60fps, 1 frame = 16.667ms (tol = 18.17ms). A 2-frame drift (500 -> 466.666, delta=33.33ms) MUST fail!
  const fx60 = makeFixture({
    xml: TWO_CLIP_XML,
    idMap: [{ seg_id: 'V1', xml_id: 'v1' }, { seg_id: 'V2', xml_id: 'v2' }],
    resourceMap: [{ asset_id: 'video1', type: 'video', path: '/a.mp4' }, { asset_id: 'video2', type: 'video', path: '/b.mp4' }],
    blueprintMeta: { frame_rate_numerator: 60, frame_rate_denominator: 1 },
    onApply: (x) => x.replace('duration="500"', 'duration="466.666"'),
  });
  try {
    await assert.rejects(
      () => fx60.client.applyBatch([{
        type: 'add_transition', leftSegId: 'V1', rightSegId: 'V2', platformResourceId: DIEHUA_ID,
        durationMs: 500, expectedStateHash: sha(fx60.draftInfoPath),
      }]),
      (e) => e.code === 'DRAFT_READBACK_MISMATCH' && e.persisted === true && e.fps === 60,
    );
  } finally { fx60.cleanup(); }
});

test('R6-0.5: relinkMaterial enforces triple source-candidate identity guard with zero writes on all negative cases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jy-r6-relink-'));
  const origFile = join(root, 'orig.mp4');
  const wrongFile = join(root, 'wrong.mp4');
  const goodCopy = join(root, 'good-copy.mp4');
  const outsideFile = join(tmpdir(), `jy-r6-outside-${Date.now()}.mp4`);
  writeFileSync(origFile, 'REAL_VIDEO_BYTES_1234');
  writeFileSync(wrongFile, 'WRONG_VIDEO_BYTES_999');
  writeFileSync(goodCopy, 'REAL_VIDEO_BYTES_1234');
  writeFileSync(outsideFile, 'REAL_VIDEO_BYTES_1234');
  const origSha = sha(origFile);
  const wrongSha = sha(wrongFile);

  const fx = makeFixture({
    xml: TWO_CLIP_XML,
    idMap: [{ seg_id: 'V1', xml_id: 'v1' }, { seg_id: 'V2', xml_id: 'v2' }],
    resourceMap: [
      { asset_id: 'video1', type: 'video', path: origFile, lyra_resource: `local://${origFile}` },
      { asset_id: 'video2', type: 'video', path: wrongFile, lyra_resource: `local://${wrongFile}` },
    ],
  });
  try {
    const h = sha(fx.draftInfoPath);
    // 1. Mixed source segments in one relink call
    await assert.rejects(
      () => fx.client.relinkMaterial({ projectId: 'P1', targetSegIds: ['V1', 'V2'], newFilePath: goodCopy, expectedNewSha256: origSha, expectedStateHash: h }),
      (e) => e.code === 'RELINK_MIXED_SOURCE_SEGMENTS',
    );
    // 2. Outside searchRoots
    await assert.rejects(
      () => fx.client.relinkMaterial({ projectId: 'P1', targetSegIds: ['V1'], newFilePath: outsideFile, expectedNewSha256: origSha, expectedStateHash: h, searchRoots: [root] }),
      (e) => e.code === 'RELINK_OUTSIDE_SEARCH_ROOTS',
    );
    // 3. Wrong-project manifest
    await assert.rejects(
      () => fx.client.relinkMaterial({
        projectId: 'P1', targetSegIds: ['V1'], newFilePath: goodCopy, expectedNewSha256: origSha, expectedStateHash: h,
        baselineManifest: { projectId: 'OTHER', timelineId: null, files: [{ sha256: origSha, segmentIds: ['V1'], assetRefs: ['video1'] }] },
      }),
      (e) => e.code === 'RELINK_MANIFEST_PROJECT_MISMATCH',
    );
    // 4. Same-name wrong file with its OWN sha256 when source is offline and NO manifest
    unlinkSync(origFile);
    await assert.rejects(
      () => fx.client.relinkMaterial({ projectId: 'P1', targetSegIds: ['V1'], newFilePath: wrongFile, expectedNewSha256: wrongSha, expectedStateHash: h }),
      (e) => e.code === 'RELINK_SOURCE_FINGERPRINT_UNVERIFIED',
    );
    // 5. Source offline WITH valid manifest, wrong file with its own sha256 -> RELINK_SOURCE_CANDIDATE_MISMATCH
    await assert.rejects(
      () => fx.client.relinkMaterial({
        projectId: 'P1', targetSegIds: ['V1'], newFilePath: wrongFile, expectedNewSha256: wrongSha, expectedStateHash: h,
        baselineManifest: { projectId: 'P1', timelineId: null, files: [{ sha256: origSha, segmentIds: ['V1'], assetRefs: ['video1'] }] },
      }),
      (e) => e.code === 'RELINK_SOURCE_CANDIDATE_MISMATCH',
    );
    // Zero writes across all 5 rejections!
    assert.equal(fx.calls.filter((c) => c.op === 'applyBlueprintTarget' || c.op === 'writeFile').length, 0);

    // 6. Valid manifest + byte-identical copy -> SUCCEEDS!
    const ok = await fx.client.relinkMaterial({
      projectId: 'P1', targetSegIds: ['V1'], newFilePath: goodCopy, expectedNewSha256: origSha, expectedStateHash: h,
      baselineManifest: { projectId: 'P1', timelineId: null, files: [{ sha256: origSha, segmentIds: ['V1'], assetRefs: ['video1'] }] },
      searchRoots: [root],
    });
    assert.equal(ok.relinkedSegments.length, 1);
    assert.equal(fx.calls.filter((c) => c.op === 'writeFile').length, 1);
  } finally {
    fx.cleanup();
    rmSync(root, { recursive: true, force: true });
    try { unlinkSync(outsideFile); } catch {}
  }
});
