import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DraftRuntimeClient } from '../src/draft-runtime.mjs';
import { resolveRequestExpectedStateHash, planTransitionOperations } from '../src/transition-plan.mjs';
import { parseBlueprintDraft } from '../src/draft-xml.mjs';

const DIEHUA_ID = '6724845717472416269';
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

const BASE_XML = `<draft width="1280" height="720"><main>
  <video id="v1" ref="video1"><time material_start="0" duration="3000" speed="1" /></video>
  <video id="v2" ref="video2"><time material_start="0" duration="3000" speed="1" /></video>
  <video id="v3" ref="video3"><time material_start="0" duration="3000" speed="1" /></video>
</main><multi></multi></draft>`;

const BASE_ID_MAP = [
  { seg_id: 'SEG-1', xml_id: 'v1' },
  { seg_id: 'SEG-2', xml_id: 'v2' },
  { seg_id: 'SEG-3', xml_id: 'v3' },
];

const BASE_RES_MAP = [
  { asset_id: 'video1', type: 'video', path: '/a.mp4' },
  { asset_id: 'video2', type: 'video', path: '/b.mp4' },
  { asset_id: 'video3', type: 'video', path: '/c.mp4' },
];

function setupFixture({ xml = BASE_XML, idMap = BASE_ID_MAP, resourceMap = BASE_RES_MAP } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r5-0-'));
  const draftDir = join(root, 'draft');
  const wsDir = join(root, 'ws');
  mkdirSync(draftDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const draftInfoPath = join(draftDir, 'draft_info.json');
  writeFileSync(draftInfoPath, '{"v":1}');
  writeFileSync(join(wsDir, 'current_draft.xml'), xml);
  writeFileSync(join(wsDir, 'target_draft.xml'), xml);
  writeFileSync(join(wsDir, 'id_map.json'), JSON.stringify(idMap));
  writeFileSync(join(wsDir, 'resource_map.json'), JSON.stringify(resourceMap));
  writeFileSync(join(wsDir, 'selection_index.txt'), 'manifest=0123456789abcdef0123456789abcdef\n');
  return { root, draftDir, wsDir, draftInfoPath };
}

function makeFakeClient(fix, { onApplyMutateReadback, onBind } = {}) {
  const calls = [];
  const gateway = {
    async request(domain, op, params) {
      calls.push({ domain, op });
      if (domain === 'draft' && op === 'writeFile') {
        writeFileSync(params.path, params.content);
        return { ok: true, result: { accepted: true } };
      }
      return { ok: true, result: { accepted: true } };
    },
    async runEditJob(op, _sid, params) {
      calls.push({ domain: 'edit', op });
      if (op === 'runLyraCommand') {
        if (onBind) return onBind(params);
        const cur = JSON.parse(readFileSync(join(fix.wsDir, 'resource_map.json'), 'utf8'));
        cur.push({ asset_id: 'transition1', type: 'transition', resource_id: DIEHUA_ID, lyra_resource: `vimo://${DIEHUA_ID}`, title: '叠化' });
        writeFileSync(join(fix.wsDir, 'resource_map.json'), JSON.stringify(cur));
        return { ok: true, revision: 2, envelope: { err_code: 0, result: { persisted: true, resolved_assets: [{ asset_id: 'transition1', type: 'transition', resource_id: DIEHUA_ID, lyra_resource: `vimo://${DIEHUA_ID}`, title: '叠化' }] } } };
      }
      if (op === 'applyBlueprintTarget') {
        const staged = readFileSync(join(fix.wsDir, 'target_draft.xml'), 'utf8');
        writeFileSync(join(fix.wsDir, 'current_draft.xml'), staged);
        if (onApplyMutateReadback) onApplyMutateReadback(fix, staged);
        return { ok: true, revision: 2, draftSnapshot: { tracks: [{ segments: [{}, {}, {}] }] }, envelope: { err_code: 0, result: { segment_count: 3 } } };
      }
      return { ok: true, revision: 2, envelope: { err_code: 0, result: {} } };
    },
    async close() {},
  };
  const client = new DraftRuntimeClient({ gateway, workspaceDir: fix.wsDir });
  client._health = { ready: true, editOperationProtocol: 'v2' };
  client._session = {
    sessionId: 'sess-r5-0',
    draftDir: fix.draftDir,
    draftInfoPath: fix.draftInfoPath,
    rootDraftInfoPath: fix.draftInfoPath,
    timelineDraftInfoPath: null,
    canonicalSource: 'root',
    timelineId: null,
    draftRef: 'local://r5-0',
    workspaceDir: fix.wsDir,
    revision: 1,
    baseRevision: 1,
    segmentCount: 3,
    needsRefresh: false,
    syncedDraftInfoHash: sha(fix.draftInfoPath),
  };
  return { client, calls };
}

test('R5-0.1: request-level expectedStateHash rejects missing, empty, conflicting, manifest, and stale hashes with 0 writes', async () => {
  const realHash = 'a'.repeat(64);
  const otherHash = 'b'.repeat(64);
  assert.throws(() => resolveRequestExpectedStateHash([{}], { required: true, parsedStateHash: realHash }), (e) => e.code === 'DRAFT_STATE_HASH_REQUIRED');
  assert.throws(() => resolveRequestExpectedStateHash([{ expectedStateHash: '   ' }], { required: true, parsedStateHash: realHash }), (e) => e.code === 'INVALID_OPERATIONS');
  assert.throws(() => resolveRequestExpectedStateHash([{ expectedStateHash: realHash }, { expectedStateHash: otherHash }], { required: true, parsedStateHash: realHash }), (e) => e.code === 'DRAFT_STATE_HASH_CONFLICT');
  assert.throws(() => resolveRequestExpectedStateHash([{ expectedStateHash: '0123456789abcdef0123456789abcdef' }], { required: true, parsedStateHash: realHash }), (e) => e.code === 'DRAFT_STATE_STALE' && /manifest/i.test(e.message));
  assert.equal(resolveRequestExpectedStateHash([{ expectedStateHash: realHash }, {}], { required: true, parsedStateHash: realHash }), realHash);

  const fix = setupFixture();
  try {
    const h = sha(fix.draftInfoPath);
    const { client, calls } = makeFakeClient(fix);
    // Missing expectedStateHash on write -> DRAFT_STATE_HASH_REQUIRED, 0 bind/apply/write
    await assert.rejects(
      () => client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500 }),
      (e) => e.code === 'DRAFT_STATE_HASH_REQUIRED',
    );
    assert.equal(calls.filter((c) => ['runLyraCommand', 'applyBlueprintTarget', 'writeFile'].includes(c.op)).length, 0);

    // Preflight without hash returns executable=false and missingStateHash=true
    const pre = client.preflightOperations([{ type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500 }]);
    assert.equal(pre.executable, false);
    assert.equal(pre.missingStateHash, true);
    assert.equal(pre.stateHash, h);

    // Conflicting H1/H2 in same batch -> DRAFT_STATE_HASH_CONFLICT, 0 writes
    await assert.rejects(
      () => client.applyBatch([
        { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h },
        { type: 'add_transition', leftSegId: 'SEG-2', rightSegId: 'SEG-3', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: otherHash },
      ]),
      (e) => e.code === 'DRAFT_STATE_HASH_CONFLICT',
    );
    assert.equal(calls.filter((c) => ['runLyraCommand', 'applyBlueprintTarget', 'writeFile'].includes(c.op)).length, 0);
  } finally {
    rmSync(fix.root, { recursive: true, force: true });
  }
});

test('R5-0.2: full cutpoint readback rejects right swap, xmlId reuse, missing resource_map, wrong type, duration drift, failed remove; all report persisted:true', async () => {
  const scenarios = [
    {
      name: 'right neighbor swapped',
      mutate(fix) {
        const xml = readFileSync(join(fix.wsDir, 'current_draft.xml'), 'utf8');
        const swapped = xml
          .replace('<video id="v2" ref="video2">', '<video id="TMP" ref="TMP">')
          .replace('<video id="v3" ref="video3">', '<video id="v2" ref="video2">')
          .replace('<video id="TMP" ref="TMP">', '<video id="v3" ref="video3">');
        writeFileSync(join(fix.wsDir, 'current_draft.xml'), swapped);
        writeFileSync(join(fix.wsDir, 'id_map.json'), JSON.stringify([
          { seg_id: 'SEG-1', xml_id: 'v1' },
          { seg_id: 'SEG-3', xml_id: 'v2' },
          { seg_id: 'SEG-2', xml_id: 'v3' },
        ]));
      },
      match: /order\/adjacency|swapped|broken|changed identity\/material/i,
    },
    {
      name: 'old xmlId reused for different material after segId disappeared',
      mutate(fix) {
        const xml = readFileSync(join(fix.wsDir, 'current_draft.xml'), 'utf8').replace('ref="video1"', 'ref="video3"');
        writeFileSync(join(fix.wsDir, 'current_draft.xml'), xml);
        writeFileSync(join(fix.wsDir, 'id_map.json'), JSON.stringify([
          { seg_id: 'SEG-NEW-DIFFERENT', xml_id: 'v1' },
          { seg_id: 'SEG-2', xml_id: 'v2' },
          { seg_id: 'SEG-3', xml_id: 'v3' },
        ]));
      },
      match: /uniquely re-identified/i,
    },
    {
      name: 'transition resource_map entry missing (no backfill!)',
      mutate(fix) {
        writeFileSync(join(fix.wsDir, 'resource_map.json'), JSON.stringify(BASE_RES_MAP));
      },
      match: /resource_map\.json mapping missing/i,
    },
    {
      name: 'transition resource_map entry wrong type (filter)',
      mutate(fix) {
        writeFileSync(join(fix.wsDir, 'resource_map.json'), JSON.stringify([
          ...BASE_RES_MAP,
          { asset_id: 'transition1', type: 'filter', resource_id: DIEHUA_ID, lyra_resource: `vimo://${DIEHUA_ID}` },
        ]));
      },
      match: /wrong type/i,
    },
    {
      name: 'duration exceeds frame-rate tolerance (500 -> 600ms @ 30fps)',
      mutate(fix) {
        const xml = readFileSync(join(fix.wsDir, 'current_draft.xml'), 'utf8').replace('duration="500"', 'duration="600"');
        writeFileSync(join(fix.wsDir, 'current_draft.xml'), xml);
      },
      match: /duration mismatch/i,
    },
  ];

  for (const sc of scenarios) {
    const fix = setupFixture();
    try {
      const h = sha(fix.draftInfoPath);
      const { client } = makeFakeClient(fix, { onApplyMutateReadback: sc.mutate });
      await assert.rejects(
        () => client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h }),
        (e) => {
          assert.equal(e.code, 'DRAFT_READBACK_MISMATCH', sc.name);
          assert.equal(e.persisted, true, `${sc.name}: must report persisted:true`);
          assert.ok(e.recoveryHint && e.recoveryHint.length > 0, `${sc.name}: must include recoveryHint`);
          assert.match(e.message, sc.match, sc.name);
          return true;
        },
        sc.name,
      );
    } finally {
      rmSync(fix.root, { recursive: true, force: true });
    }
  }

  // Valid composite-fingerprint UUID reassignment succeeds & reports segIdReassigned: true
  {
    const fix = setupFixture();
    try {
      const h = sha(fix.draftInfoPath);
      const { client } = makeFakeClient(fix, {
        onApplyMutateReadback(f) {
          writeFileSync(join(f.wsDir, 'id_map.json'), JSON.stringify([
            { seg_id: 'SEG-1-NEW-UUID', xml_id: 'v1' },
            { seg_id: 'SEG-2', xml_id: 'v2' },
            { seg_id: 'SEG-3', xml_id: 'v3' },
          ]));
        },
      });
      const res = await client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, fps: 30, expectedStateHash: h });
      assert.equal(res.segIdReassigned, true);
      assert.equal(res.oldSegId, 'SEG-1');
      assert.equal(res.newSegId, 'SEG-1-NEW-UUID');
      assert.equal(res.cutpointVerified, true);
      assert.equal(res.platformResourceId, DIEHUA_ID);
    } finally {
      rmSync(fix.root, { recursive: true, force: true });
    }
  }

  // Remove did not actually delete <transition> -> DRAFT_READBACK_MISMATCH persisted:true
  {
    const withTr = BASE_XML.replace(
      '<video id="v1" ref="video1"><time material_start="0" duration="3000" speed="1" /></video>',
      '<video id="v1" ref="video1"><time material_start="0" duration="3000" speed="1" /><transition id="tr1" ref="transition1" duration="500" /></video>',
    );
    const fix = setupFixture({
      xml: withTr,
      resourceMap: [...BASE_RES_MAP, { asset_id: 'transition1', type: 'transition', resource_id: DIEHUA_ID, lyra_resource: `vimo://${DIEHUA_ID}` }],
    });
    try {
      const h = sha(fix.draftInfoPath);
      const { client } = makeFakeClient(fix, {
        onApplyMutateReadback(f) {
          writeFileSync(join(f.wsDir, 'current_draft.xml'), withTr);
        },
      });
      await assert.rejects(
        () => client.removeTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', expectedStateHash: h }),
        (e) => e.code === 'DRAFT_READBACK_MISMATCH' && e.persisted === true,
      );
    } finally {
      rmSync(fix.root, { recursive: true, force: true });
    }
  }
});
