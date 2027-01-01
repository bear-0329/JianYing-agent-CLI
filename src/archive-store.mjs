// R6-B atomic, verifiable, versioned directory archive writer.
// Streams referenced media once into media/<sha8>/<sha256><ext>, checks SHA-256 before
// and after copy, stages in a same-volume temp directory, writes COMPLETE last,
// and atomically publishes via rename. Supports safe checkpointed resume on temp dir.

import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { BlueprintKitError } from './errors.mjs';
import { serializeSrt } from './subtitle-srt.mjs';
import { ARCHIVE_SCHEMA_VERSION, verifyArchive } from './archive-verify.mjs';
import { buildRebuildSpec } from './archive-plan.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

function sanitizeSlug(name) {
  return String(name || 'project').replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'project';
}

function redactSignedUrls(obj) {
  const s = JSON.stringify(obj);
  return JSON.parse(s.replace(/([?&])(x-signature|x-expires|signature|token)=[^"&\\]+/gi, '$1$2=[redacted]'));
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

async function copyAndHashStream(srcPath, destPath) {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    let bytes = 0;
    const rs = createReadStream(srcPath);
    const ws = createWriteStream(destPath, { flags: 'w' });
    rs.on('data', (c) => { bytes += c.length; h.update(c); });
    rs.on('error', (e) => { ws.destroy(); rej(e); });
    ws.on('error', (e) => { rs.destroy(); rej(e); });
    ws.on('finish', () => res({ bytes, sha256: h.digest('hex') }));
    rs.pipe(ws);
  });
}

function collectFilesForChecksum(rootDir) {
  const list = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, ent.name);
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      if (rel === 'checksums/sha256sums.json' || rel === 'COMPLETE') continue;
      const lst = lstatSync(full);
      if (lst.isDirectory()) walk(full);
      else if (lst.isFile()) list.push({ rel, full, size: lst.size });
    }
  };
  walk(rootDir);
  return list;
}

/**
 * Create a portable, self-contained directory archive package.
 * Never modifies the source draft or source media, and never overwrites an existing archive.
 */
export async function createArchiveFromSnapshot({
  plan,
  parsed,
  inventory,
  destParentDir,
  archiveId = null,
  parentArchiveId = null,
  projectName = null,
  appVersion = '12.0.13780 (12.1.7-beta1)',
  toolVersion = '0.5.0',
  expectedStateHash = null,
  resumeTempDir = null,
  readSourceStateHash = null,
  faultInject = null,
} = {}) {
  if (!plan || !parsed || !inventory) {
    throw fail('INVALID_OPTIONS', 'plan, parsed, and inventory are required');
  }
  if (plan.mode !== 'deep') {
    throw fail('INVALID_OPTIONS', 'createArchive requires a mode:"deep" plan with verified SHA-256 fingerprints');
  }
  if (!plan.executable) {
    throw fail('ARCHIVE_BLOCKED', `Archive plan is blocked: ${(plan.blockReasons || []).join('; ')}`, { blockReasons: plan.blockReasons });
  }
  if (!expectedStateHash || typeof expectedStateHash !== 'string' || !expectedStateHash.trim()) {
    throw fail('DRAFT_STATE_HASH_REQUIRED', 'expectedStateHash is required for createArchive');
  }
  if (plan.stateHash && expectedStateHash !== plan.stateHash) {
    throw fail('DRAFT_STATE_STALE', `expectedStateHash (${expectedStateHash}) does not match plan.stateHash (${plan.stateHash})`);
  }
  if (typeof destParentDir !== 'string' || !destParentDir.trim()) {
    throw fail('INVALID_OPTIONS', 'destParentDir is required');
  }

  const startedAt = Date.now();
  const absDestParent = resolve(destParentDir);
  mkdirSync(absDestParent, { recursive: true });

  const finalArchiveId = archiveId || `v-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${randomUUID().slice(0, 6)}`;
  const slug = sanitizeSlug(projectName || basename(plan.draftDir || 'draft'));
  const finalDir = join(absDestParent, `${slug}--${finalArchiveId}`);
  if (existsSync(finalDir)) {
    throw fail('ARCHIVE_DEST_EXISTS', `Destination archive directory already exists: ${finalDir}`, { finalDir });
  }

  const tempDir = resumeTempDir ? resolve(resumeTempDir) : join(absDestParent, `.tmp-archive-${finalArchiveId}-${randomUUID().slice(0, 6)}`);
  mkdirSync(join(tempDir, 'project', 'native-backup'), { recursive: true });
  mkdirSync(join(tempDir, 'media'), { recursive: true });
  mkdirSync(join(tempDir, 'metadata'), { recursive: true });
  mkdirSync(join(tempDir, 'subtitles'), { recursive: true });
  mkdirSync(join(tempDir, 'checksums'), { recursive: true });

  const copiedEntities = [];
  const mediaByAssetRef = new Map();
  let reusedCount = 0;

  try {
    // 1. Stream-copy each unique referenced media entity once (with pre/post hash check)
    for (let idx = 0; idx < (plan.mediaEntities || []).length; idx++) {
      const entity = plan.mediaEntities[idx];
      if (faultInject?.failOnMediaIndex === idx) {
        throw fail('ARCHIVE_COPY_INTERRUPTED', `Injected copy interruption at media[${idx}]`, { tempDir, copiedCount: copiedEntities.length });
      }
      const srcPath = entity.canonicalPaths?.[0] || entity.originalPaths?.[0];
      if (!srcPath || !existsSync(srcPath)) {
        throw fail('ARCHIVE_SOURCE_MEDIA_MISSING', `Source media disappeared before copy: ${srcPath}`, { sha256: entity.sha256 });
      }
      const realSrc = realpathSync(srcPath);
      const destRel = entity.relativePath;
      const destAbs = join(tempDir, destRel);
      mkdirSync(join(destAbs, '..'), { recursive: true });

      // Resume optimization: reuse already-copied complete file in tempDir if hash matches
      let copyOk = false;
      if (existsSync(destAbs)) {
        const existingSt = statSync(destAbs);
        if (existingSt.size === entity.size && (await hashFile(destAbs)) === entity.sha256) {
          copyOk = true;
          reusedCount += 1;
        }
      }
      if (!copyOk) {
        const srcStatBefore = statSync(realSrc);
        if (srcStatBefore.size !== entity.size) {
          throw fail('ARCHIVE_SOURCE_CHANGED', `Source media size changed before copy: ${srcPath}`, { expectedSize: entity.size, actualSize: srcStatBefore.size });
        }
        const copied = await copyAndHashStream(realSrc, destAbs);
        const srcStatAfter = statSync(realSrc);
        if (copied.sha256 !== entity.sha256 || copied.bytes !== entity.size || srcStatAfter.size !== srcStatBefore.size || srcStatAfter.mtimeMs !== srcStatBefore.mtimeMs) {
          rmSync(destAbs, { force: true });
          throw fail('ARCHIVE_SOURCE_CHANGED', `Source media mutated during copy: ${srcPath}`, {
            expectedSha256: entity.sha256, actualSha256: copied.sha256,
          });
        }
      }
      copiedEntities.push({
        sha256: entity.sha256,
        relativePath: destRel,
        size: entity.size,
        ext: entity.ext,
        safeDisplayName: entity.safeDisplayName,
        normalizedKind: entity.normalizedKind,
        hadSymlinkSource: Boolean(entity.hadSymlinkSource),
        assetRefs: entity.assetRefs,
        usageCount: (entity.usages || []).length,
        segmentIds: entity.segmentIds,
        probe: entity.probe ?? null,
        sourceProvenance: {
          nonAuthoritativeOriginalPaths: entity.originalPaths,
        },
      });
      for (const ref of entity.assetRefs || []) {
        mediaByAssetRef.set(ref, entity);
      }
    }

    // 2. Copy read-only native backup files (draft_info.json + Timelines/project.json if present)
    const nativeBackupFiles = [];
    if (plan.canonicalDraftInfoPath && existsSync(plan.canonicalDraftInfoPath)) {
      const destMain = join(tempDir, 'project', 'native-backup', 'canonical-draft_info.json');
      await copyAndHashStream(plan.canonicalDraftInfoPath, destMain);
      nativeBackupFiles.push('project/native-backup/canonical-draft_info.json');
    }
    const rootInfo = plan.draftDir ? join(plan.draftDir, 'draft_info.json') : null;
    if (rootInfo && existsSync(rootInfo) && resolve(rootInfo) !== resolve(plan.canonicalDraftInfoPath || '')) {
      await copyAndHashStream(rootInfo, join(tempDir, 'project', 'native-backup', 'root-draft_info.json'));
      nativeBackupFiles.push('project/native-backup/root-draft_info.json');
    }
    const tlProj = plan.draftDir ? join(plan.draftDir, 'Timelines', 'project.json') : null;
    if (tlProj && existsSync(tlProj)) {
      await copyAndHashStream(tlProj, join(tempDir, 'project', 'native-backup', 'Timelines-project.json'));
      nativeBackupFiles.push('project/native-backup/Timelines-project.json');
    }

    // 3. Build portable rebuild-spec.json
    const rebuildSpec = buildRebuildSpec({
      parsed,
      inventory,
      mediaByAssetRef,
      mediaEntities: plan.mediaEntities || [],
    });
    writeFileSync(join(tempDir, 'project', 'rebuild-spec.json'), `${JSON.stringify(rebuildSpec, null, 2)}\n`, 'utf8');

    // 4. Write subtitles (human-readable SRT + structured native-subtitles.json)
    const nativeSubs = (parsed.segments || [])
      .filter((s) => s.type === 'subtitle')
      .sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0))
      .map((s, idx) => ({
        index: idx + 1,
        sourceSegId: s.segId,
        startMs: s.startMs,
        endMs: s.endMs,
        durationMs: s.durationMs,
        text: s.text ?? '',
        style: s.style ?? null,
        transform: s.transform ?? null,
      }));
    writeFileSync(join(tempDir, 'subtitles', 'subtitles.srt'), serializeSrt(nativeSubs), 'utf8');
    writeFileSync(join(tempDir, 'subtitles', 'native-subtitles.json'), `${JSON.stringify(nativeSubs, null, 2)}\n`, 'utf8');

    // 5. Write metadata files (sanitized, zero signed URLs)
    writeFileSync(join(tempDir, 'metadata', 'timelines.json'), `${JSON.stringify(plan.timelines, null, 2)}\n`, 'utf8');
    writeFileSync(join(tempDir, 'metadata', 'dependencies.json'), `${JSON.stringify(redactSignedUrls({
      platformDependencies: plan.platformDependencies,
      fontDependencies: plan.fontDependencies,
      missingDependencies: plan.missingDependencies,
      readonlyItems: plan.readonlyItems,
      unknownItems: plan.unknownItems,
      riskItems: plan.riskItems,
      sameNameDiffContent: plan.sameNameDiffContent,
    }), null, 2)}\n`, 'utf8');
    writeFileSync(join(tempDir, 'metadata', 'baseline-state.json'), `${JSON.stringify({
      sourceProjectId: plan.projectId,
      sourceStateHash: plan.stateHash,
      timelineId: plan.timelineId,
      canvas: parsed.canvas,
      timebase: parsed.timebase,
      timing: parsed.timing,
      counts: parsed.counts,
    }, null, 2)}\n`, 'utf8');

    // 6. Write README-恢复说明.md
    const readme = [
      `# 归档恢复说明：${projectName || slug}`,
      '',
      `- 归档版本 ID：\`${finalArchiveId}\``,
      `- 父版本 ID：${parentArchiveId ? `\`${parentArchiveId}\`` : '无（初始版本）'}`,
      `- 格式版本：\`${ARCHIVE_SCHEMA_VERSION}\``,
      `- 源剪映版本：${appVersion} / 工具版本：${toolVersion}`,
      `- 本地唯一媒体实体数：${copiedEntities.length}（总字节：${plan.summary.uniquePhysicalBytes}）`,
      `- 平台外部依赖数：${(plan.platformDependencies || []).length}（不打包，恢复时须重新精确绑定并具备账号授权）`,
      `- 字体依赖数：${(plan.fontDependencies || []).filter((f) => f.isReferenced).length}`,
      `- 不可自动重建/只读项：${(plan.readonlyItems || []).length + (plan.unknownItems || []).length}`,
      '',
      '## 恢复入口',
      '```bash',
      `jianying-blueprint-kit verify-archive --archive-dir "${finalDir}"`,
      `jianying-blueprint-kit plan-restore --archive-dir "${finalDir}" --new-project-name "恢复副本" --managed-media-dir "/abs/managed/media"`,
      `jianying-blueprint-kit restore-archive --archive-dir "${finalDir}" --new-project-name "恢复副本" --managed-media-dir "/abs/managed/media" --request-id "<uuid>"`,
      '```',
      '',
      '> 说明：`project/native-backup/` 仅为只读原生备份；跨工程恢复默认通过 `project/rebuild-spec.json` 建立全新独立草稿身份（`supported_subset_rebuild`）。',
      '',
    ].join('\n');
    writeFileSync(join(tempDir, 'README-恢复说明.md'), readme, 'utf8');

    // 7. Write manifest.json (original paths strictly under sourceProvenance.nonAuthoritativeOriginalPaths)
    const unsupportedItems = [
      ...(plan.readonlyItems || []),
      ...(plan.unknownItems || []),
      ...(plan.timelines?.multiTimelineUnsupported ? [{ kind: 'multi_timeline', activeTimelineCount: plan.timelines.activeTimelineCount, reason: 'Only main timeline is included in rebuild-spec' }] : []),
    ];
    const manifest = redactSignedUrls({
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      archiveId: finalArchiveId,
      parentArchiveId: parentArchiveId ?? null,
      createdAt: new Date().toISOString(),
      projectName: projectName || slug,
      appVersion,
      toolVersion,
      restoreMode: 'supported_subset_rebuild',
      nativeBackupFiles,
      canvas: parsed.canvas,
      timebase: parsed.timebase,
      timing: { unit: 'ms', durationMs: parsed.timing?.durationMs ?? null, mainDurationMs: parsed.timing?.mainDurationMs ?? null },
      counts: parsed.counts,
      sourceProvenance: {
        projectId: plan.projectId,
        timelineId: plan.timelineId,
        stateHash: plan.stateHash,
        canonicalSource: plan.canonicalSource,
        nonAuthoritativeOriginalPaths: copiedEntities.flatMap((e) => e.sourceProvenance.nonAuthoritativeOriginalPaths),
      },
      summary: {
        localMediaPathCount: plan.summary.localMediaPathCount,
        uniqueMediaEntityCount: copiedEntities.length,
        directMediaUsageCount: plan.summary.directMediaUsageCount,
        uniquePhysicalBytes: plan.summary.uniquePhysicalBytes,
        referencedLogicalBytes: plan.summary.referencedLogicalBytes,
        platformDependencyCount: (plan.platformDependencies || []).length,
        fontDependencyCount: (plan.fontDependencies || []).filter((f) => f.isReferenced).length,
        unsupportedItemCount: unsupportedItems.length,
      },
      media: copiedEntities,
      platformDependencies: plan.platformDependencies || [],
      fontDependencies: plan.fontDependencies || [],
      unsupportedItems,
      riskItems: plan.riskItems || [],
    });
    writeFileSync(join(tempDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // 8. Re-verify source draft stateHash did NOT change during archive creation
    if (typeof readSourceStateHash === 'function') {
      const hashAfter = readSourceStateHash();
      if (hashAfter !== expectedStateHash) {
        throw fail('DRAFT_STATE_STALE', `Source draft changed during archive creation (${expectedStateHash} -> ${hashAfter})`, {
          tempDir, expectedStateHash, actualStateHash: hashAfter,
        });
      }
    }

    // 9. Build checksums/sha256sums.json covering all package files except itself and COMPLETE
    const toIndex = collectFilesForChecksum(tempDir);
    const checksumEntries = [];
    for (const f of toIndex) {
      checksumEntries.push({
        relativePath: f.rel,
        size: f.size,
        sha256: await hashFile(f.full),
      });
    }
    writeFileSync(join(tempDir, 'checksums', 'sha256sums.json'), `${JSON.stringify({
      algorithm: 'sha256',
      generatedAt: new Date().toISOString(),
      excludes: ['checksums/sha256sums.json', 'COMPLETE'],
      fileCount: checksumEntries.length,
      files: checksumEntries,
    }, null, 2)}\n`, 'utf8');

    // 10. Write COMPLETE marker LAST, then verify tempDir offline, then atomically rename!
    writeFileSync(join(tempDir, 'COMPLETE'), `${JSON.stringify({
      archiveId: finalArchiveId,
      completedAt: new Date().toISOString(),
      fileCount: checksumEntries.length,
    })}\n`, 'utf8');

    const check = await verifyArchive(tempDir);
    if (!check.valid) {
      rmSync(join(tempDir, 'COMPLETE'), { force: true });
      throw fail('ARCHIVE_VERIFY_FAILED', `Post-write verification failed: ${check.errors.map((e) => e.code).join(', ')}`, {
        tempDir, errors: check.errors,
      });
    }

    if (faultInject?.failBeforePublish) {
      rmSync(join(tempDir, 'COMPLETE'), { force: true });
      throw fail('ARCHIVE_PUBLISH_INTERRUPTED', 'Injected interruption before final atomic rename', { tempDir });
    }

    renameSync(tempDir, finalDir);
    return {
      ok: true,
      archiveId: finalArchiveId,
      parentArchiveId: parentArchiveId ?? null,
      archiveDir: finalDir,
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      manifestSha256: check.manifestSha256,
      complete: true,
      offlineReady: check.offlineReady,
      mediaCount: copiedEntities.length,
      reusedMediaCount: reusedCount,
      verifiedFileCount: check.verifiedFileCount,
      uniquePhysicalBytes: plan.summary.uniquePhysicalBytes,
      elapsedMs: Date.now() - startedAt,
      externalDependencies: check.externalDependencies,
      unsupportedItems: check.unsupportedItems,
    };
  } catch (err) {
    // Keep tempDir for diagnostics / resumable retry, ensure COMPLETE is NOT left behind
    try { rmSync(join(tempDir, 'COMPLETE'), { force: true }); } catch { /* ignore */ }
    if (err && typeof err === 'object' && !err.tempDir) err.tempDir = tempDir;
    throw err;
  }
}
