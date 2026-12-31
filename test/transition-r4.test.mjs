import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseBlueprintDraft, diffDraftSegments } from '../src/draft-xml.mjs';
import { applyTransitionXmlMutations } from '../src/transition-xml.mjs';
import { planTransitionOperations } from '../src/transition-plan.mjs';
import { DraftRuntimeClient } from '../src/draft-runtime.mjs';
import { validateOperations } from '../src/external-workflow.mjs';
import { createMcpHandler } from '../src/mcp.mjs';

const DIEHUA_ID = '6724845717472416269';
const DANRU_ID = '7647472397662063914';

function sha256(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function makeThreeClipDraftXml({ withTransitionOn = [], multiUnverified = false } = {}) {
  const trMap = new Map(withTransitionOn.map((t) => [t.xmlId, t]));
  const seg = (xmlId, ref, dur) => {
    const tr = trMap.get(xmlId);
    const trLine = tr ? `\n      <transition id="${tr.trId || 'tr-' + xmlId}" ref="${tr.ref || 'transition1'}" duration="${tr.duration}" />` : '';
    return `    <video id="${xmlId}" ref="${ref}">\n      <time material_start="0" duration="${dur}" speed="1" />${trLine}\n    </video>`;
  };
  const multi = multiUnverified
    ? `\n    <image id="img1" ref="image1"><time start="0" duration="1000" /></image>\n    <image id="img2" ref="image2"><time start="1000" duration="1000" /></image>`
    : '';
  return `<draft width="1280" height="720">\n  <main>\n${seg('v1', 'video1', 3000)}\n${seg('v2', 'video2', 3000)}\n${seg('v3', 'video3', 3000)}\n  </main>\n  <multi>${multi}\n  </multi>\n</draft>`;
}

const THREE_ID_MAP = [
  { seg_id: 'SEG-1', xml_id: 'v1' },
  { seg_id: 'SEG-2', xml_id: 'v2' },
  { seg_id: 'SEG-3', xml_id: 'v3' },
];
const THREE_RES_MAP = [
  { asset_id: 'video1', type: 'video', path: '/a.mp4' },
  { asset_id: 'video2', type: 'video', path: '/b.mp4' },
  { asset_id: 'video3', type: 'video', path: '/c.mp4' },
  { asset_id: 'transition1', type: 'transition', resource_id: DIEHUA_ID, lyra_resource: `vimo://${DIEHUA_ID}`, title: '叠化' },
  { asset_id: 'transition2', type: 'transition', resource_id: DANRU_ID, lyra_resource: `vimo://${DANRU_ID}`, title: '淡入淡出' },
];

test('R4 parser: cutpoints, decimal transition duration, unchanged counts.total, no invented multi cutpoints', () => {
  const xml = makeThreeClipDraftXml({
    withTransitionOn: [{ xmlId: 'v1', trId: 'FB91', ref: 'transition1', duration: '466.666' }],
    multiUnverified: true,
  });
  const parsed = parseBlueprintDraft({
    xml,
    idMap: THREE_ID_MAP,
    resourceMap: THREE_RES_MAP,
    draftInfoHash: 'hash-1',
  });
  assert.equal(parsed.counts.video, 3);
  assert.equal(parsed.counts.image, 2);
  assert.equal(parsed.counts.total, 5); // transitions MUST NOT inflate counts.total
  assert.equal(parsed.counts.transition, 1);
  assert.equal(parsed.cutpoints.length, 2); // multi siblings without trackRef MUST NOT become cutpoints
  assert.equal(parsed.cutpoints[0].hasTransition, true);
  assert.equal(parsed.cutpoints[0].transition.durationMs, 466.666);
  assert.equal(parsed.cutpoints[0].transition.platformResourceId, DIEHUA_ID);
  assert.equal(parsed.cutpoints[1].hasTransition, false);
  assert.equal(parsed.transitions.length, 1);
  assert.equal(parsed.transitions[0].leftSegId, 'SEG-1');
  assert.equal(parsed.transitions[0].rightSegId, 'SEG-2');

  const afterXml = makeThreeClipDraftXml({
    withTransitionOn: [{ xmlId: 'v1', trId: 'FB91', ref: 'transition2', duration: '800' }],
    multiUnverified: true,
  });
  const afterParsed = parseBlueprintDraft({ xml: afterXml, idMap: THREE_ID_MAP, resourceMap: THREE_RES_MAP, draftInfoHash: 'hash-2' });
  const diff = diffDraftSegments(parsed, afterParsed);
  assert.equal(diff.summary.changedCount, 1);
  assert.equal(diff.transitions.summary.changedCount, 1);
  assert.equal(diff.transitions.changed[0].fields.durationMs.after, 800);
});

test('R4 XML mutator: span-preserving add, update, remove leave unrelated nodes untouched', () => {
  const base = makeThreeClipDraftXml();
  const added = applyTransitionXmlMutations(base, [
    { action: 'add', leftXmlId: 'v1', transitionXmlId: 'ext-tr-1', assetRef: 'transition1', durationMs: 500 },
  ]);
  assert.match(added.xml, /<transition id="ext-tr-1" ref="transition1" duration="500" \/>/);
  assert.match(added.xml, /<video id="v2" ref="video2">/);

  const updated = applyTransitionXmlMutations(added.xml, [
    { action: 'update', leftXmlId: 'v1', assetRef: 'transition2', durationMs: 800 },
  ]);
  assert.match(updated.xml, /<transition id="ext-tr-1" ref="transition2" duration="800" \/>/);

  const removed = applyTransitionXmlMutations(updated.xml, [
    { action: 'remove', leftXmlId: 'v1' },
  ]);
  assert.doesNotMatch(removed.xml, /<transition\b/);
  assert.match(removed.xml, /<time material_start="0" duration="3000" speed="1" \/>/);
});

test('R4 planner: validates all boundary/conflict/dedup/noop rules cleanly', () => {
  const baseParsed = parseBlueprintDraft({
    xml: makeThreeClipDraftXml({ withTransitionOn: [{ xmlId: 'v1', trId: 'tr1', ref: 'transition1', duration: '500' }] }),
    idMap: THREE_ID_MAP,
    resourceMap: THREE_RES_MAP,
    draftInfoHash: 'h-base',
  });

  // Idempotent add on existing identical transition -> noop
  const pNoop = planTransitionOperations(baseParsed, [
    { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: 'h-base' },
  ]);
  assert.equal(pNoop.noop, true);
  assert.equal(pNoop.requiredResources.length, 0);

  // Different add on existing -> TRANSITION_ALREADY_EXISTS
  assert.throws(
    () => planTransitionOperations(baseParsed, [
      { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DANRU_ID, durationMs: 500 },
    ]),
    (e) => e.code === 'TRANSITION_ALREADY_EXISTS',
  );

  // Deduplicated requiredResources across multiple transitions
  const emptyParsed = parseBlueprintDraft({
    xml: makeThreeClipDraftXml(),
    idMap: THREE_ID_MAP,
    resourceMap: THREE_RES_MAP,
    draftInfoHash: 'h-empty',
  });
  const pDedup = planTransitionOperations(emptyParsed, [
    { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500 },
    { type: 'add_transition', leftSegId: 'SEG-2', rightSegId: 'SEG-3', platformResourceId: DIEHUA_ID, durationMs: 500 },
  ]);
  assert.equal(pDedup.requiredResources.length, 1);

  // Conflict: two ops targeting same cutpoint
  assert.throws(
    () => planTransitionOperations(emptyParsed, [
      { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500 },
      { type: 'remove_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2' },
    ]),
    (e) => e.code === 'TRANSITION_CONFLICT',
  );

  // Same segId, reversed order, non-adjacent, last clip, stale hash
  assert.throws(() => planTransitionOperations(emptyParsed, [{ type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-1', platformResourceId: DIEHUA_ID, durationMs: 500 }]), (e) => e.code === 'TRANSITION_INVALID_TARGET');
  assert.throws(() => planTransitionOperations(emptyParsed, [{ type: 'add_transition', leftSegId: 'SEG-2', rightSegId: 'SEG-1', platformResourceId: DIEHUA_ID, durationMs: 500 }]), (e) => e.code === 'TRANSITION_REVERSED_ORDER');
  assert.throws(() => planTransitionOperations(emptyParsed, [{ type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-3', platformResourceId: DIEHUA_ID, durationMs: 500 }]), (e) => e.code === 'TRANSITION_NOT_ADJACENT');
  assert.throws(() => planTransitionOperations(emptyParsed, [{ type: 'add_transition', leftSegId: 'SEG-3', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500 }]), (e) => e.code === 'TRANSITION_LAST_SEGMENT');
  assert.throws(() => planTransitionOperations(emptyParsed, [{ type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: 'wrong' }]), (e) => e.code === 'DRAFT_STATE_STALE');
  assert.throws(() => planTransitionOperations(emptyParsed, [{ type: 'remove_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2' }]), (e) => e.code === 'TRANSITION_NOT_FOUND');

  // Duration out of range (> clip duration)
  assert.throws(
    () => planTransitionOperations(emptyParsed, [{ type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 3500 }]),
    (e) => e.code === 'TRANSITION_DURATION_OUT_OF_RANGE',
  );

  // Adjacent squeeze (clip 2 is 600ms, left + right = 800ms)
  const shortXml = `<draft width="1280" height="720"><main><video id="v1" ref="video1"><time material_start="0" duration="600" speed="1"/></video><video id="v2" ref="video2"><time material_start="0" duration="600" speed="1"/></video><video id="v3" ref="video3"><time material_start="0" duration="600" speed="1"/></video></main><multi></multi></draft>`;
  const shortParsed = parseBlueprintDraft({ xml: shortXml, idMap: THREE_ID_MAP, resourceMap: THREE_RES_MAP, draftInfoHash: 'h-short' });
  assert.throws(
    () => planTransitionOperations(shortParsed, [
      { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 400 },
      { type: 'add_transition', leftSegId: 'SEG-2', rightSegId: 'SEG-3', platformResourceId: DIEHUA_ID, durationMs: 400 },
    ]),
    (e) => e.code === 'TRANSITION_DURATION_SQUEEZE',
  );

  // validateOperations 200/201 boundary and numeric ID rejection
  const ops200 = Array.from({ length: 200 }, (_, i) => ({
    type: 'add_transition', leftSegId: `L${i}`, rightSegId: `R${i}`, platformResourceId: DIEHUA_ID, durationMs: 500,
  }));
  assert.equal(validateOperations(ops200).length, 200);
  assert.throws(() => validateOperations([...ops200, ops200[0]]), (e) => e.code === 'INVALID_OPERATIONS');
  assert.throws(() => validateOperations([{ type: 'add_transition', leftSegId: 'a', rightSegId: 'b', platformResourceId: 6724845717472416269, durationMs: 500 }]), (e) => e.code === 'INVALID_OPTIONS');
});

function setupRuntimeFixture({ xml, idMap, resourceMap, mirror = false }) {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r4-rt-'));
  const draftDir = join(root, 'draft');
  const wsDir = join(root, 'ws');
  mkdirSync(draftDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  let draftInfoPath = join(draftDir, 'draft_info.json');
  let rootDraftInfoPath = draftInfoPath;
  if (mirror) {
    const tlDir = join(draftDir, 'Timelines', 'TL-1');
    mkdirSync(tlDir, { recursive: true });
    writeFileSync(join(draftDir, 'Timelines', 'project.json'), JSON.stringify({ main_timeline_id: 'TL-1', timelines: [{ id: 'TL-1' }] }));
    draftInfoPath = join(tlDir, 'draft_info.json');
  }
  writeFileSync(draftInfoPath, '{"initial":true}');
  if (mirror) writeFileSync(rootDraftInfoPath, '{"initial":true}');
  writeFileSync(join(wsDir, 'current_draft.xml'), xml);
  writeFileSync(join(wsDir, 'target_draft.xml'), xml);
  writeFileSync(join(wsDir, 'id_map.json'), JSON.stringify(idMap));
  writeFileSync(join(wsDir, 'resource_map.json'), JSON.stringify(resourceMap));
  writeFileSync(join(wsDir, 'selection_index.txt'), 'manifest=0123456789abcdef0123456789abcdef\n');
  return { root, draftDir, wsDir, draftInfoPath, rootDraftInfoPath };
}

function makeFakeRuntime(fixture, hooks = {}) {
  const calls = [];
  const gateway = {
    async request(domain, op, params) {
      calls.push({ domain, op });
      if (domain === 'draft' && op === 'writeFile') {
        if (hooks.onWriteFile) return hooks.onWriteFile(params);
        writeFileSync(params.path, params.content);
        return { ok: true, result: { accepted: true } };
      }
      return { ok: true, result: { accepted: true } };
    },
    async runEditJob(op, _sessionId, params) {
      calls.push({ domain: 'edit', op, args: params?.args ?? null });
      if (op === 'runLyraCommand') {
        if (hooks.onBind) return hooks.onBind(params);
        const idIdx = params.args.indexOf('--import');
        const reqId = idIdx >= 0 ? params.args[idIdx + 1] : DIEHUA_ID;
        const mapPath = join(fixture.wsDir, 'resource_map.json');
        const curMap = JSON.parse(readFileSync(mapPath, 'utf8'));
        const existing = curMap.find((e) => e.resource_id === reqId);
        const assetId = existing ? existing.asset_id : `transition${curMap.filter((e) => e.type === 'transition').length + 1}`;
        if (!existing) {
          curMap.push({ asset_id: assetId, type: 'transition', resource_id: reqId, lyra_resource: `vimo://${reqId}`, title: reqId === DIEHUA_ID ? '叠化' : '淡入淡出' });
          writeFileSync(mapPath, JSON.stringify(curMap));
        }
        return {
          ok: true,
          revision: 2,
          envelope: {
            err_code: 0,
            result: { persisted: true, resolved_assets: [{ asset_id: assetId, type: 'transition', resource_id: reqId, lyra_resource: `vimo://${reqId}`, title: '叠化' }] },
          },
        };
      }
      if (op === 'applyBlueprintTarget') {
        if (hooks.onApply) return hooks.onApply(params);
        const staged = readFileSync(join(fixture.wsDir, 'target_draft.xml'), 'utf8');
        writeFileSync(join(fixture.wsDir, 'current_draft.xml'), staged);
        return {
          ok: true,
          revision: 2,
          draftSnapshot: { tracks: [{ segments: [{}, {}, {}] }], applied: true },
          envelope: { err_code: 0, result: { segment_count: 3 } },
        };
      }
      return { ok: true, revision: 2, envelope: { err_code: 0, result: {} } };
    },
    async close() {},
  };
  const client = new DraftRuntimeClient({
    gateway,
    workspaceDir: fixture.wsDir,
    ...(hooks.mirrorWriter ? { mirrorWriter: hooks.mirrorWriter } : {}),
  });
  client._health = { ready: true, editOperationProtocol: 'v2' };
  client._session = {
    sessionId: 'sess-r4',
    draftDir: fixture.draftDir,
    draftInfoPath: fixture.draftInfoPath,
    rootDraftInfoPath: fixture.rootDraftInfoPath,
    timelineDraftInfoPath: fixture.draftInfoPath !== fixture.rootDraftInfoPath ? fixture.draftInfoPath : null,
    canonicalSource: fixture.draftInfoPath !== fixture.rootDraftInfoPath ? 'timeline' : 'root',
    timelineId: fixture.draftInfoPath !== fixture.rootDraftInfoPath ? 'TL-1' : null,
    draftRef: 'local://r4-test',
    workspaceDir: fixture.wsDir,
    revision: 1,
    baseRevision: 1,
    segmentCount: 3,
    needsRefresh: false,
    syncedDraftInfoHash: sha256(fixture.draftInfoPath),
  };
  return { client, calls };
}

test('R4 runtime: mixed batch (2 transitions + update_text + update_subtitle) uses 1 bind, 1 apply, 1 write', async () => {
  const xml = `<draft width="1280" height="720"><main>
    <video id="v1" ref="video1"><time material_start="0" duration="3000" speed="1" /></video>
    <video id="v2" ref="video2"><time material_start="0" duration="3000" speed="1" /></video>
    <video id="v3" ref="video3"><time material_start="0" duration="3000" speed="1" /></video>
  </main><multi>
    <text id="t1"><time start="0" duration="3000" /><transform layout="absolute" x="0" y="0.3" /><content><sub text="Old Title" color="#FFFFFF" size="12" /></content></text>
    <subtitle id="s1"><time start="500" duration="1500" /><transform layout="absolute" x="0" y="-0.3" /><content><sub text="Old Sub" color="#FFFFFF" size="10" /></content></subtitle>
  </multi></draft>`;
  const idMap = [...THREE_ID_MAP, { seg_id: 'SEG-T1', xml_id: 't1' }, { seg_id: 'SEG-S1', xml_id: 's1' }];
  const resMap = THREE_RES_MAP.filter((r) => r.type === 'video');
  const fix = setupRuntimeFixture({ xml, idMap, resourceMap: resMap });
  try {
    const { client, calls } = makeFakeRuntime(fix);
    const hash = sha256(fix.draftInfoPath);
    const res = await client.applyBatch([
      { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: hash },
      { type: 'add_transition', leftSegId: 'SEG-2', rightSegId: 'SEG-3', platformResourceId: DIEHUA_ID, durationMs: 500 },
      { type: 'update_text', target: { segId: 'SEG-T1' }, expectedText: 'Old Title', newText: 'New Title' },
      { type: 'update_subtitle', target: { segId: 'SEG-S1' }, expectedText: 'Old Sub', text: 'New Sub' },
    ]);
    assert.equal(res.length, 4);
    assert.equal(res[0].transitionVerified, true);
    assert.equal(res[1].transitionVerified, true);
    assert.equal(res[2].contentVerified, true);
    assert.equal(res[3].contentVerified, true);
    assert.equal(calls.filter((c) => c.op === 'runLyraCommand').length, 1); // deduplicated bind!
    assert.equal(calls.filter((c) => c.op === 'applyBlueprintTarget').length, 1);
    assert.equal(calls.filter((c) => c.op === 'writeFile').length, 1);
  } finally {
    rmSync(fix.root, { recursive: true, force: true });
  }
});

test('R4 fault injection: bind fail, concurrent stale before_apply/before_write, apply err, write timeout, mirror fail', async () => {
  const baseRes = THREE_RES_MAP.filter((r) => r.type === 'video');

  // 1. Bind failure -> 0 apply / 0 write
  {
    const fix = setupRuntimeFixture({ xml: makeThreeClipDraftXml(), idMap: THREE_ID_MAP, resourceMap: baseRes });
    const h0 = sha256(fix.draftInfoPath);
    try {
      const { client, calls } = makeFakeRuntime(fix, {
        onBind: () => ({ ok: true, envelope: { err_code: -100714, err_msg: 'bind fail' } }),
      });
      await assert.rejects(() => client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h0 }), (e) => e.code === 'NATIVE_RESOURCE_BIND_FAILED');
      assert.equal(calls.filter((c) => c.op === 'applyBlueprintTarget' || c.op === 'writeFile').length, 0);
      assert.equal(sha256(fix.draftInfoPath), h0);
    } finally { rmSync(fix.root, { recursive: true, force: true }); }
  }

  // 2. External mutation between bind and before_apply -> DRAFT_STATE_STALE, 0 apply / 0 write
  {
    const fix = setupRuntimeFixture({ xml: makeThreeClipDraftXml(), idMap: THREE_ID_MAP, resourceMap: baseRes });
    try {
      const h0 = sha256(fix.draftInfoPath);
      const { client, calls } = makeFakeRuntime(fix, {
        onBind: (params) => {
          writeFileSync(fix.draftInfoPath, '{"external":"mutated"}');
          const reqId = DIEHUA_ID;
          writeFileSync(join(fix.wsDir, 'resource_map.json'), JSON.stringify([...baseRes, { asset_id: 'transition1', type: 'transition', resource_id: reqId, lyra_resource: `vimo://${reqId}` }]));
          return { ok: true, envelope: { err_code: 0, result: { persisted: true, resolved_assets: [{ asset_id: 'transition1', type: 'transition', resource_id: reqId, lyra_resource: `vimo://${reqId}` }] } } };
        },
      });
      await assert.rejects(() => client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h0 }), (e) => e.code === 'DRAFT_STATE_STALE');
      assert.equal(calls.filter((c) => c.op === 'applyBlueprintTarget' || c.op === 'writeFile').length, 0);
    } finally { rmSync(fix.root, { recursive: true, force: true }); }
  }

  // 3. External mutation between apply and before_write -> DRAFT_STATE_STALE, 0 write
  {
    const fix = setupRuntimeFixture({ xml: makeThreeClipDraftXml(), idMap: THREE_ID_MAP, resourceMap: baseRes });
    try {
      const h0 = sha256(fix.draftInfoPath);
      const { client, calls } = makeFakeRuntime(fix, {
        onApply: () => {
          writeFileSync(fix.draftInfoPath, '{"external":"during_apply"}');
          return { ok: true, revision: 2, draftSnapshot: { tracks: [] }, envelope: { err_code: 0, result: { segment_count: 3 } } };
        },
      });
      await assert.rejects(() => client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h0 }), (e) => e.code === 'DRAFT_STATE_STALE');
      assert.equal(calls.filter((c) => c.op === 'writeFile').length, 0);
    } finally { rmSync(fix.root, { recursive: true, force: true }); }
  }

  // 4. applyBlueprintTarget fails -> 0 write
  {
    const fix = setupRuntimeFixture({ xml: makeThreeClipDraftXml(), idMap: THREE_ID_MAP, resourceMap: baseRes });
    try {
      const h0 = sha256(fix.draftInfoPath);
      const { client, calls } = makeFakeRuntime(fix, {
        onApply: () => ({ ok: false, envelope: { err_code: -1, err_msg: 'apply boom' } }),
      });
      await assert.rejects(() => client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h0 }), (e) => e.code === 'DRAFT_APPLY_FAILED');
      assert.equal(calls.filter((c) => c.op === 'writeFile').length, 0);
    } finally { rmSync(fix.root, { recursive: true, force: true }); }
  }

  // 5. writeFile timeout -> persisted: 'unknown'
  {
    const fix = setupRuntimeFixture({ xml: makeThreeClipDraftXml(), idMap: THREE_ID_MAP, resourceMap: baseRes });
    try {
      const h0 = sha256(fix.draftInfoPath);
      const { client } = makeFakeRuntime(fix, {
        onWriteFile: () => {
          const err = new Error('socket timeout');
          err.code = 'DRAFT_RUNTIME_TIMEOUT';
          throw err;
        },
      });
      await assert.rejects(
        () => client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h0 }),
        (e) => e.code === 'DRAFT_RUNTIME_TIMEOUT' && e.persisted === 'unknown',
      );
    } finally { rmSync(fix.root, { recursive: true, force: true }); }
  }

  // 6. Root mirror failure -> committed warning
  {
    const fix = setupRuntimeFixture({ xml: makeThreeClipDraftXml(), idMap: THREE_ID_MAP, resourceMap: baseRes, mirror: true });
    try {
      const h0 = sha256(fix.draftInfoPath);
      const { client } = makeFakeRuntime(fix, {
        mirrorWriter: () => { throw new Error('EACCES mock mirror failure'); },
      });
      const res = await client.addTransition({ leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: h0 });
      assert.equal(res.commitStats.persisted, true);
      assert.equal(res.commitStats.mirrorStatus, 'failed');
      assert.equal(res.warnings[0].code, 'DRAFT_ROOT_MIRROR_FAILED');
    } finally { rmSync(fix.root, { recursive: true, force: true }); }
  }
});

test('R4 MCP: still 11 tools, 15 operation schemas, and dryRun forwards transition preflight', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r4-mcp-'));
  const draftDir = join(root, 'demo');
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, 'draft_info.json'), '{}');

  const client = {
    async getEditorState() { return { ready: true, projectId: 'other' }; },
    async listProjects() { return { projects: [{ project_id: 'p1', draft_name: 'demo' }], hasMore: false }; },
  };
  const runtimeFactory = () => ({
    async start() {},
    async openDraft() {},
    inspect() {
      return parseBlueprintDraft({ xml: makeThreeClipDraftXml(), idMap: THREE_ID_MAP, resourceMap: THREE_RES_MAP, draftInfoHash: 'h-mcp' });
    },
    async close() {},
  });
  const handle = createMcpHandler({ client, runtimeFactory, workflowOptions: { draftsRoot: root } });
  try {
    const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.equal(listed.result.tools.length, 11);
    const editTool = listed.result.tools.find((t) => t.name === 'jianying_edit_task');
    assert.equal(editTool.inputSchema.properties.operations.items.oneOf.length, 15);
    const opTypes = editTool.inputSchema.properties.operations.items.oneOf.map((s) => s.properties.type.const);
    assert.ok(opTypes.includes('add_transition'));
    assert.ok(opTypes.includes('update_transition'));
    assert.ok(opTypes.includes('remove_transition'));

    const dry = await handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'jianying_edit_task',
        arguments: {
          projectId: 'p1',
          dryRun: true,
          operations: [
            { type: 'add_transition', leftSegId: 'SEG-1', rightSegId: 'SEG-2', platformResourceId: DIEHUA_ID, durationMs: 500, expectedStateHash: 'h-mcp' },
          ],
        },
      },
    });
    assert.equal(dry.result.isError, undefined);
    const body = JSON.parse(dry.result.content[0].text);
    assert.equal(body.dryRun, true);
    assert.equal(body.transitionPlan.requiredResources.length, 1);
    assert.equal(body.commitStats.writeAttempts, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
