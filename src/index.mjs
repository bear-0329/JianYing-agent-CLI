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
  extractSelectionManifest,
  escapeXmlAttrValue,
  parseXmlElementTree,
} from './draft-xml.mjs';
export {
  inspectDraft,
  inspectDraftDirect,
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
