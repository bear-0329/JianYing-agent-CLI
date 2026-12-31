#!/usr/bin/env node
// Thin CLI for jianying-blueprint-kit (JSON output only).
// - export / create-draft / edit-task / run-export / run-create-export use the
//   native bridge + our direct DraftRuntimeClient (videoeditor-service); they
//   never invoke JianYing's built-in Studio Agent (/editor/task).
// - prepare/add-text/import-asset/add-image/status are auxiliary BlueprintKit
//   commands; they require a lyra-cli-authorized host shell and only write the
//   lyra shadow workspace (not the real App draft).

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BlueprintKit, LocalLyraExecutor } from './blueprint-kit.mjs';
import { NativeBridgeClient } from './native-bridge.mjs';
import {
  inspectDraft,
  preflightDraftOperations,
  exportSubtitlesSrt,
  listMaterials,
  auditMaterials,
  planRelink,
  relinkMaterial,
  searchNativeResources,
  planArchive,
  createArchive,
  verifyArchive,
  planRestore,
  restoreArchiveWorkflow,
  compareArchive,
  runDirectEditTask,
  runDirectEditAndExport,
  runDirectCreateEditAndExport,
} from './external-workflow.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (key.startsWith('no-')) { out[key.slice(3)] = false; continue; }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { out[key] = true; }
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

function makeKit(args) {
  const ref = args.ref;
  if (!ref) throw new Error('--ref is required (e.g. --ref local://my-draft)');
  return new BlueprintKit({
    ref,
    workspacesRoot: args.workspaces ? resolve(args.workspaces) : undefined,
    executor: new LocalLyraExecutor({ cwd: args.cwd ? resolve(args.cwd) : process.cwd() }),
    seedVideoPath: args['seed-video'],
    ffmpegPath: args.ffmpeg || 'ffmpeg',
  });
}

function makeBridge(args) {
  return new NativeBridgeClient({ discoveryPath: args.discovery });
}

function listArg(value) {
  if (value === undefined) return undefined;
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

function bridgeExportOptions(args) {
  const options = {
    title: args.title,
    directory: args.directory ? resolve(String(args.directory)) : undefined,
    resolution: args.resolution,
    format: args.format,
    frameRate: args['frame-rate'] !== undefined ? Number(args['frame-rate']) : undefined,
    outputs: listArg(args.outputs),
  };
  for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];
  return options;
}

function readOperationsArg(args) {
  let raw;
  if (args.operations !== undefined) raw = String(args.operations);
  else if (args['ops-file'] !== undefined) raw = readFileSync(resolve(String(args['ops-file'])), 'utf8');
  else throw new Error('--operations <json> (or --ops-file <path>) is required; this CLI does not prompt the built-in Studio Agent');
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid operations JSON: ${error.message}`);
  }
}

function commonEditArgs(args) {
  const runtimeOptions = {};
  if (args['app-path'] !== undefined) runtimeOptions.appPath = resolve(String(args['app-path']));
  if (args['workspace-root'] !== undefined) runtimeOptions.workspaceRoot = resolve(String(args['workspace-root']));
  if (args.endpoint !== undefined) runtimeOptions.endpoint = String(args.endpoint);
  return {
    workspaceDir: args['workspace-dir'] !== undefined ? resolve(String(args['workspace-dir'])) : undefined,
    draftsRoot: args['drafts-root'] !== undefined ? resolve(String(args['drafts-root'])) : undefined,
    runtimeOptions,
  };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log([
      'Usage: jianying-blueprint-kit <command> [options]',
      '',
      'Direct external-agent commands (native bridge + direct native draft runtime; NO built-in Studio Agent / credits):',
      '  create-draft        --name <name> [--draft-id <id>] [--discovery <path>]',
      '  inspect-draft       (--project-id <id> | --draft-dir <abs> | --draft-name <name>) [--only-subtitles] [--start-ms n] [--end-ms n] [--offset n] [--limit n] [--workspace-dir <abs>] [--drafts-root <abs>]',
      '  list-materials      (--project-id <id> | --draft-dir <abs> | --draft-name <name>) [--view all|files|resources|usages] [--kind <k>] [--status referenced|unreferenced] [--file-path <abs>] [--asset-ref <ref>] [--seg-id <uuid>] [--offset n] [--limit n] [--expected-state-hash <sha>]',
      '  audit-materials     (--project-id <id> | --draft-dir <abs> | --draft-name <name>) [--mode quick|deep] [--baseline-manifest <abs.json>] [--manifest-out <abs.json>] [--force-rehash] [--concurrency n] [--skip-ffprobe]',
      '  plan-relink         (--project-id <id> | --draft-dir <abs> | --draft-name <name>) --search-roots <dir1,dir2> (--target-path <abs> | --target-asset-ref <ref> | --target-seg-ids <id1,id2>) [--baseline-manifest <abs.json>] [--expected-sha256 <hex>] [--selected-candidate <abs>]',
      '  relink-material     --project-id <id> --target-seg-ids <id1,id2> --new-file <abs> --expected-sha256 <hex> --expected-state-hash <sha> [--search-roots <dir1,dir2>] [--open] [--draft-dir <abs>]',
      '  search-resources    --type <transition|filter|effect|font|...> --keyword <kw> [--limit 5]',
      '  preflight           (--project-id <id> | --draft-dir <abs>) (--operations <json> | --ops-file <path>) [--workspace-dir <abs>] [--drafts-root <abs>]',
      '  export-srt          (--project-id <id> | --draft-dir <abs>) [--out <abs.srt>] [--workspace-dir <abs>] [--drafts-root <abs>]',
      '  edit-task           --project-id <id> (--operations <json> | --ops-file <path>) [--no-open] [--draft-dir <abs>] [--workspace-dir <abs>] [--drafts-root <abs>]',
      '  export              --project-id <id> --directory <abs dir> [--title t] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video] [--request-id id] [--no-wait]',
      '  run-export          --project-id <id> (--operations <json> | --ops-file <path>) --directory <abs dir> [--title t] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video]',
      '  run-create-export   --name <name> (--operations <json> | --ops-file <path>) --directory <abs dir> [--title t] [--resolution 480P] [--format MP4] [--frame-rate 30] [--outputs video]',
      '',
      '  Operations JSON supports 24 types (1-200 items): set_canvas, add_video, add_audio, add_image, add_text, update_text, import_subtitles, update_subtitle, shift_subtitles, delete_subtitles, replace_subtitles, set_subtitle_style, add_transition, update_transition, remove_transition, set_adjustments, reset_adjustments, copy_adjustments, add_filter, update_filter, remove_filter, add_effect, update_effect, remove_effect.',
      '  Direct editing requires the target draft to be closed in the editor; the workflow opens it afterwards for preview/export.',
      '',
      'Auxiliary blueprint commands (require a lyra-cli-authorized host shell; write lyra shadow workspace only):',
      '  prepare     --ref <local://...> [--workspaces <dir>] [--seed-video <mp4>]',
      '  add-text    --ref <local://...> --text <text> [--start-ms 0] [--duration-ms 3000] [--size 12] [--color #FFFFFF] [--bold true] [--x 0] [--y 0.32] [--scale 1] [--rotation 0]',
      '  import-asset --ref <local://...> --path <file accessible to the authorized shell>',
      '  add-image   --ref <local://...> --asset-ref <bound ref like image1> [--start-ms 0] [--duration-ms 3000]',
      '  status      --ref <local://...>',
      '',
      'All commands print JSON; failures print {ok:false,code,message} to stderr and exit non-zero.',
    ].join('\n'));
    return;
  }
  let out;
  if (command === 'prepare') {
    const kit = makeKit(args);
    const ready = await kit.ensureReady();
    out = { ok: true, ref: kit.ref, workspaceDir: kit.workspaceDir, seeded: ready.seeded, summary: ready.summary };
  } else if (command === 'add-text') {
    if (!args.text) throw new Error('--text is required');
    const kit = makeKit(args);
    const result = await kit.addText({
      text: String(args.text),
      startMs: args['start-ms'] !== undefined ? Number(args['start-ms']) : 0,
      durationMs: args['duration-ms'] !== undefined ? Number(args['duration-ms']) : 3000,
      size: args.size !== undefined ? Number(args.size) : 12,
      color: args.color || '#FFFFFF',
      bold: args.bold === undefined ? true : String(args.bold) !== 'false',
      x: args.x !== undefined ? Number(args.x) : 0,
      y: args.y !== undefined ? Number(args.y) : 0.32,
      scale: args.scale !== undefined ? Number(args.scale) : 1,
      rotation: args.rotation !== undefined ? Number(args.rotation) : 0,
    });
    out = { ref: kit.ref, workspaceDir: kit.workspaceDir, ...result, readbackXml: result.readback?.xml, readback: result.readback ? { ok: result.readback.ok, errCode: result.readback.errCode, errMsg: result.readback.errMsg } : undefined };
    console.log(JSON.stringify(out, null, 2));
    if (!result.ok) process.exitCode = 2;
    return;
  } else if (command === 'import-asset') {
    if (!args.path) throw new Error('--path is required');
    const kit = makeKit(args);
    const r = await kit.importAsset(String(args.path));
    out = { ref: kit.ref, workspaceDir: kit.workspaceDir, assetId: r.assetId, result: r.result };
  } else if (command === 'add-image') {
    if (!args['asset-ref']) throw new Error('--asset-ref is required');
    const kit = makeKit(args);
    const result = await kit.addImage({
      assetRef: String(args['asset-ref']),
      startMs: args['start-ms'] !== undefined ? Number(args['start-ms']) : 0,
      durationMs: args['duration-ms'] !== undefined ? Number(args['duration-ms']) : 3000,
      x: args.x !== undefined ? Number(args.x) : 0,
      y: args.y !== undefined ? Number(args.y) : 0,
      scale: args.scale !== undefined ? Number(args.scale) : 1,
    });
    out = { ref: kit.ref, workspaceDir: kit.workspaceDir, ...result, readbackXml: result.readback?.xml, readback: result.readback ? { ok: result.readback.ok, errCode: result.readback.errCode, errMsg: result.readback.errMsg } : undefined };
    console.log(JSON.stringify(out, null, 2));
    if (!result.ok) process.exitCode = 2;
    return;
  } else if (command === 'status') {
    const kit = makeKit(args);
    out = await kit.readNative();
    out.workspaceDir = kit.workspaceDir;
  } else if (command === 'create-draft') {
    if (!args.name) throw new Error('--name is required');
    const client = makeBridge(args);
    out = await client.createDraft({ name: String(args.name), draftId: args['draft-id'] });
  } else if (command === 'inspect-draft') {
    if (!args['project-id'] && !args['draft-dir'] && !args['draft-name']) {
      throw new Error('one of --project-id, --draft-dir, or --draft-name is required');
    }
    out = await inspectDraft({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      ...(args['only-subtitles'] === true ? { onlySubtitles: true } : {}),
      ...(args['start-ms'] !== undefined ? { startMs: Number(args['start-ms']) } : {}),
      ...(args['end-ms'] !== undefined ? { endMs: Number(args['end-ms']) } : {}),
      ...(args.offset !== undefined ? { offset: Number(args.offset) } : {}),
      ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
      ...commonEditArgs(args),
      ...(args['project-id'] !== undefined && args['draft-dir'] === undefined ? { bridge: makeBridge(args) } : {}),
    });
  } else if (command === 'list-materials') {
    if (!args['project-id'] && !args['draft-dir'] && !args['draft-name']) {
      throw new Error('one of --project-id, --draft-dir, or --draft-name is required');
    }
    out = await listMaterials({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      ...(args.view !== undefined ? { view: String(args.view) } : {}),
      ...(args.kind !== undefined ? { kind: String(args.kind) } : {}),
      ...(args.status !== undefined ? { status: String(args.status) } : {}),
      ...(args['file-path'] !== undefined ? { filePath: resolve(String(args['file-path'])) } : {}),
      ...(args['asset-ref'] !== undefined ? { assetRef: String(args['asset-ref']) } : {}),
      ...(args['seg-id'] !== undefined ? { segId: String(args['seg-id']) } : {}),
      ...(args.offset !== undefined ? { offset: Number(args.offset) } : {}),
      ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
      ...(args['expected-state-hash'] !== undefined ? { expectedStateHash: String(args['expected-state-hash']) } : {}),
      ...commonEditArgs(args),
      ...(args['project-id'] !== undefined && args['draft-dir'] === undefined ? { bridge: makeBridge(args) } : {}),
    });
  } else if (command === 'audit-materials') {
    if (!args['project-id'] && !args['draft-dir'] && !args['draft-name']) {
      throw new Error('one of --project-id, --draft-dir, or --draft-name is required');
    }
    const baselineManifest = args['baseline-manifest'] !== undefined
      ? JSON.parse(readFileSync(resolve(String(args['baseline-manifest'])), 'utf8'))
      : null;
    out = await auditMaterials({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      mode: args.mode ? String(args.mode) : 'quick',
      baselineManifest,
      forceRehash: args['force-rehash'] === true,
      skipFfprobe: args['skip-ffprobe'] === true,
      ...(args.concurrency !== undefined ? { concurrency: Number(args.concurrency) } : {}),
      ...(args['include-paths'] !== undefined ? { includePaths: listArg(args['include-paths']).map((p) => resolve(p)) } : {}),
      ...commonEditArgs(args),
      ...(args['project-id'] !== undefined && args['draft-dir'] === undefined ? { bridge: makeBridge(args) } : {}),
    });
    if (args['manifest-out'] !== undefined) {
      const mOut = resolve(String(args['manifest-out']));
      writeFileSync(mOut, JSON.stringify(out.manifest, null, 2), 'utf8');
      out.manifestOutPath = mOut;
    }
  } else if (command === 'plan-relink') {
    if (!args['project-id'] && !args['draft-dir'] && !args['draft-name']) {
      throw new Error('one of --project-id, --draft-dir, or --draft-name is required');
    }
    if (!args['search-roots']) throw new Error('--search-roots is required');
    const baselineManifest = args['baseline-manifest'] !== undefined
      ? JSON.parse(readFileSync(resolve(String(args['baseline-manifest'])), 'utf8'))
      : null;
    out = await planRelink({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      searchRoots: listArg(args['search-roots']).map((p) => resolve(p)),
      ...(args['target-path'] !== undefined ? { targetPath: resolve(String(args['target-path'])) } : {}),
      ...(args['target-asset-ref'] !== undefined ? { targetAssetRef: String(args['target-asset-ref']) } : {}),
      ...(args['target-seg-ids'] !== undefined ? { targetSegIds: listArg(args['target-seg-ids']) } : {}),
      baselineManifest,
      ...(args['expected-sha256'] !== undefined ? { expectedSha256: String(args['expected-sha256']) } : {}),
      ...(args['selected-candidate'] !== undefined ? { selectedCandidatePath: resolve(String(args['selected-candidate'])) } : {}),
      ...commonEditArgs(args),
      ...(args['project-id'] !== undefined && args['draft-dir'] === undefined ? { bridge: makeBridge(args) } : {}),
    });
  } else if (command === 'relink-material') {
    if (!args['project-id']) throw new Error('--project-id is required');
    if (!args['target-seg-ids']) throw new Error('--target-seg-ids is required');
    if (!args['new-file']) throw new Error('--new-file is required');
    if (!args['expected-sha256']) throw new Error('--expected-sha256 is required');
    if (!args['expected-state-hash']) throw new Error('--expected-state-hash is required');
    const baselineManifest = args['baseline-manifest'] !== undefined
      ? JSON.parse(readFileSync(resolve(String(args['baseline-manifest'])), 'utf8'))
      : null;
    out = await relinkMaterial({
      projectId: String(args['project-id']),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(baselineManifest ? { baselineManifest } : {}),
      targetSegIds: listArg(args['target-seg-ids']),
      ...(args['old-asset-refs'] !== undefined ? { oldAssetRefs: listArg(args['old-asset-refs']) } : {}),
      newFilePath: resolve(String(args['new-file'])),
      expectedNewSha256: String(args['expected-sha256']),
      expectedStateHash: String(args['expected-state-hash']),
      ...(args['search-roots'] !== undefined ? { searchRoots: listArg(args['search-roots']).map((p) => resolve(p)) } : {}),
      openAfter: args.open === true,
      ...commonEditArgs(args),
      bridge: makeBridge(args),
    });
  } else if (command === 'search-resources') {
    if (!args.type) throw new Error('--type is required');
    if (!args.keyword) throw new Error('--keyword is required');
    out = await searchNativeResources({
      type: String(args.type),
      keyword: String(args.keyword),
      limit: args.limit !== undefined ? Number(args.limit) : 5,
      ...commonEditArgs(args),
    });
  } else if (command === 'preflight') {
    if (!args['project-id'] && !args['draft-dir'] && !args['draft-name']) {
      throw new Error('one of --project-id, --draft-dir, or --draft-name is required');
    }
    const operations = readOperationsArg(args);
    out = await preflightDraftOperations({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      operations,
      ...commonEditArgs(args),
      ...(args['project-id'] !== undefined && args['draft-dir'] === undefined ? { bridge: makeBridge(args) } : {}),
    });
  } else if (command === 'export-srt') {
    if (!args['project-id'] && !args['draft-dir'] && !args['draft-name']) {
      throw new Error('one of --project-id, --draft-dir, or --draft-name is required');
    }
    out = await exportSubtitlesSrt({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      ...commonEditArgs(args),
      ...(args['project-id'] !== undefined && args['draft-dir'] === undefined ? { bridge: makeBridge(args) } : {}),
    });
    if (args.out !== undefined) {
      const outPath = resolve(String(args.out));
      writeFileSync(outPath, out.srtText, 'utf8');
      out.outPath = outPath;
    }
  } else if (command === 'export') {
    if (!args['project-id']) throw new Error('--project-id is required');
    if (!args.directory) throw new Error('--directory is required');
    const client = makeBridge(args);
    out = await client.startExport({
      projectId: String(args['project-id']),
      requestId: args['request-id'],
      ...bridgeExportOptions(args),
      wait: args.wait !== false,
      allowEmptyTimeline: args['allow-empty-timeline'] === true,
    });
  } else if (command === 'edit-task') {
    if (!args['project-id']) throw new Error('--project-id is required');
    const operations = readOperationsArg(args);
    out = await runDirectEditTask({
      projectId: String(args['project-id']),
      operations,
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...commonEditArgs(args),
      openAfter: args.open !== false,
      bridge: makeBridge(args),
    });
  } else if (command === 'run-export') {
    if (!args['project-id']) throw new Error('--project-id is required');
    if (!args.directory) throw new Error('--directory is required');
    const operations = readOperationsArg(args);
    out = await runDirectEditAndExport({
      projectId: String(args['project-id']),
      operations,
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...commonEditArgs(args),
      exportOptions: bridgeExportOptions(args),
      bridge: makeBridge(args),
    });
  } else if (command === 'plan-archive') {
    if (!args['project-id'] && !args['draft-dir'] && !args['draft-name']) throw new Error('one of --project-id, --draft-dir, or --draft-name is required');
    out = await planArchive({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      ...(args['dest-parent'] !== undefined ? { destParentDir: resolve(String(args['dest-parent'])) } : {}),
      mode: args.mode ? String(args.mode) : 'deep',
      skipFfprobe: args['skip-ffprobe'] === true,
      ...commonEditArgs(args),
      ...(args['project-id'] !== undefined && args['draft-dir'] === undefined ? { bridge: makeBridge(args) } : {}),
    });
  } else if (command === 'create-archive') {
    if (!args['dest-parent']) throw new Error('--dest-parent is required');
    if (!args['expected-state-hash']) throw new Error('--expected-state-hash is required');
    out = await createArchive({
      ...(args['project-id'] !== undefined ? { projectId: String(args['project-id']) } : {}),
      ...(args['draft-dir'] !== undefined ? { draftDir: resolve(String(args['draft-dir'])) } : {}),
      ...(args['draft-name'] !== undefined ? { draftName: String(args['draft-name']) } : {}),
      destParentDir: resolve(String(args['dest-parent'])),
      ...(args['archive-id'] !== undefined ? { archiveId: String(args['archive-id']) } : {}),
      ...(args['parent-archive-id'] !== undefined ? { parentArchiveId: String(args['parent-archive-id']) } : {}),
      ...(args['project-name'] !== undefined ? { projectName: String(args['project-name']) } : {}),
      expectedStateHash: String(args['expected-state-hash']),
      ...(args['resume-temp-dir'] !== undefined ? { resumeTempDir: resolve(String(args['resume-temp-dir'])) } : {}),
      skipFfprobe: args['skip-ffprobe'] === true,
      ...commonEditArgs(args),
      bridge: makeBridge(args),
    });
  } else if (command === 'verify-archive') {
    if (!args['archive-dir']) throw new Error('--archive-dir is required');
    out = await verifyArchive(resolve(String(args['archive-dir'])));
  } else if (command === 'plan-restore') {
    if (!args['archive-dir']) throw new Error('--archive-dir is required');
    if (!args['new-project-name']) throw new Error('--new-project-name is required');
    if (!args['managed-media-dir']) throw new Error('--managed-media-dir is required');
    out = await planRestore({
      archiveDir: resolve(String(args['archive-dir'])),
      newProjectName: String(args['new-project-name']),
      managedMediaDir: resolve(String(args['managed-media-dir'])),
      ...(args['drafts-root'] !== undefined ? { draftsRoot: resolve(String(args['drafts-root'])) } : {}),
    });
  } else if (command === 'restore-archive') {
    if (!args['archive-dir']) throw new Error('--archive-dir is required');
    if (!args['new-project-name']) throw new Error('--new-project-name is required');
    if (!args['managed-media-dir']) throw new Error('--managed-media-dir is required');
    out = await restoreArchiveWorkflow({
      archiveDir: resolve(String(args['archive-dir'])),
      newProjectName: String(args['new-project-name']),
      managedMediaDir: resolve(String(args['managed-media-dir'])),
      ...(args['request-id'] !== undefined ? { requestId: String(args['request-id']) } : {}),
      ...(args['expected-manifest-sha256'] !== undefined ? { expectedManifestSha256: String(args['expected-manifest-sha256']) } : {}),
      ...commonEditArgs(args),
      bridge: makeBridge(args),
    });
  } else if (command === 'compare-archive') {
    if (!args.left || !args.right) throw new Error('--left and --right archive directories are required');
    out = compareArchive(resolve(String(args.left)), resolve(String(args.right)));
  } else if (command === 'run-create-export') {
    if (!args.name) throw new Error('--name is required');
    if (!args.directory) throw new Error('--directory is required');
    const operations = readOperationsArg(args);
    out = await runDirectCreateEditAndExport({
      name: String(args.name),
      draftId: args['draft-id'],
      operations,
      ...commonEditArgs(args),
      exportOptions: bridgeExportOptions(args),
      bridge: makeBridge(args),
    });
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((error) => {
  const stage = error.stage !== undefined ? error.stage : error.trace?.stage;
  const payload = {
    ok: false,
    code: error.code,
    message: error.message,
    ...(error.errCode !== undefined ? { errCode: error.errCode } : {}),
    ...(error.errMsg !== undefined ? { errMsg: error.errMsg } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(error.persisted !== undefined ? { persisted: error.persisted } : (error.trace?.persisted !== undefined ? { persisted: error.trace.persisted } : {})),
    ...(error.trace?.requestId ? { requestId: error.trace.requestId } : {}),
    ...(error.trace ? {
      commitStats: {
        applyAttempts: error.trace.applyAttempts,
        applySucceeded: error.trace.applySucceeded,
        writeAttempts: error.trace.writeAttempts,
        writeSucceeded: error.trace.writeSucceeded,
        mirrorAttempts: error.trace.mirrorAttempts,
        mirrorSucceeded: error.trace.mirrorSucceeded,
        mirrorStatus: error.trace.mirrorStatus,
        persisted: error.trace.persisted,
      },
    } : {}),
  };
  console.error(JSON.stringify(payload, null, 2));
  process.exitCode = 1;
});
