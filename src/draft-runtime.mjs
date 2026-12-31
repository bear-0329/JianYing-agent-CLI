// Direct native draft editing runtime for JianYing Pro (macOS).
//
// This is NOT the built-in Studio Agent path (`/editor/task`). It drives the
// local `videoeditor-service` bundled with JianYing directly over its Unix
// socket (newline-delimited JSON, protocolVersion 1), using the embedded Lyra
// blueprint commands and native draft persistence. No LLM, login or agent
// credits are involved.
//
// Verified against JianYing Pro 12.0.0 (build 13700). The service protocol is
// an internal implementation detail of the app and may change between versions.

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { BlueprintKitError } from './errors.mjs';
import {
  parseBlueprintDraft,
  resolvePlainTextTarget,
  updatePlainTextInXml,
  extractSelectionManifest,
  filterDraftInspection,
} from './draft-xml.mjs';
import {
  buildSubtitleXml,
  updateSubtitleInXml,
  deleteSubtitlesInXml,
  appendSubtitlesInXml,
  planSubtitleOperations,
} from './subtitle-xml.mjs';
import {
  readWorkspaceMapsWithDiagnostics,
  buildMaterialInventory,
  filterMaterialInventory,
  canonicalizeLocalPath,
} from './material-inventory.mjs';
import {
  hashFileSha256,
  relinkSegmentsInXml,
} from './material-audit.mjs';
import {
  NATIVE_RESOURCE_TYPES,
  validateNativeSearchArgs,
  validatePlatformResourceId,
  parseNativeSearchResult,
  sanitizeNativeErrorDetails,
  verifyExactBoundResource,
} from './native-catalog.mjs';
import {
  applyTransitionXmlMutations,
} from './transition-xml.mjs';
import {
  TRANSITION_OPERATION_TYPES,
  planTransitionOperations,
  resolveRequestExpectedStateHash,
} from './transition-plan.mjs';
import { applyAdjustXmlMutations } from './color-adjustment.mjs';
import {
  applyVisualEffectXmlMutations,
  convertSliderParamsToPanel,
  validateSliderParamsAgainstMetadata,
} from './visual-effects.mjs';
import {
  VISUAL_OPERATION_TYPES,
  planVisualOperations,
} from './visual-plan.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

export function resolveCanonicalDraftInfoPaths(absDraftDir) {
  const rootDraftInfoPath = join(absDraftDir, 'draft_info.json');
  const timelinesProjectPath = join(absDraftDir, 'Timelines', 'project.json');
  if (existsSync(timelinesProjectPath)) {
    let proj;
    try {
      proj = JSON.parse(readFileSync(timelinesProjectPath, 'utf8'));
    } catch (e) {
      throw fail('DRAFT_TIMELINE_INDEX_INVALID', `Timelines/project.json is malformed and cannot be parsed: ${e.message}`, {
        timelinesProjectPath,
      });
    }
    const mainId = typeof proj?.main_timeline_id === 'string' && proj.main_timeline_id.trim()
      ? proj.main_timeline_id.trim()
      : null;
    if (!mainId) {
      throw fail('DRAFT_TIMELINE_INVALID', 'Timelines/project.json is missing a valid main_timeline_id; refusing to guess another timeline', {
        timelinesProjectPath,
      });
    }
    if (Array.isArray(proj?.timelines)) {
      const entry = proj.timelines.find((t) => t && t.id === mainId);
      if (entry && entry.is_marked_delete) {
        throw fail('DRAFT_TIMELINE_INVALID', `Main timeline ${mainId} is marked deleted in Timelines/project.json`, {
          timelinesProjectPath,
          timelineId: mainId,
        });
      }
    }
    const candidatePath = join(absDraftDir, 'Timelines', mainId, 'draft_info.json');
    if (!existsSync(candidatePath)) {
      throw fail('DRAFT_TIMELINE_INVALID', `Main timeline draft_info.json not found for main_timeline_id=${mainId}: ${candidatePath}`, {
        timelinesProjectPath,
        timelineId: mainId,
        expectedPath: candidatePath,
      });
    }
    return {
      canonicalDraftInfoPath: candidatePath,
      rootDraftInfoPath,
      timelineDraftInfoPath: candidatePath,
      timelineId: mainId,
      canonicalSource: 'timeline',
      reason: `Timelines/project.json main_timeline_id=${mainId}`,
    };
  }
  return {
    canonicalDraftInfoPath: rootDraftInfoPath,
    rootDraftInfoPath,
    timelineDraftInfoPath: null,
    timelineId: null,
    canonicalSource: 'root',
    reason: 'Timelines/project.json absent; using root draft_info.json',
  };
}

const REQUIRED_BLUEPRINT_FILES = ['blueprint.json', 'target_draft.xml', 'current_draft.xml', 'resource_map.json', 'id_map.json'];

/** Write the minimal blueprint workspace accepted by native syncBlueprint. */
export function initBlueprintWorkspace(workspaceDir) {
  mkdirSync(workspaceDir, { recursive: true });
  if (existsSync(join(workspaceDir, 'blueprint.json'))) return false;
  writeFileSync(join(workspaceDir, 'blueprint.json'), `${JSON.stringify({ protocol: 'xmldraft', version: 1, target_state: 'uninitialized', target_revision: 0, applied_target_revision: 0 }, null, 2)}\n`);
  writeFileSync(join(workspaceDir, 'target_draft.xml'), '<draft>\n  <main></main>\n  <multi></multi>\n</draft>\n');
  writeFileSync(join(workspaceDir, 'current_draft.xml'), '');
  writeFileSync(join(workspaceDir, 'resource_map.json'), '[]\n');
  writeFileSync(join(workspaceDir, 'id_map.json'), '[]\n');
  return true;
}

function defaultWorkspaceDir(draftDir, workspaceRoot) {
  const root = workspaceRoot || process.env.JIANYING_DRAFT_WORKSPACES || join(tmpdir(), 'jianying-blueprint-kit-workspaces');
  const slug = basename(draftDir).replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 40) || 'draft';
  const hash = createHash('sha256').update(draftDir).digest('hex').slice(0, 12);
  return resolve(root, `${slug}-${hash}`);
}

function laneFor(domain, operation) {
  if (domain === 'system' && operation === 'health') return 'observation';
  if (domain === 'job' && ['getSummary', 'ackOperationResult'].includes(operation)) return 'observation';
  if (domain === 'draft' || domain === 'edit' || domain === 'media') return 'bulk';
  if (domain === 'job' && ['submitOperation', 'getOperationResult'].includes(operation)) return 'bulk';
  return 'control';
}

/**
 * Minimal client for the local videoeditor-service Unix socket.
 * Exposed for tests / advanced callers; normally used through DraftRuntimeClient.
 */
export class VideoEditorGateway {
  constructor(endpoint, { jobTimeoutMs = 180000, pollMs = 150, onDebug } = {}) {
    if (typeof endpoint !== 'string' || !endpoint) throw fail('DRAFT_RUNTIME_ENDPOINT_INVALID', 'endpoint is required');
    this.endpoint = endpoint;
    this.jobTimeoutMs = jobTimeoutMs;
    this.pollMs = pollMs;
    this.onDebug = typeof onDebug === 'function' ? onDebug : null;
    this._lanes = new Map();
    this._health = null;
  }

  _debug(message, extra) {
    if (this.onDebug) {
      try { this.onDebug(message, extra); } catch { /* observer errors must not break the client */ }
    }
  }

  _connectLane(lane) {
    if (this._lanes.has(lane)) return this._lanes.get(lane);
    const promise = new Promise((resolveConnect, rejectConnect) => {
      const state = {
        socket: net.createConnection(this.endpoint),
        lane,
        ready: false,
        closed: false,
        buffer: '',
        pending: new Map(),
        handshakeId: randomUUID(),
        health: null,
        settled: false,
      };
      const failAll = (error) => {
        if (state.closed) return;
        state.closed = true;
        for (const waiter of state.pending.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
        state.pending.clear();
        if (!state.settled) {
          state.settled = true;
          rejectConnect(error);
        }
      };
      const handshakeTimer = setTimeout(() => failAll(fail('DRAFT_RUNTIME_HANDSHAKE_TIMEOUT', `videoeditor-service ${lane} handshake timed out`)), 8000);
      state.socket.setEncoding('utf8');
      state.socket.setNoDelay?.(true);
      state.socket.on('connect', () => {
        state.socket.write(`${JSON.stringify({
          domain: 'system', operation: 'health', id: state.handshakeId, protocolVersion: 1, priority: 'interactive',
          params: { controlTransport: 'persistent-jsonl-v1', controlLane: lane },
        })}\n`);
      });
      state.socket.on('error', (e) => {
        clearTimeout(handshakeTimer);
        failAll(fail('DRAFT_RUNTIME_DISCONNECTED', `videoeditor-service ${lane} socket error: ${e.message}`, { lane }));
      });
      state.socket.on('close', () => {
        clearTimeout(handshakeTimer);
        failAll(fail('DRAFT_RUNTIME_DISCONNECTED', `videoeditor-service ${lane} socket closed`, { lane }));
      });
      state.socket.on('data', (chunk) => {
        state.buffer += chunk;
        let idx;
        while ((idx = state.buffer.indexOf('\n')) >= 0) {
          const line = state.buffer.slice(0, idx).trim();
          state.buffer = state.buffer.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch {
            failAll(fail('DRAFT_RUNTIME_PROTOCOL_ERROR', `invalid JSON from videoeditor-service: ${line.slice(0, 200)}`, { lane }));
            return;
          }
          if (!state.ready) {
            if (msg.id !== state.handshakeId) continue;
            if (!msg.ok || msg.result?.controlTransport !== 'persistent-jsonl-v1' || msg.result?.controlLane !== lane || !Number.isSafeInteger(msg.result?.pid)) {
              failAll(fail('DRAFT_RUNTIME_HANDSHAKE_FAILED', `videoeditor-service handshake rejected on lane ${lane}: ${JSON.stringify(msg).slice(0, 500)}`, { lane }));
              return;
            }
            state.ready = true;
            state.health = msg.result;
            clearTimeout(handshakeTimer);
            state.settled = true;
            resolveConnect(state);
            continue;
          }
          const waiter = state.pending.get(msg.id);
          if (waiter) {
            state.pending.delete(msg.id);
            clearTimeout(waiter.timer);
            waiter.resolve(msg);
          }
        }
      });
    }).catch((error) => {
      this._lanes.delete(lane);
      throw error;
    });
    this._lanes.set(lane, promise);
    return promise;
  }

  async getHealth() {
    if (this._health) return this._health;
    const state = await this._connectLane('bulk');
    this._health = state.health;
    return this._health;
  }

  async request(domain, operation, params, { targetId, priority = 'interactive', lane, timeoutMs = 30000 } = {}) {
    const chosenLane = lane || laneFor(domain, operation);
    const state = await this._connectLane(chosenLane);
    const id = randomUUID();
    const envelope = { id, domain, operation, protocolVersion: 1, priority };
    if (targetId) envelope.targetId = targetId;
    if (params !== undefined) envelope.params = params;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        rejectRequest(fail('DRAFT_RUNTIME_TIMEOUT', `videoeditor-service request timeout: ${domain}/${operation}`, { domain, operation }));
      }, timeoutMs);
      state.pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      try {
        state.socket.write(`${JSON.stringify(envelope)}\n`);
      } catch (e) {
        clearTimeout(timer);
        state.pending.delete(id);
        rejectRequest(fail('DRAFT_RUNTIME_DISCONNECTED', `failed to write to videoeditor-service: ${e.message}`));
      }
    });
  }

  async _requireOk(domain, operation, params, opts) {
    const response = await this.request(domain, operation, params, opts);
    if (!response?.ok) {
      throw fail('DRAFT_RUNTIME_REQUEST_FAILED', `${domain}/${operation} failed: ${response?.error?.message || JSON.stringify(response?.error || response)}`, {
        domain, operation, response,
      });
    }
    return response.result;
  }

  /**
   * Run one native `edit` operation through the job protocol:
   * job/submitOperation → poll job/getSummary → job/getOperationResult → ack.
   */
  async runEditJob(operation, targetId, params, { timeoutMs = this.jobTimeoutMs, pollMs = this.pollMs, ack = true } = {}) {
    const health = await this.getHealth();
    if (health.editOperationProtocol !== 1) {
      throw fail('DRAFT_RUNTIME_UNSUPPORTED', `videoeditor-service does not support editOperationProtocol=1 (got ${health.editOperationProtocol})`, { health });
    }
    const operationId = randomUUID();
    const command = { id: operationId, domain: 'edit', operation, targetId, params, protocolVersion: 1, priority: 'interactive' };
    const submitParams = { operationId, command };
    if (health.operationResultAckProtocol === 1) submitParams.resultAckProtocol = 1;
    const submitted = await this.request('job', 'submitOperation', submitParams, { lane: 'bulk', timeoutMs: 15000 });
    if (!submitted?.ok) {
      throw fail('DRAFT_RUNTIME_JOB_SUBMIT_FAILED', `edit/${operation} submit failed: ${submitted?.error?.message || JSON.stringify(submitted?.error || submitted)}`, { operation, response: submitted });
    }
    let state = submitted.result?.state || 'queued';
    const deadline = Date.now() + timeoutMs;
    let lastSummary = null;
    while (Date.now() < deadline) {
      if (state === 'succeeded') {
        const resultResponse = await this.request('job', 'getOperationResult', { jobId: operationId }, { lane: 'bulk', timeoutMs: 120000 });
        if (ack && health.operationResultAckProtocol === 1) {
          try { await this.request('job', 'ackOperationResult', { jobId: operationId }, { lane: 'observation', timeoutMs: 3000 }); } catch (e) { this._debug('ack failed', e.message); }
        }
        if (!resultResponse?.ok) {
          throw fail('DRAFT_RUNTIME_JOB_RESULT_FAILED', `edit/${operation} result unavailable: ${resultResponse?.error?.message || JSON.stringify(resultResponse?.error || resultResponse)}`, {
            operation, jobId: operationId, response: resultResponse,
          });
        }
        return resultResponse.result?.result ?? resultResponse.result;
      }
      if (state === 'failed' || state === 'cancelled') {
        throw fail('DRAFT_RUNTIME_JOB_FAILED', `edit/${operation} ${state}: ${lastSummary?.error?.message || lastSummary?.error?.code || JSON.stringify(lastSummary?.error || lastSummary || submitted?.error || {}).slice(0, 600)}`, {
          operation, jobId: operationId, state, error: lastSummary?.error || submitted?.error || null,
        });
      }
      await new Promise((r) => setTimeout(r, pollMs));
      lastSummary = await this.request('job', 'getSummary', { jobId: operationId }, { lane: 'observation', timeoutMs: 10000 });
      if (!lastSummary?.ok) {
        throw fail('DRAFT_RUNTIME_JOB_SUMMARY_FAILED', `edit/${operation} summary failed: ${lastSummary?.error?.message || JSON.stringify(lastSummary?.error || lastSummary)}`, {
          operation, jobId: operationId, response: lastSummary,
        });
      }
      state = lastSummary.result?.state;
    }
    throw fail('DRAFT_RUNTIME_TIMEOUT', `edit/${operation} did not finish within ${timeoutMs}ms (last state=${state})`, {
      operation, jobId: operationId, state, error: lastSummary?.error || null,
    });
  }

  close() {
    for (const pending of this._lanes.values()) {
      pending.then((state) => {
        try { state.socket.end(); state.socket.destroy(); } catch { /* ignore */ }
      }).catch(() => {});
    }
    this._lanes.clear();
    this._health = null;
  }
}

class VideoEditorService {
  constructor({ appPath = process.env.JIANYING_APP_PATH || '/Applications/VideoFusion-macOS.app', endpoint, logPath, startupTimeoutMs = 20000 } = {}) {
    this.appPath = appPath;
    this.canvasRoot = join(appPath, 'Contents/Resources/canvas_agent');
    this.frameworks = join(appPath, 'Contents/Frameworks');
    this.bun = join(this.frameworks, 'bun');
    this.preload = join(this.canvasRoot, 'runtime/agent-runtime-addon-preload.mjs');
    this.entry = join(this.canvasRoot, 'runtime/videoeditor-service.mjs');
    let endpointCandidate = endpoint || join(tmpdir(), `jianying-kit-ve-${process.pid}.sock`);
    // macOS sun_path is limited to ~104 bytes; keep our own socket short.
    if (!endpoint && Buffer.byteLength(endpointCandidate) > 96) endpointCandidate = `/tmp/jianying-kit-ve-${process.pid}.sock`;
    this.endpoint = endpointCandidate;
    this.logPath = logPath || join(tmpdir(), `jianying-blueprint-kit-videoeditor-${process.pid}.log`);
    this.startupTimeoutMs = startupTimeoutMs;
    this.child = null;
  }

  _validateInstallation() {
    for (const [label, p] of [['bun runtime', this.bun], ['native preload', this.preload], ['videoeditor-service entry', this.entry]]) {
      if (!existsSync(p)) throw fail('DRAFT_RUNTIME_UNAVAILABLE', `JianYing installation is missing ${label}: ${p}`, { path: p });
    }
    if (!existsSync(join(this.frameworks, 'videoeditor_addon.node'))) {
      throw fail('DRAFT_RUNTIME_UNAVAILABLE', `JianYing installation is missing videoeditor_addon.node under ${this.frameworks}`);
    }
  }

  async start() {
    if (this.child && this.child.exitCode === null) return this.endpoint;
    this._validateInstallation();
    try { rmSync(this.endpoint, { force: true }); } catch { /* ignore */ }
    mkdirSync(dirname(this.logPath), { recursive: true });
    const logFd = openSync(this.logPath, 'a');
    const env = {
      ...process.env,
      AGENT_HOST_PACKAGE_ROOT: this.canvasRoot,
      CUSTOM_AGENT_PACKAGE_ROOT: this.canvasRoot,
      CUSTOM_AGENT_NATIVE_ADDON_DIR: this.frameworks,
      VIDEOEDITOR_SERVICE_ENDPOINT: this.endpoint,
      AGENT_HOST_PARENT_PROCESS_ID: String(process.pid),
      CUSTOM_AGENT_PARENT_PROCESS_ID: String(process.pid),
      VIDEOEDITOR_CLIENT_PID: String(process.pid),
      PATH: `${join(this.appPath, 'Contents/MacOS')}:${this.frameworks}:${join(this.appPath, 'Contents/Resources/agent_runtime_env/mac-arm64/bin')}:${process.env.PATH || ''}`,
      CUSTOM_AGENT_PROCESS_NAME: 'videoeditor-service-bun',
    };
    try {
      this.child = spawn(this.bun, [
        '--external-crash-reporter',
        '--preload', this.preload,
        this.entry,
        '--endpoint', this.endpoint,
      ], { env, cwd: this.canvasRoot, stdio: ['ignore', logFd, logFd] });
    } finally {
      try { closeSync(logFd); } catch { /* ignore */ }
    }
    let exited = null;
    this.child.once('exit', (code, signal) => { exited = { code, signal }; });
    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (exited) throw fail('DRAFT_RUNTIME_UNAVAILABLE', `videoeditor-service exited during startup (code=${exited.code}, signal=${exited.signal}). See ${this.logPath}`, { logPath: this.logPath });
      if (existsSync(this.endpoint)) return this.endpoint;
      await new Promise((r) => setTimeout(r, 100));
    }
    await this.stop();
    throw fail('DRAFT_RUNTIME_UNAVAILABLE', `videoeditor-service socket did not appear within ${this.startupTimeoutMs}ms. See ${this.logPath}`, { endpoint: this.endpoint, logPath: this.logPath });
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      await new Promise((resolveStop) => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (!done) {
            done = true;
            if (timer) clearTimeout(timer);
            resolveStop();
          }
        };
        child.once('exit', finish);
        try { child.kill('SIGTERM'); } catch { finish(); }
        timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } finish(); }, 1800);
        timer.unref?.();
      });
    }
    try { rmSync(this.endpoint, { force: true }); } catch { /* ignore */ }
  }
}

function assertExistingAbsoluteFile(value, field = 'path') {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value)) {
    throw fail('INVALID_OPERATION_PATH', `"${field}" must be an absolute path to an existing file`);
  }
  let stat;
  try { stat = statSync(value); } catch { throw fail('INVALID_OPERATION_PATH', `"${field}" does not exist: ${value}`); }
  if (!stat.isFile()) throw fail('INVALID_OPERATION_PATH', `"${field}" is not a file: ${value}`);
  return resolve(value);
}

function escapeXmlAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeTemplateLiteral(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/`/g, '\\`');
}
function decodeXmlEntities(text) {
  return text.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function finiteNumber(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fail('INVALID_OPTIONS', `"${field}" must be a finite number`);
  return value;
}
function nonNegativeInt(value, field) {
  if (!Number.isInteger(value) || value < 0) throw fail('INVALID_OPTIONS', `"${field}" must be a non-negative integer`);
  return value;
}
function positiveInt(value, field) {
  if (!Number.isInteger(value) || value <= 0) throw fail('INVALID_OPTIONS', `"${field}" must be a positive integer`);
  return value;
}

export function buildOverlayImageXml({ id, assetRef, startMs = 0, durationMs = 3000, fadeInMs = 0, fadeOutMs = 0 }) {
  let kfXml = '';
  const fi = Math.max(0, Math.min(Math.round(fadeInMs), Math.floor(durationMs / 2)));
  const fo = Math.max(0, Math.min(Math.round(fadeOutMs), Math.floor(durationMs / 2)));
  if (fi > 0 || fo > 0) {
    const pts = [];
    if (fi > 0) {
      pts.push(`<keyframe time="0" alpha="0"/>`);
      pts.push(`<keyframe time="${fi}" alpha="1"/>`);
    } else {
      pts.push(`<keyframe time="0" alpha="1"/>`);
    }
    if (fo > 0) {
      const foStart = Math.max(fi, durationMs - fo);
      if (foStart > fi) pts.push(`<keyframe time="${foStart}" alpha="1"/>`);
      pts.push(`<keyframe time="${durationMs}" alpha="0"/>`);
    } else {
      pts.push(`<keyframe time="${durationMs}" alpha="1"/>`);
    }
    kfXml = `<keyframes>${pts.join('')}</keyframes>`;
  }
  return `<image id="${escapeXmlAttr(id)}" ref="${escapeXmlAttr(assetRef)}"><time start="${startMs}" duration="${durationMs}" material_start="0"/><transform layout="absolute" x="0" y="0" scale="1" rotation="0"/>${kfXml}</image>`;
}

export function buildAudioXml({
  id,
  assetRef,
  startMs = 0,
  durationMs = 3000,
  materialStartMs = 0,
  volume = 100,
  fadeInMs = 0,
  fadeOutMs = 0,
  keyframes = [],
}) {
  const fadeXml = (fadeInMs > 0 || fadeOutMs > 0)
    ? `<fade in="${fadeInMs}" out="${fadeOutMs}"/>`
    : '';
  const kfXml = Array.isArray(keyframes) && keyframes.length > 0
    ? `<keyframes>${keyframes.map((k) => `<keyframe time="${Math.round(k.timeMs)}" volume="${Math.round(k.volume)}"/>`).join('')}</keyframes>`
    : '';
  return `<audio id="${escapeXmlAttr(id)}" ref="${escapeXmlAttr(assetRef)}" volume="${Math.round(volume)}"><time start="${startMs}" duration="${durationMs}" material_start="${materialStartMs}"/>${fadeXml}${kfXml}</audio>`;
}

export function buildAbsoluteTextXml({ id, text, startMs = 0, durationMs = 3000, size = 12, color = '#FFFFFF', bold = true, x = 0, y = 0.32, scale = 1, rotation = 0 }) {
  return `<text id="${escapeXmlAttr(id)}" text_alignment="center"><content><sub text="${escapeXmlAttr(text)}" color="${escapeXmlAttr(color)}" text_alpha="1" size="${escapeXmlAttr(size)}" text_bold="${bold ? 'true' : 'false'}"/></content><time start="${escapeXmlAttr(startMs)}" duration="${escapeXmlAttr(durationMs)}"/><transform layout="absolute" x="${escapeXmlAttr(x)}" y="${escapeXmlAttr(y)}" scale="${escapeXmlAttr(scale)}" rotation="${escapeXmlAttr(rotation)}" max_width="-1" max_height="-1"/></text>`;
}

export class DraftRuntimeClient {
  constructor({
    appPath,
    endpoint,
    workspaceRoot,
    workspaceDir,
    gateway,
    mirrorWriter,
    pollMs = 150,
    jobTimeoutMs = 180000,
    startupTimeoutMs = 20000,
    logPath,
    onDebug,
  } = {}) {
    this.appPath = appPath;
    this.endpoint = endpoint;
    this.workspaceRoot = workspaceRoot;
    this.defaultWorkspaceDir = workspaceDir;
    this.pollMs = pollMs;
    this.jobTimeoutMs = jobTimeoutMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.logPath = logPath;
    this.onDebug = onDebug;
    this._injectedGateway = gateway || null;
    this._gateway = gateway || null;
    this._mirrorWriter = typeof mirrorWriter === 'function' ? mirrorWriter : null;
    this._service = null;
    this._session = null;
    this._health = null;
    this._activeTrace = null;
    this._lastTrace = null;
  }

  _debug(message, extra) {
    if (this.onDebug) { try { this.onDebug(message, extra); } catch { /* ignore */ } }
  }

  async start() {
    if (!this._gateway) {
      this._service = new VideoEditorService({ appPath: this.appPath, endpoint: this.endpoint, logPath: this.logPath, startupTimeoutMs: this.startupTimeoutMs });
      await this._service.start();
      this._gateway = new VideoEditorGateway(this._service.endpoint, { jobTimeoutMs: this.jobTimeoutMs, pollMs: this.pollMs, onDebug: this.onDebug });
    }
    const deadline = Date.now() + this.startupTimeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const health = await this._gateway.getHealth();
        if (health?.ready === true && health.editOperationProtocol === 1) {
          this._health = health;
          return { endpoint: this._service?.endpoint ?? this.endpoint, pid: health.pid, health };
        }
        lastError = fail('DRAFT_RUNTIME_NOT_READY', `videoeditor-service not ready (ready=${health?.ready}, editOperationProtocol=${health?.editOperationProtocol})`, { health });
      } catch (e) {
        lastError = e;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const wasInjected = Boolean(this._injectedGateway);
    await this.close();
    if (lastError instanceof BlueprintKitError) throw lastError;
    throw fail('DRAFT_RUNTIME_UNAVAILABLE', `videoeditor-service did not become ready: ${lastError?.message || 'unknown error'}`, { logPath: this._service?.logPath });
  }

  async close() {
    try { await this.closeSession(); } catch { /* best effort */ }
    if (this._gateway && !this._injectedGateway) {
      try { this._gateway.close(); } catch { /* ignore */ }
    }
    if (this._service) {
      try { await this._service.stop(); } catch { /* ignore */ }
    }
    if (!this._injectedGateway) this._gateway = null;
    this._health = null;
  }

  async _ensureStarted() {
    if (!this._gateway || !this._health) await this.start();
    return this._gateway;
  }

  _requireSession() {
    if (!this._session) throw fail('DRAFT_SESSION_NOT_OPEN', 'No draft session is open; call openDraft() first');
    return this._session;
  }

  async _requestOk(domain, operation, params, opts) {
    const gateway = await this._ensureStarted();
    const response = await gateway.request(domain, operation, params, opts);
    if (!response?.ok) {
      throw fail('DRAFT_RUNTIME_REQUEST_FAILED', `${domain}/${operation} failed: ${response?.error?.message || JSON.stringify(response?.error || response)}`, { domain, operation, response });
    }
    if (response.result?.accepted === false) {
      throw fail('DRAFT_RUNTIME_REQUEST_REJECTED', `${domain}/${operation} rejected: ${JSON.stringify(response.result).slice(0, 500)}`, { domain, operation, response });
    }
    return response.result;
  }

  async _runEditJob(operation, params, opts) {
    const gateway = await this._ensureStarted();
    return gateway.runEditJob(operation, this._requireSession().sessionId, params, { timeoutMs: this.jobTimeoutMs, pollMs: this.pollMs, ...opts });
  }

  async _syncInternal({ baselineHash = null } = {}) {
    const session = this._requireSession();
    const resolvedBefore = resolveCanonicalDraftInfoPaths(session.draftDir);
    if (resolvedBefore.canonicalDraftInfoPath !== session.draftInfoPath || resolvedBefore.timelineId !== session.timelineId) {
      throw fail('DRAFT_STATE_STALE', `Canonical draft target changed before syncBlueprint (${session.draftInfoPath} -> ${resolvedBefore.canonicalDraftInfoPath})`, {
        stage: 'before_sync',
        expectedPath: session.draftInfoPath,
        actualPath: resolvedBefore.canonicalDraftInfoPath,
      });
    }
    const hashBeforeSync = this._readDraftInfoHash(session);
    if (baselineHash && hashBeforeSync !== baselineHash) {
      throw fail('DRAFT_STATE_STALE', 'Canonical draft_info.json changed between load and syncBlueprint', {
        stage: 'load_to_sync',
        hashBeforeLoad: baselineHash,
        hashBeforeSync,
      });
    }
    const result = await this._runEditJob('syncBlueprint', {
      workspaceRef: session.workspaceDir,
      currentOnly: false,
      draftRef: session.draftRef,
      draftRootPath: session.draftDir,
    });
    if (!result?.ok || result.envelope?.err_code !== 0) {
      throw fail('DRAFT_SYNC_FAILED', `syncBlueprint failed: ${result?.envelope?.err_msg || 'unknown error'}`, {
        errCode: result?.envelope?.err_code, errMsg: result?.envelope?.err_msg, result,
      });
    }
    const resolvedAfter = resolveCanonicalDraftInfoPaths(session.draftDir);
    if (resolvedAfter.canonicalDraftInfoPath !== session.draftInfoPath || resolvedAfter.timelineId !== session.timelineId) {
      throw fail('DRAFT_STATE_STALE', `Canonical draft target changed during syncBlueprint (${session.draftInfoPath} -> ${resolvedAfter.canonicalDraftInfoPath})`, {
        stage: 'during_sync',
        expectedPath: session.draftInfoPath,
        actualPath: resolvedAfter.canonicalDraftInfoPath,
      });
    }
    const hashAfterSync = this._readDraftInfoHash(session);
    if (hashAfterSync !== hashBeforeSync) {
      throw fail('DRAFT_STATE_STALE', 'Canonical draft_info.json changed during syncBlueprint', {
        stage: 'during_sync',
        hashBeforeSync,
        hashAfterSync,
      });
    }
    session.revision = Number.isInteger(result.revision) ? result.revision : 0;
    session.baseRevision = Number.isInteger(result.baseRevision) ? result.baseRevision : session.revision;
    session.segmentCount = result.envelope?.result?.segment_count ?? null;
    session.lastSync = result;
    session.needsRefresh = false;
    session.syncedDraftInfoHash = hashAfterSync;
    session.syncedDraftInfoPath = session.draftInfoPath;
    session.syncedTimelineId = session.timelineId;
    return result;
  }

  async openDraft({ draftDir, workspaceDir } = {}) {
    if (this._session) await this.closeSession();
    await this._ensureStarted();
    if (typeof draftDir !== 'string' || !draftDir || !isAbsolute(draftDir)) {
      throw fail('DRAFT_DIRECTORY_INVALID', 'draftDir must be an absolute path');
    }
    const absDraftDir = resolve(draftDir);
    let dirStat;
    try { dirStat = statSync(absDraftDir); } catch { throw fail('DRAFT_NOT_FOUND', `Draft directory not found: ${absDraftDir}`); }
    if (!dirStat.isDirectory()) throw fail('DRAFT_NOT_FOUND', `Draft path is not a directory: ${absDraftDir}`);
    const { canonicalDraftInfoPath, rootDraftInfoPath, timelineDraftInfoPath, timelineId, canonicalSource, reason } = resolveCanonicalDraftInfoPaths(absDraftDir);
    if (!existsSync(canonicalDraftInfoPath)) throw fail('DRAFT_NOT_FOUND', `draft_info.json not found in ${absDraftDir}`);
    const absWorkspace = workspaceDir ? resolve(workspaceDir) : (this.defaultWorkspaceDir ? resolve(this.defaultWorkspaceDir) : defaultWorkspaceDir(absDraftDir, this.workspaceRoot));
    initBlueprintWorkspace(absWorkspace);
    for (const file of REQUIRED_BLUEPRINT_FILES) {
      if (!existsSync(join(absWorkspace, file))) {
        throw fail('DRAFT_WORKSPACE_INVALID', `Blueprint workspace ${absWorkspace} is missing ${file}; delete it to re-initialize or provide a clean workspaceDir`);
      }
    }
    const created = await this._requestOk('player', 'create', { kind: 'draft', serviceGeneration: 1 }, { timeoutMs: 15000 });
    const sessionId = created?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw fail('DRAFT_SESSION_UNAVAILABLE', 'player/create returned no sessionId', { result: created });
    }
    const session = {
      sessionId,
      draftDir: absDraftDir,
      draftInfoPath: canonicalDraftInfoPath,
      rootDraftInfoPath,
      timelineDraftInfoPath,
      timelineId,
      canonicalSource,
      canonicalReason: reason,
      workspaceDir: absWorkspace,
      draftRef: `local://${basename(absDraftDir)}`,
      revision: 0,
      baseRevision: 0,
      segmentCount: null,
      needsRefresh: false,
      lastSync: null,
      syncedDraftInfoHash: null,
      syncedDraftInfoPath: canonicalDraftInfoPath,
      syncedTimelineId: timelineId,
    };
    this._session = session;
    try {
      const hashBeforeLoad = this._readDraftInfoHash(session);
      await this._requestOk('player', 'load', { draftPath: canonicalDraftInfoPath, workspacePath: absDraftDir }, { targetId: sessionId, timeoutMs: 30000 });
      const syncResult = await this._syncInternal({ baselineHash: hashBeforeLoad });
      return {
        sessionId,
        draftDir: absDraftDir,
        draftInfoPath: canonicalDraftInfoPath,
        timelineId,
        workspaceDir: absWorkspace,
        draftRef: session.draftRef,
        revision: session.revision,
        baseRevision: session.baseRevision,
        segmentCount: session.segmentCount,
        xml: this.readXml(),
        sync: syncResult,
      };
    } catch (error) {
      try { await this._requestOk('player', 'destroy', undefined, { targetId: sessionId, timeoutMs: 10000 }); } catch { /* ignore */ }
      this._session = null;
      throw error;
    }
  }

  async closeSession() {
    const session = this._session;
    this._session = null;
    if (!session || !this._gateway) return;
    try {
      await this._gateway.request('player', 'destroy', undefined, { targetId: session.sessionId, timeoutMs: 10000 });
    } catch { /* already gone */ }
  }

  async refreshSession() {
    const session = this._requireSession();
    const { draftDir, workspaceDir } = session;
    await this.closeSession();
    return this.openDraft({ draftDir, workspaceDir });
  }

  readXml() {
    const session = this._requireSession();
    return readFileSync(join(session.workspaceDir, 'current_draft.xml'), 'utf8');
  }

  readTargetXml() {
    const session = this._requireSession();
    return readFileSync(join(session.workspaceDir, 'target_draft.xml'), 'utf8');
  }

  _readDraftInfoHash(session) {
    if (!session?.draftInfoPath || !existsSync(session.draftInfoPath)) {
      throw fail('DRAFT_STATE_UNVERIFIABLE', `Cannot read canonical draft_info.json hash: ${session?.draftInfoPath || 'missing path'}`);
    }
    try {
      return createHash('sha256').update(readFileSync(session.draftInfoPath)).digest('hex');
    } catch (e) {
      throw fail('DRAFT_STATE_UNVERIFIABLE', `Failed to read canonical draft_info.json hash: ${e.message}`, {
        draftInfoPath: session.draftInfoPath,
      });
    }
  }

  _beginTrace(operationName, session) {
    const trace = {
      requestId: randomUUID(),
      operation: operationName,
      stage: 'init',
      timelineId: session.timelineId ?? null,
      canonicalDraftInfoPath: session.draftInfoPath,
      canonicalSource: session.canonicalSource ?? 'root',
      applyAttempts: 0,
      applySucceeded: 0,
      writeAttempts: 0,
      writeSucceeded: 0,
      mirrorAttempts: 0,
      mirrorSucceeded: 0,
      mirrorStatus: 'not_applicable',
      mirrorError: null,
      persisted: false,
      errorCode: null,
      warnings: [],
    };
    this._activeTrace = trace;
    this._lastTrace = trace;
    return trace;
  }

  _snapshotCommitStats(trace) {
    const t = trace || this._lastTrace;
    if (!t) return null;
    return {
      requestId: t.requestId,
      stage: t.stage,
      timelineId: t.timelineId,
      canonicalDraftInfoPath: t.canonicalDraftInfoPath,
      canonicalSource: t.canonicalSource,
      applyAttempts: t.applyAttempts,
      applySucceeded: t.applySucceeded,
      writeAttempts: t.writeAttempts,
      writeSucceeded: t.writeSucceeded,
      mirrorAttempts: t.mirrorAttempts,
      mirrorSucceeded: t.mirrorSucceeded,
      mirrorStatus: t.mirrorStatus,
      mirrorError: t.mirrorError,
      persisted: t.persisted,
      // Backward-compatible aliases (reflecting real observed counts, never hardcoded)
      applyCount: t.applySucceeded,
      writeCount: t.writeSucceeded,
    };
  }

  getLastCommitTrace() {
    return this._lastTrace ? this._snapshotCommitStats(this._lastTrace) : null;
  }

  _readWorkspaceMaps(session) {
    return readWorkspaceMapsWithDiagnostics(session.workspaceDir);
  }

  _readBlueprintMeta(session) {
    try {
      const p = join(session.workspaceDir, 'blueprint.json');
      if (!existsSync(p)) return null;
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  _assertExpectedStateHash(session, expectedStateHash, { stage = 'precheck' } = {}) {
    if (expectedStateHash === undefined) return;
    if (typeof expectedStateHash !== 'string' || !expectedStateHash.trim()) {
      throw fail('INVALID_OPTIONS', '"expectedStateHash" must be a non-empty string when provided', { stage });
    }
    const resolvedNow = resolveCanonicalDraftInfoPaths(session.draftDir);
    if (resolvedNow.canonicalDraftInfoPath !== session.draftInfoPath || resolvedNow.timelineId !== session.timelineId) {
      throw fail('DRAFT_STATE_STALE', `Canonical draft target changed since session opened (expected ${session.draftInfoPath}, now ${resolvedNow.canonicalDraftInfoPath})`, {
        stage,
        expectedPath: session.draftInfoPath,
        actualPath: resolvedNow.canonicalDraftInfoPath,
        expectedTimelineId: session.timelineId,
        actualTimelineId: resolvedNow.timelineId,
        trace: this._snapshotCommitStats(this._activeTrace),
      });
    }
    const draftInfoHash = this._readDraftInfoHash(session);
    if (expectedStateHash !== draftInfoHash) {
      throw fail('DRAFT_STATE_STALE', `Draft state changed since last read (expected ${expectedStateHash}, actual draftInfoHash=${draftInfoHash})`, {
        stage,
        expectedStateHash,
        actualDraftInfoHash: draftInfoHash,
        canonicalDraftInfoPath: session.draftInfoPath,
        timelineId: session.timelineId,
        trace: this._snapshotCommitStats(this._activeTrace),
      });
    }
  }

  _verifyUpdatedTextReadback(parsedAfter, expected) {
    if (expected.segId) {
      const segHits = parsedAfter.segments.filter((s) => s.segId === expected.segId);
      if (segHits.length !== 1) {
        throw fail('DRAFT_READBACK_MISMATCH', `Expected exactly 1 segment with segId="${expected.segId}" on readback, found ${segHits.length}`, {
          target: expected,
          foundCount: segHits.length,
        });
      }
      if (segHits[0].text !== expected.newText) {
        throw fail('DRAFT_READBACK_MISMATCH', `Segment segId="${expected.segId}" readback text mismatch: expected "${expected.newText}", got "${segHits[0].text}"`, {
          target: expected,
          actualText: segHits[0].text,
        });
      }
      return segHits[0];
    }
    const xmlHits = parsedAfter.segments.filter((s) => s.xmlId === expected.xmlId);
    if (xmlHits.length !== 1 || xmlHits[0].text !== expected.newText) {
      throw fail('DRAFT_READBACK_MISMATCH', `Segment xmlId="${expected.xmlId}" did not persist "${expected.newText}" on readback`, {
        target: expected,
        foundCount: xmlHits.length,
        actualText: xmlHits[0]?.text ?? null,
      });
    }
    return xmlHits[0];
  }

  /**
   * Read-only inspection of the currently opened draft session.
   * Never mutates target_draft.xml, never calls applyBlueprintTarget or draft/writeFile.
   */
  inspect({ projectId = null, onlySubtitles = false, startMs, endMs, offset = 0, limit } = {}) {
    const session = this._requireSession();
    const resolvedNow = resolveCanonicalDraftInfoPaths(session.draftDir);
    if (resolvedNow.canonicalDraftInfoPath !== session.draftInfoPath || resolvedNow.timelineId !== session.timelineId) {
      throw fail('DRAFT_STATE_STALE', `Canonical draft target changed during inspect (${session.draftInfoPath} -> ${resolvedNow.canonicalDraftInfoPath})`, {
        stage: 'inspect',
        expectedPath: session.draftInfoPath,
        actualPath: resolvedNow.canonicalDraftInfoPath,
      });
    }
    const hashBefore = this._readDraftInfoHash(session);
    if (session.syncedDraftInfoHash && hashBefore !== session.syncedDraftInfoHash) {
      throw fail('DRAFT_STATE_STALE', 'Canonical draft_info.json changed after syncBlueprint; refusing to pair stale XML with a newer draft hash', {
        stage: 'sync_to_inspect',
        syncedDraftInfoHash: session.syncedDraftInfoHash,
        actualDraftInfoHash: hashBefore,
      });
    }
    const xml = this.readXml();
    const { idMap, resourceMap, selectionIndex } = this._readWorkspaceMaps(session);
    const blueprintMeta = this._readBlueprintMeta(session);
    const hashAfter = this._readDraftInfoHash(session);
    if (hashBefore !== hashAfter) {
      throw fail('DRAFT_STATE_STALE', 'Canonical draft_info.json changed while reading workspace files', {
        stage: 'during_inspect',
        hashBefore,
        hashAfter,
      });
    }
    const parsed = parseBlueprintDraft({
      xml,
      idMap,
      resourceMap,
      selectionIndex,
      blueprintMeta,
      draftInfoHash: hashAfter,
      canonicalDraftInfoPath: session.draftInfoPath,
      canonicalSource: session.canonicalSource,
      timelineId: session.timelineId,
      projectId,
      draftDir: session.draftDir,
      sessionRevision: session.revision,
    });
    return filterDraftInspection(parsed, { onlySubtitles, startMs, endMs, offset, limit });
  }

  /**
   * Open a closed draft in read-only mode (player/create + load + syncBlueprint)
   * and return the structured inspection result without modifying the draft.
   */
  async inspectDraft({ draftDir, workspaceDir, projectId = null, onlySubtitles = false, startMs, endMs, offset = 0, limit } = {}) {
    await this.openDraft({ draftDir, workspaceDir });
    return this.inspect({ projectId, onlySubtitles, startMs, endMs, offset, limit });
  }

  /**
   * Read-only R3-A 3-layer material inventory (files, resources, usages) for the
   * currently opened draft session. Never mutates XML or draft_info.json.
   */
  inspectMaterials({
    projectId = null,
    view = 'all',
    kind,
    status,
    filePath,
    assetRef,
    segId,
    offset = 0,
    limit,
    expectedStateHash,
  } = {}) {
    const session = this._requireSession();
    const parsed = this.inspect({ projectId });
    const xml = this.readXml();
    const { idMap, resourceMap, selectionIndex, mapDiagnostics } = this._readWorkspaceMaps(session);
    const fullInventory = buildMaterialInventory({
      parsed,
      xml,
      idMap,
      resourceMap,
      selectionIndex,
      draftInfoHash: parsed.state?.draftInfoHash ?? null,
      canonicalDraftInfoPath: session.draftInfoPath,
      canonicalSource: session.canonicalSource,
      timelineId: session.timelineId,
      projectId,
      draftDir: session.draftDir,
      sessionRevision: session.revision,
      mapDiagnostics,
    });
    if (view === 'all' && !kind && !status && !filePath && !assetRef && !segId && offset === 0 && limit === undefined && !expectedStateHash) {
      return fullInventory;
    }
    return filterMaterialInventory(fullInventory, {
      view, kind, status, filePath, assetRef, segId, offset, limit, expectedStateHash,
    });
  }

  /**
   * Open a closed draft in read-only mode and return its 3-layer material inventory.
   */
  async listMaterials({ draftDir, workspaceDir, projectId = null, ...filterOpts } = {}) {
    await this.openDraft({ draftDir, workspaceDir });
    return this.inspectMaterials({ projectId, ...filterOpts });
  }

  /**
   * R3-C Native relink of a moved local media file onto exact target segment IDs.
   * Requires verified `expectedNewSha256` (byte-identical copy) and `expectedStateHash`.
   * Re-verifies candidate hash and draft state hash right before native writeFile.
   */
  async relinkMaterial({
    projectId = null,
    targetSegIds,
    oldAssetRefs = null,
    newFilePath,
    expectedNewSha256,
    expectedStateHash,
    baselineManifest = null,
    allowCrossProjectManifest = false,
    expectedSourceProjectId = null,
    searchRoots = null,
  } = {}) {
    if (!Array.isArray(targetSegIds) || targetSegIds.length === 0) {
      throw fail('INVALID_OPTIONS', '"targetSegIds" must be a non-empty array of segment UUIDs');
    }
    const uniqueSegIds = Array.from(new Set(targetSegIds));
    if (uniqueSegIds.length !== targetSegIds.length || uniqueSegIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw fail('INVALID_OPTIONS', '"targetSegIds" must contain unique non-empty strings');
    }
    if (typeof expectedNewSha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(expectedNewSha256.trim())) {
      throw fail('INVALID_OPTIONS', '"expectedNewSha256" must be a 64-character hex SHA-256 fingerprint');
    }
    const wantedSha = expectedNewSha256.trim().toLowerCase();
    const absNewPath = assertExistingAbsoluteFile(newFilePath, 'newFilePath');
    if (Array.isArray(searchRoots) && searchRoots.length > 0) {
      const realCand = canonicalizeLocalPath(absNewPath).canonicalPath;
      const inside = searchRoots.some((r) => {
        if (typeof r !== 'string' || !isAbsolute(r) || !existsSync(r)) return false;
        const base = canonicalizeLocalPath(r).canonicalPath;
        return realCand === base || realCand.startsWith(`${base}/`);
      });
      if (!inside) {
        throw fail('RELINK_OUTSIDE_SEARCH_ROOTS', `Candidate file "${absNewPath}" is outside allowed searchRoots`, {
          newFilePath: absNewPath, searchRoots,
        });
      }
    }

    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('relinkMaterial', session);
    try {
      trace.stage = 'precheck';
      this._assertExpectedStateHash(session, expectedStateHash, { stage: 'precheck' });
      const beforeSha = (await hashFileSha256(absNewPath)).toLowerCase();
      if (beforeSha !== wantedSha) {
        trace.errorCode = 'RELINK_CANDIDATE_HASH_MISMATCH';
        throw fail('RELINK_CANDIDATE_HASH_MISMATCH', `Candidate file SHA-256 mismatch before import (expected ${wantedSha}, got ${beforeSha})`, {
          stage: 'precheck',
          newFilePath: absNewPath,
          expectedSha256: wantedSha,
          actualSha256: beforeSha,
          trace: this._snapshotCommitStats(trace),
        });
      }

      const invBefore = this.inspectMaterials({ projectId });
      const beforeStateHash = invBefore.state?.stateHash ?? null;
      const beforeBySeg = new Map();
      for (const u of invBefore.usages) {
        if (u.isDirectMedia && u.segId) beforeBySeg.set(u.segId, u);
      }

      const targetUsages = [];
      for (const sid of uniqueSegIds) {
        const u = beforeBySeg.get(sid);
        if (!u) {
          trace.errorCode = 'TARGET_SEGMENT_NOT_FOUND';
          throw fail('TARGET_SEGMENT_NOT_FOUND', `Segment segId="${sid}" not found as a direct media segment`, {
            stage: 'precheck', segId: sid, trace: this._snapshotCommitStats(trace),
          });
        }
        if (oldAssetRefs && !oldAssetRefs.includes(u.assetRef)) {
          trace.errorCode = 'RELINK_REF_MISMATCH';
          throw fail('RELINK_REF_MISMATCH', `Segment segId="${sid}" references "${u.assetRef}", not in expected oldAssetRefs`, {
            stage: 'precheck', segId: sid, actualAssetRef: u.assetRef, oldAssetRefs, trace: this._snapshotCommitStats(trace),
          });
        }
        targetUsages.push(u);
      }

      // R6-0.5: ALL targetSegIds in one relink MUST share a single source file/resource identity.
      const distinctSourceKeys = new Set(targetUsages.map((u) => u.fileKey || u.assetRef));
      if (distinctSourceKeys.size > 1) {
        trace.errorCode = 'RELINK_MIXED_SOURCE_SEGMENTS';
        throw fail('RELINK_MIXED_SOURCE_SEGMENTS', `targetSegIds mix multiple distinct source materials (${Array.from(distinctSourceKeys).join(', ')}); relink one source identity at a time`, {
          stage: 'precheck', distinctSourceKeys: Array.from(distinctSourceKeys), trace: this._snapshotCommitStats(trace),
        });
      }

      // R6-0.5: Check segment fingerprint uniqueness BEFORE applying so post-relink UUID reassignment cannot be ambiguous.
      const segCompositeFp = (u) => [u.nodeType, u.container, u.trackRef ?? '', u.order ?? '', u.startMs ?? '', u.timelineDurationMs ?? '', u.materialStartMs ?? '', u.speed ?? ''].join('|');
      const allDirectBefore = invBefore.usages.filter((u) => u.isDirectMedia);
      for (const tu of targetUsages) {
        const fp = segCompositeFp(tu);
        const dupCount = allDirectBefore.filter((x) => segCompositeFp(x) === fp).length;
        if (dupCount > 1) {
          trace.errorCode = 'RELINK_AMBIGUOUS_SEGMENT';
          throw fail('RELINK_AMBIGUOUS_SEGMENT', `Target segment segId="${tu.segId}" shares an identical composite fingerprint with ${dupCount - 1} other segment(s); refusing ambiguous relink`, {
            stage: 'precheck', segId: tu.segId, fingerprint: fp, dupCount, trace: this._snapshotCommitStats(trace),
          });
        }
      }

      // R6-0.5: Authoritative SOURCE fingerprint verification (NEVER let caller self-certify a wrong file).
      let verifiedSourceSha256 = null;
      let sourceFingerprintBasis = null;
      if (baselineManifest && typeof baselineManifest === 'object') {
        const mPid = baselineManifest.projectId ?? null;
        if (mPid && projectId && mPid !== projectId) {
          if (!(allowCrossProjectManifest === true && expectedSourceProjectId === mPid)) {
            trace.errorCode = 'RELINK_MANIFEST_PROJECT_MISMATCH';
            throw fail('RELINK_MANIFEST_PROJECT_MISMATCH', `baselineManifest.projectId (${mPid}) does not match target projectId (${projectId})`, {
              stage: 'precheck', manifestProjectId: mPid, targetProjectId: projectId, trace: this._snapshotCommitStats(trace),
            });
          }
        }
        const mTid = baselineManifest.timelineId ?? null;
        if (mTid && session.timelineId && mTid !== session.timelineId && !allowCrossProjectManifest) {
          trace.errorCode = 'RELINK_MANIFEST_TIMELINE_MISMATCH';
          throw fail('RELINK_MANIFEST_TIMELINE_MISMATCH', `baselineManifest.timelineId (${mTid}) does not match target timelineId (${session.timelineId})`, {
            stage: 'precheck', manifestTimelineId: mTid, targetTimelineId: session.timelineId, trace: this._snapshotCommitStats(trace),
          });
        }
        const mFiles = Array.isArray(baselineManifest.files) ? baselineManifest.files : [];
        const srcFileRec = invBefore.files.find((f) => f.fileKey === targetUsages[0].fileKey || f.assetRefs.includes(targetUsages[0].assetRef)) || null;
        const matchedEntries = mFiles.filter((mf) => {
          if (!mf || typeof mf.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(mf.sha256)) return false;
          const bySeg = Array.isArray(mf.segmentIds) && targetUsages.every((tu) => mf.segmentIds.includes(tu.segId));
          const byRef = Array.isArray(mf.assetRefs) && mf.assetRefs.includes(targetUsages[0].assetRef);
          const byPath = srcFileRec && (mf.canonicalPath === srcFileRec.canonicalPath || (Array.isArray(mf.originalPaths) && srcFileRec.originalPaths.some((p) => mf.originalPaths.includes(p))));
          return bySeg || byRef || byPath;
        });
        const uniqueManifestShas = Array.from(new Set(matchedEntries.map((m) => m.sha256.toLowerCase())));
        if (uniqueManifestShas.length === 1) {
          verifiedSourceSha256 = uniqueManifestShas[0];
          sourceFingerprintBasis = 'baseline_manifest';
        } else if (uniqueManifestShas.length > 1) {
          trace.errorCode = 'RELINK_MANIFEST_AMBIGUOUS';
          throw fail('RELINK_MANIFEST_AMBIGUOUS', `baselineManifest matched conflicting SHA-256 values for target material`, {
            stage: 'precheck', matchedShas: uniqueManifestShas, trace: this._snapshotCommitStats(trace),
          });
        }
      }
      if (!verifiedSourceSha256) {
        // Fall back to live hashing of the original source file ONLY if it is still readable on disk.
        const srcFileRec = invBefore.files.find((f) => f.fileKey === targetUsages[0].fileKey || f.assetRefs.includes(targetUsages[0].assetRef)) || null;
        const origPath = srcFileRec?.canonicalPath || srcFileRec?.originalPaths?.[0] || null;
        if (origPath && existsSync(origPath)) {
          try {
            verifiedSourceSha256 = (await hashFileSha256(origPath)).toLowerCase();
            sourceFingerprintBasis = 'live_source_file';
          } catch { /* unreadable */ }
        }
      }
      if (!verifiedSourceSha256) {
        trace.errorCode = 'RELINK_SOURCE_FINGERPRINT_UNVERIFIED';
        throw fail('RELINK_SOURCE_FINGERPRINT_UNVERIFIED', 'Original source file is unavailable and no matching baselineManifest fingerprint was provided; refusing unverified relink', {
          stage: 'precheck', targetSegIds: uniqueSegIds, trace: this._snapshotCommitStats(trace),
        });
      }
      if (verifiedSourceSha256 !== wantedSha) {
        trace.errorCode = 'RELINK_SOURCE_CANDIDATE_MISMATCH';
        throw fail('RELINK_SOURCE_CANDIDATE_MISMATCH', `Candidate SHA-256 (${wantedSha}) does not match verified source fingerprint (${verifiedSourceSha256} via ${sourceFingerprintBasis})`, {
          stage: 'precheck', verifiedSourceSha256, sourceFingerprintBasis, candidateSha256: wantedSha, trace: this._snapshotCommitStats(trace),
        });
      }

      // Import the replacement file in the current workspace via native resource command
      trace.stage = 'import_resource';
      const imported = await this._importMediaResource(absNewPath);
      const newAssetRef = imported.assetRef;

      // Re-verify state hash and candidate hash right before staging & applying
      this._assertExpectedStateHash(session, expectedStateHash, { stage: 'after_import' });
      const shaBeforeApply = (await hashFileSha256(absNewPath)).toLowerCase();
      if (shaBeforeApply !== wantedSha) {
        trace.errorCode = 'RELINK_CANDIDATE_HASH_MISMATCH';
        throw fail('RELINK_CANDIDATE_HASH_MISMATCH', `Candidate file changed during relink (expected ${wantedSha}, got ${shaBeforeApply})`, {
          stage: 'after_import',
          newFilePath: absNewPath,
          expectedSha256: wantedSha,
          actualSha256: shaBeforeApply,
          trace: this._snapshotCommitStats(trace),
        });
      }

      const baseXml = this.readXml();
      const relinkedXml = relinkSegmentsInXml(baseXml, {
        targetXmlIds: targetUsages.map((u) => u.xmlId),
        newAssetRef,
        expectedOldAssetRefs: oldAssetRefs ?? Array.from(new Set(targetUsages.map((u) => u.assetRef))),
      });
      writeFileSync(join(session.workspaceDir, 'target_draft.xml'), relinkedXml.xml, 'utf8');

      const applied = await this._applyStagedEdit({ expectedStateHash });

      // Readback verification: confirm every relinked segment points to newFilePath and preserved timing.
      // Note: JianYing 12.1+ blueprint compiler reassigns a new UUID seg_id when replacing a segment's
      // material `ref`; match by segId first, then by exact (xmlId, nodeType, container, startMs,
      // timelineDurationMs, materialStartMs) while verifying newFilePath binding and surfacing
      // `{ oldSegId, newSegId, segIdReassigned }` explicitly.
      const invAfter = this.inspectMaterials({ projectId });
      const newCanon = canonicalizeLocalPath(absNewPath).canonicalPath;
      const afterDirectUsages = invAfter.usages.filter((u) => u.isDirectMedia);
      const claimedAfterIdx = new Set();

      const verifiedSegments = [];
      for (const beforeU of targetUsages) {
        let matchIdx = afterDirectUsages.findIndex((u, idx) => !claimedAfterIdx.has(idx) && u.segId === beforeU.segId);
        if (matchIdx < 0) {
          matchIdx = afterDirectUsages.findIndex((u, idx) => !claimedAfterIdx.has(idx)
            && u.nodeType === beforeU.nodeType
            && u.container === beforeU.container
            && (u.xmlId === beforeU.xmlId || (u.startMs === beforeU.startMs && u.timelineDurationMs === beforeU.timelineDurationMs))
            && (beforeU.materialStartMs === null || u.materialStartMs === beforeU.materialStartMs)
            && (beforeU.timelineDurationMs === null || u.timelineDurationMs === beforeU.timelineDurationMs));
        }
        if (matchIdx < 0) {
          throw fail('DRAFT_READBACK_MISMATCH', `Relinked segment segId="${beforeU.segId}" (xmlId="${beforeU.xmlId}") missing on readback`, {
            segId: beforeU.segId, xmlId: beforeU.xmlId,
          });
        }
        claimedAfterIdx.add(matchIdx);
        const afterU = afterDirectUsages[matchIdx];
        const afterFile = invAfter.files.find((f) => f.fileKey === afterU.fileKey || f.assetRefs.includes(afterU.assetRef));
        if (!afterFile || afterFile.canonicalPath !== newCanon) {
          throw fail('DRAFT_READBACK_MISMATCH', `Relinked segment segId="${beforeU.segId}" did not bind to ${newCanon} on readback`, {
            segId: beforeU.segId, expectedPath: newCanon, actualPath: afterFile?.canonicalPath ?? null,
          });
        }
        if (beforeU.materialStartMs !== null && afterU.materialStartMs !== beforeU.materialStartMs) {
          throw fail('DRAFT_READBACK_MISMATCH', `Relinked segment segId="${beforeU.segId}" materialStartMs drifted (${beforeU.materialStartMs} -> ${afterU.materialStartMs})`);
        }
        if (beforeU.timelineDurationMs !== null && afterU.timelineDurationMs !== beforeU.timelineDurationMs) {
          throw fail('DRAFT_READBACK_MISMATCH', `Relinked segment segId="${beforeU.segId}" durationMs drifted (${beforeU.timelineDurationMs} -> ${afterU.timelineDurationMs})`);
        }
        verifiedSegments.push({
          segId: afterU.segId,
          oldSegId: beforeU.segId,
          newSegId: afterU.segId,
          segIdReassigned: afterU.segId !== beforeU.segId,
          xmlId: afterU.xmlId,
          nodeType: afterU.nodeType,
          oldAssetRef: beforeU.assetRef,
          newAssetRef: afterU.assetRef,
          startMs: afterU.startMs,
          endMs: afterU.endMs,
          materialStartMs: afterU.materialStartMs,
          materialEndMs: afterU.materialEndMs,
          speed: afterU.speed,
        });
      }

      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return {
        type: 'relink_material',
        projectId,
        draftDir: session.draftDir,
        timelineId: session.timelineId,
        newAssetRef,
        newFilePath: absNewPath,
        canonicalNewFilePath: newCanon,
        verifiedSha256: wantedSha,
        beforeStateHash,
        afterStateHash: invAfter.state?.stateHash ?? null,
        relinkedCount: verifiedSegments.length,
        relinkedSegments: verifiedSegments,
        untouchedCounts: {
          text: invAfter.segmentCounts?.text ?? 0,
          subtitle: invAfter.segmentCounts?.subtitle ?? 0,
          totalSegments: invAfter.segmentCounts?.total ?? 0,
        },
        readbackVerified: true,
        revision: session.revision,
        commitStats,
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes,
        onDiskBytes: applied.committed.onDiskBytes,
      };
    } finally {
      this._activeTrace = null;
    }
  }

  /**
   * R3-D Search JianYing native catalog (transition/filter/effect/font/etc.) via
   * embedded `draft blueprint resource --search`. By default omits `--workspace`
   * so search is 100% stateless and NEVER mutates any draft or workspace resource_map.json.
   */
  async searchNativeResources({ type, keyword, limit = 5, persistToWorkspace = false, workspaceDir = null } = {}) {
    const validated = validateNativeSearchArgs({ type, keyword, limit });
    const session = this._requireSession();
    const outFile = join(tmpdir(), `jianying-kit-res-search-${process.pid}-${randomUUID().slice(0, 8)}.json`);
    const payload = { search: [{ type: validated.type, keyword: validated.keyword, limit: validated.limit }] };
    const args = ['draft', 'blueprint', 'resource'];
    const targetWs = persistToWorkspace ? (workspaceDir || session.workspaceDir) : null;
    if (targetWs) args.push('--workspace', targetWs);
    args.push('--search', JSON.stringify(payload), '--output', outFile);

    try {
      const raw = await this.runCommand(args);
      if (!raw?.ok || raw?.envelope?.err_code !== 0) {
        const details = sanitizeNativeErrorDetails(raw);
        throw fail('NATIVE_RESOURCE_SEARCH_FAILED', `Native resource search failed for ${validated.type}:"${validated.keyword}" (err_code=${details.errCode}): ${details.errMsg || 'native command failed'}`, {
          type: validated.type,
          keyword: validated.keyword,
          details,
        });
      }
      let fileResult = null;
      if (existsSync(outFile)) {
        try { fileResult = JSON.parse(readFileSync(outFile, 'utf8')); } catch { fileResult = null; }
      }
      const parsed = parseNativeSearchResult(fileResult ?? raw, {
        type: validated.type,
        keyword: validated.keyword,
        limit: validated.limit,
        workspaceBound: Boolean(targetWs),
      });
      return {
        ...parsed,
        draftChanged: Boolean(raw?.draftChanged),
        commitStats: {
          applyAttempts: 0, applySucceeded: 0, writeAttempts: 0, writeSucceeded: 0,
          mirrorAttempts: 0, mirrorSucceeded: 0, mirrorStatus: 'not_applicable', persisted: false,
        },
      };
    } finally {
      try { if (existsSync(outFile)) rmSync(outFile, { force: true }); } catch { /* best effort */ }
    }
  }

  /**
   * R3-D / R4-A0 Exact cross-workspace native resource binding via `--import <resourceId> --type <type>`.
   * Never substitutes candidates (no `|| assets[0]` fallback), checks protocol `ok`/`err_code`,
   * and cross-verifies the bound entry against target workspace `resource_map.json`.
   */
  async bindNativeResource({ resourceId, type, workspaceDir = null, keyword = '' } = {}) {
    const cleanId = validatePlatformResourceId(resourceId, 'resourceId');
    if (typeof type !== 'string' || !NATIVE_RESOURCE_TYPES.includes(type)) {
      throw fail('INVALID_OPTIONS', `type must be one of ${NATIVE_RESOURCE_TYPES.join(', ')}`);
    }
    const session = this._requireSession();
    const targetWs = workspaceDir || session.workspaceDir;
    const raw = await this.runCommand([
      'draft', 'blueprint', 'resource',
      '--workspace', targetWs,
      '--import', cleanId,
      '--type', type,
    ]);
    let resourceMap = null;
    const mapPath = join(targetWs, 'resource_map.json');
    if (existsSync(mapPath)) {
      try { resourceMap = JSON.parse(readFileSync(mapPath, 'utf8')); } catch { resourceMap = null; }
    }
    const bound = verifyExactBoundResource({
      rawResult: raw,
      expectedType: type,
      expectedResourceId: cleanId,
      resourceMap,
      keyword,
    });
    const r = raw?.envelope?.result ?? {};
    return {
      workspaceDir: targetWs,
      searchStrategy: r.search_strategy ?? null,
      persistedToWorkspace: Boolean(r.persisted),
      draftChanged: Boolean(raw?.draftChanged),
      bound,
      commitStats: {
        applyAttempts: 0, applySucceeded: 0, writeAttempts: 0, writeSucceeded: 0,
        mirrorAttempts: 0, mirrorSucceeded: 0, mirrorStatus: 'not_applicable', persisted: false,
      },
    };
  }

  /**
   * Read-only preflight planning for subtitle/text operations (0 apply, 0 write, 0 mirror).
   */
  preflightOperations(ops, { projectId = null, fps = 30 } = {}) {
    const session = this._requireSession();
    const parsed = this.inspect({ projectId });
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.expectedStateHash !== undefined) {
        this._assertExpectedStateHash(session, op.expectedStateHash, { stage: 'preflight' });
      }
      if (op.type === 'update_text') {
        resolvePlainTextTarget(parsed, { target: op.target, expectedText: op.expectedText });
      }
    }
    const subtitleOps = ops.filter((o) => [
      'import_subtitles', 'update_subtitle', 'shift_subtitles',
      'delete_subtitles', 'replace_subtitles', 'set_subtitle_style',
    ].includes(o.type));
    const subtitlePlan = subtitleOps.length ? planSubtitleOperations(parsed, subtitleOps, { fps }) : null;
    const transitionOps = ops.filter((o) => TRANSITION_OPERATION_TYPES.has(o.type));
    const visualOps = ops.filter((o) => VISUAL_OPERATION_TYPES.has(o.type));
    const reqHash = resolveRequestExpectedStateHash(ops, {
      required: false,
      parsedStateHash: parsed.state?.verifiable ? (parsed.state?.stateHash ?? null) : null,
      stage: 'preflight',
    });
    const transitionPlan = transitionOps.length
      ? planTransitionOperations(parsed, transitionOps, { requireStateHash: false })
      : null;
    const visualPlan = visualOps.length
      ? planVisualOperations(parsed, visualOps, { requireStateHash: false })
      : null;
    const missingStateHash = Boolean((transitionOps.length > 0 || visualOps.length > 0) && reqHash === undefined);
    return {
      ok: true,
      dryRun: true,
      executable: !missingStateHash,
      missingStateHash,
      ...(missingStateHash ? { blockedReason: 'expectedStateHash is required for commit' } : {}),
      projectId,
      draftDir: session.draftDir,
      stateHash: parsed.state.stateHash,
      operationCount: ops.length,
      commitStats: {
        applyAttempts: 0,
        applySucceeded: 0,
        writeAttempts: 0,
        writeSucceeded: 0,
        mirrorAttempts: 0,
        mirrorSucceeded: 0,
        mirrorStatus: 'not_applicable',
        persisted: false,
      },
      subtitlePlan,
      transitionPlan,
      visualPlan,
      cutpoints: parsed.cutpoints || [],
      filters: parsed.filters || [],
      effects: parsed.effects || [],
      adjustments: parsed.adjustments || [],
    };
  }

  getSessionInfo() {
    const session = this._requireSession();
    return {
      sessionId: session.sessionId, draftDir: session.draftDir, draftRef: session.draftRef,
      workspaceDir: session.workspaceDir, revision: session.revision, baseRevision: session.baseRevision,
      segmentCount: session.segmentCount, needsRefresh: session.needsRefresh,
    };
  }

  async sync() {
    const result = await this._syncInternal();
    return {
      revision: this._session.revision, baseRevision: this._session.baseRevision,
      segmentCount: this._session.segmentCount, xml: this.readXml(), result,
    };
  }

  /** Run an embedded Lyra CLI command against the loaded draft session. */
  async runCommand(args, { expectedRevision, timeoutMs } = {}) {
    if (!Array.isArray(args) || !args.length || args.some((a) => typeof a !== 'string')) {
      throw fail('DRAFT_COMMAND_INVALID', 'args must be a non-empty array of strings');
    }
    const session = this._requireSession();
    const result = await this._runEditJob('runLyraCommand', {
      args,
      expectedRevision: expectedRevision ?? session.revision,
      draftRootPath: session.draftDir,
    }, { timeoutMs });
    if (Number.isInteger(result?.revision)) session.revision = Math.max(session.revision, result.revision);
    return result;
  }

  async _runEmbedded(args, { expectedRevision, timeoutMs } = {}) {
    const result = await this.runCommand(args, { expectedRevision, timeoutMs });
    if (!result?.ok || result.envelope?.err_code !== 0) {
      throw fail('DRAFT_COMMAND_FAILED', `embedded command failed (err_code=${result?.envelope?.err_code}): ${result?.envelope?.err_msg || 'unknown error'}`, {
        args, errCode: result?.envelope?.err_code, errMsg: result?.envelope?.err_msg, result,
      });
    }
    return result;
  }

  async _writeSnapshot(snapshot, revision, { expectedStateHash } = {}) {
    const session = this._requireSession();
    const trace = this._activeTrace;
    if (!snapshot || typeof snapshot !== 'object') throw fail('DRAFT_SNAPSHOT_INVALID', 'Native edit returned no draftSnapshot');
    if (expectedStateHash !== undefined) {
      if (trace) trace.stage = 'before_write';
      this._assertExpectedStateHash(session, expectedStateHash, { stage: 'before_write' });
    }
    const content = JSON.stringify(snapshot);
    if (trace) {
      trace.stage = 'write_canonical';
      trace.writeAttempts += 1;
    }
    let result;
    try {
      result = await this._requestOk('draft', 'writeFile', { rootPath: session.draftDir, path: session.draftInfoPath, content }, { timeoutMs: 30000 });
    } catch (error) {
      if (trace) {
        trace.errorCode = error?.code || 'DRAFT_COMMIT_FAILED';
        const traceSnap = this._snapshotCommitStats(trace);
        if (error?.code === 'DRAFT_RUNTIME_TIMEOUT' || error?.code === 'DRAFT_RUNTIME_DISCONNECTED') {
          trace.persisted = 'unknown';
          throw fail(error.code, `${error.message} (persistence state unknown; re-inspect draft before retrying)`, {
            stage: trace.stage,
            persisted: 'unknown',
            trace: this._snapshotCommitStats(trace),
          });
        }
        throw fail(error?.code || 'DRAFT_COMMIT_FAILED', error?.message || String(error), {
          stage: trace.stage,
          persisted: false,
          trace: traceSnap,
          ...(error?.response ? { response: error.response } : {}),
        });
      }
      throw error;
    }
    if (typeof result?.accepted !== 'boolean' || result.accepted === false) {
      if (trace) trace.errorCode = 'DRAFT_COMMIT_FAILED';
      throw fail('DRAFT_COMMIT_FAILED', 'draft/writeFile did not acknowledge the commit', {
        result,
        trace: this._snapshotCommitStats(trace),
      });
    }
    if (trace) {
      trace.writeSucceeded += 1;
      trace.persisted = true;
    }

    const warnings = [];
    // In JianYing 12.1+ multi-timeline drafts, the editor loads from Timelines/<main_timeline_id>/draft_info.json.
    // Mirror the encrypted payload to root draft_info.json too when they differ so both stay consistent.
    if (session.timelineDraftInfoPath && session.rootDraftInfoPath && session.rootDraftInfoPath !== session.draftInfoPath) {
      if (trace) {
        trace.stage = 'mirror_root';
        trace.mirrorAttempts += 1;
      }
      try {
        if (this._mirrorWriter) {
          await this._mirrorWriter(session.draftInfoPath, session.rootDraftInfoPath);
        } else {
          writeFileSync(session.rootDraftInfoPath, readFileSync(session.draftInfoPath));
        }
        if (trace) {
          trace.mirrorSucceeded += 1;
          trace.mirrorStatus = 'succeeded';
        }
      } catch (mirrorErr) {
        const errMsg = mirrorErr && mirrorErr.message ? mirrorErr.message : String(mirrorErr);
        const warning = {
          code: 'DRAFT_ROOT_MIRROR_FAILED',
          committed: true,
          message: `Canonical timeline draft_info.json was committed, but root draft_info.json mirror failed: ${errMsg}`,
          canonicalDraftInfoPath: session.draftInfoPath,
          rootDraftInfoPath: session.rootDraftInfoPath,
          error: errMsg,
          recoveryHint: 'Canonical timeline is already persisted. Do NOT retry append operations; fix root file permissions and copy canonical draft_info.json to root draft_info.json if needed.',
        };
        warnings.push(warning);
        if (trace) {
          trace.mirrorStatus = 'failed';
          trace.mirrorError = errMsg;
          trace.warnings.push(warning);
        }
      }
    } else if (trace) {
      trace.mirrorStatus = 'not_applicable';
    }

    if (Number.isInteger(revision)) session.revision = revision;
    try {
      session.syncedDraftInfoHash = this._readDraftInfoHash(session);
    } catch {
      session.syncedDraftInfoHash = null;
    }
    if (trace) trace.stage = 'committed';
    return {
      bytes: Buffer.byteLength(content),
      onDiskBytes: statSync(session.draftInfoPath).size,
      writeResult: result,
      warnings,
    };
  }

  _snapshotSegmentCount(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.tracks)) return null;
    let count = 0;
    for (const track of snapshot.tracks) {
      if (Array.isArray(track?.segments)) count += track.segments.length;
    }
    return count;
  }

  async _applyStagedEdit({ expectedStateHash } = {}) {
    const session = this._requireSession();
    const trace = this._activeTrace;
    if (expectedStateHash !== undefined) {
      if (trace) trace.stage = 'before_apply';
      this._assertExpectedStateHash(session, expectedStateHash, { stage: 'before_apply' });
    }
    if (trace) {
      trace.stage = 'apply_blueprint';
      trace.applyAttempts += 1;
    }
    let result;
    try {
      result = await this._runEditJob('applyBlueprintTarget', {
        workspaceRef: session.workspaceDir,
        draftDirectoryRef: session.draftDir,
        baseCanonicalRevision: session.baseRevision ?? 0,
        expectedRevision: session.revision,
        draftRef: session.draftRef,
        draftRootPath: session.draftDir,
      });
    } catch (error) {
      if (trace) trace.errorCode = error?.code || 'DRAFT_APPLY_FAILED';
      throw error;
    }
    if (!result?.ok || result.envelope?.err_code !== 0 || !result.draftSnapshot) {
      if (trace) trace.errorCode = 'DRAFT_APPLY_FAILED';
      throw fail('DRAFT_APPLY_FAILED', `applyBlueprintTarget failed: ${result?.envelope?.err_msg || 'unknown error'}`, {
        errCode: result?.envelope?.err_code,
        errMsg: result?.envelope?.err_msg,
        result,
        trace: this._snapshotCommitStats(trace),
      });
    }
    if (trace) trace.applySucceeded += 1;
    const revision = Number.isInteger(result.revision) ? result.revision : session.revision + 1;
    const committed = await this._writeSnapshot(result.draftSnapshot, revision, { expectedStateHash });
    session.revision = revision;
    session.segmentCount = this._snapshotSegmentCount(result.draftSnapshot) ?? ((session.segmentCount ?? 0) + 1);
    session.needsRefresh = false;
    return { result, revision, committed };
  }

  _probeMediaDurationMs(absPath) {
    try {
      const out = execFileSync('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', absPath,
      ], { encoding: 'utf8', timeout: 15000 }).trim();
      const sec = Number.parseFloat(out);
      if (Number.isFinite(sec) && sec > 0) return Math.max(1, Math.floor(sec * 1000));
    } catch {
      // fall through
    }
    return null;
  }

  async _importMediaResources(absPaths) {
    const uniquePaths = [];
    const seen = new Set();
    for (const p of absPaths) {
      if (p && !seen.has(p)) {
        seen.add(p);
        uniquePaths.push(p);
      }
    }
    const session = await this._ensureWorkspaceFresh();
    // Chunk imports to avoid overly long argv strings on very large timelines.
    const CHUNK = 20;
    for (let i = 0; i < uniquePaths.length; i += CHUNK) {
      const slice = uniquePaths.slice(i, i + CHUNK).map((p) => ({ path: p }));
      await this._runEmbedded([
        'draft', 'blueprint', 'resource', '--workspace', session.workspaceDir, '--import', JSON.stringify(slice),
      ], { expectedRevision: session.revision });
    }
    let map;
    try { map = JSON.parse(readFileSync(join(session.workspaceDir, 'resource_map.json'), 'utf8')); } catch (e) {
      throw fail('DRAFT_RESOURCE_IMPORT_FAILED', `cannot read resource_map.json: ${e.message}`);
    }
    if (!Array.isArray(map)) throw fail('DRAFT_RESOURCE_IMPORT_FAILED', 'resource_map.json is not an array');
    const byPath = new Map();
    for (const entry of map) {
      if (entry && typeof entry.path === 'string' && typeof entry.asset_id === 'string') {
        let durationMs = null;
        const rawType = String(entry.type || '').toLowerCase();
        if (rawType !== 'image' && rawType !== 'photo') {
          if (Number.isFinite(entry.metadata?.duration_us) && entry.metadata.duration_us > 0) {
            durationMs = Math.round(entry.metadata.duration_us / 1000);
          } else if (Number.isFinite(entry.duration_us) && entry.duration_us > 0) {
            durationMs = Math.round(entry.duration_us / 1000);
          } else if (Number.isFinite(entry.metadata?.duration_ms) && entry.metadata.duration_ms > 0) {
            durationMs = Math.round(entry.metadata.duration_ms);
          } else if (Number.isFinite(entry.duration_ms) && entry.duration_ms > 0) {
            durationMs = Math.round(entry.duration_ms);
          }
        }
        byPath.set(entry.path, { assetRef: entry.asset_id, durationMs, entry });
      }
    }
    for (const p of uniquePaths) {
      if (!byPath.has(p)) {
        throw fail('DRAFT_RESOURCE_IMPORT_FAILED', `resource import did not bind an asset for ${p}`, { path: p });
      }
    }
    return byPath;
  }

  async _importMediaResource(absPath) {
    const byPath = await this._importMediaResources([absPath]);
    return byPath.get(absPath);
  }

  /**
   * Apply one or more non-empty-draft operations (set_canvas, add_video,
   * add_audio, add_image, add_text, update_text, and all 6 native R2 subtitle
   * operations) in a single resource-import + single target_draft.xml commit
   * (`applyBlueprintTarget` + `draft/writeFile`).
   * Validates ALL operations (paths, options, state hashes, targets, subtitle
   * intervals/overlaps/duplicates) BEFORE importing resources or touching disk.
   */
  async applyBatch(ops) {
    if (!Array.isArray(ops) || ops.length === 0) return [];
    const session = await this._ensureWorkspaceFresh();
    if ((session.segmentCount ?? 0) === 0) {
      throw fail('DRAFT_BATCH_REQUIRES_SEEDED_MAIN', 'applyBatch requires an already-seeded <main> track');
    }

    const SUBTITLE_OP_TYPES = new Set([
      'import_subtitles', 'update_subtitle', 'shift_subtitles',
      'delete_subtitles', 'replace_subtitles', 'set_subtitle_style',
    ]);

    const trace = this._beginTrace('applyBatch', session);
    try {
      const baseXml = this.readXml();
      if (!baseXml || !/<draft\b/.test(baseXml)) {
        throw fail('DRAFT_APPLY_FAILED', 'Cannot locate <draft> root element in blueprint XML');
      }
      const { idMap, resourceMap, selectionIndex } = this._readWorkspaceMaps(session);
      const blueprintMeta = this._readBlueprintMeta(session);
      const draftInfoHash = this._readDraftInfoHash(session);
      const parsedBefore = parseBlueprintDraft({
        xml: baseXml,
        idMap,
        resourceMap,
        selectionIndex,
        blueprintMeta,
        draftInfoHash,
        canonicalDraftInfoPath: session.draftInfoPath,
        canonicalSource: session.canonicalSource,
        timelineId: session.timelineId,
        draftDir: session.draftDir,
        sessionRevision: session.revision,
      });

      // Phase 1: full pre-validation before any resource import or disk write.
      trace.stage = 'precheck';
      // R5-0.1: validate request-level expectedStateHash BEFORE per-op loop so
      // conflicting hashes always report DRAFT_STATE_HASH_CONFLICT cleanly.
      const requiresStateHash = ops.some((o) => o && (TRANSITION_OPERATION_TYPES.has(o.type) || VISUAL_OPERATION_TYPES.has(o.type)));
      const requestHash = resolveRequestExpectedStateHash(ops, {
        required: requiresStateHash,
        parsedStateHash: draftInfoHash,
        stage: 'precheck',
      });
      const mediaPaths = [];
      let workingXml = baseXml;
      const preResolvedUpdates = new Map();
      const subtitleOpsWithIndex = [];
      const transitionOpsWithIndex = [];
      const visualOpsWithIndex = [];
      let batchExpectedStateHash = requestHash;
      let hasMutatingOp = false;

      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        if (!op || typeof op !== 'object') throw fail('INVALID_OPERATIONS', `batch op[${i}] must be an object`);
        if (op.expectedStateHash !== undefined) {
          this._assertExpectedStateHash(session, op.expectedStateHash, { stage: 'precheck' });
          batchExpectedStateHash = op.expectedStateHash;
        }
        if (op.type === 'set_canvas') {
          positiveInt(op.width, 'width');
          positiveInt(op.height, 'height');
          hasMutatingOp = true;
        } else if (op.type === 'add_video') {
          mediaPaths.push(assertExistingAbsoluteFile(op.path, 'path'));
          if (op.materialStartMs !== undefined) nonNegativeInt(op.materialStartMs, 'materialStartMs');
          if (op.durationMs !== undefined) positiveInt(op.durationMs, 'durationMs');
          hasMutatingOp = true;
        } else if (op.type === 'add_audio') {
          mediaPaths.push(assertExistingAbsoluteFile(op.path, 'path'));
          nonNegativeInt(op.startMs ?? 0, 'startMs');
          nonNegativeInt(op.materialStartMs ?? 0, 'materialStartMs');
          const vol = op.volume ?? 100;
          finiteNumber(vol, 'volume');
          if (vol < 0 || vol > 1000) throw fail('INVALID_OPTIONS', '"volume" must be between 0 and 1000');
          nonNegativeInt(op.fadeInMs ?? 0, 'fadeInMs');
          nonNegativeInt(op.fadeOutMs ?? 0, 'fadeOutMs');
          if (op.durationMs !== undefined) positiveInt(op.durationMs, 'durationMs');
          if (op.keyframes !== undefined) {
            if (!Array.isArray(op.keyframes)) throw fail('INVALID_OPTIONS', '"keyframes" must be an array');
            op.keyframes.forEach((k, idx) => {
              if (!k || typeof k !== 'object') throw fail('INVALID_OPTIONS', `keyframes[${idx}] must be an object`);
              nonNegativeInt(k.timeMs, `keyframes[${idx}].timeMs`);
              finiteNumber(k.volume, `keyframes[${idx}].volume`);
              if (k.volume < 0 || k.volume > 1000) throw fail('INVALID_OPTIONS', `keyframes[${idx}].volume must be between 0 and 1000`);
            });
          }
          hasMutatingOp = true;
        } else if (op.type === 'add_image') {
          mediaPaths.push(assertExistingAbsoluteFile(op.path, 'path'));
          nonNegativeInt(op.startMs ?? 0, 'startMs');
          positiveInt(op.durationMs ?? 3000, 'durationMs');
          nonNegativeInt(op.fadeInMs ?? 0, 'fadeInMs');
          nonNegativeInt(op.fadeOutMs ?? 0, 'fadeOutMs');
          hasMutatingOp = true;
        } else if (op.type === 'add_text') {
          if (typeof op.text !== 'string' || !op.text.length) throw fail('INVALID_OPTIONS', '"text" must be a non-empty string');
          nonNegativeInt(op.startMs ?? 0, 'startMs');
          positiveInt(op.durationMs ?? 3000, 'durationMs');
          hasMutatingOp = true;
        } else if (op.type === 'update_text') {
          if (typeof op.newText !== 'string' || !op.newText.length) throw fail('INVALID_OPTIONS', '"newText" must be a non-empty string');
          const currentParsed = parseBlueprintDraft({
            xml: workingXml,
            idMap,
            resourceMap,
            selectionIndex,
            draftInfoHash,
            canonicalDraftInfoPath: session.draftInfoPath,
            canonicalSource: session.canonicalSource,
            timelineId: session.timelineId,
            draftDir: session.draftDir,
            sessionRevision: session.revision,
          });
          const matched = resolvePlainTextTarget(currentParsed, { target: op.target, expectedText: op.expectedText });
          const updated = updatePlainTextInXml(workingXml, {
            targetXmlId: matched.xmlId,
            expectedText: op.expectedText,
            newText: op.newText,
          });
          workingXml = updated.xml;
          preResolvedUpdates.set(i, {
            segId: matched.segId,
            xmlId: matched.xmlId,
            previousText: updated.previousText,
            newText: op.newText,
          });
          hasMutatingOp = true;
        } else if (SUBTITLE_OP_TYPES.has(op.type)) {
          subtitleOpsWithIndex.push({ index: i, op });
        } else if (TRANSITION_OPERATION_TYPES.has(op.type)) {
          transitionOpsWithIndex.push({ index: i, op });
        } else if (VISUAL_OPERATION_TYPES.has(op.type)) {
          visualOpsWithIndex.push({ index: i, op });
        } else {
          throw fail('INVALID_OPERATIONS', `Unsupported batch operation type: ${String(op.type)}`);
        }
      }

      // Plan and validate all subtitle operations together before any import or write.
      const subtitlePlanByIndex = new Map();
      let subtitlePlan = null;
      if (subtitleOpsWithIndex.length > 0) {
        subtitlePlan = planSubtitleOperations(parsedBefore, subtitleOpsWithIndex.map((x) => x.op));
        for (let k = 0; k < subtitleOpsWithIndex.length; k++) {
          const plan = subtitlePlan.perOpPlans[k];
          subtitlePlanByIndex.set(subtitleOpsWithIndex[k].index, plan);
          if (!plan.noOp) hasMutatingOp = true;
        }
      }

      // Plan and validate all transition operations together before any resource binding or write.
      const transitionPlanByIndex = new Map();
      let transitionPlan = null;
      if (transitionOpsWithIndex.length > 0) {
        const normalizedTrOps = transitionOpsWithIndex.map((x) => ({
          ...x.op,
          expectedStateHash: batchExpectedStateHash,
        }));
        transitionPlan = planTransitionOperations(parsedBefore, normalizedTrOps, { requireStateHash: true });
        for (let k = 0; k < transitionOpsWithIndex.length; k++) {
          const step = transitionPlan.steps[k];
          transitionPlanByIndex.set(transitionOpsWithIndex[k].index, step);
          if (!step.noop) hasMutatingOp = true;
        }
      }

      // Plan and validate all visual operations (adjust/filter/effect) together before any bind/write.
      const visualPlanByIndex = new Map();
      let visualPlan = null;
      if (visualOpsWithIndex.length > 0) {
        const normalizedVisualOps = visualOpsWithIndex.map((x) => ({
          ...x.op,
          expectedStateHash: batchExpectedStateHash,
        }));
        visualPlan = planVisualOperations(parsedBefore, normalizedVisualOps, { requireStateHash: true });
        for (let k = 0; k < visualOpsWithIndex.length; k++) {
          const step = visualPlan.steps[k];
          visualPlanByIndex.set(visualOpsWithIndex[k].index, step);
          if (!step.noop) hasMutatingOp = true;
        }
      }

      // Pure no-op batch (e.g. import_subtitles skip or identical add/update transition/adjust/filter):
      // perform ZERO apply / ZERO write / ZERO mirror.
      if (!hasMutatingOp) {
        trace.stage = 'noop';
        const commitStats = this._snapshotCommitStats(trace);
        return ops.map((op, i) => {
          const sp = subtitlePlanByIndex.get(i);
          const tp = transitionPlanByIndex.get(i);
          const vp = visualPlanByIndex.get(i);
          return {
            type: op.type,
            ...(sp ? {
              duplicateStatus: sp.duplicateStatus,
              inputCount: sp.inputCount,
              addedCount: 0,
              skippedCount: sp.skippedCount,
              noOp: true,
              items: [],
            } : {}),
            ...(tp ? {
              noop: true,
              noOp: true,
              cutpointIndex: tp.cutpointIndex,
              leftSegId: tp.leftSegId,
              rightSegId: tp.rightSegId,
              platformResourceId: tp.platformResourceId,
              requestedDurationMs: tp.requestedDurationMs,
              actualDurationMs: tp.previousDurationMs ?? null,
            } : {}),
            ...(vp ? {
              noop: true,
              noOp: true,
            } : {}),
            revision: session.revision,
            commitStats,
          };
        });
      }

      // Phase 2: import all media resources in one batched call.
      trace.stage = 'import_resources';
      const resourceByPath = mediaPaths.length ? await this._importMediaResources(mediaPaths) : new Map();

      // Phase 2b: deduplicated native resource binding across R4 transitions + R5 filters/effects.
      const boundTransitionRefById = new Map();
      const boundVisualByKey = new Map(); // `${type}:${platformResourceId}` -> bound item
      const boundTransitionStats = [];
      const dedupBindMap = new Map();
      for (const req of (transitionPlan?.requiredResources || [])) {
        dedupBindMap.set(`${req.type}:${req.platformResourceId}`, req);
      }
      for (const req of (visualPlan?.requiredResources || [])) {
        dedupBindMap.set(`${req.type}:${req.platformResourceId}`, req);
      }
      if (dedupBindMap.size > 0) {
        trace.stage = 'bind_resources';
        for (const [key, req] of dedupBindMap.entries()) {
          const boundRes = await this.bindNativeResource({
            resourceId: req.platformResourceId,
            type: req.type,
            workspaceDir: session.workspaceDir,
            keyword: req.keyword || '',
          });
          if (req.type === 'transition') {
            boundTransitionRefById.set(req.platformResourceId, boundRes.bound.workspaceAssetRef);
          } else {
            boundVisualByKey.set(key, boundRes.bound);
          }
          boundTransitionStats.push({
            type: req.type,
            platformResourceId: req.platformResourceId,
            workspaceAssetRef: boundRes.bound.workspaceAssetRef,
            resourceMapVerified: boundRes.bound.resourceMapVerified,
          });
        }
      }

      // Phase 2c: validate effect sliderParams strictly against REAL bound resource metadata BEFORE editing XML!
      if (visualPlan) {
        for (const step of visualPlan.steps) {
          if (step.noop || step.kind !== 'effect' || step.action === 'remove') continue;
          const sp = step.sliderParams || {};
          if (Object.keys(sp).length === 0) continue;
          const bound = boundVisualByKey.get(`effect:${step.platformResourceId}`);
          const declared = bound?.sliderParams || [];
          step.sliderParams = validateSliderParamsAgainstMetadata(sp, declared, { resourceId: step.platformResourceId });
        }
      }

      // Re-verify expectedStateHash after potentially slow media import / resource bind before touching target_draft.xml.
      if (batchExpectedStateHash !== undefined) {
        this._assertExpectedStateHash(session, batchExpectedStateHash, { stage: 'after_import' });
      }

      // Phase 3: build final target_draft.xml starting from workingXml.
      const targetPath = join(session.workspaceDir, 'target_draft.xml');
      let xml = workingXml;
      const mainFragments = [];
      const multiFragments = [];
      const opResults = [];
      const expectedRefs = [];
      const expectedTexts = [];
      const expectedTextUpdates = [];
      const expectedSubUpdates = [];
      const expectedSubDeletions = [];
      const expectedSubAdditions = [];
      const transitionMutations = [];
      const expectedTransitions = [];
      const adjustMutations = [];
      const visualMutations = [];
      const expectedAdjustments = [];
      const expectedVisuals = [];
      let expectedCanvas = null;

      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        if (op.type === 'update_text') {
          const info = preResolvedUpdates.get(i);
          expectedTextUpdates.push(info);
          opResults.push({
            type: 'update_text',
            segId: info.segId,
            xmlId: info.xmlId,
            previousText: info.previousText,
            newText: info.newText,
          });
        } else if (op.type === 'set_canvas') {
          xml = xml.replace(/<draft\b([^>]*)>/, (_match, attrs) => {
            let next = attrs;
            if (/\bwidth="[^"]*"/.test(next)) next = next.replace(/\bwidth="[^"]*"/, `width="${op.width}"`);
            else next += ` width="${op.width}"`;
            if (/\bheight="[^"]*"/.test(next)) next = next.replace(/\bheight="[^"]*"/, `height="${op.height}"`);
            else next += ` height="${op.height}"`;
            return `<draft${next}>`;
          });
          expectedCanvas = { width: op.width, height: op.height };
          opResults.push({ type: 'set_canvas', width: op.width, height: op.height });
        } else if (op.type === 'add_video') {
          const absPath = resolve(op.path);
          const imported = resourceByPath.get(absPath);
          const startMs = op.materialStartMs ?? 0;
          const resolvedDurationMs = op.durationMs ?? imported.durationMs ?? this._probeMediaDurationMs(absPath);
          if (!Number.isInteger(resolvedDurationMs) || resolvedDurationMs < 1) {
            throw fail('DRAFT_EDIT_FAILED', `cannot determine video durationMs for ${absPath}`);
          }
          const id = `ext-video-${randomUUID().slice(0, 8)}`;
          mainFragments.push(`<video id="${id}" ref="${escapeXmlAttr(imported.assetRef)}"><time material_start="${startMs}" duration="${resolvedDurationMs}" speed="1"/></video>`);
          expectedRefs.push({ tag: 'video', ref: imported.assetRef });
          opResults.push({ type: 'add_video', path: absPath, assetRef: imported.assetRef, materialStartMs: startMs, durationMs: resolvedDurationMs });
        } else if (op.type === 'add_audio') {
          const absPath = resolve(op.path);
          const startMs = op.startMs ?? 0;
          const materialStartMs = op.materialStartMs ?? 0;
          const volume = op.volume ?? 100;
          const fadeInMs = op.fadeInMs ?? 0;
          const fadeOutMs = op.fadeOutMs ?? 0;
          const keyframes = Array.isArray(op.keyframes) ? op.keyframes.map((k) => ({ timeMs: Math.round(k.timeMs), volume: Math.round(k.volume) })) : [];
          const imported = resourceByPath.get(absPath);
          const resolvedDurationMs = op.durationMs ?? imported.durationMs ?? this._probeMediaDurationMs(absPath);
          if (!Number.isInteger(resolvedDurationMs) || resolvedDurationMs < 1) {
            throw fail('DRAFT_EDIT_FAILED', `cannot determine audio durationMs for ${absPath}`);
          }
          const clampedDurationMs = imported.durationMs ? Math.min(resolvedDurationMs, Math.max(1, imported.durationMs - materialStartMs)) : resolvedDurationMs;
          const id = `ext-audio-${randomUUID().slice(0, 8)}`;
          multiFragments.push(buildAudioXml({
            id,
            assetRef: imported.assetRef,
            startMs,
            durationMs: clampedDurationMs,
            materialStartMs,
            volume,
            fadeInMs,
            fadeOutMs,
            keyframes,
          }));
          expectedRefs.push({ tag: 'audio', ref: imported.assetRef });
          opResults.push({ type: 'add_audio', path: absPath, assetRef: imported.assetRef, startMs, durationMs: clampedDurationMs, volume: Math.round(volume), keyframeCount: keyframes.length });
        } else if (op.type === 'add_image') {
          const absPath = resolve(op.path);
          const startMs = op.startMs ?? 0;
          const durationMs = op.durationMs ?? 3000;
          const fadeInMs = op.fadeInMs ?? 0;
          const fadeOutMs = op.fadeOutMs ?? 0;
          const imported = resourceByPath.get(absPath);
          const id = `ext-image-${randomUUID().slice(0, 8)}`;
          multiFragments.push(buildOverlayImageXml({ id, assetRef: imported.assetRef, startMs, durationMs, fadeInMs, fadeOutMs }));
          expectedRefs.push({ tag: 'image', ref: imported.assetRef });
          opResults.push({ type: 'add_image', path: absPath, assetRef: imported.assetRef, startMs, durationMs, fadeInMs, fadeOutMs });
        } else if (op.type === 'add_text') {
          const id = `ext-text-${randomUUID().slice(0, 8)}`;
          multiFragments.push(buildAbsoluteTextXml({
            id,
            text: op.text,
            startMs: op.startMs ?? 0,
            durationMs: op.durationMs ?? 3000,
            size: op.size ?? 12,
            color: op.color ?? '#FFFFFF',
            bold: op.bold ?? true,
            x: op.x ?? 0,
            y: op.y ?? 0.32,
            scale: op.scale ?? 1,
            rotation: op.rotation ?? 0,
          }));
          expectedTexts.push(op.text);
          opResults.push({ type: 'add_text', text: op.text });
        } else if (op.type === 'import_subtitles') {
          const sp = subtitlePlanByIndex.get(i);
          if (sp.noOp) {
            opResults.push({
              type: 'import_subtitles',
              duplicateStatus: sp.duplicateStatus,
              inputCount: sp.inputCount,
              addedCount: 0,
              skippedCount: sp.skippedCount,
              noOp: true,
              items: [],
            });
          } else {
            const frags = sp.cues.map((c) => buildSubtitleXml({
              id: c.xmlId, startMs: c.startMs, endMs: c.endMs, text: c.text, style: sp.style,
            }));
            xml = appendSubtitlesInXml(xml, frags);
            expectedSubAdditions.push({ opResultIndex: opResults.length, cues: sp.cues });
            opResults.push({
              type: 'import_subtitles',
              duplicateStatus: sp.duplicateStatus,
              inputCount: sp.inputCount,
              addedCount: sp.addedCount,
              skippedCount: 0,
              items: [],
            });
          }
        } else if (op.type === 'update_subtitle') {
          const sp = subtitlePlanByIndex.get(i);
          const updated = updateSubtitleInXml(xml, {
            targetXmlId: sp.xmlId,
            ...(op.text !== undefined ? { text: op.text } : {}),
            ...(op.startMs !== undefined ? { startMs: op.startMs } : {}),
            ...(op.endMs !== undefined ? { endMs: op.endMs } : {}),
          });
          xml = updated.xml;
          expectedSubUpdates.push({
            segId: sp.segId,
            xmlId: sp.xmlId,
            expectedText: sp.newText,
            expectedStartMs: sp.startMs,
            expectedEndMs: sp.endMs,
          });
          opResults.push({
            type: 'update_subtitle',
            segId: sp.segId,
            xmlId: sp.xmlId,
            previousText: sp.previousText,
            newText: sp.newText,
            startMs: sp.startMs,
            endMs: sp.endMs,
          });
        } else if (op.type === 'shift_subtitles') {
          const sp = subtitlePlanByIndex.get(i);
          for (const item of sp.items) {
            const updated = updateSubtitleInXml(xml, {
              targetXmlId: item.xmlId,
              startMs: item.startMs,
              endMs: item.endMs,
            });
            xml = updated.xml;
            expectedSubUpdates.push({
              segId: item.segId,
              xmlId: item.xmlId,
              expectedStartMs: item.startMs,
              expectedEndMs: item.endMs,
            });
          }
          opResults.push({
            type: 'shift_subtitles',
            offsetMs: sp.offsetMs,
            shiftedCount: sp.items.length,
            items: sp.items,
          });
        } else if (op.type === 'delete_subtitles') {
          const sp = subtitlePlanByIndex.get(i);
          xml = deleteSubtitlesInXml(xml, sp.deleted.map((d) => d.xmlId));
          for (const d of sp.deleted) expectedSubDeletions.push(d);
          opResults.push({
            type: 'delete_subtitles',
            deletedCount: sp.deleted.length,
            deletedSegIds: sp.deleted.map((d) => d.segId),
          });
        } else if (op.type === 'replace_subtitles') {
          const sp = subtitlePlanByIndex.get(i);
          xml = deleteSubtitlesInXml(xml, sp.deleted.map((d) => d.xmlId));
          for (const d of sp.deleted) expectedSubDeletions.push(d);
          const frags = sp.cues.map((c) => buildSubtitleXml({
            id: c.xmlId, startMs: c.startMs, endMs: c.endMs, text: c.text, style: sp.style,
          }));
          xml = appendSubtitlesInXml(xml, frags);
          expectedSubAdditions.push({ opResultIndex: opResults.length, cues: sp.cues });
          opResults.push({
            type: 'replace_subtitles',
            deletedCount: sp.deleted.length,
            deletedSegIds: sp.deleted.map((d) => d.segId),
            addedCount: sp.cues.length,
            items: [],
          });
        } else if (op.type === 'set_subtitle_style') {
          const sp = subtitlePlanByIndex.get(i);
          for (const item of sp.items) {
            const updated = updateSubtitleInXml(xml, {
              targetXmlId: item.xmlId,
              style: sp.style,
            });
            xml = updated.xml;
            expectedSubUpdates.push({
              segId: item.segId,
              xmlId: item.xmlId,
              expectedStyle: sp.style,
            });
          }
          opResults.push({
            type: 'set_subtitle_style',
            updatedCount: sp.items.length,
            segIds: sp.items.map((x) => x.segId),
            style: sp.style,
          });
        } else if (TRANSITION_OPERATION_TYPES.has(op.type)) {
          const tp = transitionPlanByIndex.get(i);
          if (tp.noop) {
            opResults.push({
              type: op.type,
              noop: true,
              noOp: true,
              cutpointIndex: tp.cutpointIndex,
              leftSegId: tp.leftSegId,
              rightSegId: tp.rightSegId,
              platformResourceId: tp.platformResourceId,
              requestedDurationMs: tp.requestedDurationMs,
              actualDurationMs: tp.previousDurationMs ?? null,
            });
          } else if (tp.action === 'add') {
            const assetRef = boundTransitionRefById.get(tp.platformResourceId);
            const transitionXmlId = `ext-tr-${randomUUID().slice(0, 8)}`;
            const beforeLeft = parsedBefore.segments.find((s) => s.segId === tp.leftSegId);
            const beforeRight = parsedBefore.segments.find((s) => s.segId === tp.rightSegId);
            transitionMutations.push({
              action: 'add',
              leftXmlId: tp.leftXmlId,
              transitionXmlId,
              assetRef,
              durationMs: tp.requestedDurationMs,
            });
            expectedTransitions.push({
              opResultIndex: opResults.length,
              action: 'add',
              leftSegId: tp.leftSegId,
              leftXmlId: tp.leftXmlId,
              rightSegId: tp.rightSegId,
              beforeLeft: beforeLeft ? { container: beforeLeft.container, type: beforeLeft.type, assetPath: beforeLeft.assetPath, materialStartMs: beforeLeft.materialStartMs, durationMs: beforeLeft.durationMs, startMs: beforeLeft.startMs, endMs: beforeLeft.endMs, order: beforeLeft.order } : null,
              beforeRight: beforeRight ? { container: beforeRight.container, type: beforeRight.type, assetPath: beforeRight.assetPath, materialStartMs: beforeRight.materialStartMs, durationMs: beforeRight.durationMs, startMs: beforeRight.startMs, endMs: beforeRight.endMs, order: beforeRight.order } : null,
              cutTimeMs: beforeLeft?.endMs ?? null,
              assetRef,
              platformResourceId: tp.platformResourceId,
              requestedDurationMs: tp.requestedDurationMs,
              fps: Number.isFinite(op.fps) && op.fps > 0
                ? op.fps
                : (parsedBefore.timebase?.verified ? parsedBefore.timebase.fps : null),
              fpsSource: Number.isFinite(op.fps) && op.fps > 0
                ? 'explicit_op'
                : (parsedBefore.timebase?.source ?? 'unavailable'),
            });
            opResults.push({
              type: op.type,
              noop: false,
              cutpointIndex: tp.cutpointIndex,
              leftSegId: tp.leftSegId,
              rightSegId: tp.rightSegId,
              resourceRef: assetRef,
              platformResourceId: tp.platformResourceId,
              requestedDurationMs: tp.requestedDurationMs,
              boundResourceCount: boundTransitionStats.length,
            });
          } else if (tp.action === 'update') {
            const assetRef = tp.resourceChanged ? boundTransitionRefById.get(tp.platformResourceId) : undefined;
            const beforeLeft = parsedBefore.segments.find((s) => s.segId === tp.leftSegId);
            const beforeRight = parsedBefore.segments.find((s) => s.segId === tp.rightSegId);
            transitionMutations.push({
              action: 'update',
              leftXmlId: tp.leftXmlId,
              ...(assetRef !== undefined ? { assetRef } : {}),
              ...(tp.durationChanged ? { durationMs: tp.requestedDurationMs } : {}),
            });
            expectedTransitions.push({
              opResultIndex: opResults.length,
              action: 'update',
              leftSegId: tp.leftSegId,
              leftXmlId: tp.leftXmlId,
              rightSegId: tp.rightSegId,
              beforeLeft: beforeLeft ? { container: beforeLeft.container, type: beforeLeft.type, assetPath: beforeLeft.assetPath, materialStartMs: beforeLeft.materialStartMs, durationMs: beforeLeft.durationMs, startMs: beforeLeft.startMs, endMs: beforeLeft.endMs, order: beforeLeft.order } : null,
              beforeRight: beforeRight ? { container: beforeRight.container, type: beforeRight.type, assetPath: beforeRight.assetPath, materialStartMs: beforeRight.materialStartMs, durationMs: beforeRight.durationMs, startMs: beforeRight.startMs, endMs: beforeRight.endMs, order: beforeRight.order } : null,
              cutTimeMs: beforeLeft?.endMs ?? null,
              ...(assetRef !== undefined ? { assetRef } : {}),
              platformResourceId: tp.platformResourceId,
              requestedDurationMs: tp.requestedDurationMs,
              fps: Number.isFinite(op.fps) && op.fps > 0
                ? op.fps
                : (parsedBefore.timebase?.verified ? parsedBefore.timebase.fps : null),
              fpsSource: Number.isFinite(op.fps) && op.fps > 0
                ? 'explicit_op'
                : (parsedBefore.timebase?.source ?? 'unavailable'),
            });
            opResults.push({
              type: op.type,
              noop: false,
              cutpointIndex: tp.cutpointIndex,
              leftSegId: tp.leftSegId,
              rightSegId: tp.rightSegId,
              ...(assetRef !== undefined ? { resourceRef: assetRef } : {}),
              platformResourceId: tp.platformResourceId,
              requestedDurationMs: tp.requestedDurationMs,
              previousDurationMs: tp.previousDurationMs,
              previousPlatformResourceId: tp.previousPlatformResourceId,
              boundResourceCount: boundTransitionStats.length,
            });
          } else if (tp.action === 'remove') {
            const beforeLeft = parsedBefore.segments.find((s) => s.segId === tp.leftSegId);
            const beforeRight = parsedBefore.segments.find((s) => s.segId === tp.rightSegId);
            transitionMutations.push({
              action: 'remove',
              leftXmlId: tp.leftXmlId,
            });
            expectedTransitions.push({
              opResultIndex: opResults.length,
              action: 'remove',
              leftSegId: tp.leftSegId,
              leftXmlId: tp.leftXmlId,
              rightSegId: tp.rightSegId,
              beforeLeft: beforeLeft ? { container: beforeLeft.container, type: beforeLeft.type, assetPath: beforeLeft.assetPath, materialStartMs: beforeLeft.materialStartMs, durationMs: beforeLeft.durationMs, startMs: beforeLeft.startMs, endMs: beforeLeft.endMs, order: beforeLeft.order } : null,
              beforeRight: beforeRight ? { container: beforeRight.container, type: beforeRight.type, assetPath: beforeRight.assetPath, materialStartMs: beforeRight.materialStartMs, durationMs: beforeRight.durationMs, startMs: beforeRight.startMs, endMs: beforeRight.endMs, order: beforeRight.order } : null,
              cutTimeMs: beforeLeft?.endMs ?? null,
            });
            opResults.push({
              type: op.type,
              noop: false,
              cutpointIndex: tp.cutpointIndex,
              leftSegId: tp.leftSegId,
              rightSegId: tp.rightSegId,
              removedDurationMs: tp.previousDurationMs,
              removedPlatformResourceId: tp.previousPlatformResourceId,
            });
          }
        } else if (VISUAL_OPERATION_TYPES.has(op.type)) {
          const vp = visualPlanByIndex.get(i);
          if (vp.noop) {
            opResults.push({ type: op.type, noop: true, noOp: true });
          } else if (op.type === 'set_adjustments' || op.type === 'reset_adjustments' || op.type === 'copy_adjustments') {
            for (const t of vp.targets) {
              if (t.noop || Object.keys(t.patch).length === 0) continue;
              adjustMutations.push({ hostXmlId: t.xmlId, patch: t.patch });
              expectedAdjustments.push({ opResultIndex: opResults.length, segId: t.segId, xmlId: t.xmlId, patch: t.patch });
            }
            opResults.push({
              type: op.type,
              noop: false,
              targets: vp.targets.map((t) => ({ segId: t.segId, patch: t.patch, noop: t.noop })),
            });
          } else if (vp.kind === 'filter' || vp.kind === 'effect') {
            const bound = vp.platformResourceId ? boundVisualByKey.get(`${vp.kind}:${vp.platformResourceId}`) : null;
            const assetRef = (vp.action === 'add' || vp.resourceChanged) ? bound?.workspaceAssetRef : undefined;
            const xmlId = vp.action === 'add' && vp.scope === 'range'
              ? `ext-${vp.kind === 'filter' ? 'flt' : 'ef'}-${randomUUID().slice(0, 8)}`
              : vp.xmlId;
            visualMutations.push({
              kind: vp.kind,
              scope: vp.scope,
              action: vp.action,
              ...(vp.hostXmlId ? { hostXmlId: vp.hostXmlId } : {}),
              ...(xmlId ? { xmlId } : {}),
              ...(vp.instanceIndex !== undefined ? { instanceIndex: vp.instanceIndex } : {}),
              ...(assetRef !== undefined ? { assetRef } : {}),
              ...(vp.kind === 'filter' && vp.intensity !== undefined ? { intensity: vp.intensity } : {}),
              ...(vp.kind === 'effect' && vp.applyType !== undefined ? { applyType: vp.applyType } : {}),
              ...(vp.startMs !== undefined ? { startMs: vp.startMs } : {}),
              ...(vp.durationMs !== undefined ? { durationMs: vp.durationMs } : {}),
              ...(vp.kind === 'effect' && vp.sliderParams && Object.keys(vp.sliderParams).length > 0 ? { sliderParams: vp.sliderParams } : {}),
            });
            expectedVisuals.push({
              opResultIndex: opResults.length,
              kind: vp.kind,
              scope: vp.scope,
              action: vp.action,
              hostSegId: vp.hostSegId ?? null,
              segId: vp.segId ?? null,
              xmlId: xmlId ?? null,
              platformResourceId: vp.platformResourceId ?? null,
              intensity: vp.intensity,
              applyType: vp.applyType,
              startMs: vp.startMs,
              durationMs: vp.durationMs,
              declaredSliderParams: bound?.sliderParams || [],
              sliderParams: vp.sliderParams || null,
            });
            opResults.push({
              type: op.type,
              noop: false,
              kind: vp.kind,
              scope: vp.scope,
              action: vp.action,
              ...(vp.hostSegId ? { hostSegId: vp.hostSegId } : {}),
              ...(vp.segId ? { segId: vp.segId } : {}),
              ...(xmlId ? { xmlId } : {}),
              ...(assetRef ? { resourceRef: assetRef } : {}),
              ...(vp.platformResourceId ? { platformResourceId: vp.platformResourceId } : {}),
              ...(vp.intensity !== undefined ? { intensity: vp.intensity } : {}),
              ...(vp.applyType !== undefined ? { applyType: vp.applyType } : {}),
              ...(vp.sliderParams && Object.keys(vp.sliderParams).length > 0 ? { sliderParams: vp.sliderParams } : {}),
            });
          }
        }
      }

      if (transitionMutations.length > 0) {
        xml = applyTransitionXmlMutations(xml, transitionMutations).xml;
      }
      if (adjustMutations.length > 0) {
        xml = applyAdjustXmlMutations(xml, adjustMutations).xml;
      }
      if (visualMutations.length > 0) {
        xml = applyVisualEffectXmlMutations(xml, visualMutations).xml;
      }

      if (mainFragments.length > 0) {
        if (/<\/main>/.test(xml)) {
          xml = xml.replace(/<\/main>/, `${mainFragments.join('')}</main>`);
        } else if (/<main\s*\/>/.test(xml)) {
          xml = xml.replace(/<main\s*\/>/, `<main>${mainFragments.join('')}</main>`);
        } else {
          throw fail('DRAFT_APPLY_FAILED', 'Cannot locate </main> element in blueprint XML');
        }
      }
      if (multiFragments.length > 0) {
        if (/<\/multi>/.test(xml)) {
          xml = xml.replace(/<\/multi>/, `${multiFragments.join('')}</multi>`);
        } else if (/<multi\s*\/>/.test(xml)) {
          xml = xml.replace(/<multi\s*\/>/, `<multi>${multiFragments.join('')}</multi>`);
        } else {
          xml = xml.replace(/<\/draft>/, `<multi>${multiFragments.join('')}</multi></draft>`);
        }
      }

      writeFileSync(targetPath, xml, 'utf8');
      const applied = await this._applyStagedEdit({ expectedStateHash: batchExpectedStateHash });
      const readback = this.readXml();

      if (expectedCanvas) {
        const m = readback.match(/<draft\b([^>]*)>/);
        const attrs = m ? m[1] : '';
        const gotW = Number((attrs.match(/\bwidth="(\d+)"/) || [])[1]);
        const gotH = Number((attrs.match(/\bheight="(\d+)"/) || [])[1]);
        if (gotW !== expectedCanvas.width || gotH !== expectedCanvas.height) {
          throw fail('DRAFT_READBACK_MISMATCH', `Expected canvas ${expectedCanvas.width}x${expectedCanvas.height} after batch apply, got ${gotW}x${gotH}`);
        }
      }
      for (const item of expectedRefs) {
        const re = new RegExp(`<${item.tag}\\b[^>]*\\bref="${item.ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
        if (!re.test(readback)) {
          throw fail('DRAFT_READBACK_MISMATCH', `Batch apply missing <${item.tag} ref="${item.ref}"> in readback XML`);
        }
      }
      const decoded = decodeXmlEntities(readback);
      for (const text of expectedTexts) {
        if (!decoded.includes(text)) {
          throw fail('DRAFT_READBACK_MISMATCH', `Batch apply missing text "${text}" in readback XML`);
        }
      }

      const needsStructuredReadback = expectedTextUpdates.length > 0
        || expectedSubUpdates.length > 0
        || expectedSubDeletions.length > 0
        || expectedSubAdditions.length > 0
        || expectedTransitions.length > 0
        || expectedAdjustments.length > 0
        || expectedVisuals.length > 0;
      let readbackStateHash = null;
      if (needsStructuredReadback) {
        const readbackParsed = this.inspect();
        readbackStateHash = readbackParsed.state?.stateHash ?? null;
        const postCommitStats = this._snapshotCommitStats(trace);
        const failReadback = (message, extra = {}) => fail('DRAFT_READBACK_MISMATCH', message, {
          stage: 'post_commit_readback',
          persisted: true,
          commitStats: postCommitStats,
          recoveryHint: 'Draft was already persisted to disk; re-inspect before retrying and do NOT auto-replay.',
          ...extra,
        });
        const resolveSegmentIdentity = (targetSegId, beforeFp, role) => {
          const exact = readbackParsed.segments.filter((s) => s.segId === targetSegId);
          if (exact.length === 1) {
            const seg = exact[0];
            if (beforeFp && (
              seg.container !== beforeFp.container
              || seg.type !== beforeFp.type
              || (beforeFp.assetPath && seg.assetPath && seg.assetPath !== beforeFp.assetPath)
              || (beforeFp.materialStartMs !== null && seg.materialStartMs !== beforeFp.materialStartMs)
            )) {
              throw failReadback(`Transition ${role} segment "${targetSegId}" changed identity/material after apply`, { role, targetSegId, beforeFp });
            }
            return { seg, reassigned: false };
          }
          if (exact.length > 1) {
            throw failReadback(`Transition ${role} segment "${targetSegId}" duplicated on readback (${exact.length})`, { role, targetSegId });
          }
          // R5-0.2: NEVER fall back to bare xmlId when segId disappeared.
          // Only accept unique composite fingerprint match (material + source range + timing + order).
          if (!beforeFp) {
            throw failReadback(`Transition ${role} segment "${targetSegId}" disappeared and has no composite fingerprint`, { role, targetSegId });
          }
          const byFp = readbackParsed.segments.filter((s) => (
            s.container === beforeFp.container
            && s.type === beforeFp.type
            && s.assetPath === beforeFp.assetPath
            && s.materialStartMs === beforeFp.materialStartMs
            && s.durationMs === beforeFp.durationMs
            && s.startMs === beforeFp.startMs
            && s.endMs === beforeFp.endMs
            && s.order === beforeFp.order
          ));
          if (byFp.length !== 1) {
            throw failReadback(`Transition ${role} segment "${targetSegId}" could not be uniquely re-identified after apply (composite matches=${byFp.length})`, {
              role, targetSegId, beforeFp, matchCount: byFp.length,
            });
          }
          return { seg: byFp[0], reassigned: Boolean(byFp[0].segId && byFp[0].segId !== targetSegId) };
        };
        const afterMain = readbackParsed.segments.filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
        const afterResMap = this._readWorkspaceMaps(session).resourceMap;
        for (const expTr of expectedTransitions) {
          const { seg: leftSeg, reassigned: leftReassigned } = resolveSegmentIdentity(expTr.leftSegId, expTr.beforeLeft, 'leftSegId');
          const { seg: rightSeg, reassigned: rightReassigned } = resolveSegmentIdentity(expTr.rightSegId, expTr.beforeRight, 'rightSegId');
          const leftIdx = afterMain.findIndex((s) => s.segId === leftSeg.segId && s.xmlId === leftSeg.xmlId);
          const rightIdx = afterMain.findIndex((s) => s.segId === rightSeg.segId && s.xmlId === rightSeg.xmlId);
          if (leftIdx < 0 || rightIdx < 0 || rightIdx !== leftIdx + 1) {
            throw failReadback(`Transition cutpoint (${expTr.leftSegId}->${expTr.rightSegId}) order/adjacency broken on readback (leftIdx=${leftIdx}, rightIdx=${rightIdx})`, { expTr });
          }
          if (leftSeg.endMs === null || rightSeg.startMs === null || leftSeg.endMs !== rightSeg.startMs) {
            throw failReadback(`Transition cutpoint temporal adjacency broken on readback (${leftSeg.endMs} !== ${rightSeg.startMs})`, { expTr });
          }
          if (expTr.cutTimeMs !== null && Math.abs(leftSeg.endMs - expTr.cutTimeMs) > 2) {
            throw failReadback(`Transition cutpoint time shifted unexpectedly (${expTr.cutTimeMs} -> ${leftSeg.endMs})`, { expTr });
          }

          const targetRes = opResults[expTr.opResultIndex];
          if (expTr.action === 'remove') {
            if (leftSeg.transition) {
              throw failReadback(`Removed transition on segment ${expTr.leftSegId} is still present on readback`, { expTr, transition: leftSeg.transition });
            }
            targetRes.removed = true;
            targetRes.oldSegId = expTr.leftSegId;
            targetRes.newSegId = leftSeg.segId;
            targetRes.rightSegId = rightSeg.segId;
            targetRes.segIdReassigned = leftReassigned || rightReassigned;
            targetRes.cutpointVerified = true;
            targetRes.stateHashAfter = readbackStateHash;
          } else {
            if (!leftSeg.transition) {
              throw failReadback(`Transition (${expTr.action}) on segment ${expTr.leftSegId} is missing on readback`, { expTr });
            }
            const realRef = leftSeg.transition.assetRef;
            const resEntries = Array.isArray(afterResMap) ? afterResMap.filter((e) => e && e.asset_id === realRef) : [];
            if (resEntries.length !== 1) {
              throw failReadback(`Transition resource_map.json mapping missing or ambiguous for ref "${realRef}" (found ${resEntries.length})`, { expTr, realRef });
            }
            const resEntry = resEntries[0];
            if (resEntry.type !== 'transition') {
              throw failReadback(`Transition resource_map.json entry "${realRef}" has wrong type "${resEntry.type}"`, { expTr, realRef, actualType: resEntry.type });
            }
            // R5-0.2: NEVER backfill platformResourceId from expected value.
            const realPlatformId = (typeof resEntry.resource_id === 'string' && resEntry.resource_id.trim())
              ? resEntry.resource_id.trim()
              : (typeof resEntry.lyra_resource === 'string' && resEntry.lyra_resource.startsWith('vimo://')
                ? resEntry.lyra_resource.slice('vimo://'.length).trim()
                : null);
            if (!realPlatformId) {
              throw failReadback(`Transition resource_map.json entry "${realRef}" is missing real platform resource_id/lyra_resource`, { expTr, realRef });
            }
            if (expTr.platformResourceId && realPlatformId !== expTr.platformResourceId) {
              throw failReadback(`Transition platformResourceId mismatch on segment ${expTr.leftSegId}: expected ${expTr.platformResourceId}, got ${realPlatformId}`, {
                expTr, actualPlatformResourceId: realPlatformId,
              });
            }
            const hasVerifiedFps = Number.isFinite(expTr.fps) && expTr.fps > 0;
            const effectiveFps = hasVerifiedFps ? expTr.fps : null;
            const frameToleranceMs = hasVerifiedFps ? Math.round((1000 / effectiveFps + 1.5) * 1000) / 1000 : 1;
            const actualDurationMs = leftSeg.transition.durationMs;
            if (actualDurationMs === null || Math.abs(actualDurationMs - expTr.requestedDurationMs) > frameToleranceMs) {
              throw failReadback(`Transition duration mismatch on segment ${expTr.leftSegId}: requested ${expTr.requestedDurationMs}ms, got ${actualDurationMs}ms (tolerance=${frameToleranceMs}ms @ ${effectiveFps ?? 'unverified'}fps)`, {
                expTr, actualDurationMs, fps: effectiveFps, fpsSource: expTr.fpsSource ?? 'unavailable', timebaseVerified: hasVerifiedFps, frameToleranceMs,
              });
            }
            targetRes.transitionXmlId = leftSeg.transition.xmlId;
            targetRes.resourceRef = realRef;
            targetRes.platformResourceId = realPlatformId;
            targetRes.immediateDurationMs = actualDurationMs;
            targetRes.actualDurationMs = actualDurationMs;
            targetRes.durationDeltaMs = Math.round((actualDurationMs - expTr.requestedDurationMs) * 1000) / 1000;
            targetRes.durationSnapped = Math.abs(actualDurationMs - expTr.requestedDurationMs) > 0.01;
            targetRes.fps = effectiveFps;
            targetRes.fpsSource = expTr.fpsSource ?? 'unavailable';
            targetRes.timebaseVerified = hasVerifiedFps;
            targetRes.frameToleranceMs = frameToleranceMs;
            targetRes.oldSegId = expTr.leftSegId;
            targetRes.newSegId = leftSeg.segId;
            targetRes.rightSegId = rightSeg.segId;
            targetRes.segIdReassigned = leftReassigned || rightReassigned;
            targetRes.cutpointVerified = hasVerifiedFps;
            targetRes.stateHashAfter = readbackStateHash;
          }
        }
        for (const upd of expectedTextUpdates) {
          this._verifyUpdatedTextReadback(readbackParsed, upd);
        }
        for (const expAdj of expectedAdjustments) {
          const seg = readbackParsed.segments.find((s) => s.segId === expAdj.segId)
            || readbackParsed.segments.find((s) => s.xmlId === expAdj.xmlId);
          if (!seg) throw failReadback(`Adjusted segment ${expAdj.segId} missing on readback`, { expAdj });
          const actualExplicit = seg.adjust?.explicit || {};
          for (const [k, v] of Object.entries(expAdj.patch)) {
            const actualVal = actualExplicit[k];
            const effectiveActual = actualVal === undefined ? 0 : Number(actualVal);
            if (!Number.isFinite(effectiveActual) || Math.abs(effectiveActual - v) > 0.01) {
              throw failReadback(`Adjust field "${k}" mismatch on segment ${expAdj.segId}: requested ${v}, got ${actualVal}`, { expAdj, field: k, actualVal });
            }
          }
          const tr = opResults[expAdj.opResultIndex];
          tr.visualVerified = true;
          tr.stateHashAfter = readbackStateHash;
          tr.actualExplicit = actualExplicit;
        }
        const resMapByRef = new Map();
        const afterMapsForVisual = this._readWorkspaceMaps(session);
        for (const rm of afterMapsForVisual.resourceMap || []) {
          if (rm && typeof rm.asset_id === 'string') resMapByRef.set(rm.asset_id, rm);
        }
        const readbackTimeTolMs = parsedBefore.timebase?.verified
          ? (1000 / parsedBefore.timebase.fps) + 1.5
          : 1;
        for (const expV of expectedVisuals) {
          const list = expV.kind === 'filter' ? (readbackParsed.filters || []) : (readbackParsed.effects || []);
          const tr = opResults[expV.opResultIndex];
          const requestedSnapshot = {
            kind: expV.kind,
            scope: expV.scope,
            action: expV.action,
            hostSegId: expV.hostSegId ?? null,
            segId: expV.segId ?? null,
            platformResourceId: expV.platformResourceId ?? null,
            applyType: expV.applyType ?? null,
            intensity: expV.intensity ?? null,
            startMs: expV.startMs ?? null,
            durationMs: expV.durationMs ?? null,
            sliderParams: expV.sliderParams ?? null,
          };
          if (expV.action === 'remove') {
            const stillPresent = expV.scope === 'range'
              ? list.some((x) => x.scope === 'range' && ((expV.segId && x.segId === expV.segId) || (!expV.segId && expV.xmlId && x.xmlId === expV.xmlId)))
              : list.some((x) => x.scope === 'clip' && x.hostSegId === expV.hostSegId && (!expV.platformResourceId || x.platformResourceId === expV.platformResourceId));
            if (stillPresent) {
              throw failReadback(`Removed ${expV.kind} (${expV.scope}) is still present on readback`, { requested: requestedSnapshot, expV });
            }
            tr.removed = true;
            tr.visualVerified = true;
            tr.stateHashAfter = readbackStateHash;
          } else {
            let matches;
            if (expV.scope === 'range') {
              matches = list.filter((x) => x.scope === 'range' && (
                (expV.segId && x.segId === expV.segId)
                || (expV.xmlId && x.xmlId === expV.xmlId)
                || (!expV.segId && expV.platformResourceId && x.platformResourceId === expV.platformResourceId && expV.startMs !== undefined && Math.abs((x.startMs ?? -999999) - expV.startMs) <= readbackTimeTolMs)
              ));
            } else {
              matches = list.filter((x) => x.scope === 'clip' && x.hostSegId === expV.hostSegId && (!expV.platformResourceId || x.platformResourceId === expV.platformResourceId));
            }
            if (matches.length !== 1) {
              throw failReadback(`Expected exactly 1 ${expV.kind} (${expV.scope}) on readback, found ${matches.length}`, {
                requested: requestedSnapshot, foundCount: matches.length, actualCandidates: matches,
              });
            }
            const hit = matches[0];
            const diff = {};
            // 1) Resource map real identity & type check (zero backfill)
            const rmEntry = hit.assetRef ? resMapByRef.get(hit.assetRef) : null;
            if (!rmEntry) {
              diff.resourceMap = { requested: expV.platformResourceId, actual: null };
            } else {
              if (rmEntry.type !== expV.kind) diff.resourceType = { requested: expV.kind, actual: rmEntry.type };
              const realPlatId = (typeof rmEntry.resource_id === 'string' && rmEntry.resource_id.trim())
                ? rmEntry.resource_id.trim()
                : (typeof rmEntry.lyra_resource === 'string' && rmEntry.lyra_resource.startsWith('vimo://') ? rmEntry.lyra_resource.slice('vimo://'.length).trim() : null);
              if (expV.platformResourceId && realPlatId !== expV.platformResourceId) {
                diff.platformResourceId = { requested: expV.platformResourceId, actual: realPlatId };
              }
            }
            // 2) Scope & applyType check
            if (hit.scope !== expV.scope) diff.scope = { requested: expV.scope, actual: hit.scope };
            if (expV.kind === 'effect' && expV.scope === 'range' && expV.applyType !== undefined && hit.applyType !== expV.applyType) {
              diff.applyType = { requested: expV.applyType, actual: hit.applyType };
            }
            // 3) Intensity check (filters)
            if (expV.kind === 'filter' && expV.intensity !== undefined) {
              if (hit.intensity === null || Math.abs(hit.intensity - expV.intensity) > 0.05) {
                diff.intensity = { requested: expV.intensity, actual: hit.intensity };
              }
            }
            // 4) Time check
            if (expV.startMs !== undefined && (hit.startMs === null || hit.startMs === undefined || Math.abs(hit.startMs - expV.startMs) > readbackTimeTolMs)) {
              diff.startMs = { requested: expV.startMs, actual: hit.startMs ?? null, toleranceMs: readbackTimeTolMs };
            }
            if (expV.durationMs !== undefined && (hit.durationMs === null || hit.durationMs === undefined || Math.abs(hit.durationMs - expV.durationMs) > readbackTimeTolMs)) {
              diff.durationMs = { requested: expV.durationMs, actual: hit.durationMs ?? null, toleranceMs: readbackTimeTolMs };
            }
            // 5) Slider params check (panel or verified engine->panel conversion)
            if (expV.kind === 'effect' && expV.sliderParams && Object.keys(expV.sliderParams).length > 0) {
              let actualPanelSliders = hit.sliderParams || {};
              if (hit.sliderValueUnit === 'engine') {
                actualPanelSliders = convertSliderParamsToPanel(hit.rawSliderParams || hit.sliderParams, 'engine', expV.declaredSliderParams || [], { resourceId: expV.platformResourceId });
              }
              for (const [sk, sv] of Object.entries(expV.sliderParams)) {
                const av = actualPanelSliders[sk];
                if (av === undefined || !Number.isFinite(av) || Math.abs(av - sv) > 0.05) {
                  diff[`sliderParams.${sk}`] = { requested: sv, actual: av ?? null, unit: hit.sliderValueUnit };
                }
              }
            }
            if (Object.keys(diff).length > 0) {
              throw failReadback(`${expV.kind} (${expV.scope}) post-commit readback mismatch: ${Object.keys(diff).join(', ')}`, {
                requested: requestedSnapshot,
                actual: hit,
                diff,
                recoveryHint: 'Changes are persisted on disk (persisted:true); inspect the draft before making a corrective edit. Do NOT blindly replay.',
              });
            }
            tr.requested = requestedSnapshot;
            tr.actual = hit;
            tr.diff = null;
            tr.visualVerified = true;
            tr.stateHashAfter = readbackStateHash;
          }
        }
        for (const del of expectedSubDeletions) {
          const stillThere = readbackParsed.segments.some((s) => (del.segId ? s.segId === del.segId : s.xmlId === del.xmlId));
          if (stillThere) {
            throw fail('DRAFT_READBACK_MISMATCH', `Deleted subtitle ${del.segId || del.xmlId} is still present on readback`, { deleted: del });
          }
        }
        for (const subUpd of expectedSubUpdates) {
          const hits = subUpd.segId
            ? readbackParsed.segments.filter((s) => s.type === 'subtitle' && s.segId === subUpd.segId)
            : readbackParsed.segments.filter((s) => s.type === 'subtitle' && s.xmlId === subUpd.xmlId);
          if (hits.length !== 1) {
            throw fail('DRAFT_READBACK_MISMATCH', `Updated subtitle ${subUpd.segId || subUpd.xmlId} missing or duplicated on readback (found ${hits.length})`, { target: subUpd });
          }
          const seg = hits[0];
          if (subUpd.expectedText !== undefined && seg.text !== subUpd.expectedText) {
            throw fail('DRAFT_READBACK_MISMATCH', `Updated subtitle ${subUpd.segId || subUpd.xmlId} text mismatch: expected "${subUpd.expectedText}", got "${seg.text}"`);
          }
          if (subUpd.expectedStartMs !== undefined && Math.abs(seg.startMs - subUpd.expectedStartMs) > 40) {
            throw fail('DRAFT_READBACK_MISMATCH', `Updated subtitle ${subUpd.segId || subUpd.xmlId} startMs mismatch: expected ${subUpd.expectedStartMs}, got ${seg.startMs}`);
          }
          if (subUpd.expectedEndMs !== undefined && Math.abs(seg.endMs - subUpd.expectedEndMs) > 40) {
            throw fail('DRAFT_READBACK_MISMATCH', `Updated subtitle ${subUpd.segId || subUpd.xmlId} endMs mismatch: expected ${subUpd.expectedEndMs}, got ${seg.endMs}`);
          }
        }
        if (expectedSubAdditions.length > 0) {
          const beforeSegIds = new Set(parsedBefore.segments.filter((s) => s.type === 'subtitle' && s.segId).map((s) => s.segId));
          const remainingNew = readbackParsed.segments.filter((s) => s.type === 'subtitle' && (!s.segId || !beforeSegIds.has(s.segId)));
          const claimed = new Set();
          for (const addGroup of expectedSubAdditions) {
            const mappedItems = [];
            let maxTimeDeltaMs = 0;
            for (const cue of addGroup.cues) {
              // Match by exact text and closest startMs/endMs (tolerating <=40ms ~1-frame quantization)
              let bestIdx = -1;
              let bestDelta = Infinity;
              for (let idx = 0; idx < remainingNew.length; idx++) {
                if (claimed.has(idx)) continue;
                const cand = remainingNew[idx];
                if (cand.text !== cue.text) continue;
                const dStart = Math.abs((cand.startMs ?? 0) - cue.startMs);
                const dEnd = Math.abs((cand.endMs ?? 0) - cue.endMs);
                const d = Math.max(dStart, dEnd);
                if (d < bestDelta) { bestDelta = d; bestIdx = idx; }
              }
              if (bestIdx < 0 || bestDelta > 50) {
                throw fail('DRAFT_READBACK_MISMATCH', `Imported subtitle cue #${cue.sourceIndex} ("${cue.text}", ${cue.startMs}-${cue.endMs}ms) not found in native readback`, { cue, bestDelta });
              }
              claimed.add(bestIdx);
              const matchedSeg = remainingNew[bestIdx];
              if (bestDelta > maxTimeDeltaMs) maxTimeDeltaMs = bestDelta;
              mappedItems.push({
                sourceIndex: cue.sourceIndex,
                segId: matchedSeg.segId,
                xmlId: matchedSeg.xmlId,
                inputStartMs: cue.startMs,
                inputEndMs: cue.endMs,
                actualStartMs: matchedSeg.startMs,
                actualEndMs: matchedSeg.endMs,
                deltaStartMs: matchedSeg.startMs - cue.startMs,
                deltaEndMs: matchedSeg.endMs - cue.endMs,
                text: matchedSeg.text,
              });
            }
            const targetRes = opResults[addGroup.opResultIndex];
            targetRes.items = mappedItems;
            targetRes.actualCount = mappedItems.length;
            targetRes.maxTimeDeltaMs = maxTimeDeltaMs;
          }
        }
      }

      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return opResults.map((r) => ({
        ...r,
        revision: session.revision,
        ...(r.type === 'update_text' || SUBTITLE_OP_TYPES.has(r.type)
          ? { contentVerified: true }
          : (TRANSITION_OPERATION_TYPES.has(r.type)
            ? { transitionVerified: true }
            : (VISUAL_OPERATION_TYPES.has(r.type) ? { visualVerified: true } : { refVerified: true }))),
        commitStats,
        ...(boundTransitionStats.length ? { boundResources: boundTransitionStats } : {}),
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes,
        onDiskBytes: applied.committed.onDiskBytes,
      }));
    } finally {
      this._activeTrace = null;
    }
  }

  /**
   * Configure draft-level settings (`draft config`: fps, dropFrame, ratio, colorSpace)
   * and persist via native writeFile. Used by R6-0.3 timebase verification & R6-C restore.
   */
  async setProjectConfig({ fps, dropFrame, ratio, colorSpace, expectedStateHash } = {}) {
    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('setProjectConfig', session);
    try {
      if (expectedStateHash !== undefined) {
        this._assertExpectedStateHash(session, expectedStateHash, { stage: 'precheck' });
      }
      const args = ['draft', 'config', '--ref', session.draftRef];
      if (fps !== undefined) args.push('--fps', String(fps));
      if (dropFrame !== undefined) args.push('--drop-frame', String(dropFrame));
      if (ratio !== undefined) args.push('--ratio', String(ratio));
      if (colorSpace !== undefined) args.push('--color-space', String(colorSpace));
      if (args.length === 4) throw fail('INVALID_OPTIONS', 'setProjectConfig requires at least one of fps, dropFrame, ratio, colorSpace');
      trace.stage = 'run_config';
      const cmdRes = await this.runCommand(args);
      if (cmdRes?.ok === false || (cmdRes?.envelope?.err_code !== undefined && cmdRes.envelope.err_code !== 0)) {
        trace.errorCode = 'DRAFT_CONFIG_FAILED';
        throw fail('DRAFT_CONFIG_FAILED', `draft config failed: ${cmdRes?.envelope?.err_msg || cmdRes?.stderr || 'unknown'}`, { cmdRes });
      }
      if (cmdRes.draftSnapshot) {
        const revision = Number.isInteger(cmdRes.revision) ? cmdRes.revision : session.revision + 1;
        await this._writeSnapshot(cmdRes.draftSnapshot, revision, { expectedStateHash });
        session.revision = revision;
        session.needsRefresh = true;
      }
      await this.sync();
      const blueprintMeta = this._readBlueprintMeta(session);
      return {
        ok: true,
        blueprintMeta,
        commitStats: this._snapshotCommitStats(trace),
      };
    } finally {
      this._activeTrace = null;
    }
  }

  /**
   * Adjust an existing main-track video segment's `material_start` and/or `duration`
   * in place via span-preserving XML mutation (R6-C.6 editability verification).
   */
  async trimVideoSegment({ segId, materialStartMs, durationMs, expectedStateHash } = {}) {
    if (typeof segId !== 'string' || !segId.trim()) throw fail('INVALID_OPTIONS', 'segId is required');
    if (materialStartMs === undefined && durationMs === undefined) throw fail('INVALID_OPTIONS', 'materialStartMs or durationMs is required');
    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('trimVideoSegment', session);
    try {
      this._assertExpectedStateHash(session, expectedStateHash, { stage: 'precheck' });
      const baseXml = this.readXml();
      const { idMap, resourceMap, selectionIndex } = this._readWorkspaceMaps(session);
      const blueprintMeta = this._readBlueprintMeta(session);
      const parsed = parseBlueprintDraft({
        xml: baseXml, idMap, resourceMap, selectionIndex, blueprintMeta,
        draftInfoHash: this._readDraftInfoHash(session),
        canonicalDraftInfoPath: session.draftInfoPath, canonicalSource: session.canonicalSource,
        timelineId: session.timelineId, draftDir: session.draftDir, sessionRevision: session.revision,
      });
      const seg = parsed.segments.find((s) => s.type === 'video' && s.segId === segId);
      if (!seg) throw fail('TARGET_SEGMENT_NOT_FOUND', `Video segment segId="${segId}" not found`);
      const nextMat = materialStartMs !== undefined ? materialStartMs : (seg.materialStartMs ?? 0);
      const nextDur = durationMs !== undefined ? durationMs : seg.durationMs;
      const reTag = new RegExp(`(<video\\b[^>]*\\bid="${seg.xmlId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>[\\s\\S]*?<time\\b)([^>]*?)(/?>)`);
      const m = reTag.exec(baseXml);
      if (!m) throw fail('DRAFT_XML_INVALID', `Cannot locate <time> inside <video id="${seg.xmlId}">`);
      let attrs = m[2];
      attrs = /\bmaterial_start="[^"]*"/.test(attrs)
        ? attrs.replace(/\bmaterial_start="[^"]*"/, `material_start="${nextMat}"`)
        : `${attrs} material_start="${nextMat}"`;
      attrs = /\bduration="[^"]*"/.test(attrs)
        ? attrs.replace(/\bduration="[^"]*"/, `duration="${nextDur}"`)
        : `${attrs} duration="${nextDur}"`;
      const updatedXml = `${baseXml.slice(0, m.index)}${m[1]}${attrs}${m[3]}${baseXml.slice(m.index + m[0].length)}`;
      writeFileSync(join(session.workspaceDir, 'target_draft.xml'), updatedXml, 'utf8');
      const applied = await this._applyStagedEdit({ expectedStateHash });
      const after = this.inspect();
      const afterSeg = after.segments.find((s) => s.type === 'video' && (s.segId === segId || (s.order === seg.order && s.container === seg.container)));
      return {
        ok: true,
        oldSegId: segId,
        newSegId: afterSeg?.segId ?? null,
        materialStartMs: afterSeg?.materialStartMs ?? null,
        durationMs: afterSeg?.durationMs ?? null,
        stateHashAfter: after.state?.stateHash ?? null,
        commitStats: this._snapshotCommitStats(trace),
        committedBytes: applied.committed.bytes,
      };
    } finally {
      this._activeTrace = null;
    }
  }

  async addTransition(options) {
    return (await this.applyBatch([{ ...options, type: 'add_transition' }]))[0];
  }

  async updateTransition(options) {
    return (await this.applyBatch([{ ...options, type: 'update_transition' }]))[0];
  }

  async removeTransition(options) {
    return (await this.applyBatch([{ ...options, type: 'remove_transition' }]))[0];
  }

  /**
   * In-place plain-text update of a single existing `<text>` segment.
   * Uses the same target resolution and pure XML attribute replacement as
   * `applyBatch`, recording real apply/write/mirror counts.
   */
  async updateText({ target, expectedText, newText, expectedStateHash } = {}) {
    if (typeof newText !== 'string' || !newText.length) {
      throw fail('INVALID_OPTIONS', '"newText" must be a non-empty string');
    }
    if (expectedText !== undefined && typeof expectedText !== 'string') {
      throw fail('INVALID_OPTIONS', '"expectedText" must be a string when provided');
    }
    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('updateText', session);
    try {
      trace.stage = 'precheck';
      this._assertExpectedStateHash(session, expectedStateHash, { stage: 'precheck' });
      const parsedBefore = this.inspect();
      const matched = resolvePlainTextTarget(parsedBefore, { target, expectedText });
      const baseXml = this.readXml();
      const updated = updatePlainTextInXml(baseXml, {
        targetXmlId: matched.xmlId,
        expectedText,
        newText,
      });
      const targetPath = join(session.workspaceDir, 'target_draft.xml');
      writeFileSync(targetPath, updated.xml, 'utf8');
      const applied = await this._applyStagedEdit({ expectedStateHash });
      const parsedAfter = this.inspect();
      const verifiedSeg = this._verifyUpdatedTextReadback(parsedAfter, {
        segId: matched.segId,
        xmlId: matched.xmlId,
        newText,
      });
      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return {
        type: 'update_text',
        segId: verifiedSeg.segId ?? matched.segId,
        xmlId: verifiedSeg.xmlId ?? matched.xmlId,
        previousText: updated.previousText,
        newText,
        revision: session.revision,
        contentVerified: true,
        commitStats,
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes,
        onDiskBytes: applied.committed.onDiskBytes,
      };
    } finally {
      this._activeTrace = null;
    }
  }

  async addVideo({ path, materialStartMs, durationMs } = {}) {
    const absPath = assertExistingAbsoluteFile(path, 'path');
    if (materialStartMs !== undefined) nonNegativeInt(materialStartMs, 'materialStartMs');
    if (durationMs !== undefined) positiveInt(durationMs, 'durationMs');
    const session = this._requireSession();
    if (session.needsRefresh) await this.refreshSession();
    const current = this._requireSession();

    // Empty draft: seed the initial <main> track via `draft edit --add`.
    if ((current.segmentCount ?? 0) === 0) {
      const trace = this._beginTrace('addVideo', current);
      try {
        const result = await this._runEmbedded([
          'draft', 'edit', '--ref', current.draftRef, '--add', `type=video;resource=local://${absPath}`,
        ], { expectedRevision: current.revision });
        if (!result.draftChanged || !result.draftSnapshot) {
          throw fail('DRAFT_EDIT_FAILED', 'add_video did not produce a changed draftSnapshot', { result });
        }
        const revision = Number.isInteger(result.revision) ? result.revision : current.revision + 1;
        const committed = await this._writeSnapshot(result.draftSnapshot, revision);
        current.revision = revision;
        current.segmentCount = this._snapshotSegmentCount(result.draftSnapshot) ?? ((current.segmentCount ?? 0) + 1);
        current.needsRefresh = true;

        // If caller requested trimming on the seed video, apply it via blueprint target XML
        // because `draft edit --add` always inserts the full source clip.
        if (materialStartMs !== undefined || durationMs !== undefined) {
          const refreshed = await this._ensureWorkspaceFresh();
          const targetPath = join(refreshed.workspaceDir, 'target_draft.xml');
          let xml = '';
          try { xml = readFileSync(targetPath, 'utf8'); } catch { /* fallback */ }
          if (!xml || !/<main\b/.test(xml)) xml = this.readXml();
          const mainMatch = xml.match(/<main\b[^>]*>[\s\S]*?<\/main>/);
          if (!mainMatch) throw fail('DRAFT_APPLY_FAILED', 'Cannot locate <main> element after seeding first video');
          const mainXml = mainMatch[0];
          const videoTimeRe = /(<video\b[^>]*>[\s\S]*?<time\b)([^>]*?)(\/?>)/;
          if (!videoTimeRe.test(mainXml)) throw fail('DRAFT_APPLY_FAILED', 'Cannot locate seeded <video><time .../> element to trim');
          const nextMain = mainXml.replace(videoTimeRe, (_m, open, attrs, close) => {
            let nextAttrs = attrs;
            if (materialStartMs !== undefined) {
              if (/\bmaterial_start="[^"]*"/.test(nextAttrs)) nextAttrs = nextAttrs.replace(/\bmaterial_start="[^"]*"/, `material_start="${materialStartMs}"`);
              else nextAttrs += ` material_start="${materialStartMs}"`;
            }
            if (durationMs !== undefined) {
              if (/\bduration="[^"]*"/.test(nextAttrs)) nextAttrs = nextAttrs.replace(/\bduration="[^"]*"/, `duration="${durationMs}"`);
              else nextAttrs += ` duration="${durationMs}"`;
            }
            return `${open}${nextAttrs}${close}`;
          });
          writeFileSync(targetPath, xml.replace(mainXml, nextMain), 'utf8');
          const applied = await this._applyStagedEdit();
          const commitStats = this._snapshotCommitStats(trace);
          const warnings = [...trace.warnings];
          return {
            type: 'add_video', path: absPath,
            ...(materialStartMs !== undefined ? { materialStartMs } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            revision: refreshed.revision,
            segmentIds: result.envelope?.result?.segment_ids ?? [],
            commitStats,
            ...(warnings.length ? { warnings } : {}),
            committedBytes: applied.committed.bytes, onDiskBytes: applied.committed.onDiskBytes,
          };
        }

        const commitStats = this._snapshotCommitStats(trace);
        const warnings = [...trace.warnings];
        return {
          type: 'add_video', path: absPath, revision, segmentIds: result.envelope?.result?.segment_ids ?? [],
          commitStats,
          ...(warnings.length ? { warnings } : {}),
          committedBytes: committed.bytes, onDiskBytes: committed.onDiskBytes,
        };
      } finally {
        this._activeTrace = null;
      }
    }

    // Non-empty draft: append sequentially to <main> via blueprint resource + selection
    // (calling `draft edit --add` a second time places clips at t=0 on <multi> instead of <main>).
    const trace = this._beginTrace('addVideo', current);
    try {
      const imported = await this._importMediaResource(absPath);
      const startMs = materialStartMs ?? 0;
      const resolvedDurationMs = durationMs ?? imported.durationMs ?? this._probeMediaDurationMs(absPath);
      if (!Number.isInteger(resolvedDurationMs) || resolvedDurationMs < 1) {
        throw fail('DRAFT_EDIT_FAILED', `cannot determine video durationMs for ${absPath}; pass durationMs explicitly or install ffprobe`);
      }
      const id = `ext-video-${randomUUID().slice(0, 8)}`;
      const fragment = `<video id="${id}" ref="${imported.assetRef}"><time material_start="${startMs}" duration="${resolvedDurationMs}" speed="1"/></video>`;
      await this._stageSelection(`draft.select("main").appendXml(\`${fragment}\`);`);
      const applied = await this._applyStagedEdit();
      const xml = this.readXml();
      const refVerified = new RegExp(`<video\\b[^>]*\\bref="${imported.assetRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(xml);
      if (!refVerified) {
        throw fail('DRAFT_READBACK_MISMATCH', `applyBlueprintTarget succeeded but video ref ${imported.assetRef} is missing from readback XML`, { xml, assetRef: imported.assetRef });
      }
      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return {
        type: 'add_video', path: absPath, assetRef: imported.assetRef,
        materialStartMs: startMs, durationMs: resolvedDurationMs,
        revision: current.revision, refVerified,
        commitStats,
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes, onDiskBytes: applied.committed.onDiskBytes,
      };
    } finally {
      this._activeTrace = null;
    }
  }

  async _ensureWorkspaceFresh() {
    const session = this._requireSession();
    if (session.needsRefresh) await this.refreshSession();
    return this._requireSession();
  }

  async _importImageAsset(absPath) {
    const { assetRef } = await this._importMediaResource(absPath);
    return assetRef;
  }

  async _stageSelection(expression) {
    const session = await this._ensureWorkspaceFresh();
    const result = await this._runEmbedded([
      'draft', 'blueprint', 'selection', '--workspace', session.workspaceDir, '--ref', session.draftRef, '--selection', expression,
    ], { expectedRevision: session.revision });
    if (Number.isInteger(result.revision)) session.revision = result.revision;
    return result;
  }

  async setCanvasSize({ width, height } = {}) {
    positiveInt(width, 'width');
    positiveInt(height, 'height');
    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('setCanvasSize', session);
    try {
      const targetPath = join(session.workspaceDir, 'target_draft.xml');
      const xml = this.readXml();
      if (!xml || !/<draft\b/.test(xml)) {
        throw fail('DRAFT_APPLY_FAILED', 'Cannot locate <draft> root element in blueprint XML');
      }
      const updated = xml.replace(/<draft\b([^>]*)>/, (_match, attrs) => {
        let next = attrs;
        if (/\bwidth="[^"]*"/.test(next)) next = next.replace(/\bwidth="[^"]*"/, `width="${width}"`);
        else next += ` width="${width}"`;
        if (/\bheight="[^"]*"/.test(next)) next = next.replace(/\bheight="[^"]*"/, `height="${height}"`);
        else next += ` height="${height}"`;
        return `<draft${next}>`;
      });
      writeFileSync(targetPath, updated, 'utf8');
      const applied = await this._applyStagedEdit();
      const readback = this.readXml();
      const m = readback.match(/<draft\b([^>]*)>/);
      const attrs = m ? m[1] : '';
      const gotW = Number((attrs.match(/\bwidth="(\d+)"/) || [])[1]);
      const gotH = Number((attrs.match(/\bheight="(\d+)"/) || [])[1]);
      if (gotW !== width || gotH !== height) {
        throw fail('DRAFT_READBACK_MISMATCH', `Expected canvas ${width}x${height} after apply, got ${gotW}x${gotH}`, { readback });
      }
      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return {
        type: 'set_canvas',
        width: gotW,
        height: gotH,
        revision: session.revision,
        commitStats,
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes,
        onDiskBytes: applied.committed.onDiskBytes,
      };
    } finally {
      this._activeTrace = null;
    }
  }

  async addAudio({
    path,
    startMs = 0,
    durationMs,
    materialStartMs = 0,
    volume = 100,
    fadeInMs = 0,
    fadeOutMs = 0,
    keyframes = [],
  } = {}) {
    const absPath = assertExistingAbsoluteFile(path, 'path');
    nonNegativeInt(startMs, 'startMs');
    nonNegativeInt(materialStartMs, 'materialStartMs');
    finiteNumber(volume, 'volume');
    if (volume < 0 || volume > 1000) throw fail('INVALID_OPTIONS', '"volume" must be between 0 and 1000');
    nonNegativeInt(fadeInMs, 'fadeInMs');
    nonNegativeInt(fadeOutMs, 'fadeOutMs');
    if (durationMs !== undefined) positiveInt(durationMs, 'durationMs');
    if (!Array.isArray(keyframes)) throw fail('INVALID_OPTIONS', '"keyframes" must be an array');
    const normalizedKfs = keyframes.map((k, idx) => {
      if (!k || typeof k !== 'object') throw fail('INVALID_OPTIONS', `keyframes[${idx}] must be an object`);
      nonNegativeInt(k.timeMs, `keyframes[${idx}].timeMs`);
      finiteNumber(k.volume, `keyframes[${idx}].volume`);
      if (k.volume < 0 || k.volume > 1000) throw fail('INVALID_OPTIONS', `keyframes[${idx}].volume must be between 0 and 1000`);
      return { timeMs: Math.round(k.timeMs), volume: Math.round(k.volume) };
    });

    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('addAudio', session);
    try {
      const imported = await this._importMediaResource(absPath);
      const resolvedDurationMs = durationMs ?? imported.durationMs ?? this._probeMediaDurationMs(absPath);
      if (!Number.isInteger(resolvedDurationMs) || resolvedDurationMs < 1) {
        throw fail('DRAFT_EDIT_FAILED', `cannot determine audio durationMs for ${absPath}; pass durationMs explicitly or install ffprobe`);
      }
      const clampedDurationMs = imported.durationMs ? Math.min(resolvedDurationMs, Math.max(1, imported.durationMs - materialStartMs)) : resolvedDurationMs;
      const id = `ext-audio-${randomUUID().slice(0, 8)}`;
      const fragment = buildAudioXml({
        id,
        assetRef: imported.assetRef,
        startMs,
        durationMs: clampedDurationMs,
        materialStartMs,
        volume,
        fadeInMs,
        fadeOutMs,
        keyframes: normalizedKfs,
      });
      await this._stageSelection(`draft.select("multi").appendXml(\`${fragment}\`);`);
      const applied = await this._applyStagedEdit();
      const xml = this.readXml();
      const refVerified = new RegExp(`<audio\\b[^>]*\\bref="${imported.assetRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(xml);
      if (!refVerified) {
        throw fail('DRAFT_READBACK_MISMATCH', `applyBlueprintTarget succeeded but audio ref ${imported.assetRef} is missing from readback XML`, { xml, assetRef: imported.assetRef });
      }
      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return {
        type: 'add_audio',
        path: absPath,
        assetRef: imported.assetRef,
        startMs,
        durationMs: clampedDurationMs,
        materialStartMs,
        volume: Math.round(volume),
        fadeInMs,
        fadeOutMs,
        keyframeCount: normalizedKfs.length,
        revision: session.revision,
        refVerified,
        commitStats,
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes,
        onDiskBytes: applied.committed.onDiskBytes,
      };
    } finally {
      this._activeTrace = null;
    }
  }

  async addImage({ path, startMs = 0, durationMs = 3000, fadeInMs = 0, fadeOutMs = 0 } = {}) {
    const absPath = assertExistingAbsoluteFile(path, 'path');
    nonNegativeInt(startMs, 'startMs');
    positiveInt(durationMs, 'durationMs');
    nonNegativeInt(fadeInMs, 'fadeInMs');
    nonNegativeInt(fadeOutMs, 'fadeOutMs');
    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('addImage', session);
    try {
      const assetRef = await this._importImageAsset(absPath);
      const id = `ext-image-${randomUUID().slice(0, 8)}`;
      const fragment = buildOverlayImageXml({ id, assetRef, startMs, durationMs, fadeInMs, fadeOutMs });
      await this._stageSelection(`draft.select("multi").appendXml(\`${fragment}\`);`);
      const applied = await this._applyStagedEdit();
      const xml = this.readXml();
      const refVerified = new RegExp(`<image\\b[^>]*\\bref="${assetRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(xml);
      if (!refVerified) {
        throw fail('DRAFT_READBACK_MISMATCH', `applyBlueprintTarget succeeded but image ref ${assetRef} is missing from readback XML`, { xml, assetRef });
      }
      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return {
        type: 'add_image', path: absPath, assetRef, startMs, durationMs, fadeInMs, fadeOutMs,
        revision: session.revision, refVerified,
        commitStats,
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes,
        onDiskBytes: applied.committed.onDiskBytes,
        envelope: applied.result.envelope,
      };
    } finally {
      this._activeTrace = null;
    }
  }

  async addText({ text, startMs = 0, durationMs = 3000, size = 12, color = '#FFFFFF', bold = true, x = 0, y = 0.32, scale = 1, rotation = 0 } = {}) {
    if (typeof text !== 'string' || !text.length) throw fail('INVALID_OPTIONS', '"text" must be a non-empty string');
    nonNegativeInt(startMs, 'startMs');
    positiveInt(durationMs, 'durationMs');
    finiteNumber(size, 'size'); finiteNumber(x, 'x'); finiteNumber(y, 'y'); finiteNumber(scale, 'scale'); finiteNumber(rotation, 'rotation');
    if (typeof color !== 'string' || !color.trim()) throw fail('INVALID_OPTIONS', '"color" must be a non-empty string');
    if (typeof bold !== 'boolean') throw fail('INVALID_OPTIONS', '"bold" must be a boolean');
    const session = await this._ensureWorkspaceFresh();
    const trace = this._beginTrace('addText', session);
    try {
      const id = `ext-text-${randomUUID().slice(0, 8)}`;
      const fragment = buildAbsoluteTextXml({ id, text, startMs, durationMs, size, color, bold, x, y, scale, rotation });
      await this._stageSelection(`draft.select("multi").appendXml(\`${escapeTemplateLiteral(fragment)}\`);`);
      const applied = await this._applyStagedEdit();
      const xml = this.readXml();
      const contentVerified = decodeXmlEntities(xml).includes(text);
      if (!contentVerified) {
        throw fail('DRAFT_READBACK_MISMATCH', 'applyBlueprintTarget succeeded but the text is missing from readback XML', { xml, text });
      }
      const commitStats = this._snapshotCommitStats(trace);
      const warnings = [...trace.warnings];
      return {
        type: 'add_text', text, startMs, durationMs, size, color, bold, revision: session.revision,
        contentVerified,
        commitStats,
        ...(warnings.length ? { warnings } : {}),
        committedBytes: applied.committed.bytes,
        onDiskBytes: applied.committed.onDiskBytes,
        envelope: applied.result.envelope,
      };
    } finally {
      this._activeTrace = null;
    }
  }
}
