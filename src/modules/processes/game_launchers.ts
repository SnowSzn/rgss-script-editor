import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  Configuration,
  ExternalTerminal,
  LaunchMode,
  RunGameBehavior,
} from '../utils/configuration';
import { logger } from '../utils/logger';

/**
 * Resolved executable specification to launch the game.
 */
export interface LaunchSpec {
  /**
   * Executable binary or path to run (e.g. Game.exe, mkxp-z, or wine).
   */
  executable: string;

  /**
   * Command-line arguments passed to the executable.
   */
  args: string[];

  /**
   * Working directory for the game process.
   */
  cwd: string;

  /**
   * Optional additional environment variables.
   */
  env?: Record<string, string>;
}

/**
 * Callback invoked when a running game session exits.
 */
export type GameExitListener = (
  code: number | null,
  signal: NodeJS.Signals | null
) => void;

/**
 * Unified lifecycle interface for a launched game session.
 */
export interface GameSession {
  /**
   * Unique session identifier (PID for spawned processes, or generated ID for tasks).
   */
  readonly id: string;

  /**
   * Terminates the running game session.
   */
  kill(): void;

  /**
   * Registers a listener called once when the game session finishes.
   * @param listener Exit callback.
   */
  onExit(listener: GameExitListener): void;
}

/**
 * Strategy interface for launching a game from a resolved specification.
 */
export interface GameLauncher {
  /**
   * Launches the game and returns an active session handle.
   * @param spec Resolved launch specification.
   */
  launch(spec: LaunchSpec): Promise<GameSession>;
}

/**
 * Splits a command-line string into tokens respecting single and double quotes.
 * @param input Raw command string.
 * @returns Token array.
 */
export function parseCommandTokens(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else if (ch === '\\' && i + 1 < input.length) {
      current += input[++i];
    } else {
      current += ch;
    }
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Parses a Wine command string into optional leading environment variables,
 * the Wine executable, and any extra Wine arguments.
 * @param wineCommand Raw `useWine` setting string.
 * @returns Parsed env, executable, and args, or undefined if empty.
 */
export function parseWineCommand(wineCommand: string): {
  env: Record<string, string>;
  executable: string;
  args: string[];
} | undefined {
  const tokens = parseCommandTokens(wineCommand.trim());
  if (tokens.length === 0) {
    return undefined;
  }

  const env: Record<string, string> = {};
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
    const eqPos = tokens[index].indexOf('=');
    const key = tokens[index].slice(0, eqPos);
    const value = tokens[index].slice(eqPos + 1);
    env[key] = value;
    index++;
  }

  if (index >= tokens.length) {
    return undefined;
  }

  return {
    env,
    executable: tokens[index],
    args: tokens.slice(index + 1),
  };
}

/**
 * Expands a custom terminal command template using the given launch specification.
 *
 * Supported placeholders:
 * - `${executable}`: replaced with `spec.executable`
 * - `${cwd}`: replaced with `spec.cwd`
 * - `${args}`: expanded into individual elements when standalone, or joined by spaces when inline
 *
 * @param template Command template array.
 * @param spec Resolved launch specification.
 * @returns Expanded `[command, ...args]` array.
 */
export function expandCustomTerminalCommand(
  template: string[],
  spec: LaunchSpec
): string[] {
  if (template.length === 0) {
    throw new Error(
      'External terminal is set to "custom", but "rgssScriptEditor.gameplay.externalTerminalCommand" is empty.'
    );
  }

  const expanded: string[] = [];
  const joinedArgs = spec.args.join(' ');

  for (const item of template) {
    if (item === '${args}') {
      expanded.push(...spec.args);
    } else {
      expanded.push(
        item
          .replace(/\$\{executable\}/g, spec.executable)
          .replace(/\$\{cwd\}/g, spec.cwd)
          .replace(/\$\{args\}/g, joinedArgs)
      );
    }
  }

  if (expanded.length === 0 || expanded[0].trim().length === 0) {
    throw new Error(
      'Custom external terminal command resolved to an empty executable.'
    );
  }

  return expanded;
}

/**
 * Quotes a single argument safely for PowerShell `-Command`.
 * @param arg Raw argument.
 * @returns Single-quoted PowerShell literal.
 */
function quotePowerShellArg(arg: string): string {
  return `'${arg.replace(/'/g, "''")}'`;
}

/**
 * Checks whether a binary exists in the current system `PATH`.
 * @param binary Executable name (with or without extension).
 * @returns True if found and accessible.
 */
function isExecutableInPath(binary: string): boolean {
  const envPath = process.env.PATH || '';
  const dirs = envPath.split(path.delimiter).filter((dir) => dir.length > 0);
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter((ext) => ext.length > 0)
      : [''];

  const hasExtension =
    process.platform === 'win32' && path.extname(binary).length > 0;

  for (const dir of dirs) {
    const candidates = hasExtension
      ? [path.join(dir, binary)]
      : extensions.map((ext) => path.join(dir, binary + ext));

    for (const candidate of candidates) {
      try {
        if (process.platform === 'win32') {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return true;
          }
        } else {
          fs.accessSync(candidate, fs.constants.X_OK);
          if (fs.statSync(candidate).isFile()) {
            return true;
          }
        }
      } catch {
        // Not executable or does not exist
      }
    }
  }

  return false;
}

/**
 * Spawns a child process and waits for either successful spawn or startup error.
 * @param command Binary to spawn.
 * @param args Arguments array.
 * @param options Spawn options.
 * @returns Spawned child process with a guaranteed PID.
 */
function spawnAndWait(
  command: string,
  args: string[],
  options: cp.SpawnOptions
): Promise<cp.ChildProcess> {
  return new Promise<cp.ChildProcess>((resolve, reject) => {
    const child = cp.spawn(command, args, options);

    const onSpawn = () => {
      child.off('error', onError);
      resolve(child);
    };

    const onError = (err: Error) => {
      child.off('spawn', onSpawn);
      reject(err);
    };

    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

/**
 * Game session backed by a Node.js `ChildProcess`.
 */
class ChildProcessSession implements GameSession {
  readonly id: string;
  private readonly _child: cp.ChildProcess;
  private readonly _detached: boolean;
  private readonly _killTreeOnWindows: boolean;
  private _exited: boolean;
  private _exitCode: number | null;
  private _exitSignal: NodeJS.Signals | null;
  private _listeners: GameExitListener[];

  constructor(
    child: cp.ChildProcess,
    detached: boolean,
    killTreeOnWindows: boolean
  ) {
    this._child = child;
    this._detached = detached;
    this._killTreeOnWindows = killTreeOnWindows;
    this.id = String(child.pid ?? 'unknown');
    this._exited = false;
    this._exitCode = null;
    this._exitSignal = null;
    this._listeners = [];

    this._child.once('exit', (code, signal) => this._emitExit(code, signal));
    this._child.once('error', (err) => {
      logger.logError(`Game process (${this.id}) error: ${err.message}`);
      this._emitExit(null, null);
    });
  }

  kill(): void {
    if (this._exited) {
      return;
    }

    const pid = this._child.pid;
    if (pid === undefined) {
      this._child.kill();
      return;
    }

    if (process.platform === 'win32') {
      if (this._killTreeOnWindows) {
        try {
          cp.spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
            stdio: 'ignore',
          });
          return;
        } catch {
          // Fall back to direct kill
        }
      }
      try {
        this._child.kill();
      } catch {
        // Process already terminated
      }
      return;
    }

    // Unix-like systems: kill the whole process group when detached
    if (this._detached) {
      try {
        process.kill(-pid);
        return;
      } catch {
        // Process group already terminated or not a group leader; fall back
      }
    }

    try {
      this._child.kill();
    } catch {
      // Process already terminated
    }
  }

  onExit(listener: GameExitListener): void {
    if (this._exited) {
      listener(this._exitCode, this._exitSignal);
      return;
    }
    this._listeners.push(listener);
  }

  private _emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._exited) {
      return;
    }
    this._exited = true;
    this._exitCode = code;
    this._exitSignal = signal;

    const listeners = this._listeners;
    this._listeners = [];
    listeners.forEach((listener) => listener(code, signal));
  }
}

/**
 * Game session backed by a VS Code `TaskExecution` running inside the integrated terminal.
 */
class TaskGameSession implements GameSession {
  readonly id: string;
  private readonly _execution: vscode.TaskExecution;
  private readonly _disposables: vscode.Disposable[];
  private _exited: boolean;
  private _exitCode: number | null;
  private _listeners: GameExitListener[];

  constructor(id: string, execution: vscode.TaskExecution) {
    this.id = id;
    this._execution = execution;
    this._exited = false;
    this._exitCode = null;
    this._listeners = [];

    const onProcessEnd = vscode.tasks.onDidEndTaskProcess((event) => {
      if (event.execution === this._execution) {
        this._emitExit(event.exitCode ?? null);
      }
    });

    const onTaskEnd = vscode.tasks.onDidEndTask((event) => {
      if (event.execution === this._execution) {
        this._emitExit(null);
      }
    });

    this._disposables = [onProcessEnd, onTaskEnd];
  }

  kill(): void {
    if (this._exited) {
      return;
    }
    this._execution.terminate();
  }

  onExit(listener: GameExitListener): void {
    if (this._exited) {
      listener(this._exitCode, null);
      return;
    }
    this._listeners.push(listener);
  }

  private _emitExit(code: number | null): void {
    if (this._exited) {
      return;
    }
    this._exited = true;
    this._exitCode = code;

    this._disposables.forEach((disposable) => disposable.dispose());
    this._disposables.length = 0;

    const listeners = this._listeners;
    this._listeners = [];
    listeners.forEach((listener) => listener(code, null));
  }
}

/**
 * Launches the game directly without wrapping it in a terminal.
 */
export class DirectLauncher implements GameLauncher {
  async launch(spec: LaunchSpec): Promise<GameSession> {
    const detached = process.platform !== 'win32';
    const env = spec.env ? { ...process.env, ...spec.env } : process.env;

    logger.logInfo(
      `DirectLauncher spawning: "${spec.executable}" with args: ${JSON.stringify(spec.args)}`
    );

    // Process stdio is ignored so native RGSS3 console redirection works cleanly
    const child = await spawnAndWait(spec.executable, spec.args, {
      cwd: spec.cwd,
      env,
      stdio: 'ignore',
      detached,
    });

    return new ChildProcessSession(child, detached, false);
  }
}

/**
 * Launches the game inside the VS Code integrated terminal via `vscode.tasks.executeTask`.
 */
export class IntegratedTerminalLauncher implements GameLauncher {
  private static _counter = 0;
  private readonly _allowMultiple: boolean;

  constructor(allowMultiple: boolean) {
    this._allowMultiple = allowMultiple;
  }

  async launch(spec: LaunchSpec): Promise<GameSession> {
    const sessionId = `integrated-${++IntegratedTerminalLauncher._counter}`;
    const execution = new vscode.ProcessExecution(spec.executable, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
    });

    const task = new vscode.Task(
      {
        type: 'rgss-script-editor',
        task: 'runGame',
        sessionId,
      },
      vscode.TaskScope.Workspace,
      'Run Game',
      'RGSS Script Editor',
      execution
    );

    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: this._allowMultiple
        ? vscode.TaskPanelKind.New
        : vscode.TaskPanelKind.Dedicated,
      clear: true,
      close: false,
      showReuseMessage: true,
    };

    logger.logInfo(
      `IntegratedTerminalLauncher executing task (${sessionId}): "${spec.executable}" with args: ${JSON.stringify(spec.args)}`
    );

    const taskExecution = await vscode.tasks.executeTask(task);
    return new TaskGameSession(sessionId, taskExecution);
  }
}

/**
 * Preset binary names checked when `externalTerminal` is set to `auto`.
 */
const AUTO_TERMINAL_ORDER_UNIX: readonly {
  preset: ExternalTerminal;
  binary: string;
}[] = [
  { preset: ExternalTerminal.KITTY, binary: 'kitty' },
  { preset: ExternalTerminal.GNOME_TERMINAL, binary: 'gnome-terminal' },
  { preset: ExternalTerminal.KONSOLE, binary: 'konsole' },
  { preset: ExternalTerminal.ALACRITTY, binary: 'alacritty' },
  {
    preset: ExternalTerminal.X_TERMINAL_EMULATOR,
    binary: 'x-terminal-emulator',
  },
  { preset: ExternalTerminal.XTERM, binary: 'xterm' },
];

const AUTO_TERMINAL_ORDER_WINDOWS: readonly {
  preset: ExternalTerminal;
  binary: string;
}[] = [
  { preset: ExternalTerminal.POWERSHELL, binary: 'powershell.exe' },
  { preset: ExternalTerminal.CMD, binary: 'cmd.exe' },
  { preset: ExternalTerminal.WT, binary: 'wt.exe' },
];

/**
 * Launches the game inside an external OS terminal window using presets or a custom command template.
 */
export class ExternalTerminalLauncher implements GameLauncher {
  private readonly _preset: ExternalTerminal;
  private readonly _customCommand: string[];

  constructor(preset: ExternalTerminal, customCommand: string[]) {
    this._preset = preset;
    this._customCommand = customCommand;
  }

  async launch(spec: LaunchSpec): Promise<GameSession> {
    const command = this._resolveTerminalCommand(spec);
    const [terminalBin, ...terminalArgs] = command;
    const env = spec.env ? { ...process.env, ...spec.env } : process.env;

    logger.logInfo(
      `ExternalTerminalLauncher spawning: "${terminalBin}" with args: ${JSON.stringify(terminalArgs)}`
    );

    // Use detached: true on all platforms:
    // - On Unix-like systems, creates a new process group so dispose() can terminate terminal + child.
    // - On Windows with windowsHide: false, creates a visible console window (CREATE_NEW_CONSOLE).
    const child = await spawnAndWait(terminalBin, terminalArgs, {
      cwd: spec.cwd,
      env,
      stdio: 'ignore',
      detached: true,
      windowsHide: false,
    });

    return new ChildProcessSession(child, true, true);
  }

  /**
   * Resolves the external terminal binary and arguments for the given launch spec.
   * @param spec Resolved game launch spec.
   * @returns `[terminalBinary, ...terminalArgs]`.
   */
  private _resolveTerminalCommand(spec: LaunchSpec): string[] {
    if (this._preset === ExternalTerminal.CUSTOM) {
      return expandCustomTerminalCommand(this._customCommand, spec);
    }

    const effectivePreset =
      this._preset === ExternalTerminal.AUTO
        ? this._detectAutoTerminal()
        : this._preset;

    return this._buildPresetCommand(effectivePreset, spec);
  }

  /**
   * Detects the first available terminal binary for the current OS.
   */
  private _detectAutoTerminal(): ExternalTerminal {
    const candidates =
      process.platform === 'win32'
        ? AUTO_TERMINAL_ORDER_WINDOWS
        : AUTO_TERMINAL_ORDER_UNIX;

    for (const candidate of candidates) {
      if (isExecutableInPath(candidate.binary)) {
        logger.logInfo(
          `Auto-detected external terminal: "${candidate.preset}" (${candidate.binary})`
        );
        return candidate.preset;
      }
    }

    throw new Error(
      'Could not auto-detect an external terminal on this system. Please select a specific terminal or configure "rgssScriptEditor.gameplay.externalTerminalCommand" with "custom" mode.'
    );
  }

  /**
   * Builds the `[binary, ...args]` array for a built-in terminal preset.
   */
  private _buildPresetCommand(
    preset: ExternalTerminal,
    spec: LaunchSpec
  ): string[] {
    switch (preset) {
      case ExternalTerminal.GNOME_TERMINAL:
        return [
          'gnome-terminal',
          '--wait',
          '--',
          spec.executable,
          ...spec.args,
        ];
      case ExternalTerminal.KITTY:
        return ['kitty', spec.executable, ...spec.args];
      case ExternalTerminal.KONSOLE:
        return ['konsole', '--nofork', '-e', spec.executable, ...spec.args];
      case ExternalTerminal.ALACRITTY:
        return ['alacritty', '-e', spec.executable, ...spec.args];
      case ExternalTerminal.XTERM:
        return ['xterm', '-e', spec.executable, ...spec.args];
      case ExternalTerminal.X_TERMINAL_EMULATOR:
        return ['x-terminal-emulator', '-e', spec.executable, ...spec.args];
      case ExternalTerminal.POWERSHELL: {
        const psParts = [spec.executable, ...spec.args].map(quotePowerShellArg);
        return [
          'powershell.exe',
          '-NoProfile',
          '-Command',
          `& ${psParts.join(' ')}`,
        ];
      }
      case ExternalTerminal.CMD:
        return ['cmd.exe', '/d', '/c', spec.executable, ...spec.args];
      case ExternalTerminal.WT:
        return ['wt.exe', '-d', spec.cwd, '--', spec.executable, ...spec.args];
      default:
        throw new Error(`Unsupported external terminal preset: "${preset}"`);
    }
  }
}

/**
 * Creates the appropriate `GameLauncher` instance for the current extension configuration.
 * @param config Extension configuration instance.
 * @returns Configured game launcher.
 */
export function createGameLauncher(config: Configuration): GameLauncher {
  const mode = config.determineLaunchMode();

  switch (mode) {
    case LaunchMode.INTEGRATED: {
      const allowMultiple =
        config.determineGameBehavior() === RunGameBehavior.ALLOW_MULTIPLE;
      return new IntegratedTerminalLauncher(allowMultiple);
    }
    case LaunchMode.EXTERNAL: {
      return new ExternalTerminalLauncher(
        config.determineExternalTerminal(),
        config.configExternalTerminalCommand()
      );
    }
    case LaunchMode.DIRECT:
    default:
      return new DirectLauncher();
  }
}
