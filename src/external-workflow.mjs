// High-level external-agent workflow:
//   create/open tracking via NativeBridgeClient
//   + direct draft edits via DraftRuntimeClient (native videoeditor-service, no built-in LLM)
//   + open draft in JianYing + non-empty timeline check + MP4 export via NativeBridgeClient.
//
// The target draft must NOT be open in the editor while DraftRuntimeClient edits
// its canonical draft_info.json. The workflow edits while closed, then switches
// the editor to it for preview/export.

import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BlueprintKitError } from './errors.mjs';
import { NativeBridgeClient } from './native-bridge.mjs';
import { DraftRuntimeClient } from './draft-runtime.mjs';
import { resolvePlainTextTarget, filterDraftInspection } from './draft-xml.mjs';
import { normalizeSubtitleCues, serializeSrt } from './subtitle-srt.mjs';
import { validateSubtitleStyle, planSubtitleOperations } from './subtitle-xml.mjs';
import { auditMaterials as auditMaterialsCore, planRelink as planRelinkCore } from './material-audit.mjs';
import { validateNativeSearchArgs, validatePlatformResourceId } from './native-catalog.mjs';
import { TRANSITION_OPERATION_TYPES, planTransitionOperations, resolveRequestExpectedStateHash } from './transition-plan.mjs';
import { VISUAL_OPERATION_TYPES, planVisualOperations } from './visual-plan.mjs';
import { validateAdjustPatch, validateAdjustFieldList } from './color-adjustment.mjs';
import { inspectDraftTimelines, buildArchivePlan } from './archive-plan.mjs';
import { createArchiveFromSnapshot } from './archive-store.mjs';
import { verifyArchive } from './archive-verify.mjs';
import { planRestore, restoreArchive } from './archive-restore.mjs';
import { compareArchive } from './archive-compare.mjs';

export const DEFAULT_DRAFTS_ROOT = join(homedir(), 'Movies/JianyingPro/User Data/Projects/com.lveditor.draft');
export const MAX_OPERATIONS = 200;

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

export function defaultDraftsRoot() {
  return process.env.JIANYING_DRAFTS_ROOT || DEFAULT_DRAFTS_ROOT;
}

function assertDraftDirectory(draftDir) {
  if (typeof draftDir !== 'string' || !draftDir || !isAbsolute(draftDir)) {
    throw fail('DRAFT_DIRECTORY_INVALID', 'draftDir must be an absolute path');
  }
  const abs = resolve(draftDir);
  let stat;
  try { stat = statSync(abs); } catch { throw fail('DRAFT_NOT_FOUND', `Draft directory not found: ${abs}`); }
  if (!stat.isDirectory()) throw fail('DRAFT_NOT_FOUND', `Draft path is not a directory: ${abs}`);
  if (!existsSync(join(abs, 'draft_info.json'))) throw fail('DRAFT_NOT_FOUND', `draft_info.json not found in ${abs}`);
  return abs;
}

/**
 * Resolve a draft folder from a draft name or projectId. If draftName is given
 * it is joined under draftsRoot; otherwise /editor/projects/query is paged to
 * locate the project's draft_name.
 */
export async function resolveDraftDirectory({ projectId, draftName, draftsRoot = defaultDraftsRoot(), bridge } = {}) {
  const root = resolve(draftsRoot);
  if (draftName !== undefined) {
    if (typeof draftName !== 'string' || !draftName.trim()) throw fail('DRAFT_DIRECTORY_INVALID', 'draftName must be a non-empty string');
    const dir = resolve(root, draftName);
    if (dir !== root && !dir.startsWith(`${root}${sep}`)) throw fail('DRAFT_DIRECTORY_INVALID', 'draftName escapes the drafts root');
    return assertDraftDirectory(dir);
  }
  if (typeof projectId !== 'string' || !projectId) throw fail('INVALID_PROJECT_ID', 'projectId is required');
  const client = bridge || new NativeBridgeClient();
  let cursor;
  for (let page = 0; page < 100; page++) {
    const response = await client.listProjects({ pageSize: 50, ...(cursor ? { cursor } : {}) });
    const projects = Array.isArray(response?.projects) ? response.projects : [];
    const hit = projects.find((p) => p && p.project_id === projectId);
    if (hit) {
      if (typeof hit.draft_name !== 'string' || !hit.draft_name.trim()) {
        throw fail('DRAFT_DIRECTORY_UNRESOLVED', `Project ${projectId} has no draft_name in /editor/projects/query response`, { project: hit });
      }
      const dir = resolve(root, hit.draft_name);
      if (dir !== root && !dir.startsWith(`${root}${sep}`)) throw fail('DRAFT_DIRECTORY_INVALID', 'Resolved draft path escapes the drafts root');
      return assertDraftDirectory(dir);
    }
    if (!response?.hasMore || !response?.nextCursor) break;
    cursor = response.nextCursor;
  }
  throw fail('DRAFT_DIRECTORY_UNRESOLVED', `Could not resolve a draft directory for projectId ${projectId} under ${root}. Pass draftDir explicitly if the project is stored elsewhere.`, { projectId, draftsRoot: root });
}

const SUBTITLE_OPERATION_TYPES = new Set([
  'import_subtitles',
  'update_subtitle',
  'shift_subtitles',
  'delete_subtitles',
  'replace_subtitles',
  'set_subtitle_style',
]);

const OPERATION_KEYS = {
  set_canvas: ['type', 'width', 'height'],
  add_video: ['type', 'path', 'materialStartMs', 'durationMs'],
  add_audio: ['type', 'path', 'startMs', 'durationMs', 'materialStartMs', 'volume', 'fadeInMs', 'fadeOutMs', 'keyframes'],
  add_image: ['type', 'path', 'startMs', 'durationMs', 'fadeInMs', 'fadeOutMs'],
  add_text: ['type', 'text', 'startMs', 'durationMs', 'size', 'color', 'bold', 'x', 'y', 'scale', 'rotation'],
  update_text: ['type', 'target', 'expectedText', 'newText', 'expectedStateHash'],
  import_subtitles: ['type', 'srtText', 'cues', 'expectedStateHash', 'style', 'onDuplicate', 'allowOverlap', 'allowOutOfBounds'],
  update_subtitle: ['type', 'target', 'text', 'startMs', 'endMs', 'expectedText', 'expectedStartMs', 'expectedEndMs', 'expectedStateHash', 'allowOverlap', 'allowOutOfBounds'],
  shift_subtitles: ['type', 'segIds', 'offsetMs', 'expectedStateHash', 'allowOverlap', 'allowOutOfBounds'],
  delete_subtitles: ['type', 'segIds', 'expectedStateHash'],
  replace_subtitles: ['type', 'segIds', 'srtText', 'cues', 'expectedStateHash', 'style', 'allowOverlap', 'allowOutOfBounds'],
  set_subtitle_style: ['type', 'segIds', 'style', 'expectedStateHash'],
  add_transition: ['type', 'leftSegId', 'rightSegId', 'platformResourceId', 'resourceType', 'keyword', 'durationMs', 'expectedStateHash'],
  update_transition: ['type', 'leftSegId', 'rightSegId', 'durationMs', 'platformResourceId', 'resourceType', 'keyword', 'expectedDurationMs', 'expectedPlatformResourceId', 'expectedStateHash'],
  remove_transition: ['type', 'leftSegId', 'rightSegId', 'expectedDurationMs', 'expectedPlatformResourceId', 'expectedStateHash'],
  set_adjustments: ['type', 'segIds', 'patch', 'expectedStateHash'],
  reset_adjustments: ['type', 'segIds', 'fields', 'expectedStateHash'],
  copy_adjustments: ['type', 'sourceSegId', 'targetSegIds', 'fields', 'missingFieldPolicy', 'expectedStateHash'],
  add_filter: ['type', 'scope', 'hostSegId', 'startMs', 'durationMs', 'platformResourceId', 'keyword', 'intensity', 'expectedStateHash'],
  update_filter: ['type', 'scope', 'hostSegId', 'segId', 'platformResourceId', 'expectedPlatformResourceId', 'keyword', 'intensity', 'startMs', 'durationMs', 'expectedStateHash'],
  remove_filter: ['type', 'scope', 'hostSegId', 'segId', 'expectedPlatformResourceId', 'expectedStateHash'],
  add_effect: ['type', 'scope', 'hostSegId', 'startMs', 'durationMs', 'applyType', 'platformResourceId', 'keyword', 'sliderParams', 'expectedStateHash'],
  update_effect: ['type', 'scope', 'hostSegId', 'segId', 'platformResourceId', 'expectedPlatformResourceId', 'keyword', 'sliderParams', 'startMs', 'durationMs', 'applyType', 'expectedStateHash'],
  remove_effect: ['type', 'scope', 'hostSegId', 'segId', 'expectedPlatformResourceId', 'expectedStateHash'],
};

function checkOperationKeys(op, index, type) {
  const allowed = OPERATION_KEYS[type];
  const unknown = Object.keys(op).filter((k) => !allowed.includes(k));
  if (unknown.length) throw fail('INVALID_OPERATIONS', `operations[${index}] (${type}) has unknown field(s): ${unknown.join(', ')}`);
}

function checkAbsFile(value, index, field) {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value)) {
    throw fail('INVALID_OPERATIONS', `operations[${index}].${field} must be an absolute path to an existing file`);
  }
  let stat;
  try { stat = statSync(value); } catch { throw fail('INVALID_OPERATIONS', `operations[${index}].${field} does not exist: ${value}`); }
  if (!stat.isFile()) throw fail('INVALID_OPERATIONS', `operations[${index}].${field} is not a file: ${value}`);
}

function checkOptionalNumber(op, field, index, { integer = false, min = -Infinity, max = Infinity } = {}) {
  if (op[field] === undefined) return;
  const v = op[field];
  if (typeof v !== 'number' || !Number.isFinite(v) || (integer && !Number.isInteger(v)) || v < min || v > max) {
    const range = max < Infinity ? `in [${min}, ${max}]` : `>= ${min}`;
    throw fail('INVALID_OPERATIONS', `operations[${index}].${field} must be a ${integer ? 'integer' : 'number'} ${range}`);
  }
}

/** Validate and normalize the structured edit operation list. */
export function validateOperations(operations) {
  if (!Array.isArray(operations) || operations.length === 0) throw fail('INVALID_OPERATIONS', '"operations" must be a non-empty array');
  if (operations.length > MAX_OPERATIONS) throw fail('INVALID_OPERATIONS', `"operations" must contain at most ${MAX_OPERATIONS} items`);
  return operations.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('INVALID_OPERATIONS', `operations[${index}] must be an object`);
    const type = raw.type;
    if (!Object.prototype.hasOwnProperty.call(OPERATION_KEYS, type)) {
      throw fail('INVALID_OPERATIONS', `operations[${index}].type must be one of: ${Object.keys(OPERATION_KEYS).join(', ')}`);
    }
    checkOperationKeys(raw, index, type);
    if (type === 'set_canvas') {
      if (!Number.isInteger(raw.width) || raw.width < 16) throw fail('INVALID_OPERATIONS', `operations[${index}].width must be an integer >= 16`);
      if (!Number.isInteger(raw.height) || raw.height < 16) throw fail('INVALID_OPERATIONS', `operations[${index}].height must be an integer >= 16`);
      return { type, width: raw.width, height: raw.height };
    }
    if (type === 'add_video') {
      checkAbsFile(raw.path, index, 'path');
      checkOptionalNumber(raw, 'materialStartMs', index, { integer: true, min: 0 });
      checkOptionalNumber(raw, 'durationMs', index, { integer: true, min: 1 });
      return {
        type, path: resolve(raw.path),
        ...(raw.materialStartMs !== undefined ? { materialStartMs: raw.materialStartMs } : {}),
        ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
      };
    }
    if (type === 'add_audio') {
      checkAbsFile(raw.path, index, 'path');
      checkOptionalNumber(raw, 'startMs', index, { integer: true, min: 0 });
      checkOptionalNumber(raw, 'durationMs', index, { integer: true, min: 1 });
      checkOptionalNumber(raw, 'materialStartMs', index, { integer: true, min: 0 });
      checkOptionalNumber(raw, 'volume', index, { min: 0, max: 1000 });
      checkOptionalNumber(raw, 'fadeInMs', index, { integer: true, min: 0 });
      checkOptionalNumber(raw, 'fadeOutMs', index, { integer: true, min: 0 });
      let keyframes;
      if (raw.keyframes !== undefined) {
        if (!Array.isArray(raw.keyframes)) throw fail('INVALID_OPERATIONS', `operations[${index}].keyframes must be an array`);
        keyframes = raw.keyframes.map((k, ki) => {
          if (!k || typeof k !== 'object' || Array.isArray(k)) throw fail('INVALID_OPERATIONS', `operations[${index}].keyframes[${ki}] must be an object`);
          if (!Number.isInteger(k.timeMs) || k.timeMs < 0) throw fail('INVALID_OPERATIONS', `operations[${index}].keyframes[${ki}].timeMs must be an integer >= 0`);
          if (typeof k.volume !== 'number' || !Number.isFinite(k.volume) || k.volume < 0 || k.volume > 1000) throw fail('INVALID_OPERATIONS', `operations[${index}].keyframes[${ki}].volume must be a number in 0..1000`);
          return { timeMs: k.timeMs, volume: k.volume };
        });
      }
      return {
        type,
        path: resolve(raw.path),
        ...(raw.startMs !== undefined ? { startMs: raw.startMs } : {}),
        ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
        ...(raw.materialStartMs !== undefined ? { materialStartMs: raw.materialStartMs } : {}),
        ...(raw.volume !== undefined ? { volume: raw.volume } : {}),
        ...(raw.fadeInMs !== undefined ? { fadeInMs: raw.fadeInMs } : {}),
        ...(raw.fadeOutMs !== undefined ? { fadeOutMs: raw.fadeOutMs } : {}),
        ...(keyframes !== undefined ? { keyframes } : {}),
      };
    }
    if (type === 'add_image') {
      checkAbsFile(raw.path, index, 'path');
      checkOptionalNumber(raw, 'startMs', index, { integer: true, min: 0 });
      checkOptionalNumber(raw, 'durationMs', index, { integer: true, min: 1 });
      checkOptionalNumber(raw, 'fadeInMs', index, { integer: true, min: 0 });
      checkOptionalNumber(raw, 'fadeOutMs', index, { integer: true, min: 0 });
      return {
        type, path: resolve(raw.path),
        ...(raw.startMs !== undefined ? { startMs: raw.startMs } : {}),
        ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
        ...(raw.fadeInMs !== undefined ? { fadeInMs: raw.fadeInMs } : {}),
        ...(raw.fadeOutMs !== undefined ? { fadeOutMs: raw.fadeOutMs } : {}),
      };
    }
    if (type === 'update_text') {
      const target = raw.target;
      if (!target || typeof target !== 'object' || Array.isArray(target)) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].target must be an object`);
      }
      const allowedTargetKeys = ['segId', 'xmlId', 'text'];
      const unknownTargetKeys = Object.keys(target).filter((k) => !allowedTargetKeys.includes(k));
      if (unknownTargetKeys.length) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].target has unknown field(s): ${unknownTargetKeys.join(', ')}`);
      }
      const normalizedTarget = {};
      for (const key of allowedTargetKeys) {
        if (target[key] !== undefined) {
          if (typeof target[key] !== 'string' || !target[key].trim()) {
            throw fail('INVALID_OPERATIONS', `operations[${index}].target.${key} must be a non-empty string`);
          }
          normalizedTarget[key] = target[key];
        }
      }
      if (!Object.keys(normalizedTarget).length) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].target must specify at least one of: segId, xmlId, text`);
      }
      if (typeof raw.newText !== 'string' || !raw.newText.length) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].newText must be a non-empty string`);
      }
      if (raw.expectedText !== undefined && typeof raw.expectedText !== 'string') {
        throw fail('INVALID_OPERATIONS', `operations[${index}].expectedText must be a string when provided`);
      }
      if (raw.expectedStateHash !== undefined && (typeof raw.expectedStateHash !== 'string' || !raw.expectedStateHash.trim())) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].expectedStateHash must be a non-empty string when provided`);
      }
      return {
        type,
        target: normalizedTarget,
        newText: raw.newText,
        ...(raw.expectedText !== undefined ? { expectedText: raw.expectedText } : {}),
        ...(raw.expectedStateHash !== undefined ? { expectedStateHash: raw.expectedStateHash } : {}),
      };
    }
    if (SUBTITLE_OPERATION_TYPES.has(type)) {
      if (raw.expectedStateHash !== undefined && (typeof raw.expectedStateHash !== 'string' || !raw.expectedStateHash.trim())) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].expectedStateHash must be a non-empty string when provided`);
      }
      const checkSegIds = (arr, field = 'segIds') => {
        if (!Array.isArray(arr) || arr.length === 0) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].${field} must be a non-empty array of segId strings`);
        }
        const seen = new Set();
        return arr.map((id, si) => {
          if (typeof id !== 'string' || !id.trim()) {
            throw fail('INVALID_OPERATIONS', `operations[${index}].${field}[${si}] must be a non-empty string`);
          }
          if (seen.has(id)) {
            throw fail('INVALID_OPERATIONS', `operations[${index}].${field} contains duplicate segId "${id}"`);
          }
          seen.add(id);
          return id;
        });
      };
      if (type === 'import_subtitles') {
        if (raw.onDuplicate !== undefined && !['reject', 'skip'].includes(raw.onDuplicate)) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].onDuplicate must be "reject" or "skip"`);
        }
        if (raw.allowOverlap !== undefined && typeof raw.allowOverlap !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOverlap must be boolean`);
        if (raw.allowOutOfBounds !== undefined && typeof raw.allowOutOfBounds !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOutOfBounds must be boolean`);
        normalizeSubtitleCues({ srtText: raw.srtText, cues: raw.cues }, { allowOverlap: Boolean(raw.allowOverlap) });
        if (raw.style !== undefined) validateSubtitleStyle(raw.style);
        return { ...raw };
      }
      if (type === 'update_subtitle') {
        const target = raw.target;
        if (!target || typeof target !== 'object' || Array.isArray(target)) throw fail('INVALID_OPERATIONS', `operations[${index}].target must be an object`);
        const unknownT = Object.keys(target).filter((k) => !['segId', 'xmlId'].includes(k));
        if (unknownT.length) throw fail('INVALID_OPERATIONS', `operations[${index}].target has unknown field(s): ${unknownT.join(', ')}`);
        if (!target.segId && !target.xmlId) throw fail('INVALID_OPERATIONS', `operations[${index}].target must specify segId or xmlId`);
        if (target.segId !== undefined && (typeof target.segId !== 'string' || !target.segId.trim())) throw fail('INVALID_OPERATIONS', `operations[${index}].target.segId must be a non-empty string`);
        if (target.xmlId !== undefined && (typeof target.xmlId !== 'string' || !target.xmlId.trim())) throw fail('INVALID_OPERATIONS', `operations[${index}].target.xmlId must be a non-empty string`);
        if (raw.text === undefined && raw.startMs === undefined && raw.endMs === undefined) {
          throw fail('INVALID_OPERATIONS', `operations[${index}] (update_subtitle) must specify at least one of text, startMs, or endMs`);
        }
        if (raw.text !== undefined && (typeof raw.text !== 'string' || !raw.text.trim())) throw fail('INVALID_OPERATIONS', `operations[${index}].text must be a non-empty string`);
        checkOptionalNumber(raw, 'startMs', index, { integer: true, min: 0 });
        checkOptionalNumber(raw, 'endMs', index, { integer: true, min: 1 });
        checkOptionalNumber(raw, 'expectedStartMs', index, { integer: true, min: 0 });
        checkOptionalNumber(raw, 'expectedEndMs', index, { integer: true, min: 1 });
        if (raw.startMs !== undefined && raw.endMs !== undefined && raw.endMs <= raw.startMs) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].endMs must be > startMs`);
        }
        if (raw.expectedText !== undefined && typeof raw.expectedText !== 'string') throw fail('INVALID_OPERATIONS', `operations[${index}].expectedText must be a string`);
        if (raw.allowOverlap !== undefined && typeof raw.allowOverlap !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOverlap must be boolean`);
        if (raw.allowOutOfBounds !== undefined && typeof raw.allowOutOfBounds !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOutOfBounds must be boolean`);
        return { ...raw };
      }
      if (type === 'shift_subtitles') {
        const segIds = checkSegIds(raw.segIds);
        if (!Number.isInteger(raw.offsetMs) || raw.offsetMs === 0) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].offsetMs must be a non-zero integer`);
        }
        if (raw.allowOverlap !== undefined && typeof raw.allowOverlap !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOverlap must be boolean`);
        if (raw.allowOutOfBounds !== undefined && typeof raw.allowOutOfBounds !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOutOfBounds must be boolean`);
        return { ...raw, segIds };
      }
      if (type === 'delete_subtitles') {
        const segIds = checkSegIds(raw.segIds);
        return { ...raw, segIds };
      }
      if (type === 'replace_subtitles') {
        const segIds = checkSegIds(raw.segIds);
        if (raw.allowOverlap !== undefined && typeof raw.allowOverlap !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOverlap must be boolean`);
        if (raw.allowOutOfBounds !== undefined && typeof raw.allowOutOfBounds !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].allowOutOfBounds must be boolean`);
        normalizeSubtitleCues({ srtText: raw.srtText, cues: raw.cues }, { allowOverlap: Boolean(raw.allowOverlap) });
        if (raw.style !== undefined) validateSubtitleStyle(raw.style);
        return { ...raw, segIds };
      }
      // set_subtitle_style
      const segIds = checkSegIds(raw.segIds);
      const style = validateSubtitleStyle(raw.style, { requireNonEmpty: true });
      return { ...raw, segIds, style };
    }
    if (TRANSITION_OPERATION_TYPES.has(type)) {
      if (typeof raw.leftSegId !== 'string' || !raw.leftSegId.trim()) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].leftSegId must be a non-empty string`);
      }
      if (typeof raw.rightSegId !== 'string' || !raw.rightSegId.trim()) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].rightSegId must be a non-empty string`);
      }
      if (raw.expectedStateHash !== undefined && (typeof raw.expectedStateHash !== 'string' || !raw.expectedStateHash.trim())) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].expectedStateHash must be a non-empty string when provided`);
      }
      if (raw.resourceType !== undefined && raw.resourceType !== 'transition') {
        throw fail('INVALID_OPERATIONS', `operations[${index}].resourceType must be "transition" when provided`);
      }
      if (raw.keyword !== undefined && typeof raw.keyword !== 'string') {
        throw fail('INVALID_OPERATIONS', `operations[${index}].keyword must be a string when provided`);
      }
      if (type === 'add_transition') {
        const platformResourceId = validatePlatformResourceId(raw.platformResourceId, `operations[${index}].platformResourceId`);
        if (!Number.isInteger(raw.durationMs) || raw.durationMs <= 0) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].durationMs must be a positive integer`);
        }
        return {
          type,
          leftSegId: raw.leftSegId.trim(),
          rightSegId: raw.rightSegId.trim(),
          platformResourceId,
          durationMs: raw.durationMs,
          ...(raw.resourceType !== undefined ? { resourceType: raw.resourceType } : {}),
          ...(raw.keyword !== undefined ? { keyword: raw.keyword } : {}),
          ...(raw.expectedStateHash !== undefined ? { expectedStateHash: raw.expectedStateHash } : {}),
        };
      }
      if (type === 'update_transition') {
        if (raw.durationMs === undefined && raw.platformResourceId === undefined) {
          throw fail('INVALID_OPERATIONS', `operations[${index}] (update_transition) must specify at least one of durationMs or platformResourceId`);
        }
        let platformResourceId;
        if (raw.platformResourceId !== undefined) {
          platformResourceId = validatePlatformResourceId(raw.platformResourceId, `operations[${index}].platformResourceId`);
        }
        checkOptionalNumber(raw, 'durationMs', index, { integer: true, min: 1 });
        checkOptionalNumber(raw, 'expectedDurationMs', index, { min: 0.001 });
        if (raw.expectedPlatformResourceId !== undefined) {
          validatePlatformResourceId(raw.expectedPlatformResourceId, `operations[${index}].expectedPlatformResourceId`);
        }
        return {
          type,
          leftSegId: raw.leftSegId.trim(),
          rightSegId: raw.rightSegId.trim(),
          ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
          ...(platformResourceId !== undefined ? { platformResourceId } : {}),
          ...(raw.resourceType !== undefined ? { resourceType: raw.resourceType } : {}),
          ...(raw.keyword !== undefined ? { keyword: raw.keyword } : {}),
          ...(raw.expectedDurationMs !== undefined ? { expectedDurationMs: raw.expectedDurationMs } : {}),
          ...(raw.expectedPlatformResourceId !== undefined ? { expectedPlatformResourceId: raw.expectedPlatformResourceId.trim() } : {}),
          ...(raw.expectedStateHash !== undefined ? { expectedStateHash: raw.expectedStateHash } : {}),
        };
      }
      // remove_transition
      checkOptionalNumber(raw, 'expectedDurationMs', index, { min: 0.001 });
      if (raw.expectedPlatformResourceId !== undefined) {
        validatePlatformResourceId(raw.expectedPlatformResourceId, `operations[${index}].expectedPlatformResourceId`);
      }
      return {
        type,
        leftSegId: raw.leftSegId.trim(),
        rightSegId: raw.rightSegId.trim(),
        ...(raw.expectedDurationMs !== undefined ? { expectedDurationMs: raw.expectedDurationMs } : {}),
        ...(raw.expectedPlatformResourceId !== undefined ? { expectedPlatformResourceId: raw.expectedPlatformResourceId.trim() } : {}),
        ...(raw.expectedStateHash !== undefined ? { expectedStateHash: raw.expectedStateHash } : {}),
      };
    }
    if (VISUAL_OPERATION_TYPES.has(type)) {
      if (raw.expectedStateHash !== undefined && (typeof raw.expectedStateHash !== 'string' || !raw.expectedStateHash.trim())) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].expectedStateHash must be a non-empty string when provided`);
      }
      if (type === 'set_adjustments') {
        if (!Array.isArray(raw.segIds) || raw.segIds.length === 0) throw fail('INVALID_OPERATIONS', `operations[${index}].segIds must be a non-empty array`);
        validateAdjustPatch(raw.patch, { label: `operations[${index}].patch` });
        return { ...raw };
      }
      if (type === 'reset_adjustments') {
        if (!Array.isArray(raw.segIds) || raw.segIds.length === 0) throw fail('INVALID_OPERATIONS', `operations[${index}].segIds must be a non-empty array`);
        validateAdjustFieldList(raw.fields, { label: `operations[${index}].fields` });
        return { ...raw };
      }
      if (type === 'copy_adjustments') {
        if (typeof raw.sourceSegId !== 'string' || !raw.sourceSegId.trim()) throw fail('INVALID_OPERATIONS', `operations[${index}].sourceSegId must be a non-empty string`);
        if (!Array.isArray(raw.targetSegIds) || raw.targetSegIds.length === 0) throw fail('INVALID_OPERATIONS', `operations[${index}].targetSegIds must be a non-empty array`);
        validateAdjustFieldList(raw.fields, { label: `operations[${index}].fields` });
        if (raw.missingFieldPolicy !== undefined && !['preserve', 'reset'].includes(raw.missingFieldPolicy)) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].missingFieldPolicy must be "preserve" or "reset"`);
        }
        return { ...raw };
      }
      if (raw.platformResourceId !== undefined) {
        validatePlatformResourceId(raw.platformResourceId, `operations[${index}].platformResourceId`);
      }
      if (raw.expectedPlatformResourceId !== undefined) {
        validatePlatformResourceId(raw.expectedPlatformResourceId, `operations[${index}].expectedPlatformResourceId`);
      }
      if (type === 'add_filter' || type === 'add_effect') {
        validatePlatformResourceId(raw.platformResourceId, `operations[${index}].platformResourceId`);
      }
      if (type === 'add_filter' || type === 'update_filter') {
        checkOptionalNumber(raw, 'intensity', index, { min: 0, max: 100 });
      }
      if (type === 'add_effect' || type === 'update_effect') {
        if (raw.applyType !== undefined && !['main', 'global'].includes(raw.applyType)) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].applyType must be "main" or "global"`);
        }
        if (raw.sliderParams !== undefined && (!raw.sliderParams || typeof raw.sliderParams !== 'object' || Array.isArray(raw.sliderParams))) {
          throw fail('INVALID_OPERATIONS', `operations[${index}].sliderParams must be a plain object`);
        }
      }
      if (raw.scope !== undefined && !['clip', 'range'].includes(raw.scope)) {
        throw fail('INVALID_OPERATIONS', `operations[${index}].scope must be "clip" or "range"`);
      }
      checkOptionalNumber(raw, 'startMs', index, { integer: true, min: 0 });
      checkOptionalNumber(raw, 'durationMs', index, { integer: true, min: 1 });
      return { ...raw };
    }
    // add_text
    if (typeof raw.text !== 'string' || !raw.text.length) throw fail('INVALID_OPERATIONS', `operations[${index}].text must be a non-empty string`);
    checkOptionalNumber(raw, 'startMs', index, { integer: true, min: 0 });
    checkOptionalNumber(raw, 'durationMs', index, { integer: true, min: 1 });
    checkOptionalNumber(raw, 'size', index, { min: 0.0001 });
    checkOptionalNumber(raw, 'x', index);
    checkOptionalNumber(raw, 'y', index);
    checkOptionalNumber(raw, 'scale', index, { min: 0.0001 });
    checkOptionalNumber(raw, 'rotation', index);
    if (raw.color !== undefined && (typeof raw.color !== 'string' || !raw.color.trim())) throw fail('INVALID_OPERATIONS', `operations[${index}].color must be a non-empty string`);
    if (raw.bold !== undefined && typeof raw.bold !== 'boolean') throw fail('INVALID_OPERATIONS', `operations[${index}].bold must be a boolean`);
    const { type: _type, ...rest } = raw;
    return { type, ...rest };
  });
}

export function normalizeExportOptions(exportOptions) {
  if (!exportOptions || typeof exportOptions !== 'object' || Array.isArray(exportOptions)) {
    throw fail('INVALID_EXPORT_OPTIONS', 'exportOptions must be an object with at least an absolute "directory"');
  }
  const { directory, title, resolution, format, frameRate, outputs } = exportOptions;
  if (typeof directory !== 'string' || !directory || !isAbsolute(directory)) {
    throw fail('INVALID_EXPORT_OPTIONS', 'exportOptions.directory must be an absolute path');
  }
  const unknown = Object.keys(exportOptions).filter((k) => !['directory', 'title', 'resolution', 'format', 'frameRate', 'outputs'].includes(k));
  if (unknown.length) throw fail('INVALID_EXPORT_OPTIONS', `exportOptions has unknown field(s): ${unknown.join(', ')}`);
  const normalized = { directory: resolve(directory), format: format ?? 'MP4', outputs: outputs ?? ['video'], wait: true };
  if (title !== undefined) normalized.title = title;
  if (resolution !== undefined) normalized.resolution = resolution;
  if (frameRate !== undefined) normalized.frameRate = frameRate;
  // Validate options using NativeBridgeClient's own rules without touching the network.
  NativeBridgeClient.normalizeExportOptions(normalized);
  return normalized;
}

/**
 * Apply structured operations directly to a draft that is currently NOT open
 * in the JianYing editor. Uses our own runtime client, never /editor/task.
 */
export async function editDraftDirect({
  projectId,
  draftDir,
  draftName,
  draftsRoot,
  operations,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
  onProgress,
} = {}) {
  if (typeof projectId !== 'string' || !projectId) throw fail('INVALID_PROJECT_ID', 'projectId is required');
  const ops = validateOperations(operations);
  const bridgeClient = bridge || new NativeBridgeClient();
  const state = await bridgeClient.getEditorState();
  if (state?.ready && state.projectId === projectId) {
    throw fail('DRAFT_IS_OPEN_IN_EDITOR',
      `Draft ${projectId} is currently open in the JianYing editor (${state.projectName || 'unknown'}). Switch the editor to another draft/close it before direct editing; the workflow edits the canonical draft file while closed and then opens it again.`,
      { projectId, openProjectId: state.projectId });
  }
  const dir = draftDir !== undefined
    ? assertDraftDirectory(draftDir)
    : await resolveDraftDirectory({ projectId, draftName, draftsRoot: draftsRoot ?? defaultDraftsRoot(), bridge: bridgeClient });

  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({
    ...runtimeOptions,
    ...(workspaceDir ? { workspaceDir } : {}),
  });
  try {
    if (runtime.start) await runtime.start();
    const session = await runtime.openDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}) });
    const results = [];
    const counts = { add_video: 0, add_image: 0, add_text: 0 };
    let startIndex = 0;

    // Unified pre-flight check before ANY write operation so stale state hashes
    // or invalid/missing update_text / subtitle operations reject with ZERO writes.
    const updateOps = ops.filter((o) => o.type === 'update_text');
    const subtitleOps = ops.filter((o) => SUBTITLE_OPERATION_TYPES.has(o.type));
    const transitionOps = ops.filter((o) => TRANSITION_OPERATION_TYPES.has(o.type));
    const visualOps = ops.filter((o) => VISUAL_OPERATION_TYPES.has(o.type));
    const currentInfo = typeof runtime.getSessionInfo === 'function' ? runtime.getSessionInfo() : null;
    const isEmptyDraft = (currentInfo?.segmentCount ?? 0) === 0;
    if (isEmptyDraft && subtitleOps.length > 0) {
      throw fail('SUBTITLE_REQUIRES_SEEDED_MAIN', 'Subtitle operations require an existing seeded <main> video track; create/add the main video first, inspect the draft, then import subtitles.', {
        stage: 'preflight',
      });
    }
    if (isEmptyDraft && transitionOps.length > 0) {
      throw fail('TRANSITION_REQUIRES_SEEDED_MAIN', 'Transition operations require an existing seeded <main> track with at least two adjacent video clips.', {
        stage: 'preflight',
      });
    }
    if (isEmptyDraft && visualOps.length > 0) {
      throw fail('VISUAL_REQUIRES_SEEDED_MAIN', 'Visual operations (adjust/filter/effect) require an existing seeded draft; add media first, inspect the draft, then apply visual edits with expectedStateHash.', {
        stage: 'preflight',
      });
    }
    if ((updateOps.length > 0 || subtitleOps.length > 0 || transitionOps.length > 0 || visualOps.length > 0) && typeof runtime.inspect === 'function') {
      const initialParsed = runtime.inspect({ projectId });
      // R5-0.1: Enforce single request-level expectedStateHash (required for transition/visual ops).
      const reqHash = resolveRequestExpectedStateHash(ops, {
        required: transitionOps.length > 0 || visualOps.length > 0,
        parsedStateHash: initialParsed.state?.verifiable ? (initialParsed.state?.stateHash ?? null) : null,
        stage: 'preflight',
      });
      for (const upd of updateOps) {
        resolvePlainTextTarget(initialParsed, { target: upd.target, expectedText: upd.expectedText });
      }
      if (subtitleOps.length > 0) {
        planSubtitleOperations(initialParsed, subtitleOps);
      }
      if (transitionOps.length > 0) {
        const normalizedTr = transitionOps.map((o) => ({ ...o, expectedStateHash: reqHash }));
        planTransitionOperations(initialParsed, normalizedTr, { requireStateHash: true });
      }
      if (visualOps.length > 0) {
        const normalizedVis = visualOps.map((o) => ({ ...o, expectedStateHash: reqHash }));
        planVisualOperations(initialParsed, normalizedVis, { requireStateHash: true });
      }
    }

    // Unified batch path for DraftRuntimeClient:
    // - Non-empty draft with >= 2 ops OR containing any R2 subtitle / R4 transition / R5 visual op: single applyBatch
    //   (unified precheck + deduplicated resource bind + 1 apply + 1 write).
    const shouldBatch = typeof runtime.applyBatch === 'function' && (
      (!isEmptyDraft && (ops.length >= 2 || subtitleOps.length > 0 || transitionOps.length > 0 || visualOps.length > 0))
      || (isEmptyDraft && ops.length > 2)
    );
    if (shouldBatch) {
      const firstVideoIdx = isEmptyDraft ? ops.findIndex((o) => o.type === 'add_video') : -1;
      if (!isEmptyDraft || firstVideoIdx >= 0) {
        const orderedResults = new Array(ops.length);
        if (firstVideoIdx >= 0) {
          const seedOp = ops[firstVideoIdx];
          const seedResult = await runtime.addVideo({
            path: seedOp.path,
            ...(seedOp.materialStartMs !== undefined ? { materialStartMs: seedOp.materialStartMs } : {}),
            ...(seedOp.durationMs !== undefined ? { durationMs: seedOp.durationMs } : {}),
          });
          counts[seedOp.type] = (counts[seedOp.type] ?? 0) + 1;
          orderedResults[firstVideoIdx] = { index: firstVideoIdx, type: seedOp.type, ...seedResult };
          if (typeof onProgress === 'function') {
            try { onProgress({ index: firstVideoIdx, total: ops.length, type: seedOp.type, result: seedResult }); } catch { /* ignore */ }
          }
        }
        const batchEntries = [];
        for (let i = 0; i < ops.length; i++) {
          if (i !== firstVideoIdx) batchEntries.push({ index: i, op: ops[i] });
        }
        if (batchEntries.length > 0) {
          const batchResults = await runtime.applyBatch(batchEntries.map((e) => e.op));
          for (let j = 0; j < batchResults.length; j++) {
            const { index, op } = batchEntries[j];
            const res = batchResults[j];
            counts[op.type] = (counts[op.type] ?? 0) + 1;
            orderedResults[index] = { index, type: op.type, ...res };
            if (typeof onProgress === 'function') {
              try { onProgress({ index, total: ops.length, type: op.type, result: res }); } catch { /* ignore */ }
            }
          }
        }
        results.push(...orderedResults);
        startIndex = ops.length;
      }
    }

    for (let i = startIndex; i < ops.length; i++) {
      const op = ops[i];
      let result;
      if (op.type === 'set_canvas') result = await runtime.setCanvasSize({ width: op.width, height: op.height });
      else if (op.type === 'add_video') result = await runtime.addVideo({
        path: op.path,
        ...(op.materialStartMs !== undefined ? { materialStartMs: op.materialStartMs } : {}),
        ...(op.durationMs !== undefined ? { durationMs: op.durationMs } : {}),
      });
      else if (op.type === 'add_audio') {
        const { type: _type, ...audioOptions } = op;
        result = await runtime.addAudio(audioOptions);
      }
      else if (op.type === 'add_image') result = await runtime.addImage({
        path: op.path,
        ...(op.startMs !== undefined ? { startMs: op.startMs } : {}),
        ...(op.durationMs !== undefined ? { durationMs: op.durationMs } : {}),
        ...(op.fadeInMs !== undefined ? { fadeInMs: op.fadeInMs } : {}),
        ...(op.fadeOutMs !== undefined ? { fadeOutMs: op.fadeOutMs } : {}),
      });
      else if (op.type === 'update_text') result = await runtime.updateText({
        target: op.target,
        newText: op.newText,
        ...(op.expectedText !== undefined ? { expectedText: op.expectedText } : {}),
        ...(op.expectedStateHash !== undefined ? { expectedStateHash: op.expectedStateHash } : {}),
      });
      else if (op.type === 'add_text') {
        const { type: _type, ...textOptions } = op;
        result = await runtime.addText(textOptions);
      } else if (op.type === 'add_transition' && typeof runtime.addTransition === 'function') {
        result = await runtime.addTransition(op);
      } else if (op.type === 'update_transition' && typeof runtime.updateTransition === 'function') {
        result = await runtime.updateTransition(op);
      } else if (op.type === 'remove_transition' && typeof runtime.removeTransition === 'function') {
        result = await runtime.removeTransition(op);
      } else {
        throw fail('INVALID_OPERATIONS', `Unsupported operation type: ${String(op.type)}`);
      }
      counts[op.type] = (counts[op.type] ?? 0) + 1;
      results.push({ index: i, type: op.type, ...result });
      if (typeof onProgress === 'function') {
        try { onProgress({ index: i, total: ops.length, type: op.type, result }); } catch { /* observer errors must not break editing */ }
      }
    }
    const info = typeof runtime.getSessionInfo === 'function' ? runtime.getSessionInfo() : null;
    const xml = typeof runtime.readXml === 'function' ? runtime.readXml() : null;
    // Aggregate real commit traces deduplicated by requestId (never sum duplicated stats across batch ops).
    const seenReqIds = new Set();
    const commitTraces = [];
    const warnings = [];
    const seenWarningKeys = new Set();
    for (const r of results) {
      const cs = r?.commitStats;
      if (cs && typeof cs === 'object') {
        const key = cs.requestId || `${r.index}`;
        if (!seenReqIds.has(key)) {
          seenReqIds.add(key);
          commitTraces.push(cs);
        }
      }
      if (Array.isArray(r?.warnings)) {
        for (const w of r.warnings) {
          const wKey = `${w?.code}:${w?.canonicalDraftInfoPath}:${w?.error}`;
          if (!seenWarningKeys.has(wKey)) {
            seenWarningKeys.add(wKey);
            warnings.push(w);
          }
        }
      }
    }
    const commitStats = commitTraces.length ? {
      requestCount: commitTraces.length,
      applyAttempts: commitTraces.reduce((s, t) => s + (t.applyAttempts ?? t.applyCount ?? 0), 0),
      applySucceeded: commitTraces.reduce((s, t) => s + (t.applySucceeded ?? t.applyCount ?? 0), 0),
      writeAttempts: commitTraces.reduce((s, t) => s + (t.writeAttempts ?? t.writeCount ?? 0), 0),
      writeSucceeded: commitTraces.reduce((s, t) => s + (t.writeSucceeded ?? t.writeCount ?? 0), 0),
      mirrorAttempts: commitTraces.reduce((s, t) => s + (t.mirrorAttempts ?? 0), 0),
      mirrorSucceeded: commitTraces.reduce((s, t) => s + (t.mirrorSucceeded ?? 0), 0),
      mirrorStatus: commitTraces.some((t) => t.mirrorStatus === 'failed')
        ? 'failed'
        : (commitTraces.some((t) => t.mirrorStatus === 'succeeded') ? 'succeeded' : 'not_applicable'),
      persisted: commitTraces.every((t) => t.persisted === true),
      traces: commitTraces,
    } : null;
    return {
      projectId,
      draftDir: dir,
      session: info ? {
        sessionId: info.sessionId, draftRef: info.draftRef, workspaceDir: info.workspaceDir,
        revision: info.revision, segmentCount: info.segmentCount,
      } : (session || null),
      operations: results,
      commitStats,
      ...(warnings.length ? { warnings } : {}),
      summary: { operationCount: ops.length, counts, revision: info?.revision ?? null, segmentCount: info?.segmentCount ?? null },
      xml,
    };
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
  }
}

/** Edit an existing (currently closed) draft directly, then open it for preview. */
export async function runDirectEditTask({
  projectId, draftDir, draftName, draftsRoot, operations, workspaceDir,
  runtimeOptions, runtimeFactory, bridge, onProgress, openAfter = true,
} = {}) {
  const edit = await editDraftDirect({ projectId, draftDir, draftName, draftsRoot, operations, workspaceDir, runtimeOptions, runtimeFactory, bridge, onProgress });
  if (openAfter === false) return { projectId, draftDir: edit.draftDir, edit, opened: null, preview: null };
  const bridgeClient = bridge || new NativeBridgeClient();
  const opened = await bridgeClient.openDraft({ projectId, confirmSwitch: true });
  const preview = await bridgeClient.getPreviewState({ projectId });
  return { projectId, draftDir: edit.draftDir, edit, opened, preview };
}

/** Edit an existing (currently closed) draft directly, open it, verify timeline, export MP4. */
export async function runDirectEditAndExport({
  projectId, draftDir, draftName, draftsRoot, operations, workspaceDir,
  runtimeOptions, runtimeFactory, bridge, onProgress, exportOptions,
} = {}) {
  const options = normalizeExportOptions(exportOptions);
  const started = Date.now();
  const edit = await editDraftDirect({ projectId, draftDir, draftName, draftsRoot, operations, workspaceDir, runtimeOptions, runtimeFactory, bridge, onProgress });
  const bridgeClient = bridge || new NativeBridgeClient();
  const opened = await bridgeClient.openDraft({ projectId, confirmSwitch: true });
  const preview = await bridgeClient.getPreviewState({ projectId });
  if (!preview || typeof preview.durationUs !== 'number' || preview.durationUs <= 0) {
    throw fail('EMPTY_TIMELINE', `Draft ${projectId} opened with an empty timeline (preview.durationUs=${preview?.durationUs}); refusing to export.`, { projectId, preview });
  }
  const exported = await bridgeClient.startExport({ ...options, projectId });
  return {
    projectId, draftDir: edit.draftDir, edit, opened, preview, export: exported,
    elapsedMs: Date.now() - started,
  };
}

/** Create a new draft, edit it directly with our runtime, open it, verify timeline, export MP4. */
export async function runDirectCreateEditAndExport({
  name, draftId, draftsRoot, operations, workspaceDir,
  runtimeOptions, runtimeFactory, bridge, onProgress, exportOptions,
} = {}) {
  if (typeof name !== 'string' || !name.trim()) throw fail('INVALID_DRAFT_NAME', 'name must be a non-empty string');
  const options = normalizeExportOptions(exportOptions);
  const ops = validateOperations(operations);
  const started = Date.now();
  const bridgeClient = bridge || new NativeBridgeClient();
  const created = await bridgeClient.createDraft({ name, ...(draftId !== undefined ? { draftId } : {}) });
  const dir = assertDraftDirectory(join(resolve(draftsRoot ?? defaultDraftsRoot()), created.name || name));
  const edit = await editDraftDirect({ projectId: created.projectId, draftDir: dir, operations: ops, workspaceDir, runtimeOptions, runtimeFactory, bridge: bridgeClient, onProgress });
  const opened = await bridgeClient.openDraft({ projectId: created.projectId, confirmSwitch: true });
  const preview = await bridgeClient.getPreviewState({ projectId: created.projectId });
  if (!preview || typeof preview.durationUs !== 'number' || preview.durationUs <= 0) {
    throw fail('EMPTY_TIMELINE', `New draft ${created.projectId} opened with an empty timeline (preview.durationUs=${preview?.durationUs}); refusing to export.`, { projectId: created.projectId, preview });
  }
  const exported = await bridgeClient.startExport({ ...options, projectId: created.projectId });
  return {
    created, projectId: created.projectId, draftDir: dir, edit, opened, preview, export: exported,
    elapsedMs: Date.now() - started,
  };
}

/**
 * Read-only inspection of a closed JianYing draft via the standalone
 * DraftRuntimeClient. Never calls openDraft (UI), applyBlueprintTarget, or
 * draft/writeFile.
 */
export async function inspectDraft({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  workspaceDir,
  onlySubtitles = false,
  startMs,
  endMs,
  offset = 0,
  limit,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  let dir;
  if (draftDir !== undefined) {
    dir = assertDraftDirectory(draftDir);
  } else {
    dir = await resolveDraftDirectory({
      projectId: projectId ?? undefined,
      draftName,
      draftsRoot: draftsRoot ?? defaultDraftsRoot(),
      bridge,
    });
  }
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({
    ...runtimeOptions,
    ...(workspaceDir ? { workspaceDir } : {}),
  });
  try {
    if (runtime.start) await runtime.start();
    let parsed;
    if (typeof runtime.inspectDraft === 'function') {
      parsed = await runtime.inspectDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}), projectId, onlySubtitles, startMs, endMs, offset, limit });
    } else {
      await runtime.openDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}) });
      if (typeof runtime.inspect === 'function') parsed = runtime.inspect({ projectId, onlySubtitles, startMs, endMs, offset, limit });
      else throw fail('DRAFT_RUNTIME_UNSUPPORTED', 'Runtime does not implement inspectDraft()');
    }
    if (!parsed.pagination && (onlySubtitles || startMs !== undefined || endMs !== undefined || offset > 0 || limit !== undefined)) {
      return filterDraftInspection(parsed, { onlySubtitles, startMs, endMs, offset, limit });
    }
    return parsed;
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
  }
}

/**
 * Strictly read-only preflight planning for edit operations (0 apply, 0 write,
 * 0 mirror, never opens UI). Shares the exact same planner as real execution.
 */
export async function preflightDraftOperations({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  operations,
  fps = 30,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  const ops = validateOperations(operations);
  let dir;
  if (draftDir !== undefined) {
    dir = assertDraftDirectory(draftDir);
  } else {
    dir = await resolveDraftDirectory({
      projectId: projectId ?? undefined,
      draftName,
      draftsRoot: draftsRoot ?? defaultDraftsRoot(),
      bridge,
    });
  }
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({
    ...runtimeOptions,
    ...(workspaceDir ? { workspaceDir } : {}),
  });
  try {
    if (runtime.start) await runtime.start();
    await runtime.openDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}) });
    if (typeof runtime.preflightOperations === 'function') {
      return runtime.preflightOperations(ops, { projectId, fps });
    }
    const parsed = runtime.inspect({ projectId });
    const subtitleOps = ops.filter((o) => SUBTITLE_OPERATION_TYPES.has(o.type));
    const subtitlePlan = subtitleOps.length ? planSubtitleOperations(parsed, subtitleOps, { fps }) : null;
    const transitionOps = ops.filter((o) => TRANSITION_OPERATION_TYPES.has(o.type));
    const visualOps = ops.filter((o) => VISUAL_OPERATION_TYPES.has(o.type));
    const reqHash = resolveRequestExpectedStateHash(ops, {
      required: false,
      parsedStateHash: parsed.state?.verifiable ? (parsed.state?.stateHash ?? null) : null,
      stage: 'preflight',
    });
    const transitionPlan = transitionOps.length ? planTransitionOperations(parsed, transitionOps, { requireStateHash: false }) : null;
    const visualPlan = visualOps.length ? planVisualOperations(parsed, visualOps, { requireStateHash: false }) : null;
    const missingStateHash = Boolean((transitionOps.length > 0 || visualOps.length > 0) && reqHash === undefined);
    return {
      ok: true,
      dryRun: true,
      executable: !missingStateHash,
      missingStateHash,
      ...(missingStateHash ? { blockedReason: 'expectedStateHash is required for commit' } : {}),
      projectId,
      draftDir: dir,
      stateHash: parsed.state?.stateHash ?? null,
      operationCount: ops.length,
      commitStats: {
        applyAttempts: 0, applySucceeded: 0, writeAttempts: 0, writeSucceeded: 0,
        mirrorAttempts: 0, mirrorSucceeded: 0, mirrorStatus: 'not_applicable', persisted: false,
      },
      subtitlePlan,
      transitionPlan,
      visualPlan,
      cutpoints: parsed.cutpoints || [],
      filters: parsed.filters || [],
      effects: parsed.effects || [],
      adjustments: parsed.adjustments || [],
    };
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
  }
}

/**
 * Read back native `<subtitle>` segments from a closed draft and serialize them
 * to UTF-8 SRT. Explicitly tagged `source: 'serialized_from_readback'` to
 * distinguish from JianYing native subtitle file exports.
 */
export async function exportSubtitlesSrt({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  const inspected = await inspectDraft({
    projectId, draftDir, draftName, draftsRoot, workspaceDir, onlySubtitles: true,
    runtimeOptions, runtimeFactory, bridge,
  });
  const cues = inspected.segments
    .filter((s) => s.type === 'subtitle' && Number.isInteger(s.startMs) && Number.isInteger(s.endMs))
    .sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs))
    .map((s, idx) => ({
      index: idx + 1,
      segId: s.segId,
      xmlId: s.xmlId,
      startMs: s.startMs,
      endMs: s.endMs,
      durationMs: s.durationMs,
      text: s.text ?? '',
    }));
  return {
    source: 'serialized_from_readback',
    projectId: inspected.projectId,
    draftDir: inspected.draftDir,
    stateHash: inspected.state?.stateHash ?? null,
    cueCount: cues.length,
    srtText: serializeSrt(cues),
    cues,
  };
}

export { inspectDraft as inspectDraftDirect };

// ---------------------------------------------------------------------------
// R3 Workflows: Material Inventory, Health/Dedup Audit, Relink Plan/Write,
// and Stateless Native Resource Catalog Search/Bind.
// ---------------------------------------------------------------------------

async function resolveReadOnlyDraftDir({ projectId, draftDir, draftName, draftsRoot, bridge }) {
  if (draftDir !== undefined) {
    const absDir = assertDraftDirectory(draftDir);
    // When both projectId and draftDir are supplied with a bridge that supports listProjects,
    // verify they refer to the same draft directory instead of silently mixing them.
    if (projectId && bridge && typeof bridge.listProjects === 'function') {
      try {
        const resolvedById = await resolveDraftDirectory({
          projectId,
          draftsRoot: draftsRoot ?? defaultDraftsRoot(),
          bridge,
        });
        if (resolve(resolvedById) !== resolve(absDir)) {
          throw fail('DRAFT_IDENTITY_MISMATCH', `Explicit draftDir (${absDir}) does not match projectId "${projectId}" (${resolvedById})`, {
            projectId, draftDir: absDir, resolvedById,
          });
        }
      } catch (err) {
        if (err instanceof BlueprintKitError && err.code === 'DRAFT_IDENTITY_MISMATCH') throw err;
        // If project list query isn't available/offline, honor explicit draftDir
      }
    }
    return absDir;
  }
  return resolveDraftDirectory({
    projectId: projectId ?? undefined,
    draftName,
    draftsRoot: draftsRoot ?? defaultDraftsRoot(),
    bridge,
  });
}

/**
 * R3-A Read-only 3-layer material inventory (files, resources, usages) with
 * full-draft-first filtering & stable pagination. 0 apply, 0 write, 0 mirror, no UI switch.
 */
export async function listMaterials({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  view = 'all',
  kind,
  status,
  filePath,
  assetRef,
  segId,
  offset = 0,
  limit,
  expectedStateHash,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  const dir = await resolveReadOnlyDraftDir({ projectId, draftDir, draftName, draftsRoot, bridge });
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({
    ...runtimeOptions,
    ...(workspaceDir ? { workspaceDir } : {}),
  });
  try {
    if (runtime.start) await runtime.start();
    if (typeof runtime.listMaterials === 'function') {
      return await runtime.listMaterials({
        draftDir: dir,
        ...(workspaceDir ? { workspaceDir } : {}),
        projectId,
        view, kind, status, filePath, assetRef, segId, offset, limit, expectedStateHash,
      });
    }
    await runtime.openDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}) });
    if (typeof runtime.inspectMaterials === 'function') {
      return runtime.inspectMaterials({ projectId, view, kind, status, filePath, assetRef, segId, offset, limit, expectedStateHash });
    }
    throw fail('DRAFT_RUNTIME_UNSUPPORTED', 'Runtime does not implement listMaterials()/inspectMaterials()');
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
  }
}

/**
 * R3-B Read-only material health check, content deduplication & manifest diffing.
 * Quick mode (default) does stat-only checks; deep mode computes SHA-256 + FFprobe.
 */
export async function auditMaterials({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  mode = 'quick',
  allowedRoots = null,
  includePaths = null,
  baselineManifest = null,
  forceRehash = false,
  concurrency = 4,
  probeTimeoutMs = 15000,
  maxFiles = 500,
  ffprobePath = 'ffprobe',
  skipFfprobe = false,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  const inventory = await listMaterials({
    projectId, draftDir, draftName, draftsRoot, workspaceDir, runtimeOptions, runtimeFactory, bridge,
  });
  return auditMaterialsCore(inventory, {
    mode, allowedRoots, includePaths, baselineManifest, forceRehash,
    concurrency, probeTimeoutMs, maxFiles, ffprobePath, skipFfprobe,
  });
}

/**
 * R3-C Strictly read-only candidate search and relink planner (`dryRun: true`).
 */
export async function planRelink({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  searchRoots,
  targetPath,
  targetAssetRef,
  targetSegIds,
  baselineManifest = null,
  expectedSha256 = null,
  selectedCandidatePath = null,
  maxDepth = 6,
  maxCandidates = 50,
  followSymlinks = false,
  timeoutMs = 15000,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  const inventory = await listMaterials({
    projectId, draftDir, draftName, draftsRoot, workspaceDir, runtimeOptions, runtimeFactory, bridge,
  });
  return planRelinkCore(inventory, {
    searchRoots, targetPath, targetAssetRef, targetSegIds,
    baselineManifest, expectedSha256, selectedCandidatePath,
    maxDepth, maxCandidates, followSymlinks, timeoutMs,
  });
}

/**
 * R3-C Native relink write on a CLOSED draft. Requires explicit targetSegIds,
 * newFilePath, verified expectedNewSha256, and expectedStateHash.
 * Defaults to `openAfter: false` (does not switch UI unless caller opts in).
 */
export async function relinkMaterial({
  projectId,
  draftDir,
  draftName,
  draftsRoot,
  targetSegIds,
  oldAssetRefs = null,
  newFilePath,
  expectedNewSha256,
  expectedStateHash,
  baselineManifest = null,
  allowCrossProjectManifest = false,
  expectedSourceProjectId = null,
  searchRoots = null,
  openAfter = false,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  if (typeof projectId !== 'string' || !projectId) throw fail('INVALID_PROJECT_ID', 'projectId is required');
  if (!expectedStateHash || typeof expectedStateHash !== 'string' || !expectedStateHash.trim()) {
    throw fail('INVALID_OPTIONS', '"expectedStateHash" is required for relinkMaterial');
  }
  if (!Array.isArray(targetSegIds) || targetSegIds.length === 0) {
    throw fail('INVALID_OPTIONS', '"targetSegIds" must be a non-empty array of segment IDs');
  }
  if (typeof newFilePath !== 'string' || !isAbsolute(newFilePath)) {
    throw fail('INVALID_OPERATION_PATH', '"newFilePath" must be an absolute path');
  }
  if (!existsSync(newFilePath)) {
    throw fail('INVALID_OPERATION_PATH', `Candidate file does not exist: ${newFilePath}`);
  }
  if (Array.isArray(searchRoots) && searchRoots.length > 0) {
    const realCand = realpathSync(resolve(newFilePath));
    const inside = searchRoots.some((r) => {
      if (typeof r !== 'string' || !isAbsolute(r) || !existsSync(r)) return false;
      const base = realpathSync(resolve(r));
      const rel = relative(base, realCand);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!inside) {
      throw fail('RELINK_OUTSIDE_SEARCH_ROOTS', `Candidate file "${newFilePath}" is outside allowed searchRoots`, {
        newFilePath, searchRoots,
      });
    }
  }

  const bridgeClient = bridge || new NativeBridgeClient();
  const state = await bridgeClient.getEditorState();
  if (state?.ready && state.projectId === projectId) {
    throw fail('DRAFT_IS_OPEN_IN_EDITOR',
      `Draft ${projectId} is currently open in JianYing; close or switch away before relinking so JianYing does not overwrite the saved draft`,
      { projectId, openProjectId: state.projectId, openProjectName: state.projectName });
  }
  const dir = await resolveReadOnlyDraftDir({ projectId, draftDir, draftName, draftsRoot, bridge: bridgeClient });
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({
    ...runtimeOptions,
    ...(workspaceDir ? { workspaceDir } : {}),
  });
  let relinkResult;
  try {
    if (runtime.start) await runtime.start();
    await runtime.openDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}) });
    relinkResult = await runtime.relinkMaterial({
      projectId,
      targetSegIds,
      oldAssetRefs,
      newFilePath,
      expectedNewSha256,
      expectedStateHash,
      baselineManifest,
      allowCrossProjectManifest,
      expectedSourceProjectId,
      searchRoots,
    });
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
  }

  let opened = null;
  let preview = null;
  if (openAfter === true) {
    opened = await bridgeClient.openDraft({ projectId, confirmSwitch: true });
    preview = await bridgeClient.getPreviewState({ projectId });
  }
  return {
    ...relinkResult,
    opened,
    preview,
  };
}

/**
 * R3-D Stateless native JianYing resource catalog search (transition, filter,
 * effect, font, etc.). Uses an isolated temporary scratch draft when draftDir is
 * omitted so NO real JianYing draft or workspace is ever touched.
 */
export async function searchNativeResources({
  type,
  keyword,
  limit = 5,
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  persistToWorkspace = false,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  const validated = validateNativeSearchArgs({ type, keyword, limit });
  let scratchDir = null;
  let targetDir;
  if (draftDir !== undefined || projectId || draftName) {
    targetDir = await resolveReadOnlyDraftDir({ projectId, draftDir, draftName, draftsRoot, bridge });
  } else {
    scratchDir = mkdtempSync(join(tmpdir(), 'jianying-kit-catalog-'));
    writeFileSync(join(scratchDir, 'draft_info.json'), JSON.stringify({
      id: 'CATALOG-SCRATCH',
      canvas_config: { width: 1280, height: 720, ratio: 'original' },
      duration: 0,
      fps: 30,
      tracks: [],
      materials: {},
    }));
    targetDir = scratchDir;
  }

  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({
    ...runtimeOptions,
    ...(workspaceDir ? { workspaceDir } : {}),
  });
  try {
    if (runtime.start) await runtime.start();
    await runtime.openDraft({ draftDir: targetDir, ...(workspaceDir ? { workspaceDir } : {}) });
    return await runtime.searchNativeResources({
      type: validated.type,
      keyword: validated.keyword,
      limit: validated.limit,
      persistToWorkspace: Boolean(persistToWorkspace),
      workspaceDir: workspaceDir ?? null,
    });
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
    if (scratchDir) { try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}

/**
 * R3-D Cross-workspace exact native resource binding (`--import <resourceId> --type <type>`).
 */
export async function bindNativeResource({
  resourceId,
  type,
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  let scratchDir = null;
  let targetDir;
  if (draftDir !== undefined || projectId || draftName) {
    targetDir = await resolveReadOnlyDraftDir({ projectId, draftDir, draftName, draftsRoot, bridge });
  } else {
    scratchDir = mkdtempSync(join(tmpdir(), 'jianying-kit-bind-'));
    writeFileSync(join(scratchDir, 'draft_info.json'), JSON.stringify({
      id: 'BIND-SCRATCH',
      canvas_config: { width: 1280, height: 720, ratio: 'original' },
      duration: 0,
      fps: 30,
      tracks: [],
      materials: {},
    }));
    targetDir = scratchDir;
  }
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({
    ...runtimeOptions,
    ...(workspaceDir ? { workspaceDir } : {}),
  });
  try {
    if (runtime.start) await runtime.start();
    await runtime.openDraft({ draftDir: targetDir, ...(workspaceDir ? { workspaceDir } : {}) });
    return await runtime.bindNativeResource({ resourceId, type, workspaceDir: workspaceDir ?? null });
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
    if (scratchDir) { try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}

// ---------------------------------------------------------------------------
// R6 Workflows: Project Archive, Verify, Restore, Compare
// ---------------------------------------------------------------------------

/** Read-only R6-A archive dependency scan, timeline inventory, and space budget. */
export async function planArchive({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  destParentDir = null,
  mode = 'deep',
  skipFfprobe = false,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
} = {}) {
  const dir = await resolveReadOnlyDraftDir({ projectId, draftDir, draftName, draftsRoot, bridge });
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({ ...runtimeOptions, ...(workspaceDir ? { workspaceDir } : {}) });
  try {
    if (runtime.start) await runtime.start();
    await runtime.openDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}) });
    const parsed = runtime.inspect({ projectId });
    const inventory = runtime.inspectMaterials({ projectId });
    const hashBefore = parsed.state?.stateHash ?? null;
    const plan = await buildArchivePlan({ parsed, inventory, draftDir: dir, projectId, destParentDir, mode, skipFfprobe });
    const hashAfter = runtime.inspect({ projectId }).state?.stateHash ?? null;
    if (hashBefore && hashAfter && hashBefore !== hashAfter) {
      throw fail('DRAFT_STATE_STALE', `Source draft changed during planArchive (${hashBefore} -> ${hashAfter})`);
    }
    return plan;
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
  }
}

/** R6-B atomic, verifiable directory archive creation (requires closed source draft). */
export async function createArchive({
  projectId = null,
  draftDir,
  draftName,
  draftsRoot,
  destParentDir,
  archiveId = null,
  parentArchiveId = null,
  projectName = null,
  expectedStateHash,
  resumeTempDir = null,
  skipFfprobe = false,
  workspaceDir,
  runtimeOptions = {},
  runtimeFactory,
  bridge,
  faultInject = null,
} = {}) {
  const bridgeClient = bridge || null;
  if (projectId && bridgeClient && typeof bridgeClient.getEditorState === 'function') {
    const st = await bridgeClient.getEditorState();
    if (st?.ready && st.projectId === projectId) {
      throw fail('DRAFT_IS_OPEN_IN_EDITOR', `Draft ${projectId} is currently open in JianYing; close or switch away before archiving`);
    }
  }
  const dir = await resolveReadOnlyDraftDir({ projectId, draftDir, draftName, draftsRoot, bridge: bridgeClient });
  const makeRuntime = runtimeFactory || ((opts) => new DraftRuntimeClient(opts));
  const runtime = makeRuntime({ ...runtimeOptions, ...(workspaceDir ? { workspaceDir } : {}) });
  try {
    if (runtime.start) await runtime.start();
    await runtime.openDraft({ draftDir: dir, ...(workspaceDir ? { workspaceDir } : {}) });
    const parsed = runtime.inspect({ projectId });
    const inventory = runtime.inspectMaterials({ projectId });
    const plan = await buildArchivePlan({ parsed, inventory, draftDir: dir, projectId, destParentDir, mode: 'deep', skipFfprobe });
    return await createArchiveFromSnapshot({
      plan,
      parsed,
      inventory,
      destParentDir,
      archiveId,
      parentArchiveId,
      projectName: projectName || draftName || null,
      expectedStateHash,
      resumeTempDir,
      readSourceStateHash: () => runtime.inspect({ projectId }).state?.stateHash ?? null,
      faultInject,
    });
  } finally {
    if (runtime.close) { try { await runtime.close(); } catch { /* best effort */ } }
  }
}

export {
  inspectDraftTimelines,
  verifyArchive,
  planRestore,
  compareArchive,
};

/** R6-C/D wrapper for restoreArchive wiring default draftDir resolver. */
export async function restoreArchiveWorkflow(options = {}) {
  return restoreArchive({
    ...options,
    resolveDraftDirFn: options.resolveDraftDirFn || (({ projectId, bridge, draftsRoot }) => resolveDraftDirectory({ projectId, bridge, draftsRoot: draftsRoot ?? defaultDraftsRoot() })),
  });
}
