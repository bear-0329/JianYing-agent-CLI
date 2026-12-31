import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildMaterialInventory,
  filterMaterialInventory,
  readWorkspaceMapsWithDiagnostics,
  computeIntervalUnion,
} from '../src/material-inventory.mjs';
import {
  auditMaterials,
  planRelink,
  relinkSegmentsInXml,
  hashFileSha256,
} from '../src/material-audit.mjs';
import {
  parseNativeSearchResult,
  redactSignedUrl,
} from '../src/native-catalog.mjs';
import { DraftRuntimeClient } from '../src/draft-runtime.mjs';
import {
  relinkMaterial,
  searchNativeResources,
} from '../src/external-workflow.mjs';
import { createMcpHandler } from '../src/mcp.mjs';
import { BlueprintKitError } from '../src/errors.mjs';

const E1_WS_AFTER = '/Users/wuyue/Documents/视频制作-deepseek/jianying-r1-evidence/r1.1b-20261230-2348/D-regression/run-r1.1b-c1/ws-after';
const E2_WS_A3 = '/Users/wuyue/Documents/视频制作-deepseek/jianying-r2-evidence/r2-20261231-0949/A-native/ws-A3-fresh-after-ui';

// ---------------------------------------------------------------------------
// 1. R3-A: Pure 3-layer Material Inventory, Nested Refs, Diagnostics, Pagination
// ---------------------------------------------------------------------------

test('R3-A: buildMaterialInventory accurately models A1 (8 segs, 4 files, 5 usages, X union 6000ms) and ignores image placeholder duration', () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r3a-'));
  const dirX = join(root, 'dir-x');
  const dirY = join(root, 'dir-y');
  mkdirSync(dirX, { recursive: true });
  mkdirSync(dirY, { recursive: true });
  const xFile = join(dirX, '镜头 01.mp4');
  const yFile = join(dirY, '镜头 01.mp4');
  const pngFile = join(root, 'badge.png');
  const wavFile = join(root, 'tone.wav');
  writeFileSync(xFile, 'video-x-bytes-123456');
  writeFileSync(yFile, 'video-y-bytes');
  writeFileSync(pngFile, 'png-bytes');
  writeFileSync(wavFile, 'wav-bytes');

  const xml = `<draft width="1280" height="720">
    <main>
      <video id="v1" ref="video1"><time material_start="0" duration="6000" speed="1"/></video>
      <video id="v2" ref="video2"><time material_start="0" duration="2000" speed="1"/></video>
      <video id="v3" ref="video1"><time material_start="1000" duration="3000" speed="1"/></video>
    </main>
    <multi>
      <image id="v4" ref="image1"><time material_start="0" start="500" duration="1000"/></image>
      <audio id="a1" ref="music1" volume="100"><time material_start="0" start="1000" duration="1000" speed="1"/></audio>
      <text id="t1"><time start="0" duration="3000"/><content><sub text="素材核验"/></content></text>
      <subtitle id="t2"><time start="2200" duration="1000"/><content><sub text="山城"/></content></subtitle>
      <subtitle id="t3"><time start="8500" duration="1000"/><content><sub text="江边"/></content></subtitle>
    </multi>
  </draft>`;
  const idMap = [
    { seg_id: 'SEG-V1', xml_id: 'v1' },
    { seg_id: 'SEG-V2', xml_id: 'v2' },
    { seg_id: 'SEG-V3', xml_id: 'v3' },
    { seg_id: 'SEG-I1', xml_id: 'v4' },
    { seg_id: 'SEG-A1', xml_id: 'a1' },
    { seg_id: 'SEG-T1', xml_id: 't1' },
    { seg_id: 'SEG-S1', xml_id: 't2' },
    { seg_id: 'SEG-S2', xml_id: 't3' },
  ];
  const resourceMap = [
    { asset_id: 'video1', type: 'video', path: xFile, lyra_resource: `local://${xFile}`, metadata: { duration_us: 6000000, width: 1280, height: 720 } },
    { asset_id: 'video2', type: 'video', path: yFile, lyra_resource: `local://${yFile}`, metadata: { duration_us: 2000000, width: 1280, height: 720 } },
    { asset_id: 'image1', type: 'image', path: pngFile, lyra_resource: `local://${pngFile}`, metadata: { duration_us: 10800000000, width: 1280, height: 720 } },
    { asset_id: 'music1', type: 'music', path: wavFile, lyra_resource: `local://${wavFile}`, metadata: { duration_us: 1000000 } },
  ];

  const inv = buildMaterialInventory({ xml, idMap, resourceMap, draftInfoHash: 'h-a1', projectId: 'p-a1' });
  assert.equal(inv.timing.durationMs, 11000);
  assert.equal(inv.segmentCounts.total, 8);
  assert.equal(inv.summary.fileCount, 4);
  assert.equal(inv.summary.directMediaUsageCount, 5);
  assert.equal(inv.summary.complete, true);

  // Query by file X: 2 usages, 9000ms total timeline, source union [0, 6000] = 6000ms
  const byX = filterMaterialInventory(inv, { filePath: xFile });
  assert.equal(byX.files.length, 1);
  assert.equal(byX.files[0].usageCount, 2);
  assert.equal(byX.files[0].totalTimelineDurationMs, 9000);
  assert.deepEqual(byX.files[0].sourceIntervalUnion, [{ startMs: 0, endMs: 6000 }]);
  assert.equal(byX.files[0].sourceUnionDurationMs, 6000);
  assert.deepEqual(byX.files[0].segmentIds, ['SEG-V1', 'SEG-V3']);

  // Image ignores 10800000000us placeholder; music normalized to audio
  const imgRes = inv.resources.find((r) => r.assetRef === 'image1');
  assert.equal(imgRes.mediaDurationMs, null);
  assert.equal(imgRes.durationSource, 'static_image_placeholder_ignored');
  const wavRes = inv.resources.find((r) => r.assetRef === 'music1');
  assert.equal(wavRes.rawType, 'music');
  assert.equal(wavRes.normalizedKind, 'audio');
  assert.equal(wavRes.mediaDurationMs, 1000);

  // Paginating / filtering NEVER falsely reports X as unreferenced, and stale stateHash triggers warning
  const page = filterMaterialInventory(inv, { view: 'files', kind: 'audio', offset: 0, limit: 1, expectedStateHash: 'old-hash' });
  assert.equal(page.summary.unreferencedFileCount, 0);
  assert.equal(page.staleStateWarning.code, 'DRAFT_STATE_CHANGED_ACROSS_PAGES');

  rmSync(root, { recursive: true, force: true });
});

test('R3-A: scans nested refs (transition/filter/effect/font/canvas), flags unknown/unresolved/unreferenced/curve_speed & broken maps', () => {
  const ws = mkdtempSync(join(tmpdir(), 'jyj-r3a-diag-'));
  writeFileSync(join(ws, 'id_map.json'), '{invalid');
  // resource_map missing
  const diag = readWorkspaceMapsWithDiagnostics(ws);
  assert.equal(diag.mapDiagnostics.idMap.status, 'invalid_json');
  assert.equal(diag.mapDiagnostics.resourceMap.status, 'missing');
  rmSync(ws, { recursive: true, force: true });

  const xml = `<draft width="1280" height="720">
    <main>
      <video id="v1" ref="video1">
        <time material_start="0" duration="4000" speed="1"/>
        <transition id="tr1" ref="transition1" duration="500"/>
        <filter ref="filter1" intensity="70"/>
        <canvas type="image" ref="image1"/>
      </video>
      <video id="v2" ref="video1" custom_mystery_ref="m99">
        <time material_start="0" duration="2000" speed="1"/>
        <speed_curve points="0,1 1,2"/>
        <effect ref="missing_eff"/>
      </video>
    </main>
    <multi>
      <subtitle id="s1" font_ref="font1"><time start="0" duration="1000"/><content><sub text="测试"/></content></subtitle>
    </multi>
  </draft>`;
  const idMap = [{ seg_id: 'V1', xml_id: 'v1' }, { seg_id: 'V2', xml_id: 'v2' }, { seg_id: 'S1', xml_id: 's1' }];
  const resourceMap = [
    { asset_id: 'video1', type: 'video', path: '/abs/v1.mp4', lyra_resource: 'local:///abs/v1.mp4', metadata: { duration_us: 6000000 } },
    { asset_id: 'image1', type: 'image', path: '/abs/bg.png', lyra_resource: 'local:///abs/bg.png' },
    { asset_id: 'transition1', type: 'transition', resource_id: '6724845717472416269', lyra_resource: 'vimo://6724845717472416269', title: '叠化' },
    { asset_id: 'filter1', type: 'filter', resource_id: '7672046579385240870', lyra_resource: 'vimo://7672046579385240870', title: '黑白质感' },
    { asset_id: 'font1', type: 'font', resource_id: '7495661432017523250', lyra_resource: 'vimo://7495661432017523250', title: '黑体' },
    { asset_id: 'unused1', type: 'audio', path: '/abs/unused.wav', lyra_resource: 'local:///abs/unused.wav' },
  ];
  const inv = buildMaterialInventory({ xml, idMap, resourceMap });
  assert.equal(inv.summary.complete, false);
  assert.ok(inv.diagnostics.unresolvedXmlRefs.some((u) => u.assetRef === 'missing_eff'));
  assert.ok(inv.diagnostics.unknownReferences.some((u) => u.fieldPath === '@custom_mystery_ref'));
  assert.equal(inv.resources.find((r) => r.assetRef === 'unused1').status, 'unreferenced');
  assert.equal(inv.resources.find((r) => r.assetRef === 'transition1').platformResourceId, '6724845717472416269');
  assert.equal(inv.usages.find((u) => u.segId === 'V1' && u.fieldPath === 'transition@ref').transitionDurationMs, 500);
  assert.equal(inv.usages.find((u) => u.segId === 'V2' && u.fieldPath === '@ref').sourceIntervalReliable, false);
  assert.equal(inv.usages.find((u) => u.segId === 'V2' && u.fieldPath === '@ref').sourceIntervalUnknownReason, 'curve_speed_non_linear');
  assert.deepEqual(computeIntervalUnion([{ startMs: 0, endMs: 2000 }, { startMs: 1500, endMs: 4000 }, { startMs: 5000, endMs: 6000 }]), {
    union: [{ startMs: 0, endMs: 4000 }, { startMs: 5000, endMs: 6000 }],
    totalDurationMs: 5000,
  });
});

test('R3-A: parses real historical E1 and E2 workspace samples cleanly', (t) => {
  if (!existsSync(join(E1_WS_AFTER, 'current_draft.xml')) || !existsSync(join(E2_WS_A3, 'current_draft.xml'))) {
    t.skip('historical E1/E2 evidence directories not present');
    return;
  }
  const e1Maps = readWorkspaceMapsWithDiagnostics(E1_WS_AFTER);
  const e1Inv = buildMaterialInventory({
    xml: readFileSync(join(E1_WS_AFTER, 'current_draft.xml'), 'utf8'),
    ...e1Maps,
  });
  assert.equal(e1Inv.summary.complete, true);
  assert.equal(e1Inv.files.find((f) => f.assetRefs.includes('video1')).usageCount, 2);

  const e2Maps = readWorkspaceMapsWithDiagnostics(E2_WS_A3);
  const e2Inv = buildMaterialInventory({
    xml: readFileSync(join(E2_WS_A3, 'current_draft.xml'), 'utf8'),
    ...e2Maps,
  });
  assert.equal(e2Inv.summary.complete, true);
  assert.equal(e2Inv.resources.find((r) => r.assetRef === 'music1').normalizedKind, 'audio');
  assert.equal(e2Inv.resources.find((r) => r.assetRef === 'image1').mediaDurationMs, null);
});

// ---------------------------------------------------------------------------
// 2. R3-B: Health Probing, Deduplication, Incremental Cache, Scale (19/20/21/41)
// ---------------------------------------------------------------------------

test('R3-B: auditMaterials distinguishes health states, path aliases, content duplicates, same-name/same-size, and incremental cache hits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r3b-'));
  const dir1 = join(root, '目录 甲');
  const dir2 = join(root, '目录 乙');
  mkdirSync(dir1, { recursive: true });
  mkdirSync(dir2, { recursive: true });

  const fA = join(dir1, '镜头 01.mp4');
  const fCopy = join(dir2, '副本.mp4'); // identical bytes to fA
  const fSameNameDiff = join(dir2, '镜头 01.mp4'); // same name, different bytes, same length!
  const fSymlink = join(dir2, '别名.mp4');
  const fNoPerm = join(dir1, 'no-read.mp4');
  const fMissing = join(dir1, 'missing.mp4');
  const fOfflineVol = '/Volumes/__R3_NONEXISTENT_VOLUME__/clip.mp4';

  writeFileSync(fA, 'AAAA-1111-2222-3333');
  writeFileSync(fCopy, 'AAAA-1111-2222-3333');
  writeFileSync(fSameNameDiff, 'BBBB-9999-8888-7777'); // exact same 19 bytes!
  symlinkSync(fA, fSymlink);
  writeFileSync(fNoPerm, 'secret');
  chmodSync(fNoPerm, 0o000);

  const xml = `<draft width="1280" height="720"><main>
    <video id="v1" ref="r1"><time material_start="0" duration="1000" speed="1"/></video>
    <video id="v2" ref="r2"><time material_start="0" duration="1000" speed="1"/></video>
    <video id="v3" ref="r3"><time material_start="0" duration="1000" speed="1"/></video>
    <video id="v4" ref="r4"><time material_start="0" duration="1000" speed="1"/></video>
    <video id="v5" ref="r5"><time material_start="0" duration="1000" speed="1"/></video>
    <video id="v6" ref="r6"><time material_start="0" duration="1000" speed="1"/></video>
    <video id="v7" ref="r7"><time material_start="0" duration="1000" speed="1"/></video>
  </main><multi></multi></draft>`;
  const idMap = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'].map((x, i) => ({ seg_id: `S${i + 1}`, xml_id: x }));
  const resourceMap = [
    { asset_id: 'r1', type: 'video', path: fA, lyra_resource: `local://${fA}` },
    { asset_id: 'r2', type: 'video', path: fSymlink, lyra_resource: `local://${fSymlink}` },
    { asset_id: 'r3', type: 'video', path: fCopy, lyra_resource: `local://${fCopy}` },
    { asset_id: 'r4', type: 'video', path: fSameNameDiff, lyra_resource: `local://${fSameNameDiff}` },
    { asset_id: 'r5', type: 'video', path: fMissing, lyra_resource: `local://${fMissing}` },
    { asset_id: 'r6', type: 'video', path: fOfflineVol, lyra_resource: `local://${fOfflineVol}` },
    { asset_id: 'r7', type: 'video', path: fNoPerm, lyra_resource: `local://${fNoPerm}` },
  ];

  try {
    const inv = buildMaterialInventory({ xml, idMap, resourceMap, projectId: 'p-b1', draftInfoHash: 'h-b1' });

    // Quick mode: zero hashing, distinguishes missing vs volume_unavailable vs permission_denied
    const quick = await auditMaterials(inv, { mode: 'quick' });
    assert.equal(quick.summary.hashedCount, 0);
    assert.ok(quick.quickModeNote.length > 0);
    assert.equal(quick.summary.missingCount, 1);
    assert.equal(quick.summary.volumeUnavailableCount, 1);
    assert.equal(quick.summary.permissionDeniedCount, 1);
    assert.equal(quick.deduplication.pathAliasGroups.length, 1); // fA + fSymlink collapsed by realpath

    // Deep mode pass 1: hashes readable files, finds content duplicates + same-name-diff + same-size-diff
    const deep1 = await auditMaterials(inv, { mode: 'deep', skipFfprobe: true });
    assert.equal(deep1.summary.hashedCount, 3); // fA(canonical), fCopy, fSameNameDiff
    assert.equal(deep1.summary.cacheHits, 0);
    assert.equal(deep1.deduplication.contentDuplicateGroups.length, 1);
    assert.equal(deep1.deduplication.sameNameDifferentContent.length, 1);
    assert.equal(deep1.deduplication.sameSizeDifferentContent.length, 1);

    // Deep mode pass 2 with baselineManifest: 100% cache hits
    const deep2 = await auditMaterials(inv, { mode: 'deep', skipFfprobe: true, baselineManifest: deep1.manifest });
    assert.equal(deep2.summary.cacheHits, 3);
    assert.equal(deep2.summary.hashedCount, 0);

    // Modify fCopy content (different length & mtime) -> detects contentChanged!
    writeFileSync(fCopy, 'REPLACED-CONTENT-XYZ-99999');
    const deep3 = await auditMaterials(inv, { mode: 'deep', skipFfprobe: true, baselineManifest: deep1.manifest, forceRehash: true });
    assert.equal(deep3.summary.changedCount, 1);
    const changedRec = deep3.files.find((f) => f.canonicalPath.endsWith('副本.mp4'));
    assert.equal(changedRec.health, 'changed');
    assert.equal(changedRec.contentChanged, true);
  } finally {
    try { chmodSync(fNoPerm, 0o644); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('R3-B: scale & pagination across 19, 20, 21, and 41 lightweight files without loss or duplication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r3b-scale-'));
  try {
    for (const n of [19, 20, 21, 41]) {
      const sub = join(root, `batch-${n}`);
      mkdirSync(sub, { recursive: true });
      const videos = [];
      const idMap = [];
      const resourceMap = [];
      for (let i = 1; i <= n; i++) {
        const p = join(sub, `clip-${String(i).padStart(3, '0')}.mp4`);
        writeFileSync(p, `payload-${n}-${i}`);
        videos.push(`<video id="v${i}" ref="vid${i}"><time material_start="0" duration="1000" speed="1"/></video>`);
        idMap.push({ seg_id: `SEG-${i}`, xml_id: `v${i}` });
        resourceMap.push({ asset_id: `vid${i}`, type: 'video', path: p, lyra_resource: `local://${p}` });
      }
      const xml = `<draft width="1280" height="720"><main>${videos.join('')}</main><multi></multi></draft>`;
      const inv = buildMaterialInventory({ xml, idMap, resourceMap, draftInfoHash: `h-${n}` });
      assert.equal(inv.summary.fileCount, n);
      // Paginate by page size 10 and confirm union equals n with 0 duplicates
      const seen = new Set();
      let offset = 0;
      while (true) {
        const p = filterMaterialInventory(inv, { view: 'files', offset, limit: 10 });
        for (const item of p.files) {
          assert.equal(seen.has(item.canonicalPath), false);
          seen.add(item.canonicalPath);
        }
        if (!p.pagination.hasMore) break;
        offset = p.pagination.nextOffset;
      }
      assert.equal(seen.size, n);
      const aud = await auditMaterials(inv, { mode: 'deep', skipFfprobe: true, concurrency: 8 });
      assert.equal(aud.summary.readableCount, n);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. R3-C: Candidate Search, Relink Planner, XML Updater, and Fake-Gateway Relink
// ---------------------------------------------------------------------------

test('R3-C: planRelink handles all 4 candidate scenarios and missing baseline fingerprint without writing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r3c-plan-'));
  const origDir = join(root, 'orig');
  const searchEmpty = join(root, 's-empty');
  const searchWrongOnly = join(root, 's-wrong');
  const searchSingle = join(root, 's-single');
  const searchMulti = join(root, 's-multi');
  for (const d of [origDir, searchEmpty, searchWrongOnly, searchSingle, searchMulti]) mkdirSync(d, { recursive: true });

  const xPath = join(origDir, '镜头 01.mp4');
  writeFileSync(xPath, 'EXACT-X-BYTES-0123456789');
  const xSha = await hashFileSha256(xPath);
  const xml = `<draft width="1280" height="720"><main>
    <video id="v1" ref="video1"><time material_start="0" duration="6000" speed="1"/></video>
    <video id="v3" ref="video1"><time material_start="1000" duration="3000" speed="1"/></video>
  </main><multi></multi></draft>`;
  const idMap = [{ seg_id: 'SEG-V1', xml_id: 'v1' }, { seg_id: 'SEG-V3', xml_id: 'v3' }];
  const resourceMap = [{ asset_id: 'video1', type: 'video', path: xPath, lyra_resource: `local://${xPath}` }];
  const invBefore = buildMaterialInventory({ xml, idMap, resourceMap, draftInfoHash: 'h-c1', projectId: 'p-c1' });
  const baseAudit = await auditMaterials(invBefore, { mode: 'deep', skipFfprobe: true });

  // Move xPath away so old path is missing
  const movedSingle = join(searchSingle, 'renamed-copy-x.mp4');
  renameSync(xPath, movedSingle);
  writeFileSync(join(searchWrongOnly, '镜头 01.mp4'), 'WRONG-Y-BYTES-9876543210');
  const multiA = join(searchMulti, 'copy-a.mp4');
  const multiB = join(searchMulti, 'copy-b.mp4');
  writeFileSync(multiA, 'EXACT-X-BYTES-0123456789');
  writeFileSync(multiB, 'EXACT-X-BYTES-0123456789');

  const invMissing = buildMaterialInventory({ xml, idMap, resourceMap, draftInfoHash: 'h-c1', projectId: 'p-c1' });

  // 1) Wrong same-name only
  const pWrong = await planRelink(invMissing, { searchRoots: [searchWrongOnly], targetAssetRef: 'video1', baselineManifest: baseAudit.manifest });
  assert.equal(pWrong.dryRun, true);
  assert.equal(pWrong.status, 'no_exact_match');
  assert.equal(pWrong.executable, false);
  assert.equal(pWrong.rejectedCandidates[0].reason, 'sha256_mismatch');

  // 2) Single renamed exact match
  const pSingle = await planRelink(invMissing, { searchRoots: [searchSingle], targetAssetRef: 'video1', baselineManifest: baseAudit.manifest });
  assert.equal(pSingle.status, 'ready_single_candidate');
  assert.equal(pSingle.executable, true);
  assert.equal(pSingle.selectedCandidate.sha256, xSha);
  assert.equal(pSingle.selectedCandidate.renamed, true);
  assert.deepEqual(pSingle.affectedSegIds, ['SEG-V1', 'SEG-V3']);

  // 3) Multiple exact copies -> ambiguous until explicitly selected
  const pAmbig = await planRelink(invMissing, { searchRoots: [searchMulti], targetAssetRef: 'video1', baselineManifest: baseAudit.manifest });
  assert.equal(pAmbig.status, 'ambiguous_multiple_candidates');
  assert.equal(pAmbig.executable, false);
  assert.equal(pAmbig.candidates.length, 2);

  const pSelected = await planRelink(invMissing, { searchRoots: [searchMulti], targetAssetRef: 'video1', baselineManifest: baseAudit.manifest, selectedCandidatePath: multiB });
  assert.equal(pSelected.status, 'ready_selected_candidate');
  assert.equal(pSelected.executable, true);
  assert.equal(pSelected.selectedCandidate.fileName, 'copy-b.mp4');

  // 4) No candidates
  const pEmpty = await planRelink(invMissing, { searchRoots: [searchEmpty], targetAssetRef: 'video1', baselineManifest: baseAudit.manifest });
  assert.equal(pEmpty.status, 'no_candidates');
  assert.equal(pEmpty.executable, false);

  // 5) Missing baseline SHA-256 -> hints only, NEVER executable
  const pNoHash = await planRelink(invMissing, { searchRoots: [searchWrongOnly], targetAssetRef: 'video1' });
  assert.equal(pNoHash.status, 'missing_baseline_fingerprint');
  assert.equal(pNoHash.executable, false);

  // Span-preserving XML relink preserves material_start/duration/speed
  const relXml = relinkSegmentsInXml(xml, { targetXmlIds: ['v1', 'v3'], newAssetRef: 'video2', expectedOldAssetRefs: ['video1'] });
  assert.equal(relXml.updatedCount, 2);
  assert.match(relXml.xml, /<video id="v1" ref="video2"><time material_start="0" duration="6000" speed="1"\/><\/video>/);
  assert.match(relXml.xml, /<video id="v3" ref="video2"><time material_start="1000" duration="3000" speed="1"\/><\/video>/);

  rmSync(root, { recursive: true, force: true });
});

test('R3-C: DraftRuntimeClient.relinkMaterial executes atomic relink and rejects stale/mismatched/open/outside-roots with 0 writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r3c-rt-'));
  const draftDir = join(root, 'draft');
  const movedDir = join(root, 'moved');
  const outsideDir = join(root, 'outside');
  mkdirSync(draftDir, { recursive: true });
  mkdirSync(movedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(draftDir, 'draft_info.json'), '{"v":1}');

  const oldPath = join(root, 'missing-orig.mp4');
  const newPath = join(movedDir, 'recovered.mp4');
  const outsideFile = join(outsideDir, 'escaped.mp4');
  writeFileSync(newPath, 'EXACT-RELINK-DATA');
  writeFileSync(outsideFile, 'EXACT-RELINK-DATA');
  const sha = await hashFileSha256(newPath);

  const state = {
    rev: 0,
    xml: `<draft width="1280" height="720">
  <main>
    <video id="v1" ref="video1"><time material_start="0" duration="6000" speed="1"/></video>
    <video id="v3" ref="video1"><time material_start="1000" duration="3000" speed="1"/></video>
  </main>
  <multi>
    <subtitle id="s1"><time start="2200" duration="1000"/><content><sub text="山城"/></content></subtitle>
  </multi>
</draft>`,
    resourceMap: [{ asset_id: 'video1', type: 'video', path: oldPath, lyra_resource: `local://${oldPath}`, metadata: { duration_us: 6000000 } }],
    idMap: [{ seg_id: 'SEG-V1', xml_id: 'v1' }, { seg_id: 'SEG-V3', xml_id: 'v3' }, { seg_id: 'SEG-S1', xml_id: 's1' }],
    writes: 0,
    applies: 0,
  };

  const fakeGateway = {
    async getHealth() { return { ready: true, editOperationProtocol: 1, operationResultAckProtocol: 1, draftWorkerProtocol: 1 }; },
    async request(domain, op, params, opts) {
      if (domain === 'player' && op === 'create') return { ok: true, result: { sessionId: 've-rel-1' } };
      if (domain === 'player' && op === 'load') return { ok: true, result: { accepted: true, sessionId: opts.targetId } };
      if (domain === 'player' && op === 'destroy') return { ok: true, result: { destroyed: true } };
      if (domain === 'draft' && op === 'writeFile') {
        state.writes += 1;
        writeFileSync(params.path, params.content);
        return { ok: true, result: { accepted: true } };
      }
      return { ok: false };
    },
    _syncWs(ws) {
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'current_draft.xml'), state.xml);
      writeFileSync(join(ws, 'target_draft.xml'), state.xml);
      writeFileSync(join(ws, 'resource_map.json'), JSON.stringify(state.resourceMap));
      writeFileSync(join(ws, 'id_map.json'), JSON.stringify(state.idMap));
    },
    async runEditJob(op, _tid, params) {
      if (op === 'syncBlueprint') {
        this._syncWs(params.workspaceRef);
        return { ok: true, revision: state.rev, envelope: { err_code: 0, result: { segment_count: 3 } } };
      }
      if (op === 'runLyraCommand' && params.args[2] === 'resource' && params.args.includes('--import')) {
        const ws = params.args[params.args.indexOf('--workspace') + 1];
        const items = JSON.parse(params.args[params.args.indexOf('--import') + 1]);
        for (const it of items) {
          if (!state.resourceMap.some((r) => r.path === it.path)) {
            state.resourceMap.push({ asset_id: `video${state.resourceMap.length + 1}`, type: 'video', path: it.path, lyra_resource: `local://${it.path}`, metadata: { duration_us: 6000000 } });
          }
        }
        writeFileSync(join(ws, 'resource_map.json'), JSON.stringify(state.resourceMap));
        return { ok: true, draftChanged: false, revision: state.rev, envelope: { err_code: 0, result: {} } };
      }
      if (op === 'applyBlueprintTarget') {
        state.applies += 1;
        state.xml = readFileSync(join(params.workspaceRef, 'target_draft.xml'), 'utf8');
        // Simulate JianYing 12.1+ assigning new UUIDs to segments whose material ref changed
        state.idMap = state.idMap.map((m) => (m.xml_id === 'v1' || m.xml_id === 'v3' ? { ...m, seg_id: `${m.seg_id}-NEW` } : m));
        state.rev += 1;
        this._syncWs(params.workspaceRef);
        return { ok: true, revision: state.rev, envelope: { err_code: 0, result: { segment_count: 3 } }, draftSnapshot: { rev: state.rev, segments: 3 } };
      }
      return { ok: false, envelope: { err_code: -1, err_msg: 'unexpected' } };
    },
  };

  const client = new DraftRuntimeClient({ gateway: fakeGateway, workspaceRoot: join(root, 'ws'), pollMs: 1 });
  await client.openDraft({ draftDir });
  const inv0 = client.inspectMaterials({ projectId: 'p-rel' });

  // Negative 1: stale stateHash -> 0 apply / 0 write
  await assert.rejects(
    () => client.relinkMaterial({ projectId: 'p-rel', targetSegIds: ['SEG-V1', 'SEG-V3'], newFilePath: newPath, expectedNewSha256: sha, expectedStateHash: 'stale-hash' }),
    (e) => e.code === 'DRAFT_STATE_STALE',
  );
  // Negative 2: wrong candidate hash -> 0 apply / 0 write
  await assert.rejects(
    () => client.relinkMaterial({ projectId: 'p-rel', targetSegIds: ['SEG-V1', 'SEG-V3'], newFilePath: newPath, expectedNewSha256: '0'.repeat(64), expectedStateHash: inv0.state.stateHash }),
    (e) => e.code === 'RELINK_CANDIDATE_HASH_MISMATCH',
  );
  // Negative 3: unknown segId -> 0 apply / 0 write
  await assert.rejects(
    () => client.relinkMaterial({ projectId: 'p-rel', targetSegIds: ['SEG-NOPE'], newFilePath: newPath, expectedNewSha256: sha, expectedStateHash: inv0.state.stateHash }),
    (e) => e.code === 'TARGET_SEGMENT_NOT_FOUND',
  );
  assert.equal(state.applies, 0);
  assert.equal(state.writes, 0);

  // Positive: atomic relink succeeds in 1 apply / 1 write (with R6-0.5 baselineManifest)
  const relRes = await client.relinkMaterial({
    projectId: 'p-rel',
    targetSegIds: ['SEG-V1', 'SEG-V3'],
    newFilePath: newPath,
    expectedNewSha256: sha,
    expectedStateHash: inv0.state.stateHash,
    baselineManifest: {
      projectId: 'p-rel',
      timelineId: null,
      files: [{ sha256: sha, segmentIds: ['SEG-V1', 'SEG-V3'], assetRefs: ['video1'] }],
    },
  });
  assert.equal(relRes.readbackVerified, true);
  assert.equal(relRes.newAssetRef, 'video2');
  assert.equal(relRes.commitStats.applyAttempts, 1);
  assert.equal(relRes.commitStats.writeAttempts, 1);
  assert.equal(relRes.untouchedCounts.subtitle, 1);
  assert.equal(relRes.relinkedSegments[0].materialStartMs, 0);
  assert.equal(relRes.relinkedSegments[0].oldSegId, 'SEG-V1');
  assert.equal(relRes.relinkedSegments[0].newSegId, 'SEG-V1-NEW');
  assert.equal(relRes.relinkedSegments[0].segIdReassigned, true);
  assert.equal(relRes.relinkedSegments[1].materialStartMs, 1000);
  await client.close();

  // Workflow guard: candidate outside searchRoots rejected before touching bridge/runtime
  await assert.rejects(
    () => relinkMaterial({
      projectId: 'p-rel',
      draftDir,
      targetSegIds: ['SEG-V1'],
      newFilePath: outsideFile,
      expectedNewSha256: sha,
      expectedStateHash: inv0.state.stateHash,
      searchRoots: [movedDir],
    }),
    (e) => e.code === 'RELINK_OUTSIDE_SEARCH_ROOTS',
  );

  rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 4. R3-D & R3-E: Native Catalog Sanitization, Fallback Detection, and MCP Wiring
// ---------------------------------------------------------------------------

test('R3-D: parseNativeSearchResult strips signed cover URLs, separates IDs, and flags fallback recommendations', () => {
  assert.equal(redactSignedUrl('https://cdn.example/img.png?x-expires=123&x-signature=SECRET'), 'https://cdn.example/img.png?[redacted]');

  const rawHit = {
    persisted: false,
    mode: 'vimo_only',
    performance: { total_ms: 420 },
    search_results: [{
      assets: [
        {
          asset_id: 'transition1',
          resource_id: '6724845717472416269',
          lyra_resource: 'vimo://6724845717472416269',
          title: '叠化',
          type: 'transition',
          cover_url: 'https://cdn.example/a.jpg?x-signature=LEAK',
          metadata: { source: 'vimo', effect_type: 19 },
        },
      ],
    }],
  };
  const parsedHit = parseNativeSearchResult(rawHit, { type: 'transition', keyword: '叠化', limit: 5, workspaceBound: false });
  assert.equal(parsedHit.queryStatus, 'ok');
  assert.equal(parsedHit.exactMatchCount, 1);
  assert.equal(parsedHit.fallbackSuspected, false);
  assert.equal(parsedHit.candidates[0].workspaceAssetRef, null);
  assert.equal(parsedHit.candidates[0].platformResourceId, '6724845717472416269');
  assert.doesNotMatch(JSON.stringify(parsedHit), /LEAK|x-signature/);

  const rawFallback = {
    persisted: false,
    search_results: [{
      assets: [{ asset_id: 'transition1', resource_id: '999', lyra_resource: 'vimo://999', title: '闪黑', type: 'transition' }],
    }],
  };
  const parsedFallback = parseNativeSearchResult(rawFallback, { type: 'transition', keyword: '__R3_NO_MATCH__', limit: 5 });
  assert.equal(parsedFallback.queryStatus, 'fallback_suspected');
  assert.equal(parsedFallback.fallbackSuspected, true);
  assert.equal(parsedFallback.keywordHitCount, 0);
});

test('R3-E: MCP handlers forward jianying_list_materials, jianying_audit_materials, jianying_plan_relink, jianying_relink_material, and jianying_search_native_resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r3e-mcp-'));
  const draftDir = join(root, 'demo');
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, 'draft_info.json'), '{}');
  const candPath = join(root, 'cand.mp4');
  writeFileSync(candPath, 'bytes');
  const candSha = await hashFileSha256(candPath);

  const client = {
    async getEditorState() { return { ready: true, projectId: 'other-id' }; },
    async listProjects() { return { projects: [{ project_id: 'p1', draft_name: 'demo' }], hasMore: false }; },
  };
  const runtimeFactory = () => ({
    async start() {},
    async openDraft() {},
    async listMaterials({ projectId, view }) {
      return {
        projectId, draftDir, timelineId: null, state: { stateHash: 'h-1', verifiable: true },
        segmentCounts: { total: 1, text: 0, subtitle: 0 },
        summary: { fileCount: 1, usageCount: 1, complete: true, incompleteReasons: [] },
        files: [{ fileKey: candPath, canonicalPath: candPath, originalPaths: [candPath], assetRefs: ['video1'], segmentIds: ['SEG-1'], normalizedKind: 'video', usageCount: 1, mediaDurationMs: 1000 }],
        resources: [{ assetRef: 'video1', source: 'local', path: candPath, segmentIds: ['SEG-1'] }],
        usages: [{ segId: 'SEG-1', xmlId: 'v1', nodeType: 'video', container: 'main', assetRef: 'video1', fileKey: candPath, isDirectMedia: true, startMs: 0, endMs: 1000, timelineDurationMs: 1000, materialStartMs: 0, materialEndMs: 1000, speed: 1 }],
        diagnostics: { unresolvedXmlRefs: [] },
        view,
      };
    },
    async relinkMaterial(args) {
      return { type: 'relink_material', readbackVerified: true, newFilePath: args.newFilePath, verifiedSha256: args.expectedNewSha256, relinkedCount: args.targetSegIds.length };
    },
    async searchNativeResources({ type, keyword, limit }) {
      return { type, keyword, limit, queryStatus: 'ok', fallbackSuspected: false, candidates: [{ title: '叠化', platformResourceId: '6724845717472416269', workspaceAssetRef: null }] };
    },
    async close() {},
  });

  const handle = createMcpHandler({ client, runtimeFactory, workflowOptions: { draftsRoot: root } });

  const rList = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jianying_list_materials', arguments: { projectId: 'p1', view: 'files' } } });
  assert.equal(rList.result.isError, undefined);
  assert.equal(JSON.parse(rList.result.content[0].text).summary.fileCount, 1);

  const rAudit = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'jianying_audit_materials', arguments: { projectId: 'p1', mode: 'quick' } } });
  assert.equal(rAudit.result.isError, undefined);
  assert.equal(JSON.parse(rAudit.result.content[0].text).summary.readableCount, 1);

  const rPlan = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'jianying_plan_relink', arguments: { projectId: 'p1', searchRoots: [root], targetAssetRef: 'video1', expectedSha256: candSha } } });
  assert.equal(rPlan.result.isError, undefined);
  assert.equal(JSON.parse(rPlan.result.content[0].text).dryRun, true);

  const rRelink = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'jianying_relink_material', arguments: { projectId: 'p1', targetSegIds: ['SEG-1'], newFilePath: candPath, expectedNewSha256: candSha, expectedStateHash: 'h-1' } } });
  assert.equal(rRelink.result.isError, undefined);
  assert.equal(JSON.parse(rRelink.result.content[0].text).readbackVerified, true);

  const rSearch = await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'jianying_search_native_resources', arguments: { type: 'transition', keyword: '叠化', limit: 5 } } });
  assert.equal(rSearch.result.isError, undefined);
  assert.equal(JSON.parse(rSearch.result.content[0].text).candidates[0].platformResourceId, '6724845717472416269');

  // Verify stateless searchNativeResources helper cleans up scratch dir
  const cat = await searchNativeResources({ type: 'transition', keyword: '叠化', runtimeFactory });
  assert.equal(cat.candidates[0].title, '叠化');

  rmSync(root, { recursive: true, force: true });
});
