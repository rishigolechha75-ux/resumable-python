/** Tokeniser: turns source text into tokens, including INDENT/DEDENT and f-string parts. */

export class PySyntaxError extends Error {
  line: number;
  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

export type TokenType = 'name' | 'kw' | 'int' | 'float' | 'str' | 'fstr' | 'op' | 'newline' | 'indent' | 'dedent' | 'eof';

/** One piece of an f-string: literal text or an embedded expression. */
export type FPart = string | { src: string; conv: string; spec: FPart[] | null; debug: string | null; line: number };

export interface Token {
  type: TokenType;
  value: string;
  line: number;
  parts?: FPart[];
}

export const KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

const OPS3 = new Set(['**=', '//=', '>>=', '<<=', '...']);
const OPS2 = new Set(['**', '//', '>>', '<<', '<=', '>=', '==', '!=', '->', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', ':=']);
const OPS1 = '+-*/%@&|^~<>()[]{},:.;=';
const NAME = /[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*/uy;
const NUMBER = /0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|(?:\d(?:_?\d)*)?\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|\d(?:_?\d)*\.?(?:[eE][+-]?\d(?:_?\d)*)?/y;
const STRING_START = /([rRbBuUfF]{0,2})('''|"""|'|")/y;

export function tokenize(src: string): Token[] {
  src = src.replace(/\r\n?/g, '\n');
  const out: Token[] = [];
  const indents = [0];
  const brackets: string[] = [];
  let i = 0;
  let line = 1;
  let atLineStart = true;
  const push = (type: TokenType, value: string, parts?: FPart[]) => out.push({ type, value, line, parts });

  while (i < src.length) {
    if (atLineStart && brackets.length === 0) {
      let col = 0;
      let j = i;
      for (; j < src.length; j++) {
        if (src[j] === ' ') col++;
        else if (src[j] === '\t') col = (Math.floor(col / 8) + 1) * 8;
        else if (src[j] === '\f') col = 0;
        else break;
      }
      if (j >= src.length) break;
      if (src[j] === '\n') { i = j + 1; line++; continue; }
      if (src[j] === '#') {
        while (j < src.length && src[j] !== '\n') j++;
        i = j;
        if (i < src.length) { i++; line++; }
        continue;
      }
      i = j;
      atLineStart = false;
      if (col > indents[indents.length - 1]) {
        if (indents.length > 100) throw new PySyntaxError('too many levels of indentation', line);
        indents.push(col);
        push('indent', '');
      } else {
        while (col < indents[indents.length - 1]) { indents.pop(); push('dedent', ''); }
        if (col !== indents[indents.length - 1]) throw new PySyntaxError('unindent does not match any outer indentation level', line);
      }
    }
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\f') { i++; continue; }
    if (c === '\n') {
      if (brackets.length === 0) { push('newline', ''); atLineStart = true; }
      i++; line++;
      continue;
    }
    if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '\\') {
      if (src[i + 1] !== '\n') throw new PySyntaxError('unexpected character after line continuation character', line);
      i += 2; line++;
      continue;
    }
    STRING_START.lastIndex = i;
    const sm = STRING_START.exec(src);
    if (sm) {
      const prefix = sm[1].toLowerCase();
      if (prefix.includes('b')) throw new PySyntaxError('bytes literals are not supported', line);
      const quote = sm[2];
      const raw = prefix.includes('r');
      const start = i + sm[0].length;
      const startLine = line;
      let j = start;
      for (;;) {
        if (j >= src.length || (quote.length === 1 && src[j] === '\n')) {
          throw new PySyntaxError(quote.length === 3 ? 'unterminated triple-quoted string literal' : 'unterminated string literal', startLine);
        }
        if (src[j] === '\\') { if (src[j + 1] === '\n') line++; j += 2; continue; }
        if (src.startsWith(quote, j)) break;
        if (src[j] === '\n') line++;
        j++;
      }
      const body = src.slice(start, j);
      const endLine = line;
      line = startLine;
      if (prefix.includes('f')) push('fstr', '', parseFString(body, raw, startLine, 0));
      else push('str', raw ? body : unescape(body, startLine));
      line = endLine;
      i = j + quote.length;
      continue;
    }
    NUMBER.lastIndex = i;
    const nm = NUMBER.exec(src);
    if (nm) {
      const text = nm[0].replace(/_/g, '');
      const next = src[i + nm[0].length];
      if (next && /[jJ]/.test(next)) throw new PySyntaxError('complex numbers are not supported', line);
      const isInt = /^(0[xXoObB].*|\d+)$/.test(text);
      if (isInt && /^0\d*[1-9]/.test(text)) {
        throw new PySyntaxError('leading zeros in decimal integer literals are not permitted; use an 0o prefix for octal integers', line);
      }
      push(isInt ? 'int' : 'float', text);
      i += nm[0].length;
      continue;
    }
    NAME.lastIndex = i;
    const id = NAME.exec(src);
    if (id) {
      push(KEYWORDS.has(id[0]) ? 'kw' : 'name', id[0]);
      i += id[0].length;
      continue;
    }
    const three = src.slice(i, i + 3);
    const op = OPS3.has(three) ? three : OPS2.has(three.slice(0, 2)) ? three.slice(0, 2) : OPS1.includes(c) ? c : null;
    if (op === null) throw new PySyntaxError(`invalid character '${c}' (U+${src.codePointAt(i)!.toString(16).toUpperCase().padStart(4, '0')})`, line);
    if (op === '(' || op === '[' || op === '{') {
      if (brackets.length >= 200) throw new PySyntaxError('too many nested parentheses', line);
      brackets.push(op);
    } else if (op === ')' || op === ']' || op === '}') {
      const open = brackets.pop();
      if (!open) throw new PySyntaxError(`unmatched '${op}'`, line);
      if ('([{'.indexOf(open) !== ')]}'.indexOf(op)) {
        throw new PySyntaxError(`closing parenthesis '${op}' does not match opening parenthesis '${open}'`, line);
      }
    }
    push('op', op);
    i += op.length;
  }
  if (brackets.length) throw new PySyntaxError(`'${brackets[brackets.length - 1]}' was never closed`, line);
  if (out.length && out[out.length - 1].type !== 'newline') push('newline', '');
  while (indents.length > 1) { indents.pop(); push('dedent', ''); }
  push('eof', '');
  return out;
}

const SIMPLE: Record<string, string> = {
  n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', v: '\v', '\n': '',
};

function unescape(s: string, line: number): string {
  if (!s.includes('\\')) return s;
  return s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|N\{[^}]*\}|[0-7]{1,3}|[\s\S])/g, (all, e: string) => {
    if (e.length === 1 && e in SIMPLE) return SIMPLE[e];
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    if (e[0] === 'N') throw new PySyntaxError('named unicode escapes are not supported', line);
    if ((e[0] === 'x' || e[0] === 'u' || e[0] === 'U')) {
      const cp = parseInt(e.slice(1), 16);
      if (e.length === 1 || cp > 0x10ffff) throw new PySyntaxError(`(unicode error) 'unicodeescape' codec can't decode bytes: truncated or illegal \\${e[0]} escape`, line);
      return String.fromCodePoint(cp);
    }
    return all;
  });
}

/** Splits an f-string body into literal text and expression parts. */
function parseFString(body: string, raw: boolean, line: number, depth: number): FPart[] {
  if (depth > 3) throw new PySyntaxError('f-string: expressions nested too deeply', line);
  const parts: FPart[] = [];
  let lit = '';
  const flush = () => { if (lit) parts.push(raw ? lit : unescape(lit, line)); lit = ''; };
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '\\' && !raw && i + 1 < body.length) {
      const named = body.startsWith('N{', i + 1);
      if (named) throw new PySyntaxError('named unicode escapes are not supported', line);
      lit += body.slice(i, i + 2); i += 2;
      continue;
    }
    if (c === '{' && depth === 0 && body[i + 1] === '{') { lit += '{'; i += 2; continue; }
    if (c === '}') {
      if (depth === 0 && body[i + 1] === '}') { lit += '}'; i += 2; continue; }
      throw new PySyntaxError("f-string: single '}' is not allowed", line);
    }
    if (c === '\n') line++;
    if (c !== '{') { lit += c; i++; continue; }
    flush();
    // Scan the expression up to a top-level '!', ':', '=' or '}'.
    let j = i + 1;
    let nest = 0;
    let quote = '';
    for (; j < body.length; j++) {
      const d = body[j];
      if (quote) {
        if (d === '\\') j++;
        else if (body.startsWith(quote, j)) { j += quote.length - 1; quote = ''; }
        continue;
      }
      if (d === "'" || d === '"') { quote = body.startsWith(d.repeat(3), j) ? d.repeat(3) : d; j += quote.length - 1; continue; }
      if ('([{'.includes(d)) nest++;
      else if (nest > 0 && ')]}'.includes(d)) nest--;
      else if (nest === 0) {
        if (d === '}' || d === ':') break;
        if (d === '!' && body[j + 1] !== '=') break;
        if ((d === '!' || d === '<' || d === '>' || d === '=') && body[j + 1] === '=') { j++; continue; }
        if (d === '=' && /^=\s*[}:!]/.test(body.slice(j))) break;
      }
    }
    if (j >= body.length) throw new PySyntaxError("f-string: expecting '}'", line);
    const src = body.slice(i + 1, j);
    if (!src.trim()) throw new PySyntaxError("f-string: valid expression required before '}'", line);
    let debug: string | null = null;
    if (body[j] === '=') {
      let k = j + 1;
      while (/\s/.test(body[k])) k++;
      debug = body.slice(i + 1, k);
      j = k;
    }
    let conv = '';
    if (body[j] === '!') {
      conv = body[j + 1];
      if (!conv || !'rsa'.includes(conv)) throw new PySyntaxError(`f-string: invalid conversion character: expected 's', 'r', or 'a'`, line);
      j += 2;
    }
    let spec: FPart[] | null = null;
    if (body[j] === ':') {
      let k = j + 1;
      let n = 0;
      for (; k < body.length; k++) {
        if (body[k] === '{') n++;
        else if (body[k] === '}') { if (n === 0) break; n--; }
      }
      spec = parseFString(body.slice(j + 1, k), raw, line, depth + 1);
      j = k;
    }
    if (body[j] !== '}') throw new PySyntaxError("f-string: expecting '}'", line);
    parts.push({ src, conv, spec, debug, line });
    i = j + 1;
  }
  flush();
  return parts;
}
