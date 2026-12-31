import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseBlueprintDraft } from '../src/draft-xml.mjs';
import { buildMaterialInventory } from '../src/material-inventory.mjs';
import { buildArchivePlan, inspectDraftTimelines } from '../src/archive-plan.mjs';
import { createArchiveFromSnapshot } from '../src/archive-store.mjs';
import { verifyArchive } from '../src/archive-verify.mjs';
import { planRestore, restoreArchive } from '../src/archive-restore.mjs';
import { compareArchive } from '../src/archive-compare.mjs';

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function makeRichSample() {
  const root = mkdtempSync(join(tmpdir(), 'jy-r6-arch-'));
  const draftDir = join(root, 'src-draft');
  const dirA = join(root, 'src-media', 'dirA');
  const dirB = join(root, 'src-media', 'dirB');
  const dirC = join(root, 'src-media', 'dirC');
  mkdirSync(draftDir, { recursive: true });
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(dirC, { recursive: true });

  const xPath = join(dirA, '镜头 01.mp4');
  const yPath = join(dirB, '镜头 01.mp4'); // same filename, DIFFERENT bytes!
  const x2Path = join(dirC, 'X2-copy.mp4'); // DIFFERENT path, IDENTICAL bytes to X!
  const unusedPath = join(dirA, 'unused-huge.bin');
  writeFileSync(xPath, Buffer.from('CONTENT_X_BYTES_1234567890'));
  writeFileSync(yPath, Buffer.from('CONTENT_Y_BYTES_DIFFERENT_00'));
  writeFileSync(x2Path, Buffer.from('CONTENT_X_BYTES_1234567890'));
  writeFileSync(unusedPath, Buffer.alloc(4096, 0x77));

  const draftInfoPath = join(draftDir, 'draft_info.json');
  writeFileSync(draftInfoPath, JSON.stringify({ id: 'SRC-PROJ-1', tracks: [] }));
  const xml = `<draft width="1280" height="720">
  <main>
    <video id="v1" ref="video1"><time material_start="0" duration="6000" speed="1" /><adjust color_temperature="15" /></video>
    <video id="v2" ref="video2"><time material_start="0" duration="2000" speed="1" /></video>
    <video id="v3" ref="video3"><time material_start="1000" duration="3000" speed="1" /></video>
  </main>
  <multi>
    <subtitle id="s1"><time start="800" duration="1400" /><content><sub text="山城" color="#FFFFFF" size="10" /></content></subtitle>
    <subtitle id="s2"><time start="8400" duration="1800" /><content><sub text="山城" color="#FFFFFF" size="10" /></content></subtitle>
  </multi>
</draft>`;
  const idMap = [
    { seg_id: 'SEG-V1', xml_id: 'v1' },
    { seg_id: 'SEG-V2', xml_id: 'v2' },
    { seg_id: 'SEG-V3', xml_id: 'v3' },
    { seg_id: 'SEG-S1', xml_id: 's1' },
    { seg_id: 'SEG-S2', xml_id: 's2' },
  ];
  const resourceMap = [
    { asset_id: 'video1', type: 'video', path: xPath, lyra_resource: `local://${xPath}`, metadata: { duration_us: 6000000 } },
    { asset_id: 'video2', type: 'video', path: yPath, lyra_resource: `local://${yPath}`, metadata: { duration_us: 2000000 } },
    { asset_id: 'video3', type: 'video', path: x2Path, lyra_resource: `local://${x2Path}`, metadata: { duration_us: 6000000 } },
    { asset_id: 'unused1', type: 'video', path: unusedPath, lyra_resource: `local://${unusedPath}`, metadata: { duration_us: 6000000 } },
  ];
  const draftInfoHash = sha(draftInfoPath);
  const parsed = parseBlueprintDraft({
    xml, idMap, resourceMap, draftInfoHash,
    canonicalDraftInfoPath: draftInfoPath, canonicalSource: 'root',
    projectId: 'SRC-PROJ-1', draftDir,
    blueprintMeta: { frame_rate_numerator: 30, frame_rate_denominator: 1 },
  });
  const inventory = buildMaterialInventory({
    parsed, xml, idMap, resourceMap, draftInfoHash,
    canonicalDraftInfoPath: draftInfoPath, canonicalSource: 'root',
    projectId: 'SRC-PROJ-1', draftDir,
  });
  return { root, draftDir, draftInfoPath, xPath, yPath, x2Path, unusedPath, parsed, inventory, draftInfoHash, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('R6-A/B: dedups X/X2, keeps same-name X!=Y, excludes unused sibling, atomic publish, offline verify passes', async () => {
  const s = makeRichSample();
  const destParent = join(s.root, 'archives');
  try {
    const plan = await buildArchivePlan({
      parsed: s.parsed, inventory: s.inventory, draftDir: s.draftDir,
      projectId: 'SRC-PROJ-1', destParentDir: destParent, mode: 'deep', skipFfprobe: true,
    });
    assert.equal(plan.executable, true);
    assert.equal(plan.summary.localMediaPathCount, 3); // x, y, x2
    assert.equal(plan.summary.uniqueMediaEntityCount, 2); // X==X2 deduped, Y distinct!
    assert.equal(plan.summary.directMediaUsageCount, 3); // v1, v2, v3
    assert.equal(plan.summary.sameNameDiffContentCount, 1); // 镜头 01.mp4

    // Interrupted copy leaves NO COMPLETE marker & NO published dir; resume succeeds cleanly!
    const tmpDir = join(destParent, '.tmp-resume-test');
    await assert.rejects(
      () => createArchiveFromSnapshot({
        plan, parsed: s.parsed, inventory: s.inventory, destParentDir: destParent,
        archiveId: 'v1', projectName: 'M1测试', expectedStateHash: s.draftInfoHash,
        resumeTempDir: tmpDir, faultInject: { failOnMediaIndex: 1 },
      }),
      (e) => e.code === 'ARCHIVE_COPY_INTERRUPTED',
    );
    assert.equal(existsSync(join(tmpDir, 'COMPLETE')), false);
    assert.equal(existsSync(join(destParent, 'M1测试--v1')), false);

    const created = await createArchiveFromSnapshot({
      plan, parsed: s.parsed, inventory: s.inventory, destParentDir: destParent,
      archiveId: 'v1', projectName: 'M1测试', expectedStateHash: s.draftInfoHash,
      resumeTempDir: tmpDir, readSourceStateHash: () => sha(s.draftInfoPath),
    });
    assert.equal(created.complete, true);
    assert.equal(created.offlineReady, true);
    assert.equal(created.reusedMediaCount, 1); // reused media[0] from interrupted temp dir!
    assert.equal(created.mediaCount, 2);

    const ver = await verifyArchive(created.archiveDir);
    assert.equal(ver.valid, true);
    assert.equal(ver.offlineReady, true);
    assert.equal(ver.mediaCount, 2);
    // Verify unused file is NOT inside archive
    const mediaWalk = readdirSync(join(created.archiveDir, 'media'), { recursive: true });
    assert.ok(!mediaWalk.some((f) => String(f).includes('unused')));
  } finally { s.cleanup(); }
});

test('R6-B/D: verifyArchive catches 1-byte tamper, missing file, bad schemaVersion, missing COMPLETE, traversal & symlink escape', async () => {
  const s = makeRichSample();
  const destParent = join(s.root, 'archives');
  try {
    const plan = await buildArchivePlan({
      parsed: s.parsed, inventory: s.inventory, draftDir: s.draftDir,
      projectId: 'SRC-PROJ-1', destParentDir: destParent, mode: 'deep', skipFfprobe: true,
    });
    const arch = await createArchiveFromSnapshot({
      plan, parsed: s.parsed, inventory: s.inventory, destParentDir: destParent,
      archiveId: 'v1', projectName: 'tamper', expectedStateHash: s.draftInfoHash,
    });
    const d = arch.archiveDir;

    // 1. 1-byte tamper in media file
    const mediaFile = join(d, (await verifyArchive(d)).manifest.media[0].relativePath);
    const origBytes = readFileSync(mediaFile);
    const tampered = Buffer.from(origBytes);
    tampered[0] ^= 0xff;
    writeFileSync(mediaFile, tampered);
    let v = await verifyArchive(d);
    assert.equal(v.valid, false);
    assert.ok(v.errors.some((e) => e.code === 'ARCHIVE_CHECKSUM_MISMATCH'));
    writeFileSync(mediaFile, origBytes);

    // 2. Missing COMPLETE marker
    unlinkSync(join(d, 'COMPLETE'));
    v = await verifyArchive(d);
    assert.ok(v.errors.some((e) => e.code === 'ARCHIVE_INCOMPLETE'));
    writeFileSync(join(d, 'COMPLETE'), '{}');

    // 3. Symlink escape inside archive
    const sym = join(d, 'evil-link');
    symlinkSync(s.unusedPath, sym);
    v = await verifyArchive(d);
    assert.ok(v.errors.some((e) => e.code === 'ARCHIVE_SYMLINK_FORBIDDEN'));
    unlinkSync(sym);

    // 4. Bad schemaVersion
    const manPath = join(d, 'manifest.json');
    const manOrig = readFileSync(manPath, 'utf8');
    writeFileSync(manPath, JSON.stringify({ ...JSON.parse(manOrig), schemaVersion: 'future/v99' }));
    v = await verifyArchive(d);
    assert.ok(v.errors.some((e) => e.code === 'ARCHIVE_UNSUPPORTED_VERSION'));
    writeFileSync(manPath, manOrig);

    // 5. Path traversal entry in checksums
    const csPath = join(d, 'checksums', 'sha256sums.json');
    const csOrig = readFileSync(csPath, 'utf8');
    const csObj = JSON.parse(csOrig);
    csObj.files.push({ relativePath: '../outside.txt', size: 1, sha256: '0'.repeat(64) });
    writeFileSync(csPath, JSON.stringify(csObj));
    v = await verifyArchive(d);
    assert.ok(v.errors.some((e) => e.code === 'ARCHIVE_PATH_UNSAFE'));
    writeFileSync(csPath, csOrig);

    // Restored cleanly
    assert.equal((await verifyArchive(d)).valid, true);
  } finally { s.cleanup(); }
});

test('R6-A: detects multi-timeline drafts & missing media blocking executable:false', async () => {
  const s = makeRichSample();
  try {
    // Create fake multi-timeline draft
    const tlDir = join(s.draftDir, 'Timelines');
    mkdirSync(join(tlDir, 'TL-1'), { recursive: true });
    mkdirSync(join(tlDir, 'TL-2'), { recursive: true });
    writeFileSync(join(tlDir, 'TL-1', 'draft_info.json'), '{}');
    writeFileSync(join(tlDir, 'TL-2', 'draft_info.json'), '{}');
    writeFileSync(join(tlDir, 'project.json'), JSON.stringify({
      main_timeline_id: 'TL-1',
      timelines: [{ id: 'TL-1', name: '主时间线', is_marked_delete: false }, { id: 'TL-2', name: '副时间线', is_marked_delete: false }],
    }));
    const tlInfo = inspectDraftTimelines(s.draftDir);
    assert.equal(tlInfo.multiTimelineUnsupported, true);
    assert.equal(tlInfo.activeTimelineCount, 2);

    // Missing media blocks planArchive
    unlinkSync(s.yPath);
    const plan = await buildArchivePlan({
      parsed: s.parsed, inventory: s.inventory, draftDir: s.draftDir,
      projectId: 'SRC-PROJ-1', mode: 'deep', skipFfprobe: true,
    });
    assert.equal(plan.executable, false);
    assert.ok(plan.missingDependencies.some((m) => m.kind === 'missing'));
  } finally { s.cleanup(); }
});

test('R6-D: compareArchive diffs V1 vs V2 cleanly and restoreArchive resumes idempotently without duplicating drafts', async () => {
  const s = makeRichSample();
  const destParent = join(s.root, 'archives');
  const draftsRoot = join(s.root, 'restored-drafts');
  const managedDir = join(s.root, 'managed-media');
  mkdirSync(draftsRoot, { recursive: true });
  try {
    const plan1 = await buildArchivePlan({
      parsed: s.parsed, inventory: s.inventory, draftDir: s.draftDir,
      projectId: 'SRC-PROJ-1', destParentDir: destParent, mode: 'deep', skipFfprobe: true,
    });
    const v1 = await createArchiveFromSnapshot({
      plan: plan1, parsed: s.parsed, inventory: s.inventory, destParentDir: destParent,
      archiveId: 'v1', projectName: 'proj', expectedStateHash: s.draftInfoHash,
    });
    // Create V2 with modified 2nd subtitle and V1 color_temperature
    const parsed2 = structuredClone(s.parsed);
    parsed2.segments.find((x) => x.segId === 'SEG-V1').adjust.explicit.color_temperature = 25;
    parsed2.segments.find((x) => x.segId === 'SEG-S2').text = '江边';
    const v2 = await createArchiveFromSnapshot({
      plan: plan1, parsed: parsed2, inventory: s.inventory, destParentDir: destParent,
      archiveId: 'v2', parentArchiveId: 'v1', projectName: 'proj', expectedStateHash: s.draftInfoHash,
    });
    const diff = compareArchive(v1.archiveDir, v2.archiveDir);
    assert.equal(diff.exactSemanticMatch, false);
    assert.equal(diff.changed.length, 2); // SEG-V1 + SEG-S2 only!

    // Simulate collision rejection in planRestore
    mkdirSync(join(draftsRoot, 'existing-name'), { recursive: true });
    const col = await planRestore({ archiveDir: v1.archiveDir, newProjectName: 'existing-name', managedMediaDir: managedDir, draftsRoot });
    assert.equal(col.executable, false);
    assert.equal(col.nameCollision, true);

    // Offline mock idempotent restore with interruption after create_target_draft
    let createCalls = 0;
    const mockBridge = {
      async listProjects() { return { projects: [] }; },
      async createDraft({ name }) {
        createCalls += 1;
        const dd = join(draftsRoot, name);
        mkdirSync(dd, { recursive: true });
        writeFileSync(join(dd, 'draft_info.json'), JSON.stringify({ id: 'NEW-PROJ-1' }));
        return { projectId: 'NEW-PROJ-1', draftDir: dd };
      },
    };
    const fakeState = { segments: [], files: [], hash: 'h0' };
    const makeRt = () => ({
      async start() {},
      async close() {},
      async openDraft() {},
      inspect() {
        return { state: { stateHash: fakeState.hash }, segments: fakeState.segments, filters: [], effects: [] };
      },
      inspectMaterials() {
        return { state: { stateHash: fakeState.hash }, files: fakeState.files };
      },
      async applyBatch(ops) {
        for (const op of ops) {
          if (op.type === 'add_video') {
            fakeState.segments.push({ segId: `T-${fakeState.segments.length + 1}`, type: 'video', container: 'main', order: fakeState.segments.length });
            fakeState.files.push({ canonicalPath: op.path, originalPaths: [op.path] });
          } else if (op.type === 'import_subtitles') {
            op.cues.forEach((c) => fakeState.segments.push({ segId: `TS-${fakeState.segments.length + 1}`, type: 'subtitle', container: 'multi', startMs: c.startMs, endMs: c.endMs, text: c.text }));
          }
        }
        fakeState.hash = `h-${fakeState.segments.length}`;
        return ops.map(() => ({ ok: true }));
      },
    });

    // Attempt 1: interrupted after create_target_draft
    await assert.rejects(
      () => restoreArchive({
        archiveDir: v1.archiveDir, newProjectName: 'restored-ok', managedMediaDir: managedDir,
        requestId: 'req-fixed-1', draftsRoot, bridge: mockBridge, runtimeFactory: makeRt,
        faultInject: { failAfterStage: 'create_target_draft' },
      }),
      (e) => e.code === 'RESTORE_INTERRUPTED' && e.persisted === true,
    );
    assert.equal(createCalls, 1);

    // Attempt 2: resume same requestId -> MUST NOT call createDraft a second time!
    const receipt = await restoreArchive({
      archiveDir: v1.archiveDir, newProjectName: 'restored-ok', managedMediaDir: managedDir,
      requestId: 'req-fixed-1', draftsRoot, bridge: mockBridge, runtimeFactory: makeRt,
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.resumed, true);
    assert.equal(createCalls, 1);
    assert.equal(receipt.independentAudit.passed, true);
    assert.equal(receipt.independentAudit.leakingOldPathCount, 0);
  } finally { s.cleanup(); }
});
