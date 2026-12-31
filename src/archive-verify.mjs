// Pure offline R6-B archive package verifier (zero JianYing / bridge dependency).
// Checks COMPLETE marker, manifest schemaVersion, path traversal/symlink safety,
// exact file inventory & SHA-256 checksums, and referential closure.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const ARCHIVE_SCHEMA_VERSION = 'jianying-archive/v1';

async function sha256File(absPath) {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    const rs = createReadStream(absPath);
    rs.on('data', (c) => h.update(c));
    rs.on('end', () => res(h.digest('hex')));
    rs.on('error', rej);
  });
}

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return false;
  if (isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\')) return false;
  const parts = rel.replace(/\\/g, '/').split('/');
  if (parts.some((p) => p === '..' || p === '.' || p === '')) return false;
  return true;
}

function walkArchiveFiles(rootDir, errors) {
  const files = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = join(dir, ent.name);
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        errors.push({ code: 'ARCHIVE_SYMLINK_FORBIDDEN', path: rel, message: `Symlink forbidden inside archive package: ${rel}` });
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        files.push({ rel, full, size: lst.size });
      }
    }
  };
  walk(rootDir);
  return files;
}

/**
 * Strictly verify an archive package directory completely offline.
 */
export async function verifyArchive(archiveDir) {
  const errors = [];
  const warnings = [];
  if (typeof archiveDir !== 'string' || !isAbsolute(archiveDir)) {
    return {
      valid: false, complete: false, offlineReady: false, archiveDir,
      errors: [{ code: 'INVALID_OPTIONS', message: 'archiveDir must be an absolute path' }],
      warnings: [],
    };
  }
  const absDir = resolve(archiveDir);
  if (!existsSync(absDir)) {
    return {
      valid: false, complete: false, offlineReady: false, archiveDir: absDir,
      errors: [{ code: 'ARCHIVE_NOT_FOUND', message: `Archive directory not found: ${absDir}` }],
      warnings: [],
    };
  }
  const rootLst = lstatSync(absDir);
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return {
      valid: false, complete: false, offlineReady: false, archiveDir: absDir,
      errors: [{ code: 'ARCHIVE_INVALID_ROOT', message: 'Archive root must be a real directory (not symlink/file)' }],
      warnings: [],
    };
  }

  const completeMarkerPath = join(absDir, 'COMPLETE');
  const complete = existsSync(completeMarkerPath);
  if (!complete) {
    errors.push({ code: 'ARCHIVE_INCOMPLETE', message: 'Missing COMPLETE marker file' });
  }

  const manifestPath = join(absDir, 'manifest.json');
  let manifest = null;
  if (!existsSync(manifestPath)) {
    errors.push({ code: 'ARCHIVE_MISSING_MANIFEST', message: 'Missing manifest.json' });
  } else {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      errors.push({ code: 'ARCHIVE_INVALID_MANIFEST', message: `manifest.json parse error: ${e.message}` });
    }
  }

  if (manifest) {
    if (manifest.schemaVersion !== ARCHIVE_SCHEMA_VERSION) {
      errors.push({
        code: 'ARCHIVE_UNSUPPORTED_VERSION',
        message: `Unsupported archive schemaVersion "${manifest.schemaVersion}" (expected "${ARCHIVE_SCHEMA_VERSION}")`,
      });
    }
    const seenMediaKeys = new Set();
    for (const m of manifest.media || []) {
      if (!isSafeRelativePath(m.relativePath)) {
        errors.push({ code: 'ARCHIVE_PATH_UNSAFE', path: m.relativePath, message: `Unsafe media relativePath: ${m.relativePath}` });
      }
      if (seenMediaKeys.has(m.sha256)) {
        errors.push({ code: 'ARCHIVE_DUPLICATE_MEDIA', sha256: m.sha256, message: `Duplicate media entry for ${m.sha256}` });
      }
      seenMediaKeys.add(m.sha256);
    }
  }

  // Enumerate all actual files (rejecting any symlinks)
  const actualFiles = walkArchiveFiles(absDir, errors);
  const actualByRel = new Map(actualFiles.map((f) => [f.rel, f]));

  // Verify checksums/sha256sums.json (covers everything except itself and COMPLETE)
  const checksumPath = join(absDir, 'checksums', 'sha256sums.json');
  let checksumDoc = null;
  let verifiedFileCount = 0;
  if (!existsSync(checksumPath)) {
    errors.push({ code: 'ARCHIVE_MISSING_CHECKSUMS', message: 'Missing checksums/sha256sums.json' });
  } else {
    try {
      checksumDoc = JSON.parse(readFileSync(checksumPath, 'utf8'));
    } catch (e) {
      errors.push({ code: 'ARCHIVE_INVALID_CHECKSUMS', message: `sha256sums.json parse error: ${e.message}` });
    }
  }

  if (checksumDoc && Array.isArray(checksumDoc.files)) {
    const indexedRels = new Set();
    for (const entry of checksumDoc.files) {
      if (!isSafeRelativePath(entry.relativePath)) {
        errors.push({ code: 'ARCHIVE_PATH_UNSAFE', path: entry.relativePath, message: `Unsafe checksum path: ${entry.relativePath}` });
        continue;
      }
      if (indexedRels.has(entry.relativePath)) {
        errors.push({ code: 'ARCHIVE_DUPLICATE_CHECKSUM', path: entry.relativePath, message: `Duplicate checksum entry: ${entry.relativePath}` });
        continue;
      }
      indexedRels.add(entry.relativePath);
      const actual = actualByRel.get(entry.relativePath);
      if (!actual) {
        errors.push({ code: 'ARCHIVE_FILE_MISSING', path: entry.relativePath, message: `Indexed file missing: ${entry.relativePath}` });
        continue;
      }
      if (actual.size !== entry.size) {
        errors.push({ code: 'ARCHIVE_SIZE_MISMATCH', path: entry.relativePath, expected: entry.size, actual: actual.size, message: `Size mismatch on ${entry.relativePath}` });
        continue;
      }
      const sha = await sha256File(actual.full);
      if (sha !== entry.sha256) {
        errors.push({ code: 'ARCHIVE_CHECKSUM_MISMATCH', path: entry.relativePath, expected: entry.sha256, actual: sha, message: `SHA-256 mismatch on ${entry.relativePath}` });
        continue;
      }
      verifiedFileCount += 1;
    }
    // Check for unexpected unindexed files (excluding checksums/sha256sums.json and COMPLETE)
    for (const f of actualFiles) {
      if (f.rel === 'checksums/sha256sums.json' || f.rel === 'COMPLETE') continue;
      if (!indexedRels.has(f.rel)) {
        errors.push({ code: 'ARCHIVE_UNINDEXED_FILE', path: f.rel, message: `Unexpected unindexed file in archive: ${f.rel}` });
      }
    }
  }

  // Referential closure between rebuild-spec.json and manifest.media
  let rebuildSpec = null;
  const specPath = join(absDir, 'project', 'rebuild-spec.json');
  if (!existsSync(specPath)) {
    errors.push({ code: 'ARCHIVE_MISSING_REBUILD_SPEC', message: 'Missing project/rebuild-spec.json' });
  } else {
    try {
      rebuildSpec = JSON.parse(readFileSync(specPath, 'utf8'));
    } catch (e) {
      errors.push({ code: 'ARCHIVE_INVALID_REBUILD_SPEC', message: `rebuild-spec.json parse error: ${e.message}` });
    }
  }

  if (manifest && rebuildSpec) {
    const mediaRelSet = new Set((manifest.media || []).map((m) => m.relativePath));
    for (const m of manifest.media || []) {
      if (!actualByRel.has(m.relativePath)) {
        errors.push({ code: 'ARCHIVE_MEDIA_MISSING', path: m.relativePath, message: `Manifest media missing: ${m.relativePath}` });
      }
    }
    for (const seg of rebuildSpec.segments || []) {
      if (seg.mediaRelativePath && !mediaRelSet.has(seg.mediaRelativePath)) {
        errors.push({ code: 'ARCHIVE_CLOSURE_BROKEN', segId: seg.sourceSegId, path: seg.mediaRelativePath, message: `rebuild-spec references media not in manifest: ${seg.mediaRelativePath}` });
      }
    }
  }

  const externalDependencies = {
    platformResources: manifest?.platformDependencies || [],
    fonts: manifest?.fontDependencies || [],
  };
  const unsupportedItems = manifest?.unsupportedItems || [];
  const offlineReady = errors.length === 0
    && externalDependencies.platformResources.length === 0
    && unsupportedItems.length === 0;
  const manifestSha256 = existsSync(manifestPath) && statSync(manifestPath).isFile()
    ? await sha256File(manifestPath)
    : null;

  return {
    valid: errors.length === 0,
    complete,
    offlineReady,
    archiveDir: absDir,
    archiveId: manifest?.archiveId ?? null,
    parentArchiveId: manifest?.parentArchiveId ?? null,
    schemaVersion: manifest?.schemaVersion ?? null,
    manifestSha256,
    verifiedFileCount,
    mediaCount: manifest?.media?.length ?? 0,
    externalDependencies,
    unsupportedItems,
    errors,
    warnings,
    manifest,
    rebuildSpec,
  };
}
