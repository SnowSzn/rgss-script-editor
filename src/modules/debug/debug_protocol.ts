import * as path from 'path';
import * as marshal from '@hyrious/marshal';
import { TextDecoder } from 'util';

const utf8Decoder = new TextDecoder('utf8');

/**
 * Reserved variable reference IDs for top-level scopes.
 * Dynamic nested object references start at `DYNAMIC_VAR_REF_START`.
 */
export const SCOPE_REF_LOCALS = 1;
export const SCOPE_REF_SELF = 2;
export const SCOPE_REF_GLOBALS = 3;
export const DYNAMIC_VAR_REF_START = 10;

/**
 * Breakpoint specification sent to the Ruby debug agent.
 */
export interface AgentBreakpointSpec {
  line: number;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
}

/**
 * Stack frame sent from the Ruby debug agent.
 */
export interface AgentStackFrame {
  id: number;
  name: string;
  file: string;
  line: number;
}

/**
 * Variable entry sent from the Ruby debug agent.
 */
export interface AgentVariable {
  name: string;
  value: string;
  type: string;
  ref: number;
  indexed?: number;
  named?: number;
}

/**
 * Inbound messages sent from the Ruby debug agent to the extension.
 */
export type AgentInboundMessage =
  | {
      type: 'hello';
      token: string;
      ruby_version: string;
      mkxp: boolean;
    }
  | {
      type: 'stopped';
      reason: 'breakpoint' | 'step' | 'pause' | 'entry' | 'exception';
      text?: string;
      description?: string;
      frames: AgentStackFrame[];
    }
  | {
      type: 'response';
      req_id: number;
      ok: boolean;
      body?: Record<string, any>;
      error?: string;
    }
  | {
      type: 'output';
      category: 'console' | 'stderr' | 'stdout';
      text: string;
      file?: string;
      line?: number;
    };

/**
 * Outbound messages sent from the extension to the Ruby debug agent.
 */
export type AgentOutboundMessage =
  | {
      cmd: 'setBreakpoints';
      file: string;
      breakpoints: AgentBreakpointSpec[];
    }
  | {
      cmd: 'setExceptionBreakpoints';
      raised: boolean;
      uncaught: boolean;
    }
  | {
      cmd: 'configDone';
      stop_on_entry: boolean;
      mute_audio_on_pause?: boolean;
      ignore_internal_globals?: boolean;
    }
  | {
      cmd: 'continue' | 'next' | 'stepIn' | 'stepOut' | 'pause' | 'disconnect';
    }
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
  | {
      cmd: 'evaluate';
      req_id: number;
      expr: string;
      context?: string;
    }
  | {
      cmd: 'completions';
      req_id: number;
      text: string;
      column: number;
    };

/**
 * Minimal Debug Adapter Protocol (DAP) message interfaces.
 */
export interface DapProtocolMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
}

export interface DapRequest extends DapProtocolMessage {
  type: 'request';
  command: string;
  arguments?: Record<string, any>;
}

export interface DapResponse extends DapProtocolMessage {
  type: 'response';
  request_seq: number;
  success: boolean;
  command: string;
  message?: string;
  body?: Record<string, any>;
}

export interface DapEvent extends DapProtocolMessage {
  type: 'event';
  event: string;
  body?: Record<string, any>;
}

/**
 * Recursively converts Uint8Array/Buffer values decoded by `@hyrious/marshal`
 * into UTF-8 strings so TypeScript consumers receive plain JS objects.
 */
function normalizeMarshalValue(value: any): any {
  if (value === null || value === undefined) {
    return value;
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return utf8Decoder.decode(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeMarshalValue);
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = normalizeMarshalValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Recursively strips `undefined` object properties before passing a message to
 * `@hyrious/marshal.dump` (which throws `can't dump undefined`).
 */
function stripUndefinedValues(value: any): any {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(stripUndefinedValues);
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefinedValues(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Serializes an outbound message into a Ruby Marshal 4.8 Buffer.
 */
export function encodeMarshalMessage(message: AgentOutboundMessage): Buffer {
  return Buffer.from(marshal.dump(stripUndefinedValues(message)));
}

/**
 * Deserializes a Ruby Marshal 4.8 Buffer into an inbound agent message.
 */
export function decodeMarshalMessage(payload: Buffer): AgentInboundMessage {
  const decoded = marshal.load(payload);
  return normalizeMarshalValue(decoded) as AgentInboundMessage;
}

/**
 * Normalizes a filesystem path into a lowercase project-relative POSIX key
 * (e.g. `scripts/main.rb`) so breakpoints match consistently across platforms.
 */
export function toRelativeDebugKey(
  fsPath: string,
  projectRoot: string
): string {
  const rel = path.relative(projectRoot, fsPath);
  const normalized = (
    rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
      ? rel
      : fsPath
  )
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  return normalized.toLowerCase();
}

/**
 * Resolves a project-relative path returned by the Ruby agent back to an
 * absolute workspace path.
 */
export function fromRelativeDebugPath(
  agentPath: string,
  projectRoot: string
): string {
  const cleaned = agentPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(cleaned)) {
    return path.normalize(cleaned);
  }
  return path.resolve(projectRoot, cleaned);
}
