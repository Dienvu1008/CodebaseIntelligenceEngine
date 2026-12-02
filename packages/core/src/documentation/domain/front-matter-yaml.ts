/**
 * A deliberately small YAML reader for page front matter (the core has no npm dependencies). It reads the
 * subset that CIE documents in DOCUMENTATION_MODEL §3 and nothing else:
 *
 *   - block maps by indentation (spaces only, any consistent width);
 *   - block sequences (`- item`) whose items are scalars, flow maps or flow sequences;
 *   - flow maps `{ a: 1, b: "x" }` and flow sequences `[a, b]`, on one line;
 *   - scalars: booleans, null, integers, quoted strings (single or double) and plain strings;
 *   - full-line comments and trailing ` #` comments outside quotes.
 *
 * Anything outside the subset (anchors, tags, multi-line scalars, tabs, duplicate keys) makes the whole read
 * fail with `null`; the caller reports the page as having unreadable front matter. It never throws.
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  readonly indent: number;
  readonly text: string;
}

function stripComment(s: string): string {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || s[i - 1] === ' ')) {
      return s.slice(0, i);
    }
  }
  return s;
}

function toLines(text: string): Line[] | null {
  const lines: Line[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.includes('\t')) return null;
    const body = stripComment(raw).trimEnd();
    if (body.trim() === '') continue;
    lines.push({ indent: body.length - body.trimStart().length, text: body.trimStart() });
  }
  return lines;
}

function scalar(s: string): YamlValue | undefined {
  const t = s.trim();
  if (t === '') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (/^-?\d+$/.test(t)) return Number(t);
  const q = t[0];
  if (q === '"' || q === "'") return t.length >= 2 && t.endsWith(q) ? t.slice(1, -1) : undefined;
  if (/^[&*!|>{[]/.test(t)) return undefined;
  return t;
}

/** Splits `a, b, "c, d"` at top-level commas (outside quotes and brackets). */
function splitTop(s: string): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
    if (depth < 0) return null;
  }
  if (quote !== null || depth !== 0) return null;
  parts.push(s.slice(start));
  return parts.filter((p) => p.trim() !== '');
}

/** Index of the `:` that separates a key from its value (followed by a space or the end), outside quotes. */
function colonAt(s: string): number {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ':' && (i === s.length - 1 || s[i + 1] === ' ')) return i;
    else if (ch === '[' || ch === '{') return -1;
  }
  return -1;
}

function flow(s: string): YamlValue | undefined {
  const t = s.trim();
  if (t.startsWith('[') && t.endsWith(']')) {
    const parts = splitTop(t.slice(1, -1));
    if (parts === null) return undefined;
    const out: YamlValue[] = [];
    for (const p of parts) {
      const v = flow(p);
      if (v === undefined) return undefined;
      out.push(v);
    }
    return out;
  }
  if (t.startsWith('{') && t.endsWith('}')) return flowMap(t.slice(1, -1));
  return scalar(t);
}

function flowMap(inner: string): YamlValue | undefined {
  const parts = splitTop(inner);
  if (parts === null) return undefined;
  const out: { [key: string]: YamlValue } = {};
  for (const p of parts) {
    const c = colonAt(p.trim());
    if (c <= 0) return undefined;
    const key = p.trim().slice(0, c).trim();
    const v = flow(p.trim().slice(c + 1));
    if (v === undefined || key in out) return undefined;
    out[key] = v;
  }
  return out;
}

class Reader {
  private i = 0;
  constructor(private readonly lines: readonly Line[]) {}

  done(): boolean {
    return this.i >= this.lines.length;
  }

  /** Reads the block at `indent`: a map or a sequence. */
  block(indent: number): YamlValue | undefined {
    const first = this.lines[this.i];
    if (first === undefined || first.indent !== indent) return undefined;
    return first.text.startsWith('- ') || first.text === '-' ? this.sequence(indent) : this.map(indent);
  }

  private map(indent: number): YamlValue | undefined {
    const out: { [key: string]: YamlValue } = {};
    for (let line = this.lines[this.i]; line !== undefined && line.indent >= indent; line = this.lines[this.i]) {
      if (line.indent !== indent) return undefined;
      const c = colonAt(line.text);
      if (c <= 0) return undefined;
      const key = line.text.slice(0, c).trim();
      if (key in out) return undefined;
      const rest = line.text.slice(c + 1).trim();
      this.i++;
      const value = rest === '' ? this.nested(indent) : flow(rest);
      if (value === undefined) return undefined;
      out[key] = value;
    }
    return out;
  }

  /** The value of `key:` with nothing after the colon: a deeper block, or null when there is none. */
  private nested(parentIndent: number): YamlValue | undefined {
    const next = this.lines[this.i];
    if (next === undefined || next.indent <= parentIndent) return null;
    return this.block(next.indent);
  }

  private sequence(indent: number): YamlValue | undefined {
    const out: YamlValue[] = [];
    for (let line = this.lines[this.i]; line !== undefined && line.indent === indent && (line.text.startsWith('- ') || line.text === '-'); line = this.lines[this.i]) {
      const rest = line.text.slice(1).trim();
      const v = rest === '' ? undefined : flow(rest);
      if (v === undefined) return undefined; // nested block items are outside the subset
      out.push(v);
      this.i++;
    }
    return out;
  }
}

/** Reads front matter text into a value, or null when it is empty, malformed or outside the subset. */
export function readFrontMatter(text: string): YamlValue | null {
  const lines = toLines(text);
  if (lines === null || lines.length === 0) return null;
  const reader = new Reader(lines);
  const value = reader.block(lines[0]?.indent ?? 0);
  return value === undefined || !reader.done() ? null : value;
}
