import path from "node:path";
import { formatOf } from "./config.ts";

/** Source files whose lines are typeset: TeX, Typst and Markdown. */
export const isMarkup = (file: string) => /\.(?:tex|typ|md|markdown)$/i.test(file);

/** Shared Typst Unicode label and reference patterns (matching Typst's lexer). */
export const TYPST_LABEL_RE = /<([\p{L}\p{N}\p{M}_.:-]+)>/gu;
export const TYPST_REF_RE = /(?<![A-Za-z0-9._%+\\-])@([\p{L}\p{N}_][\p{L}\p{N}\p{M}_.:-]*)/gu;

export interface TypstScan {
  /** Comments and raw spans blanked to spaces, preserving offsets and line breaks. */
  source: string;
  /** Ranges `[start, end)` of string literals in Typst code mode (not markup quotes). */
  codeStrings: [number, number][];
  /** Ranges `[start, end)` scanned in Typst code mode (including `#{...}`, `#(...)`, `#let`, `#show`, etc.). */
  codeRegions: [number, number][];
  /** Ranges `[start, end)` of `#let ...` definitions (including `{...}` and `[...]` bodies). */
  letRegions: [number, number][];
}

const CODE_STATEMENT = /^#(?:let|import|include|set|show|return|if|else|for|while|context)(?![\p{XID_Continue}_-])/u;
const CONTROL_COND = new Set(["#if", "#for", "#while"]);
const CONTROL_BODY = new Set(["#else", "#context"]);
const CONTROL_CONT_KW = new Set(["in", "and", "or", "not", "if"]);
const CONTROL_CONT_OP = /^(?:==|!=|<=|>=|[<>+\-*/.,])/;
const CODE_CALL = /^#(?:[\p{XID_Start}_][\p{XID_Continue}_-]*(?:\.[\p{XID_Start}_][\p{XID_Continue}_-]*)*)\s*\(/u;

function normalizeSpans(spans: [number, number][]): [number, number][] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [spans[0]];
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = spans[i];
    if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1]);
    else merged.push(cur);
  }
  return merged;
}

/** Single-pass mode-aware Typst scanner that blanks comments (and optionally
 *  raw blocks/spans) while tracking code-mode string literals, code regions,
 *  and `#let` definitions. */
export function typstScan(
  text: string,
  initialMode: "markup" | "code" = "markup",
  options?: { blankRaw?: boolean },
): TypstScan {
  const blankRaw = options?.blankRaw ?? true;
  const out = text.split("");
  const codeStrings: [number, number][] = [];
  const codeRegions: [number, number][] = [];
  const letRegions: [number, number][] = [];
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++)
      if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  };
  type Frame = {
    mode: "markup" | "code" | "math";
    close: ")" | "}" | "]" | "$" | "eol";
    control?: "cond" | "body";
    controlBody?: boolean;
    letStart?: number;
  };
  const stack: Frame[] = [{ mode: initialMode, close: "eol" }];
  const mode = () => stack.at(-1)!.mode;
  let codeStart = initialMode === "code" ? 0 : -1;
  const syncCode = (at: number) => {
    const inCode = mode() === "code";
    if (inCode && codeStart < 0) codeStart = at;
    else if (!inCode && codeStart >= 0) {
      if (at > codeStart) codeRegions.push([codeStart, at]);
      codeStart = -1;
    }
  };
  const popFrame = (at: number): Frame | undefined => {
    const popped = stack.pop();
    if (popped?.letStart !== undefined && at > popped.letStart)
      letRegions.push([popped.letStart, at]);
    syncCode(at);
    return popped;
  };
  const finishControlBlock = (at: number, wasBody: boolean) => {
    const parent = stack.at(-1);
    if (!parent?.control) return;
    if (!wasBody) {
      // Closed a condition block like `{ true }` in `#if { true } { ... }`; body comes next.
      parent.control = "body";
      return;
    }
    while (stack.length > 1 && stack.at(-1)!.control) {
      let j = at;
      while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
      if (/^else(?![\p{XID_Continue}_-])/u.test(text.slice(j, j + 8))) {
        stack.at(-1)!.control = "body";
        break;
      }
      popFrame(at);
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const currentMode = mode();
    const inCode = currentMode === "code";
    const inMath = currentMode === "math";

    // Code-mode and math-mode string literals: never start comments or close math inside them.
    if ((inCode || inMath) && ch === '"') {
      const top = stack.at(-1)!;
      if (top.control === "cond") top.control = "body";
      const start = i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      if (i < text.length) i++;
      codeStrings.push([start, i]);
      continue;
    }

    if (ch === "\\") {
      i += 2;
      continue;
    }

    // Raw spans/blocks exist in both markup and code mode.
    if (ch === "`") {
      const start = i;
      let ticks = 0;
      while (i < text.length && text[i] === "`") {
        ticks++;
        i++;
      }
      if (ticks === 2) {
        if (blankRaw) blank(start, i);
        continue;
      }
      const fence = "`".repeat(ticks);
      const close = text.indexOf(fence, i);
      if (close >= 0) {
        i = close + ticks;
        if (ticks >= 3) while (i < text.length && text[i] === "`") i++;
      } else {
        i = text.length;
      }
      if (blankRaw) blank(start, i);
      continue;
    }

    if (ch === "/" && text[i + 1] === "/") {
      // URL schemes like https:// in markup are auto-links, not comments.
      if (!inCode && !inMath && i > 0 && text[i - 1] === ":") {
        i += 2;
        continue;
      }
      const start = i;
      const nl = text.indexOf("\n", i + 2);
      i = nl >= 0 ? nl : text.length;
      blank(start, i);
      continue;
    }

    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      blank(start, i);
      continue;
    }

    if (inCode) {
      const top = stack.at(-1)!;
      if (ch === "(") {
        stack.push({ mode: "code", close: ")" });
        i++;
        continue;
      }
      if (ch === "{") {
        stack.push({ mode: "code", close: "}", ...(top.control === "body" ? { controlBody: true } : {}) });
        i++;
        continue;
      }
      if (ch === "[") {
        syncCode(i);
        stack.push({ mode: "markup", close: "]", ...(top.control === "body" ? { controlBody: true } : {}) });
        syncCode(i + 1);
        i++;
        continue;
      }
      if (stack.length > 1 && ch === top.close) {
        i++;
        const popped = popFrame(i);
        if (ch === "}") finishControlBlock(i, Boolean(popped?.controlBody));
        else if (ch === ")" && stack.at(-1)?.control === "cond") stack.at(-1)!.control = "body";
        continue;
      }
      if (stack.length > 1 && top.close === "eol" && (ch === "\n" || ch === ";")) {
        i++;
        popFrame(i);
        continue;
      }
      if (
        stack.length > 2 &&
        top.close === "eol" &&
        (ch === "]" || ch === ")" || ch === "}") &&
        stack[stack.length - 2].close === ch
      ) {
        popFrame(i);
        continue;
      }
      // Track condition vs body phase on `#if`/`#for`/`#while`/`#else`/`#context` frames.
      if (top.control) {
        if (ch === " " || ch === "\t") {
          i++;
          continue;
        }
        const slice = text.slice(i, i + 16);
        const op = CONTROL_CONT_OP.exec(slice);
        if (op) {
          top.control = "cond";
          i += op[0].length;
          continue;
        }
        const ident = /^[\p{XID_Start}\p{N}_][\p{XID_Continue}_-]*/u.exec(text.slice(i, i + 128));
        if (ident) {
          const word = ident[0];
          if (word === "else") top.control = "body";
          else if (CONTROL_CONT_KW.has(word)) top.control = "cond";
          else if (top.control === "cond") top.control = "body";
          i += word.length;
          continue;
        }
      }
      i++;
      continue;
    }

    // Math mode: close on unescaped `$`; ignore bare `[` / `]` so half-open
    // intervals like `$[0, 1)$` or `$(0, 1]$` never disturb enclosing content blocks.
    if (inMath) {
      if (ch === "$") {
        i++;
        popFrame(i);
        continue;
      }
    } else {
      // Markup mode: enter math mode on unescaped `$`.
      if (ch === "$") {
        stack.push({ mode: "math", close: "$" });
        i++;
        continue;
      }
      // Markup mode: balance nested `[` inside a `[...]` content block (e.g. `[%]`, `[1]`, `#emph[fast]`).
      if (stack.length > 1 && ch === "[" && stack.at(-1)!.close === "]") {
        stack.push({ mode: "markup", close: "]" });
        i++;
        continue;
      }
      // Markup mode: close content block if nested inside code.
      if (stack.length > 1 && ch === "]" && stack.at(-1)!.close === "]") {
        i++;
        const popped = popFrame(i);
        finishControlBlock(i, Boolean(popped?.controlBody));
        continue;
      }
    }

    // Markup -> code transitions starting with `#`.
    if (ch === "#") {
      // Direct string expression in markup mode: `#"/*"` or `#"@ghost"`.
      if (text[i + 1] === '"') {
        const start = i + 1;
        i += 2;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\") i++;
          i++;
        }
        if (i < text.length) i++;
        codeStrings.push([start, i]);
        codeRegions.push([start - 1, i]);
        continue;
      }
      if (text[i + 1] === "{") {
        stack.push({ mode: "code", close: "}" });
        syncCode(i);
        i += 2;
        continue;
      }
      if (text[i + 1] === "(") {
        stack.push({ mode: "code", close: ")" });
        syncCode(i);
        i += 2;
        continue;
      }
      const slice = text.slice(i, i + 128);
      const stmt = CODE_STATEMENT.exec(slice);
      if (stmt) {
        const isLet = stmt[0] === "#let";
        const control = CONTROL_COND.has(stmt[0]) ? "cond" : CONTROL_BODY.has(stmt[0]) ? "body" : undefined;
        stack.push({ mode: "code", close: "eol", ...(control ? { control } : {}), ...(isLet ? { letStart: i } : {}) });
        syncCode(i);
        i += stmt[0].length;
        continue;
      }
      const call = CODE_CALL.exec(slice);
      if (call) {
        stack.push({ mode: "code", close: ")" });
        syncCode(i);
        i += call[0].length;
        continue;
      }
    }

    i++;
  }
  while (stack.length > 1) popFrame(text.length);
  if (codeStart >= 0 && text.length > codeStart) codeRegions.push([codeStart, text.length]);
  return {
    source: out.join(""),
    codeStrings: normalizeSpans(codeStrings),
    codeRegions: normalizeSpans(codeRegions),
    letRegions: normalizeSpans(letRegions),
  };
}

/** Typst source with comments (`//`, nested `/* ... *\/`) and raw blocks/spans
 *  blanked to spaces, preserving exact character offsets and line breaks. */
export function typstSource(text: string, initialMode: "markup" | "code" = "markup"): string {
  return typstScan(text, initialMode).source;
}

/** Matching closing delimiter for `(` (code mode, skips `"..."` and nested `[...]`) or `[` (content mode). */
export function typstBalanced(
  source: string,
  open: number,
  openCh: "(" | "[",
  closeCh: ")" | "]",
): number {
  if (source[open] !== openCh) return -1;
  let depth = 1;
  const code = openCh === "(";
  for (let i = open + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (code && ch === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (code && ch === "[") {
      const end = typstBalanced(source, i, "[", "]");
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return i;
  }
  return -1;
}

export const insideSpan = (ranges: readonly [number, number][], at: number) => {
  let low = 0,
    high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (ranges[mid][1] <= at) low = mid + 1;
    else if (ranges[mid][0] > at) high = mid - 1;
    else return ranges[mid];
  }
  return undefined;
};

/** Ranges `[start, end)` of Typst `$ ... $` math spans in comment/raw-blanked source,
 *  skipping `$` characters inside code-mode string literals. */
export function typstMathSpans(source: string, codeStrings?: readonly [number, number][]): [number, number][] {
  const strings = codeStrings ?? typstScan(source).codeStrings;
  const spans: [number, number][] = [];
  let i = 0;
  while (i < source.length) {
    const str = insideSpan(strings, i);
    if (str) {
      i = str[1];
      continue;
    }
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] !== "$") {
      i++;
      continue;
    }
    const start = i++;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === "$") {
        i++;
        spans.push([start, i]);
        break;
      }
      i++;
    }
  }
  return spans;
}

/** Splits top-level comma-separated Typst code arguments with their exact offsets inside `args`. */
export function splitTypstArgsWithOffsets(args: string): { text: string; offset: number }[] {
  const parts: { text: string; offset: number }[] = [];
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (ch === "\\") { i++; continue; }
    if (ch === '"') {
      i++;
      while (i < args.length && args[i] !== '"') {
        if (args[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === "(") {
      const end = typstBalanced(args, i, "(", ")");
      if (end > i) i = end;
      continue;
    }
    if (ch === "[") {
      const end = typstBalanced(args, i, "[", "]");
      if (end > i) i = end;
      continue;
    }
    if (ch === ",") {
      parts.push({ text: args.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  parts.push({ text: args.slice(start), offset: start });
  return parts;
}

/** Splits top-level comma-separated Typst code arguments, respecting strings, `(...)` and `[...]`. */
export const splitTypstArgs = (args: string) => splitTypstArgsWithOffsets(args).map((p) => p.text);

/** Extracts the positional target `<key>` or `label("key")` from `#cite(...)` or `#ref(...)`
 *  arguments, returning the key and its exact offset inside `source`. */
export function typstCallLabelTarget(
  args: string,
  argsOffset: number,
): { key: string; at: number } | null {
  for (const part of splitTypstArgsWithOffsets(args)) {
    const lead = part.text.length - part.text.trimStart().length;
    const trimmed = part.text.trim();
    if (!trimmed || /^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(trimmed)) continue;
    const angle = /^<([\p{L}\p{N}\p{M}_.:-]+)>$/u.exec(trimmed);
    if (angle) return { key: angle[1], at: argsOffset + part.offset + lead + 1 };
    const fn = /^label\s*\(\s*"([^"]+)"\s*\)$/.exec(trimmed);
    if (fn) {
      const quote = trimmed.indexOf('"');
      return { key: fn[1], at: argsOffset + part.offset + lead + quote + 1 };
    }
  }
  return null;
}

/** Executable `#include "..."` (and code-mode `include "..."`) paths with their character offsets. */
export function typstIncludeMatches(
  text: string,
  scan?: Pick<TypstScan, "source" | "codeStrings" | "codeRegions">,
): { target: string; index: number }[] {
  const { source, codeStrings, codeRegions } = scan ?? typstScan(text);
  return [...source.matchAll(/(?<![A-Za-z0-9_.\\-])(#?)include(?:\s*\(\s*|\s+)"([^"]+)"/g)]
    .filter((match) => !insideSpan(codeStrings, match.index) && (match[1] === "#" || insideSpan(codeRegions, match.index)))
    .map((match) => ({ target: match[2], index: match.index }));
}

/** The files a Typst file `#include`s (relative to its folder, or `/...` from the Typst root). */
export const typstIncludes = (text: string) => typstIncludeMatches(text).map((match) => match.target);

/** Local `#import "file.typ"` paths (excluding `@preview/...` / `@local/...` packages).
 *  Typst files always begin in markup mode, so bare `import` is recognized only inside code regions. */
export const typstLocalImports = (text: string) => {
  const { source, codeStrings, codeRegions } = typstScan(text);
  return [...source.matchAll(/(?<![A-Za-z0-9_.\\-])(#?)import(?:\s*\(\s*|\s+)"([^"]+)"/g)]
    .filter((match) => !insideSpan(codeStrings, match.index) && (match[1] === "#" || insideSpan(codeRegions, match.index)))
    .map((match) => match[2])
    .filter((target) => !target.startsWith("@"));
};

/** Bibliography files named in executable `#bibliography(...)` (or code-mode `bibliography(...)`) calls,
 *  and whether `full: true` is set. Ordinary prose like `bibliography("site.yml")` is ignored. */
export function typstBibliographies(
  source: string,
  scan?: Pick<TypstScan, "codeStrings" | "codeRegions">,
): { paths: string[]; full: boolean } {
  const { codeStrings, codeRegions } = scan ?? typstScan(source);
  const paths: string[] = [];
  let full = false;
  const call = /(?<![A-Za-z0-9_.\\-])(#?)bibliography\s*\(/g;
  for (const match of source.matchAll(call)) {
    if (insideSpan(codeStrings, match.index)) continue;
    const hasHash = match[1] === "#";
    // Bare `bibliography(...)` without `#` is executable only inside Typst code mode.
    if (!hasHash && !insideSpan(codeRegions, match.index)) continue;
    const before = source.slice(Math.max(0, match.index - 20), match.index);
    const open = match.index + match[0].length - 1;
    const close = typstBalanced(source, open, "(", ")");
    if (close < 0) continue;
    const args = source.slice(open + 1, close);
    if (/(?:^|[^\w-])set\s+$/.test(before)) {
      if (/(?:^|[,(\s])full\s*:\s*true\b/.test(args)) full = true;
      continue;
    }
    if (/(?:^|[^\w-])(?:show|let)\s+$/.test(before)) continue;
    if (/(?:^|[,(\s])full\s*:\s*true\b/.test(args)) full = true;
    // Find the first positional argument (without a top-level `key:` prefix).
    for (const part of splitTypstArgs(args)) {
      const trimmed = part.trim();
      if (!trimmed || /^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(trimmed)) continue;
      if (trimmed.startsWith('"')) {
        const first = /^"((?:\\.|[^"\\])+)"/.exec(trimmed);
        if (first) paths.push(first[1]);
      } else if (trimmed.startsWith("(")) {
        const tupleClose = typstBalanced(trimmed, 0, "(", ")");
        if (tupleClose > 0) {
          for (const item of trimmed.slice(1, tupleClose).matchAll(/"((?:\\.|[^"\\])+)"/g))
            paths.push(item[1]);
        }
      }
      break;
    }
  }
  return { paths, full };
}

/** Label definitions `<name>` attached to Typst elements (not `cite(<key>)` / `ref(<key>)` / `#show <lbl>:` / code strings). */
export function typstLabels(
  source: string,
  codeStrings?: readonly [number, number][],
): { name: string; at: number }[] {
  const strings = codeStrings ?? typstScan(source).codeStrings;
  const math = typstMathSpans(source, strings);
  const found: { name: string; at: number }[] = [];
  for (const match of source.matchAll(TYPST_LABEL_RE)) {
    const at = match.index;
    const after = at + match[0].length;
    if (insideSpan(strings, at) || insideSpan(math, at)) continue;
    if (at > 0 && (source[at - 1] === "\\" || source[at - 1] === "<")) continue;
    if (source[after] === ">") continue;
    // Skip `#show <label>:` rules (label followed by `:` after optional horizontal spaces).
    let next = after;
    while (next < source.length && (source[next] === " " || source[next] === "\t")) next++;
    if (source[next] === ":") continue;
    // O(1) backward scan over whitespace to skip code arguments like `cite(<k>)`, `ref(<k>)`, `target: <k>`, `#show <k>`.
    let prev = at - 1;
    while (prev >= 0 && (source[prev] === " " || source[prev] === "\t" || source[prev] === "\n" || source[prev] === "\r")) prev--;
    if (prev >= 0) {
      const ch = source[prev];
      if (ch === "(" || ch === ",") continue;
      if (ch === ":") {
        // Distinguish named code arg `target: <lbl>` from a heading ending with `:` (`= Methods: <sec:methods>`).
        const lineStart = source.lastIndexOf("\n", prev) + 1;
        const prefix = source.slice(lineStart, prev);
        if (!/^\s*=+[ \t]+/.test(prefix) && /(?:^|[(,]\s*)[A-Za-z_][A-Za-z0-9_-]*\s*$/.test(prefix))
          continue;
      }
      if (prev >= 3 && source.slice(prev - 3, prev + 1) === "show" && (prev === 3 || !/[A-Za-z0-9_-]/.test(source[prev - 4])))
        continue;
    }
    found.push({ name: match[1], at });
  }
  return found;
}

export const isSafeTypstPath = (resolved: string) =>
  Boolean(resolved) && resolved !== ".." && !resolved.startsWith("../") && !path.posix.isAbsolute(resolved);

const isWithinTypstRoot = (resolved: string, rootDir: string) => {
  if (!isSafeTypstPath(resolved)) return false;
  const cleanRoot = rootDir && rootDir !== "." ? path.posix.normalize(rootDir) : "";
  if (!cleanRoot || cleanRoot === ".") return true;
  return resolved === cleanRoot || resolved.startsWith(cleanRoot + "/");
};

/** Resolves a Typst include/import path against `fromFile` (POSIX-relative) or `rootDir` when leading `/`. */
export const resolveTypstPath = (fromFile: string, target: string, rootDir = "") => {
  if (target.startsWith("/")) {
    const inner = path.posix.normalize(target.replace(/^\/+/, ""));
    if (!isSafeTypstPath(inner)) return "..";
    return rootDir && rootDir !== "."
      ? path.posix.normalize(path.posix.join(rootDir, inner))
      : inner;
  }
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), target));
};

/** Resolves a Typst path safely within the repository, honoring Typst's `--root` (`sourceDir`)
 *  for both relative and `/...` paths (defaulting to `main`'s folder before falling back to repository root). */
export function resolveTypstTarget(
  read: (file: string) => string | null | undefined,
  fromFile: string,
  target: string,
  main: string,
  sourceDir?: string,
): string | null {
  if (!target.startsWith("/")) {
    const rel = resolveTypstPath(fromFile, target);
    if (sourceDir !== undefined) return isWithinTypstRoot(rel, sourceDir) ? rel : null;
    return isSafeTypstPath(rel) ? rel : null;
  }
  // When sourceDir is explicitly configured (including ""), match `typst compile --root <sourceDir>`.
  if (sourceDir !== undefined) {
    const resolved = resolveTypstPath(fromFile, target, sourceDir);
    return isWithinTypstRoot(resolved, sourceDir) ? resolved : null;
  }
  const mainDir = path.posix.dirname(main);
  if (mainDir && mainDir !== ".") {
    const underMain = resolveTypstPath(fromFile, target, mainDir);
    if (isWithinTypstRoot(underMain, mainDir) && read(underMain) != null) return underMain;
  }
  const primary = resolveTypstPath(fromFile, target, "");
  if (isSafeTypstPath(primary) && read(primary) != null) return primary;
  const fallback = mainDir && mainDir !== "." ? resolveTypstPath(fromFile, target, mainDir) : primary;
  return isSafeTypstPath(fallback) ? fallback : null;
}

/** The files the body of a Typst or Markdown document reads, from its root
 *  document; null for TeX, whose inputs tex-source.ts follows. */
export function markupBodyFiles(
  read: (file: string) => string | null | undefined,
  main: string,
  sourceDir?: string,
) {
  const format = formatOf(main);
  if (format === "latex") return null;
  const files = new Set<string>();
  const walk = (file: string) => {
    if (!isSafeTypstPath(file) || files.has(file)) return;
    const text = read(file);
    if (text == null) return;
    files.add(file);
    if (format === "typst")
      for (const included of typstIncludes(text)) {
        const target = resolveTypstTarget(read, file, included, main, sourceDir);
        if (target) walk(target);
      }
  };
  walk(main);
  return [...files].sort();
}
