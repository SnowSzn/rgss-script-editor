import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../utils/configuration';
import { logger } from '../utils/logger';
import * as strings from '../utils/strings';
import { GameplayController } from '../processes/gameplay_controller';
import { ScriptsController } from '../processes/scripts_controller';
import { generateRubyDebugAgent } from './debug_agent_ruby';
import { RgssEvaluatableExpressionProvider } from './debug_hover';
import {
  AgentBreakpointSpec,
  AgentInboundMessage,
  AgentStackFrame,
  AgentVariable,
  DapEvent,
  DapProtocolMessage,
  DapRequest,
  DapResponse,
  fromRelativeDebugPath,
  SCOPE_REF_GLOBALS,
  SCOPE_REF_LOCALS,
  SCOPE_REF_SELF,
  toRelativeDebugKey,
} from './debug_protocol';
import { DebugTransportServer } from './debug_transport';

const MAIN_THREAD_ID = 1;
const AGENT_REQUEST_TIMEOUT_MS = 10_000;
const HANDSHAKE_WARNING_TIMEOUT_MS = 10_000;
const EXCEPTION_FILTER_UNCAUGHT = 'uncaught';
const EXCEPTION_FILTER_RAISED = 'raised';
const BINARY_BUNDLE_EXTENSIONS = new Set(['.rxdata', '.rvdata', '.rvdata2']);

interface PendingAgentRequest {
  resolve: (body: Record<string, any>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface DebugSessionContext {
  config: Configuration;
  gameplay: GameplayController;
  scripts: ScriptsController;
}

/**
 * Inline VS Code Debug Adapter Protocol (DAP) implementation for MKXP-Z.
 *
 * Supports:
 * - Bytecode-targeted line, conditional, hit-count breakpoints, and logpoints
 * - Continue, Pause, Step Over (`next`), Step Into (`stepIn`), Step Out (`stepOut`)
 * - Uncaught Exceptions (default) and Raised Exceptions (`StandardError`) filters
 * - Call Stack mapped to workspace `.rb` files (with subtle preloaded binary frames)
 * - Hierarchical expandable Variables (`Locals`, `Self / Instance`, `Globals`,
 *   Classes/Modules, `Array`, `Hash`, `Struct`, `Object`, and RGSS `Color`/`Tone`/
 *   `Rect`/`Table`/`Sprite`/`Viewport`/`Window`/`Bitmap`/`Font`) with pagination
 * - Inline variable editing (`setVariable`), Debug Console autocompletion,
 *   side-effect-free whitelisted Hover evaluation, and BGM muting while paused
 * - Instant rejection with a clear notification if launched on original RPG Maker executables
 */
export class RgssDebugAdapter implements vscode.DebugAdapter {
  private readonly _getContext: () => DebugSessionContext;
  private readonly _onDidSendMessageEmitter =
    new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage: vscode.Event<vscode.DebugProtocolMessage> =
    this._onDidSendMessageEmitter.event;

  private _seq = 1;
  private _projectRoot = '';
  private _stopOnEntry = false;
  private _muteAudioOnPause = true;
  private _ignoreInternalGlobals = true;
  private _transport?: DebugTransportServer;
  private _transportDisposables: vscode.Disposable[] = [];
  private _hoverProviderDisposable?: vscode.Disposable;
  private _gameSessionId?: string;
  private _agentConnected = false;
  private _handshakeTimer?: NodeJS.Timeout;
  private _disposed = false;
  private _terminatedSent = false;

  private _breakpoints = new Map<string, AgentBreakpointSpec[]>();
  private _breakOnRaised = false;
  private _breakOnUncaught = true;
  private _configDoneReceived = false;
  private _configDoneSent = false;
  private _lastFrames: AgentStackFrame[] = [];

  private _nextReqId = 1;
  private _pendingRequests = new Map<number, PendingAgentRequest>();

  constructor(getContext: () => DebugSessionContext) {
    this._getContext = getContext;
    if (vscode.languages?.registerEvaluatableExpressionProvider) {
      this._hoverProviderDisposable =
        vscode.languages.registerEvaluatableExpressionProvider(
          { language: 'ruby' },
          new RgssEvaluatableExpressionProvider()
        );
    }
  }

  handleMessage(rawMessage: vscode.DebugProtocolMessage): void {
    const message = rawMessage as DapProtocolMessage;
    if (message.type !== 'request') {
      return;
    }
    void this._dispatchRequest(message as DapRequest);
  }

  dispose(): void {
    void this._cleanup(true);
  }

  private async _dispatchRequest(request: DapRequest): Promise<void> {
    try {
      switch (request.command) {
        case 'initialize':
          this._handleInitialize(request);
          break;
        case 'launch':
          await this._handleLaunch(request);
          break;
        case 'setBreakpoints':
          this._handleSetBreakpoints(request);
          break;
        case 'setExceptionBreakpoints':
          this._handleSetExceptionBreakpoints(request);
          break;
        case 'configurationDone':
          this._handleConfigurationDone(request);
          break;
        case 'threads':
          this._sendResponse(request, {
            threads: [{ id: MAIN_THREAD_ID, name: 'MKXP-Z Main Thread' }],
          });
          break;
        case 'stackTrace':
          this._handleStackTrace(request);
          break;
        case 'scopes':
          this._handleScopes(request);
          break;
        case 'variables':
          await this._handleVariables(request);
          break;
        case 'setVariable':
          await this._handleSetVariable(request);
          break;
        case 'evaluate':
          await this._handleEvaluate(request);
          break;
        case 'completions':
          await this._handleCompletions(request);
          break;
        case 'continue':
          this._lastFrames = [];
          this._transport?.send({ cmd: 'continue' });
          this._sendResponse(request, { allThreadsContinued: true });
          break;
        case 'next':
          this._lastFrames = [];
          this._transport?.send({ cmd: 'next' });
          this._sendResponse(request);
          break;
        case 'stepIn':
          this._lastFrames = [];
          this._transport?.send({ cmd: 'stepIn' });
          this._sendResponse(request);
          break;
        case 'stepOut':
          this._lastFrames = [];
          this._transport?.send({ cmd: 'stepOut' });
          this._sendResponse(request);
          break;
        case 'pause':
          this._transport?.send({ cmd: 'pause' });
          this._sendResponse(request);
          break;
        case 'disconnect':
        case 'terminate':
          await this._handleDisconnect(request);
          break;
        default:
          this._sendResponse(request);
          break;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isHoverEval =
        request.command === 'evaluate' &&
        request.arguments?.context === 'hover';
      if (msg !== 'not available' && !isHoverEval) {
        logger.logWarning(`RGSS Debug Adapter (${request.command}): ${msg}`);
      }
      this._sendErrorResponse(request, msg);
    }
  }

  private _handleInitialize(request: DapRequest): void {
    this._sendResponse(request, {
      supportsConfigurationDoneRequest: true,
      supportsConditionalBreakpoints: true,
      supportsHitConditionalBreakpoints: true,
      supportsLogPoints: true,
      supportsSetVariable: true,
      supportsCompletionsRequest: true,
      supportsEvaluateForHovers: true,
      supportsTerminateRequest: true,
      supportsSingleThreadExecutionRequests: false,
      exceptionBreakpointFilters: [
        {
          filter: EXCEPTION_FILTER_UNCAUGHT,
          label: 'Uncaught Exceptions',
          description:
            'Break when an unhandled exception is about to terminate the game',
          default: true,
        },
        {
          filter: EXCEPTION_FILTER_RAISED,
          label: 'Raised Exceptions (StandardError)',
          description:
            'Break whenever any Ruby StandardError is raised (even if rescued)',
          default: false,
        },
      ],
    });
    this._sendEvent('initialized');
  }

  private async _handleLaunch(request: DapRequest): Promise<void> {
    const { config, gameplay, scripts } = this._getContext();
    if (!config.isValid() || !config.projectFolderPath) {
      throw new Error(strings.DEBUG_NO_ACTIVE_PROJECT);
    }

    const scriptsState = await scripts.checkScripts();
    if (scriptsState !== ScriptsController.SCRIPTS_EXTRACTED) {
      throw new Error(strings.DEBUG_SCRIPTS_NOT_EXTRACTED);
    }

    this._projectRoot = config.projectFolderPath.fsPath;
    this._stopOnEntry = Boolean(request.arguments?.stopOnEntry);
    this._muteAudioOnPause =
      typeof request.arguments?.muteAudioOnPause === 'boolean'
        ? request.arguments.muteAudioOnPause
        : config.configDebugMuteAudioOnPause();
    this._ignoreInternalGlobals =
      typeof request.arguments?.ignoreInternalGlobals === 'boolean'
        ? request.arguments.ignoreInternalGlobals
        : config.configDebugIgnoreInternalGlobals();
    const extraArgs: string[] | undefined = Array.isArray(
      request.arguments?.customArguments
    )
      ? request.arguments.customArguments.map(String)
      : undefined;

    const debugRootDir = path.join(
      this._projectRoot,
      '.rgss-script-editor',
      'debug'
    );
    const transport = new DebugTransportServer(debugRootDir);
    await transport.start(generateRubyDebugAgent());

    this._transport = transport;
    this._transportDisposables.push(
      transport.onMessage((msg) => this._handleAgentMessage(msg)),
      transport.onDisconnect(() => {
        logger.logInfo('MKXP-Z debug agent disconnected.');
      }),
      transport.onUnsupportedRuntime(() => {
        this._handleUnsupportedRuntime();
      })
    );

    // Flush any breakpoints, exception filters, or configurationDone queued before launch finished
    for (const [fileKey, breakpoints] of this._breakpoints.entries()) {
      transport.send({ cmd: 'setBreakpoints', file: fileKey, breakpoints });
    }
    transport.send({
      cmd: 'setExceptionBreakpoints',
      raised: this._breakOnRaised,
      uncaught: this._breakOnUncaught,
    });
    if (this._configDoneReceived && !this._configDoneSent) {
      this._configDoneSent = true;
      transport.send({
        cmd: 'configDone',
        stop_on_entry: this._stopOnEntry,
        mute_audio_on_pause: this._muteAudioOnPause,
        ignore_internal_globals: this._ignoreInternalGlobals,
      });
    }

    const sessionEnv = transport.getSessionEnv(this._projectRoot);
    let sessionId: string | undefined;
    try {
      sessionId = await gameplay.runGame({
        extraEnv: sessionEnv,
        extraArgs,
        onExit: (code, signal) => {
          logger.logInfo(
            `Debug game session (${sessionId}) exited (code=${code}, signal=${signal})`
          );
          this._gameSessionId = undefined;
          this._rejectAllPending(new Error('Game process terminated.'));
          this._emitTerminated();
          void this._cleanup(false);
        },
      });
    } catch (error) {
      await this._cleanupResources();
      throw error;
    }

    if (sessionId === undefined) {
      await this._cleanupResources();
      throw new Error(strings.RUN_GAME_ALREADY_RUNNING);
    }

    this._gameSessionId = sessionId;
    this._startHandshakeTimer();
    this._sendResponse(request);
  }

  private _startHandshakeTimer(): void {
    this._clearHandshakeTimer();
    this._handshakeTimer = setTimeout(() => {
      this._handshakeTimer = undefined;
      if (this._disposed || this._agentConnected) {
        return;
      }
      const msg =
        'Timed out waiting for MKXP-Z debug agent to connect. Make sure you are running MKXP-Z and that the Script Loader is up to date (run "RGSS Script Editor: Create Script Loader").';
      logger.logWarning(`RGSS Debug Adapter: ${msg}`);
      this._sendEvent('output', {
        category: 'stderr',
        output: `[RGSS Debugger] ${msg}\n`,
      });
    }, HANDSHAKE_WARNING_TIMEOUT_MS);
  }

  private _clearHandshakeTimer(): void {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = undefined;
    }
  }

  private _handleUnsupportedRuntime(): void {
    this._clearHandshakeTimer();
    const message = strings.DEBUG_MKXP_ONLY;
    this._sendEvent('output', {
      category: 'stderr',
      output: `[RGSS Debugger] ${message}\n`,
    });
    void vscode.window
      .showErrorMessage(message, strings.OPEN_SETTINGS)
      .then((choice) => {
        if (choice === strings.OPEN_SETTINGS) {
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'rgssScriptEditor.gameplay.gameExecutablePath'
          );
        }
      });

    // End the VS Code debug session cleanly without killing the user's running game
    this._emitTerminated();
    void this._cleanup(false);
  }

  private _handleSetBreakpoints(request: DapRequest): void {
    const sourcePath: string | undefined = request.arguments?.source?.path;
    const rawBreakpoints: Array<{
      line: number;
      condition?: string;
      hitCondition?: string;
      logMessage?: string;
    }> = request.arguments?.breakpoints ?? [];

    const specs: AgentBreakpointSpec[] = [];
    for (const bp of rawBreakpoints) {
      const line = Number(bp.line);
      if (!Number.isFinite(line) || line <= 0) {
        continue;
      }
      const spec: AgentBreakpointSpec = { line };
      if (typeof bp.condition === 'string' && bp.condition.trim().length > 0) {
        spec.condition = bp.condition.trim();
      }
      if (
        typeof bp.hitCondition === 'string' &&
        bp.hitCondition.trim().length > 0
      ) {
        spec.hitCondition = bp.hitCondition.trim();
      }
      if (
        typeof bp.logMessage === 'string' &&
        bp.logMessage.trim().length > 0
      ) {
        spec.logMessage = bp.logMessage;
      }
      specs.push(spec);
    }

    if (sourcePath) {
      const projectRoot =
        this._projectRoot ||
        this._getContext().config.projectFolderPath?.fsPath ||
        '';
      const key = toRelativeDebugKey(sourcePath, projectRoot);
      if (specs.length > 0) {
        this._breakpoints.set(key, specs);
      } else {
        this._breakpoints.delete(key);
      }
      this._transport?.send({
        cmd: 'setBreakpoints',
        file: key,
        breakpoints: specs,
      });
      logger.logInfo(
        `Debug setBreakpoints: "${key}" -> ${JSON.stringify(specs)}`
      );
    }

    this._sendResponse(request, {
      breakpoints: specs.map((bp) => ({ verified: true, line: bp.line })),
    });
  }

  private _handleSetExceptionBreakpoints(request: DapRequest): void {
    const filters: string[] = Array.isArray(request.arguments?.filters)
      ? request.arguments.filters.map(String)
      : [];
    this._breakOnRaised = filters.includes(EXCEPTION_FILTER_RAISED);
    this._breakOnUncaught = filters.includes(EXCEPTION_FILTER_UNCAUGHT);
    this._transport?.send({
      cmd: 'setExceptionBreakpoints',
      raised: this._breakOnRaised,
      uncaught: this._breakOnUncaught,
    });
    this._sendResponse(request);
  }

  private _handleConfigurationDone(request: DapRequest): void {
    this._configDoneReceived = true;
    if (this._transport && !this._configDoneSent) {
      this._configDoneSent = true;
      this._transport.send({
        cmd: 'configDone',
        stop_on_entry: this._stopOnEntry,
        mute_audio_on_pause: this._muteAudioOnPause,
        ignore_internal_globals: this._ignoreInternalGlobals,
      });
    }
    this._sendResponse(request);
  }

  private _handleStackTrace(request: DapRequest): void {
    const startFrame = Number(request.arguments?.startFrame ?? 0);
    const levels = Number(request.arguments?.levels ?? 0);
    const slice =
      levels > 0
        ? this._lastFrames.slice(startFrame, startFrame + levels)
        : this._lastFrames.slice(startFrame);

    const stackFrames = slice.map((frame) => {
      const absPath = fromRelativeDebugPath(frame.file, this._projectRoot);
      const ext = path.extname(absPath).toLowerCase();
      if (BINARY_BUNDLE_EXTENSIONS.has(ext)) {
        return {
          id: frame.id,
          name: frame.name,
          line: frame.line,
          column: 1,
          presentationHint: 'subtle',
          source: {
            name: `${path.basename(absPath)} (preloaded binary)`,
            presentationHint: 'deemphasize',
          },
        };
      }
      return {
        id: frame.id,
        name: frame.name,
        line: frame.line,
        column: 1,
        source: {
          name: path.basename(absPath),
          path: absPath,
        },
      };
    });

    this._sendResponse(request, {
      stackFrames,
      totalFrames: this._lastFrames.length,
    });
  }

  private _handleScopes(request: DapRequest): void {
    const frameId = Number(request.arguments?.frameId ?? 0);
    // Scopes inspect the active paused frame (id 0)
    if (frameId !== 0) {
      this._sendResponse(request, { scopes: [] });
      return;
    }

    this._sendResponse(request, {
      scopes: [
        {
          name: 'Locals',
          variablesReference: SCOPE_REF_LOCALS,
          expensive: false,
        },
        {
          name: 'Self / Instance',
          variablesReference: SCOPE_REF_SELF,
          expensive: false,
        },
        {
          name: 'Globals',
          variablesReference: SCOPE_REF_GLOBALS,
          expensive: true,
        },
      ],
    });
  }

  private async _handleVariables(request: DapRequest): Promise<void> {
    const ref = Number(request.arguments?.variablesReference ?? 0);
    const start =
      request.arguments?.start !== undefined
        ? Number(request.arguments.start)
        : undefined;
    const count =
      request.arguments?.count !== undefined
        ? Number(request.arguments.count)
        : undefined;

    if (ref <= 0 || !this._transport) {
      this._sendResponse(request, { variables: [] });
      return;
    }

    const body = await this._sendAgentRequest((req_id) => {
      const msg: {
        cmd: 'variables';
        req_id: number;
        ref: number;
        start?: number;
        count?: number;
      } = {
        cmd: 'variables',
        req_id,
        ref,
      };
      if (start !== undefined && Number.isFinite(start)) {
        msg.start = start;
      }
      if (count !== undefined && Number.isFinite(count)) {
        msg.count = count;
      }
      return msg;
    });

    const rawVars: AgentVariable[] = Array.isArray(body.variables)
      ? body.variables
      : [];

    this._sendResponse(request, {
      variables: rawVars.map((v) => {
        const dapVar: Record<string, any> = {
          name: String(v.name),
          value: String(v.value),
          type: String(v.type),
          variablesReference: Number(v.ref ?? 0),
        };
        if (typeof v.indexed === 'number') {
          dapVar.indexedVariables = v.indexed;
        }
        if (typeof v.named === 'number') {
          dapVar.namedVariables = v.named;
        }
        return dapVar;
      }),
    });
  }

  private async _handleSetVariable(request: DapRequest): Promise<void> {
    const ref = Number(request.arguments?.variablesReference ?? 0);
    const name = String(request.arguments?.name ?? '');
    const value = String(request.arguments?.value ?? '').trim();

    if (ref <= 0 || !name || !this._transport) {
      throw new Error('Cannot set variable in the current state.');
    }

    const body = await this._sendAgentRequest((req_id) => ({
      cmd: 'setVariable',
      req_id,
      ref,
      name,
      value,
    }));

    const resultBody: Record<string, any> = {
      value: String(body.value ?? ''),
      type: String(body.type ?? 'Object'),
      variablesReference: Number(body.ref ?? 0),
    };
    if (typeof body.indexed === 'number') {
      resultBody.indexedVariables = body.indexed;
    }
    if (typeof body.named === 'number') {
      resultBody.namedVariables = body.named;
    }

    this._sendResponse(request, resultBody);
  }

  private async _handleEvaluate(request: DapRequest): Promise<void> {
    const expr = String(request.arguments?.expression ?? '').trim();
    const context = String(request.arguments?.context ?? '');
    if (!expr || !this._transport) {
      this._sendResponse(request, { result: '', variablesReference: 0 });
      return;
    }

    const body = await this._sendAgentRequest((req_id) => {
      const msg: {
        cmd: 'evaluate';
        req_id: number;
        expr: string;
        context?: string;
      } = {
        cmd: 'evaluate',
        req_id,
        expr,
      };
      if (context) {
        msg.context = context;
      }
      return msg;
    });

    const resultBody: Record<string, any> = {
      result: String(body.result ?? ''),
      variablesReference: Number(body.ref ?? 0),
    };
    if (body.type) {
      resultBody.type = String(body.type);
    }
    if (typeof body.indexed === 'number') {
      resultBody.indexedVariables = body.indexed;
    }
    if (typeof body.named === 'number') {
      resultBody.namedVariables = body.named;
    }

    this._sendResponse(request, resultBody);
  }

  private async _handleCompletions(request: DapRequest): Promise<void> {
    const text = String(request.arguments?.text ?? '');
    const column = Number(request.arguments?.column ?? text.length + 1);
    if (!this._transport) {
      this._sendResponse(request, { targets: [] });
      return;
    }

    try {
      const body = await this._sendAgentRequest((req_id) => ({
        cmd: 'completions',
        req_id,
        text,
        column,
      }));
      const targets = Array.isArray(body.targets) ? body.targets : [];
      this._sendResponse(request, { targets });
    } catch {
      this._sendResponse(request, { targets: [] });
    }
  }

  private async _handleDisconnect(request: DapRequest): Promise<void> {
    this._transport?.send({ cmd: 'disconnect' });
    this._sendResponse(request);
    if (request.command === 'terminate') {
      this._emitTerminated();
    }
    await this._cleanup(true);
  }

  private _handleAgentMessage(message: AgentInboundMessage): void {
    switch (message.type) {
      case 'hello':
        this._agentConnected = true;
        this._clearHandshakeTimer();
        this._sendEvent('output', {
          category: 'console',
          output: `[RGSS Debugger] Connected to MKXP-Z (Ruby ${message.ruby_version})\n`,
        });
        break;
      case 'stopped': {
        this._lastFrames = Array.isArray(message.frames) ? message.frames : [];
        const stoppedBody: Record<string, any> = {
          reason: message.reason,
          threadId: MAIN_THREAD_ID,
          allThreadsStopped: true,
        };
        if (message.text) {
          stoppedBody.text = message.text;
        }
        if (message.description) {
          stoppedBody.description = message.description;
        }
        this._sendEvent('stopped', stoppedBody);
        break;
      }
      case 'response': {
        const pending = this._pendingRequests.get(message.req_id);
        if (!pending) {
          return;
        }
        clearTimeout(pending.timer);
        this._pendingRequests.delete(message.req_id);
        if (message.ok) {
          pending.resolve(message.body ?? {});
        } else {
          pending.reject(new Error(message.error ?? 'Debug agent error'));
        }
        break;
      }
      case 'output': {
        const outBody: Record<string, any> = {
          category: message.category,
          output: message.text,
        };
        if (message.file) {
          const absPath = fromRelativeDebugPath(
            message.file,
            this._projectRoot
          );
          outBody.source = {
            name: path.basename(absPath),
            path: absPath,
          };
          if (typeof message.line === 'number') {
            outBody.line = message.line;
          }
        }
        this._sendEvent('output', outBody);
        break;
      }
    }
  }

  private _sendAgentRequest(
    buildMessage: (reqId: number) =>
      | {
          cmd: 'variables';
          req_id: number;
          ref: number;
          start?: number;
          count?: number;
        }
      | {
          cmd: 'setVariable';
          req_id: number;
          ref: number;
          name: string;
          value: string;
        }
      | { cmd: 'evaluate'; req_id: number; expr: string; context?: string }
      | { cmd: 'completions'; req_id: number; text: string; column: number }
  ): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
      if (!this._transport) {
        reject(new Error('not available'));
        return;
      }

      const reqId = this._nextReqId++;
      const timer = setTimeout(() => {
        this._pendingRequests.delete(reqId);
        reject(new Error('Timed out waiting for response from MKXP-Z.'));
      }, AGENT_REQUEST_TIMEOUT_MS);

      this._pendingRequests.set(reqId, { resolve, reject, timer });
      this._transport.send(buildMessage(reqId));
    });
  }

  private _rejectAllPending(error: Error): void {
    for (const pending of this._pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this._pendingRequests.clear();
  }

  private async _cleanup(killGame: boolean): Promise<void> {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this._clearHandshakeTimer();

    this._rejectAllPending(new Error('Debug session closed.'));

    if (killGame && this._gameSessionId) {
      const sessionId = this._gameSessionId;
      this._gameSessionId = undefined;
      try {
        this._getContext().gameplay.killSession(sessionId);
      } catch {
        // Session may have already exited
      }
    }

    await this._cleanupResources();
    this._onDidSendMessageEmitter.dispose();
  }

  private async _cleanupResources(): Promise<void> {
    this._clearHandshakeTimer();

    for (const d of this._transportDisposables) {
      d.dispose();
    }
    this._transportDisposables = [];

    if (this._hoverProviderDisposable) {
      this._hoverProviderDisposable.dispose();
      this._hoverProviderDisposable = undefined;
    }

    if (this._transport) {
      const transport = this._transport;
      this._transport = undefined;
      await transport.dispose();
    }
  }

  private _emitTerminated(): void {
    if (this._terminatedSent || this._disposed) {
      return;
    }
    this._terminatedSent = true;
    this._sendEvent('terminated');
  }

  private _sendResponse(
    request: DapRequest,
    body?: Record<string, any>
  ): void {
    if (this._disposed) {
      return;
    }
    const response: DapResponse = {
      seq: this._seq++,
      type: 'response',
      request_seq: request.seq,
      success: true,
      command: request.command,
      body,
    };
    this._onDidSendMessageEmitter.fire(response);
  }

  private _sendErrorResponse(request: DapRequest, message: string): void {
    if (this._disposed) {
      return;
    }
    const response: DapResponse = {
      seq: this._seq++,
      type: 'response',
      request_seq: request.seq,
      success: false,
      command: request.command,
      message,
    };
    this._onDidSendMessageEmitter.fire(response);
  }

  private _sendEvent(event: string, body?: Record<string, any>): void {
    if (this._disposed) {
      return;
    }
    const evt: DapEvent = {
      seq: this._seq++,
      type: 'event',
      event,
      body,
    };
    this._onDidSendMessageEmitter.fire(evt);
  }
}
