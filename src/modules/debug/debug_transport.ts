import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { logger } from '../utils/logger';
import {
  AgentInboundMessage,
  AgentOutboundMessage,
  decodeMarshalMessage,
  encodeMarshalMessage,
} from './debug_protocol';

const MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MB safety cap
const UNSUPPORTED_POLL_INTERVAL_MS = 100;

/**
 * Loopback TCP debug transport server for MKXP-Z (`127.0.0.1:<ephemeral>`,
 * length-prefixed Marshal 4.8 frames authenticated with a per-session token).
 *
 * Outbound messages sent before the agent completes the `hello` handshake are
 * queued and flushed automatically upon authentication.
 *
 * Also watches for an `unsupported` marker written by `ScriptLoader` if the
 * user attempts to debug a non-MKXP-Z executable (vanilla `Game.exe`).
 */
export class DebugTransportServer {
  readonly sessionId: string;
  readonly token: string;
  readonly sessionDir: string;
  readonly agentFilePath: string;
  readonly unsupportedMarkerPath: string;

  private _server?: net.Server;
  private _socket?: net.Socket;
  private _port = 0;
  private _connected = false;
  private _disposed = false;

  private _tcpBuffer: Buffer = Buffer.alloc(0);
  private _pendingOutbound: AgentOutboundMessage[] = [];
  private _unsupportedPollTimer?: NodeJS.Timeout;

  private readonly _onMessageEmitter =
    new vscode.EventEmitter<AgentInboundMessage>();
  readonly onMessage: vscode.Event<AgentInboundMessage> =
    this._onMessageEmitter.event;

  private readonly _onDisconnectEmitter = new vscode.EventEmitter<void>();
  readonly onDisconnect: vscode.Event<void> = this._onDisconnectEmitter.event;

  private readonly _onUnsupportedRuntimeEmitter =
    new vscode.EventEmitter<void>();
  readonly onUnsupportedRuntime: vscode.Event<void> =
    this._onUnsupportedRuntimeEmitter.event;

  constructor(debugRootDir: string) {
    this.sessionId = `s_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    this.token = crypto.randomBytes(24).toString('hex');
    this.sessionDir = path.join(debugRootDir, this.sessionId);
    this.agentFilePath = path.join(debugRootDir, 'agent.rb');
    this.unsupportedMarkerPath = path.join(this.sessionDir, 'unsupported');
  }

  /**
   * Writes the Ruby debug agent script, creates the session directory,
   * starts the loopback TCP server, and monitors for non-MKXP-Z rejection.
   */
  async start(agentRubySource: string): Promise<void> {
    fs.mkdirSync(this.sessionDir, { recursive: true });
    fs.writeFileSync(this.agentFilePath, agentRubySource, { encoding: 'utf8' });

    await this._startTcpServer();
    this._startUnsupportedWatcher();

    logger.logInfo(
      `DebugTransportServer started (session=${this.sessionId}, tcpPort=${this._port})`
    );
  }

  /**
   * Environment variables passed to the launched game process so `ScriptLoader`
   * bootstraps `agent.rb` and connects back to this session.
   */
  getSessionEnv(projectRoot: string): Record<string, string> {
    const relAgentPath = path
      .relative(projectRoot, this.agentFilePath)
      .replace(/\\/g, '/');
    const relUnsupportedPath = path
      .relative(projectRoot, this.unsupportedMarkerPath)
      .replace(/\\/g, '/');

    return {
      RGSS_DEBUG_SESSION: this.sessionId,
      RGSS_DEBUG_PORT: String(this._port),
      RGSS_DEBUG_TOKEN: this.token,
      RGSS_DEBUG_AGENT: relAgentPath,
      RGSS_DEBUG_UNSUPPORTED: relUnsupportedPath,
    };
  }

  /**
   * Sends a message to the Ruby debug agent (queued if the handshake has not
   * completed yet).
   */
  send(message: AgentOutboundMessage): void {
    if (this._disposed) {
      return;
    }

    if (!this._connected) {
      this._pendingOutbound.push(message);
      return;
    }

    this._sendTcp(message);
  }

  /**
   * Shuts down TCP listener/socket and removes the per-session directory.
   */
  async dispose(): Promise<void> {
    if (this._disposed) {
      return;
    }
    this._disposed = true;

    this._stopUnsupportedWatcher();

    if (this._socket) {
      try {
        this._socket.destroy();
      } catch {
        // Ignore socket cleanup errors
      }
      this._socket = undefined;
    }

    if (this._server) {
      await new Promise<void>((resolve) => {
        this._server?.close(() => resolve());
      });
      this._server = undefined;
    }

    this._onMessageEmitter.dispose();
    this._onDisconnectEmitter.dispose();
    this._onUnsupportedRuntimeEmitter.dispose();

    try {
      if (fs.existsSync(this.sessionDir)) {
        fs.rmSync(this.sessionDir, { recursive: true, force: true });
      }
    } catch (err) {
      logger.logWarning(
        `Failed to clean up debug session dir "${this.sessionDir}": ${err}`
      );
    }
  }

  /**
   * Cleans up any leftover `s_*` session directories from previous crashes.
   */
  static cleanupStaleSessions(debugRootDir: string): void {
    try {
      if (!fs.existsSync(debugRootDir)) {
        return;
      }
      for (const entry of fs.readdirSync(debugRootDir)) {
        if (entry.startsWith('s_')) {
          fs.rmSync(path.join(debugRootDir, entry), {
            recursive: true,
            force: true,
          });
        }
      }
    } catch (err) {
      logger.logWarning(
        `Failed to clean up stale debug session folders: ${err}`
      );
    }
  }

  private _startTcpServer(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) =>
        this._handleTcpConnection(socket)
      );

      server.once('error', (err) => {
        reject(err);
      });

      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Failed to bind debug TCP server on 127.0.0.1'));
          return;
        }
        this._server = server;
        this._port = address.port;
        resolve();
      });
    });
  }

  private _startUnsupportedWatcher(): void {
    this._unsupportedPollTimer = setInterval(() => {
      if (this._disposed || this._connected) {
        this._stopUnsupportedWatcher();
        return;
      }
      if (fs.existsSync(this.unsupportedMarkerPath)) {
        this._stopUnsupportedWatcher();
        logger.logWarning(
          'Debug target is not MKXP-Z (unsupported runtime marker detected).'
        );
        this._onUnsupportedRuntimeEmitter.fire();
      }
    }, UNSUPPORTED_POLL_INTERVAL_MS);
  }

  private _stopUnsupportedWatcher(): void {
    if (this._unsupportedPollTimer) {
      clearInterval(this._unsupportedPollTimer);
      this._unsupportedPollTimer = undefined;
    }
  }

  private _handleTcpConnection(socket: net.Socket): void {
    if (this._disposed || this._connected || this._socket) {
      socket.destroy();
      return;
    }

    socket.setNoDelay(true);
    this._socket = socket;
    this._tcpBuffer = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      this._tcpBuffer = Buffer.concat([this._tcpBuffer, chunk]);
      this._drainTcpFrames(socket);
    });

    socket.on('close', () => {
      if (this._socket === socket) {
        this._socket = undefined;
        if (!this._disposed && this._connected) {
          this._connected = false;
          this._onDisconnectEmitter.fire();
        }
      }
    });

    socket.on('error', (err) => {
      logger.logWarning(`Debug TCP socket error: ${err.message}`);
    });
  }

  private _drainTcpFrames(socket: net.Socket): void {
    while (this._tcpBuffer.length >= 4) {
      const frameLen = this._tcpBuffer.readUInt32BE(0);
      if (frameLen <= 0 || frameLen > MAX_FRAME_BYTES) {
        logger.logWarning(`Invalid debug TCP frame length: ${frameLen}`);
        socket.destroy();
        return;
      }

      if (this._tcpBuffer.length < 4 + frameLen) {
        return;
      }

      const payload = this._tcpBuffer.subarray(4, 4 + frameLen);
      this._tcpBuffer = this._tcpBuffer.subarray(4 + frameLen);

      try {
        const message = decodeMarshalMessage(payload);
        this._handleInboundMessage(message, socket);
      } catch (err) {
        logger.logWarning(`Failed to decode debug TCP message: ${err}`);
      }
    }
  }

  private _handleInboundMessage(
    message: AgentInboundMessage,
    socket: net.Socket
  ): void {
    if (!this._connected) {
      if (message.type !== 'hello' || message.token !== this.token) {
        logger.logWarning('Rejected unauthorized debug TCP handshake.');
        socket.destroy();
        return;
      }

      this._connected = true;
      this._stopUnsupportedWatcher();
      logger.logInfo(
        `MKXP-Z debug agent connected via TCP (ruby=${message.ruby_version}, mkxp=${message.mkxp})`
      );

      // Flush queued messages (e.g. initial setBreakpoints, setExceptionBreakpoints, configDone)
      const queued = this._pendingOutbound;
      this._pendingOutbound = [];
      for (const outbound of queued) {
        this._sendTcp(outbound);
      }
    }

    this._onMessageEmitter.fire(message);
  }

  private _sendTcp(message: AgentOutboundMessage): void {
    if (!this._socket || this._socket.destroyed) {
      return;
    }
    const payload = encodeMarshalMessage(message);
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(payload.length, 0);
    this._socket.write(Buffer.concat([header, payload]));
  }
}
