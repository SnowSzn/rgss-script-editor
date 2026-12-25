import * as fs from 'fs';
import * as vscode from 'vscode';
import * as marshal from '@hyrious/marshal';
import { TextDecoder } from 'util';
import { Configuration, RunGameBehavior } from '../utils/configuration';
import * as fileutils from '../utils/fileutils';
import { logger } from '../utils/logger';
import * as strings from '../utils/strings';
import {
  createGameLauncher,
  GameSession,
  LaunchSpec,
  parseWineCommand,
} from './game_launchers';

/**
 * Ruby exception information type.
 *
 * The game process must format the exception to match this structure.
 */
type RubyExceptionInfo = {
  /**
   * Ruby exception type and name.
   */
  type: any;

  /**
   * Ruby exception message.
   */
  mesg: any;

  /**
   * Ruby exception backtrace list.
   */
  back: any[];
};

/**
 * Game exception regular expression.
 *
 * Extracts the file, line and the message with a three group matches.
 *
 * If the message is not present, the third group will be ``undefined``.
 */
const GAME_EXCEPTION_REGEXP = /(.*):(\d+)(?::(.*))?/;

/**
 * Exception backtrace information class.
 */
class GameExceptionBacktrace {
  /**
   * Absolute path to the file.
   *
   * This is the file that caused the exception.
   */
  readonly file: string;

  /**
   * Line where the exception ocurred.
   */
  readonly line: number;

  /**
   * Backtrace message.
   */
  readonly message?: string;

  /**
   * Constructor.
   * @param file File absolute path.
   * @param line Line number.
   * @param message Optional message.
   */
  constructor(file: string, line: number, message?: string) {
    this.file = file;
    this.line = line;
    this.message = message;
  }

  /**
   * Converts the backtrace into a string instance.
   *
   * If the backtrace message is available it will be appended.
   * @returns A string.
   */
  toString(): string {
    return this.message
      ? `${this.file}\nat line ${this.line}: ${this.message}`
      : `${this.file}\nat line ${this.line}`;
  }
}

/**
 * Game exception class.
 */
export class GameException {
  /**
   * Exception name.
   */
  readonly name: string;

  /**
   * Exception message.
   */
  readonly message: string;

  /**
   * Exception creation timestamp.
   */
  readonly timestamp: Date;

  /**
   * Backtrace list.
   */
  readonly backtrace: GameExceptionBacktrace[];

  /**
   * Constructor.
   * @param name Exception name.
   * @param message Exception message.
   */
  constructor(name: string, message: string) {
    this.name = name;
    this.message = message;
    this.timestamp = new Date();
    this.backtrace = [];
  }

  /**
   * Checks if this game exception has a valid backtrace.
   */
  hasBacktrace(): boolean {
    return this.backtrace.length > 0;
  }

  /**
   * Adds a new backtrace element with the given information.
   * @param file File absolute path.
   * @param line Line number.
   * @param message Optional message.
   */
  addTrace(file: string, line: number, message?: string) {
    this.backtrace.push(new GameExceptionBacktrace(file, line, message));
  }

  /**
   * Formats this extension to show itself on a VSCode Markdown document.
   * @returns Exception information.
   */
  markdown(): string {
    // Document title
    let mark = '**RGSS Script Editor: Last Game Exception Report**\n\n';

    // Document information
    mark = mark.concat(
      'This document is used to display information about the exception that was thrown in the last game session.\n\n'
    );
    mark = mark.concat(
      'If you do not want this tab to appear in the editor, you can disable it in the extension options.\n\n'
    );
    mark = mark.concat(
      'The exception thrown will be shown in the following lines:\n\n'
    );

    // Process exception basic info
    mark = mark.concat(`# ${this.name}\n\n`);
    mark = mark.concat(`${this.message}\n\n`);

    // Process exception time stamp
    mark = mark.concat('#### Timestamp\n\n');
    mark = mark.concat(`${this.timestamp}\n\n`);

    // Process backtrace
    mark = mark.concat('#### Backtrace\n\n');
    this.backtrace.forEach((item) => {
      mark = mark.concat('```\n');
      mark = mark.concat(item.toString() + '\n');
      mark = mark.concat('```\n');
    });
    return mark;
  }

  /**
   * Converts the exception into a string instance.
   * @returns A string.
   */
  toString(): string {
    return `${this.name}: ${this.message}\n`;
  }
}

/**
 * Optional overrides passed when launching a game session (e.g. from the debugger).
 */
export interface RunGameOptions {
  /**
   * Extra environment variables merged into the launched process environment.
   */
  extraEnv?: Record<string, string>;

  /**
   * Additional command-line arguments appended to the game arguments.
   */
  extraArgs?: string[];

  /**
   * Optional callback invoked when the launched session finishes.
   */
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/**
 * Gameplay controller class.
 */
export class GameplayController {
  /**
   * Extension configuration instance.
   */
  private _config?: Configuration;

  /**
   * Executable last exception.
   */
  private _lastException?: GameException;

  /**
   * Active game sessions indexed by session ID.
   */
  private _sessions: Map<string, GameSession>;

  /**
   * Guards against concurrent exception file processing between the file watcher
   * and process exit callback.
   */
  private _processingException: boolean;

  /**
   * Text decoder instance.
   */
  private _textDecoder: TextDecoder;

  /**
   * Constructor.
   */
  constructor() {
    this._config = undefined;
    this._lastException = undefined;
    this._sessions = new Map();
    this._processingException = false;
    this._textDecoder = new TextDecoder('utf8');
  }

  /**
   * Gets the last exception instance that the game executable reported.
   *
   * If the game did not report any exception it returns ``undefined``.
   * @returns The last exception.
   */
  get lastException() {
    return this._lastException;
  }

  /**
   * Gets if the game executable is currently running
   * @returns Whether it is running or not
   */
  isRunning(): boolean {
    return this._sessions.size > 0;
  }

  /**
   * Updates the extension configuration instance.
   *
   * The given ``configuration`` instance must be valid.
   * @param config Configuration instance.
   */
  async update(config: Configuration) {
    // Make sure to dispose so info does not mix up between projects
    await this.dispose();
    this._config = config;
  }

  /**
   * Disposes this gameplay controller instance.
   *
   * This method kills the executable if it is running (not undefined).
   *
   * To avoid invalid exception processing it sets the last exception to ``undefined``.
   *
   * The promise is resolved with the termination code
   */
  async dispose() {
    // Kill all running game sessions and clear the tracker
    this._sessions.forEach((session) => {
      session.kill();
    });

    this._sessions.clear();
    this._lastException = undefined;
  }

  /**
   * Kills a specific running game session by its session ID.
   * @param sessionId Session identifier returned by `runGame`.
   */
  killSession(sessionId: string): void {
    const session = this._sessions.get(sessionId);
    if (!session) {
      return;
    }
    this._sessions.delete(sessionId);
    session.kill();
  }

  /**
   * Asynchronously runs the game executable using the configured launch mode.
   *
   * If the game is launched successfully it resolves with its session ID.
   * If the game is already running and `runGameBehavior` is set to `nothing`,
   * it returns `undefined` without launching a new session.
   *
   * If the game fails to run it rejects the promise with an error.
   * @param options Optional launch overrides (e.g. debug environment variables).
   * @returns Launched session ID, or `undefined` if skipped because it is already running.
   * @throws An error when process cannot be executed.
   */
  async runGame(options?: RunGameOptions): Promise<string | undefined> {
    logger.logInfo('Trying to run the game executable...');
    // Checks for configuration validness
    if (!this._config) {
      throw new Error('Cannot run the game because configuration is invalid!');
    }
    // Checks if already running.
    if (this.isRunning()) {
      const gameBehavior = this._config.determineGameBehavior();
      logger.logInfo(`Current game behavior: ${gameBehavior}`);

      // Process game behavior
      switch (gameBehavior) {
        case RunGameBehavior.NOTHING:
          logger.logWarning(
            'The game is already running and runGameBehavior is set to "nothing". Skipping launch.'
          );
          return undefined;
        case RunGameBehavior.KILL_AND_RUN:
          await this.dispose();
          break;
        case RunGameBehavior.ALLOW_MULTIPLE:
          break;
        default:
          throw new Error('Unknown run game behavior!');
      }
    }

    // Preparation
    const workingDir = this._config.projectFolderPath?.fsPath;
    const gamePath = this._config.determineGamePath()?.fsPath;
    const rawGameArgs = this._config.determineGameArgs();
    const baseArgs = rawGameArgs?.filter((arg) => arg.length > 0);
    const gameArgs =
      baseArgs && options?.extraArgs
        ? [...baseArgs, ...options.extraArgs.filter((arg) => arg.length > 0)]
        : baseArgs;
    logger.logInfo(`Game working directory: "${workingDir}"`);
    logger.logInfo(`Game executable path: "${gamePath}"`);
    logger.logInfo(`Game executable arguments: ${JSON.stringify(gameArgs)}`);

    // Safe-check for variables validness
    if (!workingDir || !gamePath || !gameArgs) {
      throw new Error('Cannot run the game due to invalid values!');
    }
    // Checks if executable path exists
    if (!fs.existsSync(gamePath)) {
      throw new Error(`Game executable path: "${gamePath}" does not exists!`);
    }

    // Resolve what to execute (platform + Wine)
    logger.logInfo('Resolving game launch specification based on platform...');
    const spec = this._resolveLaunchSpec(gamePath, gameArgs, workingDir);
    if (options?.extraEnv) {
      spec.env = { ...(spec.env ?? {}), ...options.extraEnv };
    }
    logger.logInfo(`Resolved command: "${spec.executable}"`);
    logger.logInfo(`Resolved arguments: ${JSON.stringify(spec.args)}`);
    if (spec.env) {
      const safeEnv = { ...spec.env };
      if (safeEnv.RGSS_DEBUG_TOKEN) {
        safeEnv.RGSS_DEBUG_TOKEN = '***';
      }
      logger.logInfo(`Resolved extra env: ${JSON.stringify(safeEnv)}`);
    }

    // Launch via the selected strategy (direct, integrated, or external)
    const launcher = createGameLauncher(this._config);
    const session = await launcher.launch(spec);

    // Track session before attaching onExit in case it terminates immediately
    this._sessions.set(session.id, session);
    session.onExit((code, signal) => {
      this._onProcessExit(session.id, code, signal);
      options?.onExit?.(code, signal);
    });

    return session.id;
  }

  /**
   * Resolves the final executable, arguments, working directory, and optional
   * environment variables based on the OS and `useWine` setting.
   */
  private _resolveLaunchSpec(
    gamePath: string,
    gameArgs: string[],
    workingDir: string
  ): LaunchSpec {
    switch (process.platform) {
      case 'win32':
        return {
          executable: gamePath,
          args: gameArgs,
          cwd: workingDir,
        };
      case 'darwin':
      case 'linux': {
        const wineSetting = this._config!.configUseWine().trim();
        const parsedWine = parseWineCommand(wineSetting);
        const isWinExe = fileutils.isWindowsExecutable(gamePath);

        if (parsedWine) {
          if (!isWinExe) {
            logger.logWarning(
              `useWine is configured ("${wineSetting}"), but "${gamePath}" does not have a Windows MZ executable header.`
            );
            this._notifyWineSettingMismatch(
              strings.WINE_WARNING_NON_WINDOWS_EXE
            );
          }
          return {
            executable: parsedWine.executable,
            args: [...parsedWine.args, gamePath, ...gameArgs],
            cwd: workingDir,
            env:
              Object.keys(parsedWine.env).length > 0
                ? parsedWine.env
                : undefined,
          };
        }

        if (isWinExe) {
          logger.logWarning(
            `"${gamePath}" has a Windows MZ executable header, but useWine is empty.`
          );
          this._notifyWineSettingMismatch(
            strings.WINE_WARNING_WINDOWS_EXE_NO_WINE
          );
        }
        return {
          executable: gamePath,
          args: gameArgs,
          cwd: workingDir,
        };
      }
      default:
        throw new Error(
          `Cannot launch the game because the platform: "${process.platform}" is unknown or not supported!`
        );
    }
  }

  /**
   * Shows a non-blocking warning notification when the `useWine` setting does not
   * match the detected executable format, with a quick action to open the setting.
   * @param message Warning message to display.
   */
  private _notifyWineSettingMismatch(message: string) {
    void vscode.window
      .showWarningMessage(message, strings.OPEN_SETTINGS)
      .then((choice) => {
        if (choice === strings.OPEN_SETTINGS) {
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'rgssScriptEditor.gameplay.useWine'
          );
        }
      });
  }

  /**
   * Creates a ruby exception object from the given exception file.
   *
   * Guards against concurrent calls from the file watcher and process exit handler,
   * and retries briefly if the file is still being flushed by the game process.
   * @param exceptionFilePath Exception file path
   * @throws An error if it is impossible to parse the ruby exception object
   */
  async createException(exceptionFilePath: string) {
    if (this._processingException) {
      return;
    }

    this._processingException = true;
    try {
      // File may already have been consumed by another trigger
      if (!fs.existsSync(exceptionFilePath)) {
        return;
      }

      // Retry briefly if the file watcher fired while Ruby was still flushing the dump
      const maxAttempts = 4;
      let rubyError: RubyExceptionInfo | undefined = undefined;
      let lastError: unknown = undefined;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (!fs.existsSync(exceptionFilePath)) {
          return;
        }
        try {
          const contents = fs.readFileSync(exceptionFilePath);
          if (contents.length > 0) {
            rubyError = marshal.load(contents, {
              string: 'binary',
              hashSymbolKeysToString: true,
            }) as RubyExceptionInfo;
            break;
          }
        } catch (error) {
          lastError = error;
        }

        if (attempt < maxAttempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }

      if (!rubyError) {
        if (lastError) {
          throw lastError;
        }
        return;
      }

      // Process exception binary data
      const type = this._textDecoder.decode(rubyError.type);
      const mesg = this._textDecoder.decode(rubyError.mesg);
      const back = rubyError.back.map((item) => this._textDecoder.decode(item));

      // Build the extension error instance
      const exception = new GameException(type, mesg);
      back.forEach((backtrace) => {
        const match = backtrace.match(GAME_EXCEPTION_REGEXP);
        if (match) {
          const file = match[1];
          const line = parseInt(match[2]);
          const traceMesg = match[3];
          // Skips invalid backtrace lines, only files that exist.
          // RPG Maker includes backtrace lines of scripts inside its built-in editor.
          if (fs.existsSync(file)) {
            exception.addTrace(file, line, traceMesg);
          }
        }
      });

      // Updates last exception.
      this._lastException = exception;

      // Deletes output for next game run (guarded in case already removed)
      if (fs.existsSync(exceptionFilePath)) {
        fs.unlinkSync(exceptionFilePath);
      }

      // Executes command to process the exception.
      vscode.commands.executeCommand('rgss-script-editor.processGameException');
    } finally {
      this._processingException = false;
    }
  }

  /**
   * Method called when the current game session finishes its execution.
   * @param sessionId Game session ID.
   * @param code Exit code.
   * @param signal Exit signal.
   */
  private _onProcessExit(
    sessionId: string,
    code: number | null,
    signal: NodeJS.Signals | null
  ) {
    logger.logInfo(
      `Game session (${sessionId}) finished with code: ${code}, signal: ${signal}`
    );

    // Resets for next game run
    this._sessions.delete(sessionId);

    // Checks exception
    if (this._config) {
      // Checks output file for possible exceptions that killed the game
      const output = this._config.determineGameLogPath()?.fsPath;
      if (output && fs.existsSync(output)) {
        void this.createException(output).catch((error) => {
          logger.logErrorUnknown(error);
        });
      }
    }
  }
}
