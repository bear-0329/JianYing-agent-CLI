// Public entry point for `jianying-blueprint-kit`.
export {
  BlueprintKit,
  LocalLyraExecutor,
  workspaceDirForRef,
  summarizeXml,
  xmlContainsText,
  xmlHasRef,
  extractJsonObject,
  parseAttrs,
  decodeXmlEntities,
  TEXT_LAYOUT_ERR_CODE,
  MISSING_MAIN_TRACK_ERR_CODE,
} from './blueprint-kit.mjs';
export { NativeBridgeClient } from './native-bridge.mjs';
export {
  DraftRuntimeClient,
  VideoEditorGateway,
  initBlueprintWorkspace,
  resolveCanonicalDraftInfoPaths,
  buildOverlayImageXml,
  buildAudioXml,
  buildAbsoluteTextXml,
} from './draft-runtime.mjs';
export {
  parseBlueprintDraft,
  resolvePlainTextTarget,
  updatePlainTextInXml,
  diffDraftSegments,
  filterDraftInspection,
  extractSelectionManifest,
  escapeXmlAttrValue,
  parseXmlElementTree,
} from './draft-xml.mjs';
export {
  parseSrt,
  serializeSrt,
  formatSrtTimestamp,
  normalizeSubtitleCues,
} from './subtitle-srt.mjs';
export {
  ALLOWED_SUBTITLE_STYLE_KEYS,
  DEFAULT_SUBTITLE_STYLE,
  validateSubtitleStyle,
  buildSubtitleXml,
  resolveSubtitleTarget,
  updateSubtitleInXml,
  deleteSubtitlesInXml,
  appendSubtitlesInXml,
  planSubtitleOperations,
} from './subtitle-xml.mjs';
export {
  inspectDraft,
  inspectDraftDirect,
  preflightDraftOperations,
  exportSubtitlesSrt,
  editDraftDirect,
  runDirectEditTask,
  runDirectEditAndExport,
  runDirectCreateEditAndExport,
  validateOperations,
  normalizeExportOptions,
  resolveDraftDirectory,
  defaultDraftsRoot,
  DEFAULT_DRAFTS_ROOT,
  MAX_OPERATIONS,
} from './external-workflow.mjs';
export { BlueprintKitError } from './errors.mjs';
