// R6-C/D archive restore planner, idempotent resumable 5-stage restorer, and
// post-restore independence auditor. Never reuses source projectId, old paths,
// old workspaces, or archive temp paths after completion.

import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { BlueprintKitError } from './errors.mjs';
import { verifyArchive } from './archive-verify.mjs';
import { convertSliderParamsToPanel } from './visual-effects.mjs';
import { NativeBridgeClient } from './native-bridge.mjs';
import { DraftRuntimeClient } from './draft-runtime.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

async function hashFile(absPath) {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    const rs = createReadStream(absPath);
    rs.on('data', (c) => h.update(c));
    rs.on('end', () => res(h.digest('hex')));
    rs.on('error', rej);
  });
}

async function copyFileVerified(srcPath, destPath, expectedSha256) {
  mkdirSync(join(destPath, '..'), { recursive: true });
  await new Promise((res, rej) => {
    const h = createHash('sha256');
    const rs = createReadStream(srcPath);
    const ws = createWriteStream(destPath, { flags: 'w' });
    rs.on('data', (c) => h.update(c));
    rs.on('error', (e) => { ws.destroy(); rej(e); });
    ws.on('error', (e) => { rs.destroy(); rej(e); });
    ws.on('finish', () => {
      const actual = h.digest('hex');
      if (actual !== expectedSha256) {
        rej(fail('RESTORE_MEDIA_HASH_MISMATCH', `Copied managed media SHA-256 mismatch for ${destPath} (expected ${expectedSha256}, got ${actual})`));
      } else {
        res();
      }
    });
    rs.pipe(ws);
  });
}

function getAvailableBytes(dirPath) {
  let probe = resolve(dirPath);
  while (!existsSync(probe)) {
    const parent = resolve(probe, '..');
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const sf = statfsSync(probe);
    return Number(sf.bavail) * Number(sf.bsize);
  } catch {
    return null;
  }
}

function isInsideDir(targetPath, rootDir) {
  const realT = realpathSync(resolve(targetPath));
  const realR = realpathSync(resolve(rootDir));
  const rel = relative(realR, realT);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

function readJournal(journalPath) {
  if (!existsSync(journalPath)) return null;
  try { return JSON.parse(readFileSync(journalPath, 'utf8')); }
  catch { return null; }
}

function writeJournal(journalPath, data) {
  mkdirSync(join(journalPath, '..'), { recursive: true });
  writeFileSync(journalPath, `${JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
}

/**
 * Strictly read-only restore preflight (dryRun: true).
 * Never creates drafts, copies media, or switches JianYing UI.
 */
export async function planRestore({
  archiveDir,
  newProjectName,
  managedMediaDir,
  draftsRoot = null,
  bridge = null,
} = {}) {
  const verification = await verifyArchive(archiveDir);
  const blockReasons = [];
  if (!verification.valid) {
    blockReasons.push(...verification.errors.map((e) => `${e.code}: ${e.message}`));
  }
  if (!newProjectName || typeof newProjectName !== 'string' || !newProjectName.trim()) {
    blockReasons.push('INVALID_OPTIONS: newProjectName is required');
  }
  if (!managedMediaDir || typeof managedMediaDir !== 'string' || !managedMediaDir.trim()) {
    blockReasons.push('INVALID_OPTIONS: managedMediaDir is required');
  }
  const absMediaDir = managedMediaDir ? resolve(managedMediaDir) : null;
  const requiredSpaceBytes = (verification.manifest?.summary?.uniquePhysicalBytes ?? 0) + 2 * 1024 * 1024;
  const availableBytes = absMediaDir ? getAvailableBytes(absMediaDir) : null;
  if (availableBytes !== null && availableBytes < requiredSpaceBytes) {
    blockReasons.push(`INSUFFICIENT_SPACE: need ~${requiredSpaceBytes}B, available ${availableBytes}B`);
  }

  // Check target project name collision against draftsRoot and/or bridge.listProjects
  let nameCollision = false;
  if (newProjectName && draftsRoot && existsSync(join(draftsRoot, newProjectName))) {
    nameCollision = true;
    blockReasons.push(`TARGET_NAME_EXISTS: Draft folder "${newProjectName}" already exists in ${draftsRoot}`);
  }
  if (newProjectName && bridge && typeof bridge.listProjects === 'function') {
    try {
      const lp = await bridge.listProjects({ query: newProjectName, pageSize: 20 });
      const items = lp?.projects || lp?.items || [];
      if (items.some((p) => (p.name || p.draft_name || p.title) === newProjectName)) {
        nameCollision = true;
        blockReasons.push(`TARGET_NAME_EXISTS: Project "${newProjectName}" already exists in JianYing`);
      }
    } catch { /* bridge offline or unsupported */ }
  }

  const spec = verification.rebuildSpec;
  return {
    dryRun: true,
    restoreMode: 'supported_subset_rebuild',
    executable: blockReasons.length === 0,
    archiveDir: verification.archiveDir,
    archiveId: verification.archiveId,
    manifestSha256: verification.manifestSha256,
    newProjectName: newProjectName ?? null,
    managedMediaDir: absMediaDir,
    nameCollision,
    verificationValid: verification.valid,
    offlineReady: verification.offlineReady,
    requiredSpaceBytes,
    availableBytes,
    mediaCount: verification.mediaCount,
    segmentCount: spec?.segments?.length ?? 0,
    platformDependencies: verification.externalDependencies?.platformResources || [],
    fontDependencies: verification.externalDependencies?.fonts || [],
    unsupportedItems: verification.unsupportedItems || [],
    blockReasons,
  };
}

/**
 * Execute (or safely resume) a 5-stage archive restore into a BRAND-NEW independent
 * JianYing project with managed local media.
 */
export async function restoreArchive({
  archiveDir,
  newProjectName,
  managedMediaDir,
  requestId = null,
  expectedManifestSha256 = null,
  draftsRoot = null,
  resolveDraftDirFn,
  bridge = null,
  runtimeFactory = null,
  runtimeOptions = {},
  faultInject = null,
} = {}) {
  const absArchive = resolve(archiveDir);
  const absMediaDir = resolve(managedMediaDir);
  const reqId = requestId || randomUUID();
  const journalPath = join(absMediaDir, '.restore-journal.json');
  const existingJournal = readJournal(journalPath);

  const verification = await verifyArchive(absArchive);
  if (!verification.valid) {
    throw fail('ARCHIVE_INVALID', `Cannot restore invalid archive: ${verification.errors.map((e) => e.code).join(', ')}`, {
      errors: verification.errors,
    });
  }
  if (expectedManifestSha256 && verification.manifestSha256 !== expectedManifestSha256) {
    throw fail('ARCHIVE_MANIFEST_MISMATCH', `Archive manifestSha256 (${verification.manifestSha256}) does not match expected (${expectedManifestSha256})`);
  }
  if (!newProjectName || typeof newProjectName !== 'string' || !newProjectName.trim()) {
    throw fail('INVALID_OPTIONS', 'newProjectName is required');
  }

  // Resume check: same requestId & archive manifest MUST reuse existing target projectId (NEVER duplicate!)
  const isResumingSameRequest = Boolean(
    existingJournal
    && existingJournal.requestId === reqId
    && existingJournal.manifestSha256 === verification.manifestSha256
  );

  const bridgeClient = bridge || new NativeBridgeClient();
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const manifest = verification.manifest;
  const spec = verification.rebuildSpec;

  if (!isResumingSameRequest) {
    const pre = await planRestore({ archiveDir: absArchive, newProjectName, managedMediaDir: absMediaDir, draftsRoot, bridge: bridgeClient });
    if (!pre.executable) {
      throw fail('RESTORE_BLOCKED', `Restore preflight blocked: ${pre.blockReasons.join('; ')}`, { blockReasons: pre.blockReasons });
    }
  }

  const journal = isResumingSameRequest ? existingJournal : {
    requestId: reqId,
    archiveId: manifest.archiveId,
    manifestSha256: verification.manifestSha256,
    sourceProjectId: manifest.sourceProvenance?.projectId ?? null,
    newProjectName,
    managedMediaDir: absMediaDir,
    stage: 'init',
    completedStages: [],
    managedMediaBySha: {},
    targetProjectId: null,
    targetDraftDir: null,
    sourceToTargetSegId: {},
  };
  writeJournal(journalPath, journal);

  // Stage 1: copy media from archive into permanent managedMediaDir
  journal.stage = 'stage_media';
  writeJournal(journalPath, journal);
  mkdirSync(absMediaDir, { recursive: true });
  const managedBySha = { ...(journal.managedMediaBySha || {}) };

  for (const m of manifest.media || []) {
    const srcAbs = join(absArchive, m.relativePath);
    const safeFile = basename(m.safeDisplayName || `${m.sha256.slice(0, 8)}${m.ext || ''}`).replace(/[\/\\:\0]+/g, '_');
    const destAbs = join(absMediaDir, m.sha256.slice(0, 8), safeFile);
    let alreadyGood = false;
    if (existsSync(destAbs)) {
      const actualSha = await hashFile(destAbs);
      if (actualSha === m.sha256) alreadyGood = true;
    }
    if (!alreadyGood) {
      await copyFileVerified(srcAbs, destAbs, m.sha256);
    }
    managedBySha[m.sha256] = {
      sha256: m.sha256,
      managedPath: destAbs,
      safeDisplayName: safeFile,
      normalizedKind: m.normalizedKind,
      expectedBytes: m.size,
    };
  }
  journal.managedMediaBySha = managedBySha;
  if (!journal.completedStages.includes('stage_media')) journal.completedStages.push('stage_media');
  writeJournal(journalPath, journal);

  if (faultInject?.failAfterStage === 'stage_media') {
    throw fail('RESTORE_INTERRUPTED', 'Injected interruption after stage_media', { stage: 'stage_media', journalPath, requestId: reqId, persisted: false });
  }

  // Stage 2: create brand-new independent target draft (skip if resuming and targetProjectId already exists!)
  journal.stage = 'create_target_draft';
  if (!journal.targetProjectId) {
    const created = await bridgeClient.createDraft({ name: newProjectName });
    const newPid = created.projectId || created.draftId || created.raw?.project_id;
    if (!newPid || newPid === manifest.sourceProvenance?.projectId) {
      throw fail('RESTORE_TARGET_IDENTITY_INVALID', `Created target projectId (${newPid}) is invalid or equals source projectId`);
    }
    const targetDir = resolveDraftDirFn
      ? await resolveDraftDirFn({ projectId: newPid, bridge: bridgeClient, draftsRoot })
      : (created.draftDir || (draftsRoot ? join(draftsRoot, newProjectName) : null));
    if (!targetDir) {
      throw fail('DRAFT_DIRECTORY_UNRESOLVED', `Cannot resolve target draft directory for ${newPid}`);
    }
    journal.targetProjectId = newPid;
    journal.targetDraftDir = targetDir;
  }
  if (!journal.completedStages.includes('create_target_draft')) journal.completedStages.push('create_target_draft');
  writeJournal(journalPath, journal);

  if (faultInject?.failAfterStage === 'create_target_draft') {
    throw fail('RESTORE_INTERRUPTED', 'Injected interruption after create_target_draft', {
      stage: 'create_target_draft', journalPath, requestId: reqId,
      targetProjectId: journal.targetProjectId, targetDraftDir: journal.targetDraftDir, persisted: true,
    });
  }

  // Fresh isolated workspace per restored draft
  const rt = makeRuntime({ ...runtimeOptions });
  const sourceToTargetSegId = { ...(journal.sourceToTargetSegId || {}) };
  let stage4Warnings = [];
  let independentAudit = null;

  try {
    if (rt.start) await rt.start();
    await rt.openDraft({ draftDir: journal.targetDraftDir });

    // Always inspect actual target draft on disk (NEVER trust journal alone!)
    let curInsp = rt.inspect({ projectId: journal.targetProjectId });

    // Stage 3: rebuild main & multi tracks + native subtitles (only if target is still empty!)
    journal.stage = 'rebuild_main_and_multi';
    if (!journal.completedStages.includes('rebuild_main_and_multi') && (curInsp.segments || []).length === 0) {
      if (spec.timebase?.verified && spec.timebase.fraction && spec.timebase.fraction !== '30/1' && typeof rt.setProjectConfig === 'function') {
        await rt.setProjectConfig({ fps: `${spec.timebase.fps}fps` });
      }
      const ops = [];
      if (spec.canvas?.width && spec.canvas?.height) {
        ops.push({ type: 'set_canvas', width: spec.canvas.width, height: spec.canvas.height });
      }
      const mainSegs = (spec.segments || []).filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
      let startIdx = 0;
      if (mainSegs.length > 0 && mainSegs[0].type === 'video' && (curInsp.segments || []).length === 0 && typeof rt.addVideo === 'function') {
        const s0 = mainSegs[0];
        const mp0 = managedBySha[s0.mediaSha256]?.managedPath;
        if (!mp0) throw fail('RESTORE_MEDIA_MISSING', `Managed media missing for main segment ${s0.sourceSegId} (${s0.mediaSha256})`);
        await rt.addVideo({
          path: mp0,
          ...(s0.materialStartMs > 0 ? { materialStartMs: s0.materialStartMs } : {}),
          ...(s0.durationMs ? { durationMs: s0.durationMs } : {}),
        });
        startIdx = 1;
      }
      for (let i = startIdx; i < mainSegs.length; i++) {
        const s = mainSegs[i];
        const mp = managedBySha[s.mediaSha256]?.managedPath;
        if (!mp) throw fail('RESTORE_MEDIA_MISSING', `Managed media missing for main segment ${s.sourceSegId} (${s.mediaSha256})`);
        if (s.type === 'video') {
          ops.push({
            type: 'add_video', path: mp,
            ...(s.materialStartMs > 0 ? { materialStartMs: s.materialStartMs } : {}),
            ...(s.durationMs ? { durationMs: s.durationMs } : {}),
          });
        } else if (s.type === 'image') {
          ops.push({ type: 'add_image', path: mp, startMs: s.startMs ?? 0, durationMs: s.durationMs ?? 3000 });
        }
      }
      const multiMedia = (spec.segments || []).filter((s) => s.container === 'multi' && (s.type === 'image' || s.type === 'audio' || s.type === 'sound'));
      for (const s of multiMedia) {
        const mp = managedBySha[s.mediaSha256]?.managedPath;
        if (!mp) continue;
        if (s.type === 'image') {
          ops.push({ type: 'add_image', path: mp, startMs: s.startMs ?? 0, durationMs: s.durationMs ?? 3000 });
        } else if (s.type === 'audio' || s.type === 'sound') {
          ops.push({
            type: 'add_audio', path: mp,
            startMs: s.startMs ?? 0,
            ...(s.durationMs ? { durationMs: s.durationMs } : {}),
            ...(s.materialStartMs > 0 ? { materialStartMs: s.materialStartMs } : {}),
            ...(s.volume !== null && s.volume !== undefined ? { volume: s.volume } : {}),
            ...(s.fade?.inMs ? { fadeInMs: s.fade.inMs } : {}),
            ...(s.fade?.outMs ? { fadeOutMs: s.fade.outMs } : {}),
            ...(Array.isArray(s.keyframes) && s.keyframes.length > 0
              ? { keyframes: s.keyframes.filter((k) => k.timeMs !== null && k.volume !== null).map((k) => ({ timeMs: k.timeMs, volume: k.volume })) }
              : {}),
          });
        }
      }
      const parseAbsCoord = (rawVal, pctVal) => {
        if (typeof rawVal === 'number' && Number.isFinite(rawVal)) return rawVal;
        if (typeof rawVal === 'string' && rawVal.trim() !== '' && Number.isFinite(Number(rawVal))) return Number(rawVal);
        if (typeof pctVal === 'string') {
          const m = /^(-?\d+(?:\.\d+)?)%$/.exec(pctVal.trim());
          if (m) return Number((Number(m[1]) / 50).toFixed(6));
        }
        return undefined;
      };
      const multiTexts = (spec.segments || []).filter((s) => s.container === 'multi' && s.type === 'text');
      for (const t of multiTexts) {
        const sub0 = t.subs?.[0] || {};
        const tr = t.transform || {};
        const absX = parseAbsCoord(tr.x, tr.offset_x);
        const absY = parseAbsCoord(tr.y, tr.offset_y);
        const scaleVal = typeof tr.scale === 'number' ? tr.scale : (typeof tr.scale === 'string' && tr.scale.trim() !== '' && Number.isFinite(Number(tr.scale)) ? Number(tr.scale) : undefined);
        const rotVal = typeof tr.rotation === 'number' ? tr.rotation : (typeof tr.rotation === 'string' && tr.rotation.trim() !== '' && Number.isFinite(Number(tr.rotation)) ? Number(tr.rotation) : undefined);
        ops.push({
          type: 'add_text',
          text: t.text ?? '',
          startMs: t.startMs ?? 0,
          durationMs: t.durationMs ?? 3000,
          ...(sub0.size ? { size: sub0.size } : {}),
          ...(sub0.color ? { color: sub0.color } : {}),
          ...(sub0.bold !== null && sub0.bold !== undefined ? { bold: Boolean(sub0.bold) } : {}),
          ...(absX !== undefined ? { x: absX } : {}),
          ...(absY !== undefined ? { y: absY } : {}),
          ...(scaleVal !== undefined ? { scale: scaleVal } : {}),
          ...(rotVal !== undefined ? { rotation: rotVal } : {}),
        });
      }
      // Execute base ops in batches of <= 20 to avoid overwhelming native command runner
      for (let i = 0; i < ops.length; i += 20) {
        await rt.applyBatch(ops.slice(i, i + 20));
      }

      // Now add native <subtitle> cues in a separate batch (main track is now seeded!)
      const subSegs = (spec.segments || []).filter((s) => s.type === 'subtitle').sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
      if (subSegs.length > 0) {
        const hSub = rt.inspect({ projectId: journal.targetProjectId }).state.stateHash;
        const firstSub = subSegs[0]?.subs?.[0] || subSegs[0]?.style || null;
        const subStyle = firstSub ? {
          ...(typeof firstSub.size === 'number' ? { size: firstSub.size } : {}),
          ...(typeof firstSub.color === 'string' && firstSub.color ? { color: firstSub.color } : {}),
          ...(typeof firstSub.bold === 'boolean' ? { bold: firstSub.bold } : {}),
        } : null;
        await rt.applyBatch([{
          type: 'import_subtitles',
          cues: subSegs.map((s) => ({ startMs: s.startMs, endMs: s.endMs, text: s.text ?? '' })),
          ...(subStyle && Object.keys(subStyle).length > 0 ? { style: subStyle } : {}),
          allowOverlap: true,
          expectedStateHash: hSub,
        }]);
      }

      // Build deterministic sourceSegId -> targetSegId map
      curInsp = rt.inspect({ projectId: journal.targetProjectId });
      const tgtMain = curInsp.segments.filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
      mainSegs.forEach((src, i) => {
        if (tgtMain[i]?.segId && src.sourceSegId) sourceToTargetSegId[src.sourceSegId] = tgtMain[i].segId;
      });
      const tgtSubs = curInsp.segments.filter((s) => s.type === 'subtitle').sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
      subSegs.forEach((src, i) => {
        if (tgtSubs[i]?.segId && src.sourceSegId) sourceToTargetSegId[src.sourceSegId] = tgtSubs[i].segId;
      });
      journal.sourceToTargetSegId = sourceToTargetSegId;
      journal.completedStages.push('rebuild_main_and_multi');
      writeJournal(journalPath, journal);
    } else if (!journal.completedStages.includes('rebuild_main_and_multi')) {
      // Target already has segments from an earlier interrupted attempt: rebuild segId map without duplicating!
      const mainSegs = (spec.segments || []).filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
      const tgtMain = curInsp.segments.filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
      mainSegs.forEach((src, i) => {
        if (tgtMain[i]?.segId && src.sourceSegId) sourceToTargetSegId[src.sourceSegId] = tgtMain[i].segId;
      });
      journal.sourceToTargetSegId = sourceToTargetSegId;
      journal.completedStages.push('rebuild_main_and_multi');
      writeJournal(journalPath, journal);
    }

    if (faultInject?.failAfterStage === 'rebuild_main_and_multi') {
      throw fail('RESTORE_INTERRUPTED', 'Injected interruption after rebuild_main_and_multi', {
        stage: 'rebuild_main_and_multi', journalPath, requestId: reqId,
        targetProjectId: journal.targetProjectId, targetDraftDir: journal.targetDraftDir, persisted: true,
      });
    }

    // Stage 4: rebind platform resources & apply adjust / filter / effect / transition in 1 guarded batch
    journal.stage = 'rebind_and_apply_effects';
    if (!journal.completedStages.includes('rebind_and_apply_effects')) {
      curInsp = rt.inspect({ projectId: journal.targetProjectId });
      const hash4 = curInsp.state.stateHash;
      const fxOps = [];
      const mainSegs = (spec.segments || []).filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
      for (let i = 0; i < mainSegs.length; i++) {
        const s = mainSegs[i];
        const tgtSegId = sourceToTargetSegId[s.sourceSegId] || curInsp.segments.filter((x) => x.container === 'main').sort((a, b) => a.order - b.order)[i]?.segId;
        if (!tgtSegId) continue;

        if (s.adjust?.present && s.adjust.explicit && Object.keys(s.adjust.explicit).length > 0) {
          fxOps.push({ type: 'set_adjustments', segIds: [tgtSegId], patch: s.adjust.explicit, expectedStateHash: hash4 });
        }
        for (const f of s.localFilters || []) {
          if (!f.platformResourceId) continue;
          fxOps.push({
            type: 'add_filter', scope: 'clip', hostSegId: tgtSegId,
            platformResourceId: f.platformResourceId, keyword: f.title || '',
            intensity: f.intensity ?? 100, expectedStateHash: hash4,
          });
        }
        for (const e of s.localEffects || []) {
          if (!e.platformResourceId) continue;
          let panelSliders = e.sliderParams || {};
          if (e.sliderValueUnit === 'engine' && Object.keys(e.rawSliderParams || {}).length > 0) {
            panelSliders = convertSliderParamsToPanel(e.rawSliderParams, 'engine', e.declaredSliderParams || [], { resourceId: e.platformResourceId });
          }
          fxOps.push({
            type: 'add_effect', scope: 'clip', hostSegId: tgtSegId,
            platformResourceId: e.platformResourceId, keyword: e.title || '',
            ...(e.startMs !== undefined && e.durationMs !== undefined ? { startMs: e.startMs, durationMs: e.durationMs } : {}),
            ...(Object.keys(panelSliders).length > 0 ? { sliderParams: panelSliders } : {}),
            expectedStateHash: hash4,
          });
        }
        if (s.transition?.platformResourceId && i + 1 < mainSegs.length) {
          const rightSegId = sourceToTargetSegId[mainSegs[i + 1].sourceSegId] || curInsp.segments.filter((x) => x.container === 'main').sort((a, b) => a.order - b.order)[i + 1]?.segId;
          if (rightSegId) {
            fxOps.push({
              type: 'add_transition', leftSegId: tgtSegId, rightSegId,
              platformResourceId: s.transition.platformResourceId, keyword: s.transition.title || '',
              durationMs: Math.round(s.transition.durationMs || 500),
              expectedStateHash: hash4,
            });
          }
        }
      }
      for (const f of spec.standaloneFilters || []) {
        if (!f.platformResourceId) continue;
        fxOps.push({
          type: 'add_filter', scope: 'range', startMs: Math.round(f.startMs ?? 0), durationMs: Math.round(f.durationMs ?? 1000),
          platformResourceId: f.platformResourceId, keyword: f.title || '', intensity: f.intensity ?? 100, expectedStateHash: hash4,
        });
      }
      for (const e of spec.standaloneEffects || []) {
        if (!e.platformResourceId) continue;
        if (e.applyType === 'main') {
          stage4Warnings.push({ code: 'STANDALONE_MAIN_EFFECT_SKIPPED', platformResourceId: e.platformResourceId, message: 'Skipped standalone apply_type="main" effect (JianYing 12.1 forces global); convert to clip-local effects.' });
          continue;
        }
        let panelSliders = e.sliderParams || {};
        if (e.sliderValueUnit === 'engine' && Object.keys(e.rawSliderParams || {}).length > 0) {
          panelSliders = convertSliderParamsToPanel(e.rawSliderParams, 'engine', e.declaredSliderParams || [], { resourceId: e.platformResourceId });
        }
        fxOps.push({
          type: 'add_effect', scope: 'range', startMs: Math.round(e.startMs ?? 0), durationMs: Math.round(e.durationMs ?? 1000),
          applyType: 'global', platformResourceId: e.platformResourceId, keyword: e.title || '',
          ...(Object.keys(panelSliders).length > 0 ? { sliderParams: panelSliders } : {}),
          expectedStateHash: hash4,
        });
      }
      if (fxOps.length > 0) {
        await rt.applyBatch(fxOps);
      }
      journal.completedStages.push('rebind_and_apply_effects');
      writeJournal(journalPath, journal);
    }

    // Stage 5: independence audit (verify ALL active local media reside strictly inside managedMediaDir!)
    journal.stage = 'audit_independence';
    const finalInv = rt.inspectMaterials({ projectId: journal.targetProjectId });
    const oldPathsSet = new Set(manifest.sourceProvenance?.nonAuthoritativeOriginalPaths || []);
    const leakingPaths = [];
    let verifiedManagedCount = 0;
    for (const f of finalInv.files || []) {
      const fp = f.canonicalPath || f.originalPaths?.[0];
      if (!fp) continue;
      const insideManaged = isInsideDir(fp, absMediaDir);
      const insideArchive = existsSync(absArchive) && isInsideDir(fp, absArchive);
      const isOldPath = oldPathsSet.has(fp) || (f.originalPaths || []).some((op) => oldPathsSet.has(op));
      const isSymlink = (() => { try { return lstatSync(fp).isSymbolicLink(); } catch { return false; } })();
      if (!insideManaged || insideArchive || isOldPath || isSymlink) {
        leakingPaths.push({ path: fp, insideManaged, insideArchive, isOldPath, isSymlink });
      } else {
        verifiedManagedCount += 1;
      }
    }
    independentAudit = {
      passed: leakingPaths.length === 0,
      managedMediaDir: absMediaDir,
      verifiedManagedFileCount: verifiedManagedCount,
      leakingOldPathCount: leakingPaths.length,
      leakingPaths,
    };
    journal.stage = 'completed';
    if (!journal.completedStages.includes('audit_independence')) journal.completedStages.push('audit_independence');
    journal.independentAudit = independentAudit;
    writeJournal(journalPath, journal);

    const receipt = {
      ok: leakingPaths.length === 0,
      requestId: reqId,
      resumed: isResumingSameRequest,
      restoreMode: 'supported_subset_rebuild',
      archiveId: manifest.archiveId,
      sourceProjectId: manifest.sourceProvenance?.projectId ?? null,
      targetProjectId: journal.targetProjectId,
      targetDraftDir: journal.targetDraftDir,
      managedMediaDir: absMediaDir,
      sourceToTargetSegId,
      completedStages: journal.completedStages,
      independentAudit,
      warnings: stage4Warnings,
      finalStateHash: finalInv.state?.stateHash ?? null,
      persisted: true,
    };
    writeFileSync(join(absMediaDir, 'restore-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    return receipt;
  } finally {
    if (rt.close) { try { await rt.close(); } catch { /* ignore */ } }
  }
}
