import * as vscode from 'vscode';

export interface EvaluatableRange {
  start: number;
  end: number;
  expression: string;
}

const RUBY_KEYWORDS = new Set([
  'alias',
  'and',
  'begin',
  'break',
  'case',
  'class',
  'def',
  'defined?',
  'do',
  'else',
  'elsif',
  'end',
  'ensure',
  'false',
  'for',
  'if',
  'in',
  'module',
  'next',
  'nil',
  'not',
  'or',
  'redo',
  'rescue',
  'retry',
  'return',
  'super',
  'then',
  'true',
  'undef',
  'unless',
  'until',
  'when',
  'while',
  'yield',
  '__FILE__',
  '__LINE__',
  '__ENCODING__',
]);

const UNSAFE_QUALIFIED_METHODS = new Set([
  'yield',
  'raise',
  'fail',
  'exit',
  'exit!',
  'abort',
  'throw',
  'sleep',
  'fork',
  'exec',
  'system',
  'dispose',
  'resume',
  'clear',
  'delete',
  'pop',
  'shift',
  'update',
  'refresh',
  'terminate',
  'eval',
  'instance_eval',
  'class_eval',
  'module_eval',
]);

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * Strips single- and double-quoted string literal contents from `expression`
 * so syntax checks do not match characters inside strings.
 */
function stripStringLiterals(expression: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      out += ' ';
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ' ';
      continue;
    }

    out += ch;
  }

  return out;
}

/**
 * Returns `true` when `expression` contains a Ruby method call that should not
 * be auto-evaluated on hover because it may mutate or disrupt game state:
 * - Any bang (`!`) method call (e.g. `$game_player.do_smth!`, `arr.compact!.size`)
 * - Any qualified call to a known side-effectful method (e.g. `Fiber.yield`,
 *   `sprite.dispose`, `@list.clear`, `$game_player.update`)
 *
 * Ignores logical negation (`!x`), `!=`, `!~`, string literals, and standalone
 * local variables (e.g. `update`).
 */
export function isUnsafeHoverExpression(expression: string): boolean {
  const scrubbed = stripStringLiterals(expression);

  for (let i = 0; i < scrubbed.length; i++) {
    if (
      scrubbed[i] === '!' &&
      i > 0 &&
      isIdentChar(scrubbed[i - 1]) &&
      scrubbed[i + 1] !== '=' &&
      scrubbed[i + 1] !== '~' &&
      !isIdentChar(scrubbed[i + 1])
    ) {
      return true;
    }
  }

  const qualifiedRegex =
    /(?:^|[^.])(?:\.|&\.|::)([A-Za-z_][A-Za-z0-9_]*[?!]?)(?![A-Za-z0-9_?!])/g;
  let match: RegExpExecArray | null;
  while ((match = qualifiedRegex.exec(scrubbed)) !== null) {
    if (UNSAFE_QUALIFIED_METHODS.has(match[1])) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether `character` in `lineText` lies inside a `#` comment or
 * outside interpolation inside a single- or double-quoted string literal.
 */
function isInsideCommentOrPlainString(
  lineText: string,
  character: number
): boolean {
  let state: 'code' | 'single' | 'double' = 'code';
  const interpBraceDepths: number[] = [];

  for (let i = 0; i < character && i < lineText.length; i++) {
    const ch = lineText[i];

    if (state === 'code') {
      if (ch === '#') {
        return true;
      }
      if (ch === "'") {
        state = 'single';
      } else if (ch === '"') {
        state = 'double';
      } else if (ch === '{' && interpBraceDepths.length > 0) {
        interpBraceDepths[interpBraceDepths.length - 1]++;
      } else if (ch === '}' && interpBraceDepths.length > 0) {
        interpBraceDepths[interpBraceDepths.length - 1]--;
        if (interpBraceDepths[interpBraceDepths.length - 1] === 0) {
          interpBraceDepths.pop();
          state = 'double';
        }
      }
    } else if (state === 'single') {
      if (ch === '\\') {
        i++;
      } else if (ch === "'") {
        state = 'code';
      }
    } else {
      // state === 'double'
      if (ch === '\\') {
        i++;
      } else if (ch === '#' && lineText[i + 1] === '{') {
        interpBraceDepths.push(1);
        state = 'code';
        i++;
      } else if (ch === '"') {
        state = 'code';
      }
    }
  }

  return state !== 'code';
}

/**
 * Extracts a Ruby evaluatable expression (including `?` and `!` methods,
 * `$globals`, `@ivars`, `@@cvars`, `::` constant paths, and chained `.` / `&.`
 * / `[...]` receivers) under `character` in `lineText`.
 *
 * Returns `undefined` for keywords, symbols, comments, plain strings,
 * method definitions, and calls with explicit parentheses.
 */
export function extractRubyEvaluatableExpression(
  lineText: string,
  character: number
): EvaluatableRange | undefined {
  if (character < 0 || character >= lineText.length) {
    return undefined;
  }

  if (isInsideCommentOrPlainString(lineText, character)) {
    return undefined;
  }

  const ch = lineText[character];
  let tokenStart = character;
  let tokenEnd = character;

  if (ch === '?' || ch === '!') {
    if (ch === '!' && lineText[character + 1] === '=') {
      return undefined;
    }
    if (character === 0 || !isIdentChar(lineText[character - 1])) {
      return undefined;
    }
    if (isIdentChar(lineText[character + 1])) {
      return undefined;
    }
    tokenEnd = character + 1;
    tokenStart = character - 1;
    while (tokenStart > 0 && isIdentChar(lineText[tokenStart - 1])) {
      tokenStart--;
    }
  } else if (isIdentChar(ch)) {
    while (tokenStart > 0 && isIdentChar(lineText[tokenStart - 1])) {
      tokenStart--;
    }
    tokenEnd = character + 1;
    while (tokenEnd < lineText.length && isIdentChar(lineText[tokenEnd])) {
      tokenEnd++;
    }
    const nextCh = lineText[tokenEnd];
    const afterNextCh = lineText[tokenEnd + 1];
    if (nextCh === '?' && !isIdentChar(afterNextCh)) {
      tokenEnd++;
    } else if (nextCh === '!' && afterNextCh !== '=' && !isIdentChar(afterNextCh)) {
      tokenEnd++;
    }
  } else if (ch === '$') {
    if (!isIdentChar(lineText[character + 1])) {
      return undefined;
    }
    tokenStart = character;
    tokenEnd = character + 1;
    while (tokenEnd < lineText.length && isIdentChar(lineText[tokenEnd])) {
      tokenEnd++;
    }
  } else if (ch === '@') {
    if (lineText[character - 1] === '@') {
      tokenStart = character - 1;
      tokenEnd = character + 1;
    } else if (lineText[character + 1] === '@') {
      tokenStart = character;
      tokenEnd = character + 2;
    } else {
      tokenStart = character;
      tokenEnd = character + 1;
    }
    if (!isIdentChar(lineText[tokenEnd])) {
      return undefined;
    }
    while (tokenEnd < lineText.length && isIdentChar(lineText[tokenEnd])) {
      tokenEnd++;
    }
  } else {
    return undefined;
  }

  // Attach leading $, @, or @@ prefix when cursor was on the identifier body
  const rawToken = lineText.slice(tokenStart, tokenEnd);
  const hasSuffix = rawToken.endsWith('?') || rawToken.endsWith('!');
  if (!hasSuffix && tokenStart > 0 && ch !== '$' && ch !== '@') {
    if (lineText[tokenStart - 1] === '$') {
      tokenStart--;
    } else if (lineText[tokenStart - 1] === '@') {
      tokenStart--;
      if (tokenStart > 0 && lineText[tokenStart - 1] === '@') {
        tokenStart--;
      }
    }
  }

  const token = lineText.slice(tokenStart, tokenEnd);
  if (!token || /^\d/.test(token)) {
    return undefined;
  }

  // Skip explicit calls with arguments (e.g. Input.trigger?(:C))
  if (lineText[tokenEnd] === '(') {
    return undefined;
  }

  // Skip symbol literals (:transfer)
  if (
    tokenStart > 0 &&
    lineText[tokenStart - 1] === ':' &&
    (tokenStart < 2 || lineText[tokenStart - 2] !== ':')
  ) {
    return undefined;
  }

  // Walk backwards across receiver chains (., &., ::, and simple [...])
  let exprStart = tokenStart;
  let hasReceiver = false;

  while (exprStart > 0) {
    let opStart = -1;
    let isScopeOp = false;

    if (
      exprStart >= 2 &&
      lineText[exprStart - 2] === ':' &&
      lineText[exprStart - 1] === ':'
    ) {
      opStart = exprStart - 2;
      isScopeOp = true;
    } else if (
      exprStart >= 2 &&
      lineText[exprStart - 2] === '&' &&
      lineText[exprStart - 1] === '.'
    ) {
      opStart = exprStart - 2;
    } else if (
      lineText[exprStart - 1] === '.' &&
      (exprStart < 2 || lineText[exprStart - 2] !== '.')
    ) {
      opStart = exprStart - 1;
    } else {
      break;
    }

    hasReceiver = true;

    // Leading :: (top-level constant like ::RPG::Actor)
    if (
      isScopeOp &&
      (opStart === 0 ||
        (!isIdentChar(lineText[opStart - 1]) && lineText[opStart - 1] !== ']'))
    ) {
      exprStart = opStart;
      break;
    }

    let cursor = opStart;

    // Optional chained bracket indexing (e.g. $game_actors[1].name)
    while (cursor > 0 && lineText[cursor - 1] === ']') {
      let depth = 0;
      let idx = cursor - 1;
      let hasCall = false;
      while (idx >= 0) {
        if (lineText[idx] === ']') {
          depth++;
        } else if (lineText[idx] === '[') {
          depth--;
          if (depth === 0) {
            break;
          }
        } else if (lineText[idx] === '(') {
          hasCall = true;
        }
        idx--;
      }
      if (depth !== 0 || hasCall) {
        return undefined;
      }
      cursor = idx;
    }

    // Parse receiver identifier segment
    if (cursor === 0) {
      return undefined;
    }

    let segEnd = cursor;
    let segStart = cursor;

    if (lineText[cursor - 1] === '?' || lineText[cursor - 1] === '!') {
      segStart = cursor - 1;
    }

    if (segStart === 0 || !isIdentChar(lineText[segStart - 1])) {
      return undefined;
    }
    while (segStart > 0 && isIdentChar(lineText[segStart - 1])) {
      segStart--;
    }

    const segBody = lineText.slice(segStart, segEnd);
    if (!segBody.endsWith('?') && !segBody.endsWith('!') && segStart > 0) {
      if (lineText[segStart - 1] === '$') {
        segStart--;
      } else if (lineText[segStart - 1] === '@') {
        segStart--;
        if (segStart > 0 && lineText[segStart - 1] === '@') {
          segStart--;
        }
      }
    }

    const seg = lineText.slice(segStart, segEnd);
    if (!seg || /^\d/.test(seg)) {
      return undefined;
    }

    exprStart = segStart;
  }

  // Skip standalone Ruby keywords
  if (!hasReceiver && RUBY_KEYWORDS.has(token)) {
    return undefined;
  }

  // Skip method definitions (e.g. `def transfer?`, `def self.instance`)
  const prefixBeforeExpr = lineText.slice(0, exprStart);
  if (/\bdef\s+$/.test(prefixBeforeExpr)) {
    return undefined;
  }

  return {
    start: exprStart,
    end: tokenEnd,
    expression: lineText.slice(exprStart, tokenEnd),
  };
}

/**
 * Ruby-aware debug hover expression provider for RGSS debug sessions.
 */
export class RgssEvaluatableExpressionProvider
  implements vscode.EvaluatableExpressionProvider
{
  provideEvaluatableExpression(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.EvaluatableExpression> {
    const lineText = document.lineAt(position.line).text;
    const match = extractRubyEvaluatableExpression(
      lineText,
      position.character
    );
    if (!match) {
      return undefined;
    }
    return new vscode.EvaluatableExpression(
      new vscode.Range(position.line, match.start, position.line, match.end),
      match.expression
    );
  }
}
