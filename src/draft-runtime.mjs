// Direct native draft editing runtime for JianYing Pro (macOS).
//
// This is NOT the built-in Studio Agent path (`/editor/task`). It drives the
// local `videoeditor-service` bundled with JianYing directly over its Unix
// socket (newline-delimited JSON, protocolVersion 1), using the embedded Lyra
// blueprint commands and native draft persistence. No Studio Agent is called. Online resources and speech
// remain subject to JianYing account, service and licensing conditions.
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

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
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
        const finish = () => { if (!done) { done = true; resolveStop(); } };
        child.once('exit', finish);
        try { child.kill('SIGTERM'); } catch { finish(); }
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } finish(); }, 1800);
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
// The embedded selector parses a template literal first, then an XML fragment.
// Encode metacharacters as XML character references so caption data stays literal.
export function escapeTemplateLiteral(value) {
  return String(value).replace(/[$\x60\\\n\r]/g, c => '&#' + c.charCodeAt(0) + ';');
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

export function buildOverlayImageXml({ id, assetRef, startMs = 0, durationMs = 3000 }) {
  return `<image id="${escapeXmlAttr(id)}" ref="${escapeXmlAttr(assetRef)}"><time start="${startMs}" duration="${durationMs}" material_start="0"/><transform layout="absolute" x="0" y="0" scale="1" rotation="0"/></image>`;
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
    this.beforeWrite = null;
    this._injectedGateway = gateway || null;
    this._gateway = gateway || null;
    this._service = null;
    this._session = null;
    this._health = null;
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

  async _syncInternal() {
    const session = this._requireSession();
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
    session.revision = Number.isInteger(result.revision) ? result.revision : 0;
    session.baseRevision = Number.isInteger(result.baseRevision) ? result.baseRevision : session.revision;
    session.segmentCount = result.envelope?.result?.segment_count ?? null;
    session.lastSync = result;
    session.needsRefresh = false;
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
    const draftInfoPath = join(absDraftDir, 'draft_info.json');
    if (!existsSync(draftInfoPath)) throw fail('DRAFT_NOT_FOUND', `draft_info.json not found in ${absDraftDir}`);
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
      draftInfoPath,
      workspaceDir: absWorkspace,
      draftRef: `local://${basename(absDraftDir)}`,
      revision: 0,
      baseRevision: 0,
      segmentCount: null,
      needsRefresh: false,
      lastSync: null,
    };
    this._session = session;
    try {
      await this._requestOk('player', 'load', { draftPath: draftInfoPath, workspacePath: absDraftDir }, { targetId: sessionId, timeoutMs: 30000 });
      const syncResult = await this._syncInternal();
      return {
        sessionId,
        draftDir: absDraftDir,
        draftInfoPath,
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

  async _writeSnapshot(snapshot, revision) {
    const session = this._requireSession();
    if (!snapshot || typeof snapshot !== 'object') throw fail('DRAFT_SNAPSHOT_INVALID', 'Native edit returned no draftSnapshot');
    if (this.beforeWrite) await this.beforeWrite();
    const content = JSON.stringify(snapshot);
    const result = await this._requestOk('draft', 'writeFile', { rootPath: session.draftDir, path: session.draftInfoPath, content }, { timeoutMs: 30000 });
    if (typeof result?.accepted !== 'boolean' || result.accepted === false) {
      throw fail('DRAFT_COMMIT_FAILED', 'draft/writeFile did not acknowledge the commit', { result });
    }
    if (Number.isInteger(revision)) session.revision = revision;
    return { bytes: Buffer.byteLength(content), onDiskBytes: statSync(session.draftInfoPath).size, writeResult: result };
  }

  _snapshotSegmentCount(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.tracks)) return null;
    let count = 0;
    for (const track of snapshot.tracks) {
      if (Array.isArray(track?.segments)) count += track.segments.length;
    }
    return count;
  }

  async _applyStagedEdit(checkBeforeCommit) {
    const session = this._requireSession();
    const result = await this._runEditJob('applyBlueprintTarget', {
      workspaceRef: session.workspaceDir,
      draftDirectoryRef: session.draftDir,
      baseCanonicalRevision: session.baseRevision ?? 0,
      expectedRevision: session.revision,
      draftRef: session.draftRef,
      draftRootPath: session.draftDir,
    });
    if (!result?.ok || result.envelope?.err_code !== 0 || !result.draftSnapshot) {
      throw fail('DRAFT_APPLY_FAILED', `applyBlueprintTarget failed: ${result?.envelope?.err_msg || 'unknown error'}`, {
        errCode: result?.envelope?.err_code, errMsg: result?.envelope?.err_msg, result,
      });
    }
    if (checkBeforeCommit) checkBeforeCommit();
    const revision = Number.isInteger(result.revision) ? result.revision : session.revision + 1;
    const committed = await this._writeSnapshot(result.draftSnapshot, revision);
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

  async _importMediaResource(absPath) {
    const session = await this._ensureWorkspaceFresh();
    await this._runEmbedded([
      'draft', 'blueprint', 'resource', '--workspace', session.workspaceDir, '--import', JSON.stringify([{ path: absPath }]),
    ], { expectedRevision: session.revision });
    let map;
    try { map = JSON.parse(readFileSync(join(session.workspaceDir, 'resource_map.json'), 'utf8')); } catch (e) {
      throw fail('DRAFT_RESOURCE_IMPORT_FAILED', `cannot read resource_map.json: ${e.message}`);
    }
    if (!Array.isArray(map)) throw fail('DRAFT_RESOURCE_IMPORT_FAILED', 'resource_map.json is not an array');
    const matches = map.filter((entry) => entry && entry.path === absPath && typeof entry.asset_id === 'string');
    if (!matches.length) throw fail('DRAFT_RESOURCE_IMPORT_FAILED', `resource import did not bind an asset for ${absPath}`, { resourceMap: map });
    const entry = matches[matches.length - 1];
    let durationMs = null;
    if (Number.isFinite(entry.metadata?.duration_us) && entry.metadata.duration_us > 0) durationMs = Math.floor(entry.metadata.duration_us / 1000);
    else if (Number.isFinite(entry.duration_ms) && entry.duration_ms > 0) durationMs = Math.floor(entry.duration_ms);
    else if (Number.isFinite(entry.duration_us) && entry.duration_us > 0) durationMs = Math.floor(entry.duration_us / 1000);
    else if (Number.isFinite(entry.duration) && entry.duration > 0) durationMs = Math.floor(entry.duration > 100000 ? entry.duration / 1000 : entry.duration);
    return { assetRef: entry.asset_id, durationMs, entry };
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
      return {
        type: 'add_video', path: absPath, revision, segmentIds: result.envelope?.result?.segment_ids ?? [],
        committedBytes: committed.bytes, onDiskBytes: committed.onDiskBytes,
      };
    }

    // Non-empty draft: append sequentially to <main> via blueprint resource + selection
    // (calling `draft edit --add` a second time places clips at t=0 on <multi> instead of <main>).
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
    return {
      type: 'add_video', path: absPath, assetRef: imported.assetRef,
      materialStartMs: startMs, durationMs: resolvedDurationMs,
      revision: current.revision, refVerified,
      committedBytes: applied.committed.bytes, onDiskBytes: applied.committed.onDiskBytes,
    };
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

  async addImage({ path, startMs = 0, durationMs = 3000 } = {}) {
    const absPath = assertExistingAbsoluteFile(path, 'path');
    nonNegativeInt(startMs, 'startMs');
    positiveInt(durationMs, 'durationMs');
    const session = await this._ensureWorkspaceFresh();
    const assetRef = await this._importImageAsset(absPath);
    const id = `ext-image-${randomUUID().slice(0, 8)}`;
    const fragment = buildOverlayImageXml({ id, assetRef, startMs, durationMs });
    await this._stageSelection(`draft.select("multi").appendXml(\`${fragment}\`);`);
    const applied = await this._applyStagedEdit();
    const xml = this.readXml();
    const refVerified = new RegExp(`<image\\b[^>]*\\bref="${assetRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(xml);
    if (!refVerified) {
      throw fail('DRAFT_READBACK_MISMATCH', `applyBlueprintTarget succeeded but image ref ${assetRef} is missing from readback XML`, { xml, assetRef });
    }
    return {
      type: 'add_image', path: absPath, assetRef, startMs, durationMs,
      revision: session.revision, refVerified, envelope: applied.result.envelope,
    };
  }

  async addText({ text, startMs = 0, durationMs = 3000, size = 12, color = '#FFFFFF', bold = true, x = 0, y = 0.32, scale = 1, rotation = 0 } = {}) {
    if (typeof text !== 'string' || !text.length) throw fail('INVALID_OPTIONS', '"text" must be a non-empty string');
    nonNegativeInt(startMs, 'startMs');
    positiveInt(durationMs, 'durationMs');
    finiteNumber(size, 'size'); finiteNumber(x, 'x'); finiteNumber(y, 'y'); finiteNumber(scale, 'scale'); finiteNumber(rotation, 'rotation');
    if (typeof color !== 'string' || !color.trim()) throw fail('INVALID_OPTIONS', '"color" must be a non-empty string');
    if (typeof bold !== 'boolean') throw fail('INVALID_OPTIONS', '"bold" must be a boolean');
    const session = await this._ensureWorkspaceFresh();
    const id = `ext-text-${randomUUID().slice(0, 8)}`;
    const fragment = buildAbsoluteTextXml({ id, text, startMs, durationMs, size, color, bold, x, y, scale, rotation });
    await this._stageSelection(`draft.select("multi").appendXml(\`${escapeTemplateLiteral(fragment)}\`);`);
    const applied = await this._applyStagedEdit();
    const xml = this.readXml();
    const contentVerified = decodeXmlEntities(xml).includes(text);
    if (!contentVerified) {
      throw fail('DRAFT_READBACK_MISMATCH', 'applyBlueprintTarget succeeded but the text is missing from readback XML', { xml, text });
    }
    return {
      type: 'add_text', text, startMs, durationMs, size, color, bold, revision: session.revision,
      contentVerified, envelope: applied.result.envelope,
    };
  }
}
