import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { copyToClipboard, getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";

const { Markdown, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } = tui;

const PATCH = Symbol.for("pi-codeblocks.renderer");
const SELECTION_PATCH = Symbol.for("pi-codeblocks.selection");
const STATE = Symbol.for("pi-codeblocks.state");
const MIN_WIDTH = 12;
const COPY_MIN_WIDTH = 24;
const SIDES_MIN_WIDTH = 40;
const MAX_TRACKED_OWNERS = 200;
const BORDERLESS_LABEL = "[Borderless]";
const BORDERED_LABEL = "[Bordered]";
const BORDER_LABEL_WIDTH = BORDERLESS_LABEL.length;
const COPY_LABEL = "[Copy]";
const COPIED_LABEL = "[Copied!]";
const COPY_GROWTH = COPIED_LABEL.length - COPY_LABEL.length;
const COPIED_MS = 1500;
const COPY_TIMEOUT_MS = 10_000;
const WIDGET = "pi-codeblocks.copy";
const RUN_ID = randomUUID();
// A zero-width marker anchors the actual button after Pi applies margins and wrapping.
const MARKER_PREFIX = `\x1b_pi-codeblocks:${RUN_ID}:`;
const MARKER = new RegExp(`${MARKER_PREFIX}(\\d+)\x07`, "g");
// Temporary row markers locate rendered borderless code rows before draw() strips them.
const ROW_MARKER_PREFIX = `\x1b_pi-codeblocks-row:${RUN_ID}:`;
const ROW_MARKER = new RegExp(`${ROW_MARKER_PREFIX}(\\d+)\x07`, "g");
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
// Match a CSI sequence's final byte so stripping it cannot eat the next printable character.
const TERMINAL_SEQUENCE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x9c|\x1b\\)/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const SHELL_COPY_LANGUAGES = new Set(["bash", "console", "fish", "sh", "shell", "terminal", "zsh"]);
const ALIASES = new Map(Object.entries({
  cts: "typescript", env: "properties", fish: "bash", jsonc: "json", mts: "typescript", node: "javascript",
  proto: "protobuf", pwsh: "powershell", svelte: "html", terminal: "bash", vue: "html",
}));

/** How the frame labels a language: the format a reader recognises, not the fence word. */
const NAMES = new Map(Object.entries({
  bash: "Bash", c: "C", "c#": "C#", "c++": "C++", clojure: "Clojure", cpp: "C++", csharp: "C#", css: "CSS",
  cs: "C#", dart: "Dart", diff: "Diff", dockerfile: "Dockerfile", elixir: "Elixir", fish: "Fish", go: "Go", golang: "Go",
  graphql: "GraphQL", groovy: "Groovy", haskell: "Haskell", hcl: "HCL", html: "HTML", http: "HTTP",
  ini: "INI", java: "Java", javascript: "JavaScript", js: "JavaScript", json: "JSON", jsonc: "JSON",
  jsx: "JavaScript", kt: "Kotlin", kts: "Kotlin", kotlin: "Kotlin", lua: "Lua", makefile: "Makefile", markdown: "Markdown",
  md: "Markdown",
  nix: "Nix", objc: "Objective-C", objectivec: "Objective-C", perl: "Perl", php: "PHP", plaintext: "Text", powershell: "PowerShell",
  properties: "Properties", protobuf: "Protobuf", ps1: "PowerShell", pwsh: "PowerShell", py: "Python",
  python: "Python", r: "R", rb: "Ruby", rs: "Rust", ruby: "Ruby", rust: "Rust", scala: "Scala", scss: "SCSS", sh: "Shell",
  shell: "Shell", sql: "SQL", svelte: "Svelte", swift: "Swift", terminal: "Shell", text: "Text", tf: "HCL",
  toml: "TOML", ts: "TypeScript", tsx: "TypeScript", typescript: "TypeScript", vue: "Vue", xml: "XML",
  yaml: "YAML", yml: "YAML", zsh: "Zsh", console: "Shell", env: "Env", proto: "Protobuf",
}));

/** The fence word's own name, else the name of the grammar its alias maps to, else the word itself. */
function displayName(lang: string): string {
  const lower = lang.toLowerCase();
  return NAMES.get(lower) ?? NAMES.get(ALIASES.get(lower) ?? "") ?? lang;
}

type Theme = tui.MarkdownTheme;

interface Token {
  type?: string;
  lang?: unknown;
  text?: unknown;
}

interface CopyRegion {
  row: number;
  col: number;
  width: number;
  offset: number;
  text: string;
  index: number;
  controls: string;
  toggleCol?: number;
}

interface PendingRowMeta {
  blockId: number;
  shell: boolean;
  wrapSep?: string;
  contentWidth: number;
}

interface RenderedRow {
  line: string;
  contentStartCol: number;
  contentEndCol: number;
  wrapSep?: string;
}

interface RenderedBlock {
  shell: boolean;
  rows: RenderedRow[];
}

interface State {
  handlers: Handlers;
  fullscreen: boolean;
  copying: boolean;
  ids: Map<number, string>;
  controls: Map<number, string>;
  rowMetas: Map<number, PendingRowMeta>;
  hiddenSides: Set<number>;
  nextId: number;
  nextRowId: number;
  regions: CopyRegion[];
  lines?: string[];
  copied?: CopyRegion;
  timer?: ReturnType<typeof setTimeout>;
}

interface MarkdownLike {
  theme: Theme;
  invalidate(): void;
  render(width: number): string[];
  renderToken(token: Token, width: number, next?: string, ...rest: unknown[]): string[];
  handleMouse?(event: tui.TuiMouseEvent): tui.TuiMouseEventResult | undefined;
  [STATE]?: State;
}

interface SelectionPointLike {
  row: number;
  col: number;
  scrollView?: unknown;
  boundary?: boolean;
}

interface SelectionBoundsLike {
  start: SelectionPointLike;
  end: SelectionPointLike;
}

interface LayoutBoxLike {
  scrollView?: unknown;
  scrollContentLines?: string[];
  children?: LayoutBoxLike[];
}

interface LayoutFrameLike extends LayoutBoxLike {
  root?: LayoutBoxLike;
}

interface AltScreenLike {
  previousScreen?: string[];
  currentLayout?: LayoutFrameLike;
  getSelectionBounds?(): SelectionBoundsLike | undefined;
  getSelectionColumns?(line: string, row: number, selection: SelectionBoundsLike): { start: number; end: number };
  getActiveSelectionText?(): string | undefined;
}

interface Handlers {
  token?: (this: MarkdownLike, token: Token, width: number, next?: string, ...rest: unknown[]) => string[] | undefined;
  draw?: (this: MarkdownLike, width: number) => string[];
  click?: (this: MarkdownLike, event: tui.TuiMouseEvent) => tui.TuiMouseEventResult | undefined;
  selection?: (this: AltScreenLike, original: () => string | undefined) => string | undefined;
}

interface Slot {
  handlers?: Handlers;
  original: {
    token: MarkdownLike["renderToken"];
    draw: MarkdownLike["render"];
    mouse?: MarkdownLike["handleMouse"];
  };
  screen?: tui.TUI;
  clipboard?: (text: string) => Promise<void>;
  clipboardWrite?: Promise<void>;
}

interface SelectionSlot {
  handlers?: Handlers;
  original: () => string | undefined;
}

function clean(text: string): string {
  return stripVTControlCharacters(text.replace(TERMINAL_SEQUENCE, "")).replace(CONTROL, "");
}

function stripOsc133(line: string): string {
  return line.replace(OSC133_ZONE_PREFIX, "");
}

function isShellCopyLanguage(lang: string): boolean {
  return SHELL_COPY_LANGUAGES.has(lang.trim().toLowerCase());
}

/**
 * Unfold mid-command shell line continuations (`\` and trailing `|`, `|&`, `&&`, `||`) so
 * pasted commands do not stall at a continuation prompt (`>`), while keeping distinct commands
 * on their own lines and preserving single-quoted strings, comments, and heredocs.
 */
function unwrapShellCommands(code: string): string {
  const rawLines = code.split("\n");
  if (rawLines.length <= 1) return code;

  const out: string[] = [];
  const activeHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let inSingle = false;
  let inDouble = false;
  let pending: { text: string; mode: "backslash" | "operator"; inDouble: boolean } | undefined;

  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex++) {
    const rawLine = rawLines[lineIndex];
    if (activeHeredocs.length > 0) {
      out.push(rawLine);
      const currentHeredoc = activeHeredocs[0];
      const candidate = currentHeredoc.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      if (candidate === currentHeredoc.delimiter) activeHeredocs.shift();
      continue;
    }

    let currentLine = rawLine;
    if (pending) {
      const trimmedStart = rawLine.trimStart();
      if (pending.mode === "operator" && (trimmedStart.length === 0 || trimmedStart.startsWith("#"))) {
        out.push(pending.text);
        pending = undefined;
      } else if (pending.mode === "backslash") {
        if (pending.inDouble) {
          currentLine = pending.text + rawLine;
        } else if (pending.text.length === 0) {
          currentLine = trimmedStart;
        } else if (/[ \t]$/.test(pending.text)) {
          currentLine = pending.text.replace(/[ \t]+$/, " ") + trimmedStart;
        } else if (trimmedStart.length < rawLine.length) {
          currentLine = `${pending.text} ${trimmedStart}`;
        } else {
          currentLine = pending.text + rawLine;
        }
        pending = undefined;
      } else {
        currentLine = `${pending.text.replace(/[ \t]+$/, "")} ${trimmedStart}`;
        pending = undefined;
      }
    }

    let hasComment = false;
    let bsAt: number | undefined;
    let trailingOp = false;
    const lineHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];

    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === "\\") {
          if (i === rawLine.length - 1) {
            bsAt = i;
            break;
          }
          i++;
          continue;
        }
        if (ch === '"') inDouble = false;
        continue;
      }

      if (ch === " " || ch === "\t") continue;

      if (ch === "#" && (i === 0 || /[ \t;|&()]/.test(rawLine[i - 1]))) {
        hasComment = true;
        break;
      }
      if (ch === "'") {
        inSingle = true;
        trailingOp = false;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        trailingOp = false;
        continue;
      }
      if (ch === "\\") {
        if (/^[ \t]*$/.test(rawLine.slice(i + 1))) {
          bsAt = i;
          break;
        }
        trailingOp = false;
        i++;
        continue;
      }
      if (ch === "<" && rawLine[i + 1] === "<" && rawLine[i + 2] !== "<") {
        trailingOp = false;
        let p = i + 2;
        const stripTabs = rawLine[p] === "-";
        if (stripTabs) p++;
        while (p < rawLine.length && (rawLine[p] === " " || rawLine[p] === "\t")) p++;
        let delimiter = "";
        while (p < rawLine.length && !/[ \t;|&()<>]/.test(rawLine[p])) {
          const d = rawLine[p];
          if (d === "'" || d === '"') {
            const quote = d;
            p++;
            while (p < rawLine.length && rawLine[p] !== quote) {
              if (quote === '"' && rawLine[p] === "\\" && p + 1 < rawLine.length) p++;
              delimiter += rawLine[p++];
            }
            if (rawLine[p] === quote) p++;
          } else if (d === "\\" && p + 1 < rawLine.length) {
            delimiter += rawLine[++p];
            p++;
          } else {
            delimiter += d;
            p++;
          }
        }
        if (delimiter) lineHeredocs.push({ delimiter, stripTabs });
        i = p - 1;
        continue;
      }
      if ((ch === "&" && rawLine[i + 1] === "&") || (ch === "|" && (rawLine[i + 1] === "|" || rawLine[i + 1] === "&"))) {
        trailingOp = true;
        i++;
        continue;
      }
      if (ch === "|") {
        // `>|` is the noclobber output redirect, not a pipe continuation.
        trailingOp = rawLine[i - 1] !== ">";
        continue;
      }
      trailingOp = false;
    }

    const hasNext = lineIndex < rawLines.length - 1;
    if (hasNext && bsAt !== undefined && lineHeredocs.length === 0) {
      const tailLength = rawLine.length - bsAt;
      pending = {
        text: currentLine.slice(0, currentLine.length - tailLength),
        mode: "backslash",
        inDouble,
      };
      continue;
    }
    if (hasNext && trailingOp && !inSingle && !inDouble && !hasComment && lineHeredocs.length === 0) {
      pending = {
        text: currentLine,
        mode: "operator",
        inDouble: false,
      };
      continue;
    }

    out.push(currentLine);
    if (lineHeredocs.length > 0) activeHeredocs.push(...lineHeredocs);
  }

  if (pending) out.push(pending.text);
  return out.join("\n");
}

function copyTextForBlock(code: string, lang: string, unwrapShell: boolean): string {
  return unwrapShell && isShellCopyLanguage(lang) ? unwrapShellCommands(code) : code;
}

function writeClipboard(slot: Slot, text: string): Promise<void> {
  const writer = slot.clipboard ?? copyToClipboard;
  // A backend that never settles must not wedge every later copy behind it.
  const write = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("clipboard did not respond")), COPY_TIMEOUT_MS);
    timer.unref?.();
    writer(text).then(
      () => { clearTimeout(timer); resolve(); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
  // The shared slot keeps an outstanding write in order even across /reload.
  const pending = slot.clipboardWrite ? slot.clipboardWrite.then(write, write) : write();
  slot.clipboardWrite = pending;
  const release = () => { if (slot.clipboardWrite === pending) slot.clipboardWrite = undefined; };
  void pending.then(release, release);
  return pending;
}

function highlightedLines(theme: Theme, code: string, lang: string): string[] {
  try {
    const lines = theme.highlightCode?.(code, ALIASES.get(lang) ?? (lang || undefined));
    if (lines?.length) return lines;
  } catch {
    // A custom Markdown highlighter can fail; keep the code visible.
  }
  return code.split("\n").map((line) => theme.codeBlock(line));
}

function rule(label: string, width: number, corners: string, dash: string, tag = ""): string {
  const name = label
    ? dash + truncateToWidth(` ${label} `, Math.max(1, width - 4 - visibleWidth(tag)), dash === "-" ? "..." : "…")
    : "";
  const fill = Math.max(0, width - 2 - visibleWidth(name) - visibleWidth(tag));
  return `${corners[0]}${name}${dash.repeat(fill)}${tag}${corners[1]}`;
}

const markdownParser = tui.Marked ? new tui.Marked() : undefined;
const ONE_LINE_FENCE = /^( {0,3})(`{3,})(?!`)([^\n]+?)\2[ \t]*$/gm;
const DISPLAY_MATH = /^ {0,3}(?:\$\$|\\\[)/m;
const GO_SUBCOMMAND = /^(?:bug|build|clean|doc|env|fix|fmt|get|help|install|list|mod|run|telemetry|test|tool|version|vet|work)(?:\s|$)/;
// shortcut: a closed list avoids treating an arbitrary command as a language; extend it for observed labels.
const LANGUAGES = new Set([
  "bash", "c", "c#", "c++", "clojure", "console", "cpp", "csharp", "css", "diff", "dockerfile", "elixir",
  "go", "graphql", "haskell", "html", "http", "ini", "java", "javascript", "js", "json", "jsx", "kotlin", "lua",
  "makefile", "markdown", "md", "objectivec", "perl", "php", "plaintext", "powershell", "ps1", "python", "py",
  "r", "ruby", "rust", "scala", "sh", "shell", "sql", "swift", "text", "toml", "ts", "tsx", "typescript", "xml",
  "yaml", "yml", "zsh",
]);

function normalizeOneLineFences(markdown: string): string {
  if (!markdownParser || !markdown.includes("```")) return markdown;
  if (markdown.replace(/\r\n?/g, "\n").search(ONE_LINE_FENCE) === -1) return markdown;
  return rewriteParagraphs(markdown, (raw, inline) => {
    const spans = new Map<number, string>();
    let offset = 0;
    for (const token of inline) {
      if (token.type === "codespan") spans.set(offset, token.raw);
      offset += token.raw.length;
    }
    return raw.replace(ONE_LINE_FENCE, (line, indent, fence, body, start) => {
      if (spans.get(start + indent.length) !== fence + body + fence) return line;
      const [word] = body.split(/[ \t]/, 1);
      const lower = word.toLowerCase();
      const rest = body.slice(word.length + 1);
      const args = rest.trimStart();
      const invocation = (SHELL.has(lower) && /^--?(?:[A-Za-z]|\s|$)/.test(args)) || (lower === "go" && GO_SUBCOMMAND.test(args));
      const known = !invocation && word.length < body.length && (LANGUAGES.has(lower) || ALIASES.has(lower));
      const code = known ? rest : body;
      return `${indent}${fence}${known ? word : ""}\n${indent}${code}\n${indent}${fence}`;
    });
  });
}

function rewriteParagraphs(markdown: string, rewrite: (raw: string, inline: tui.Token[]) => string): string {
  const source = markdown.replace(/\r\n?/g, "\n");
  const tokens = markdownParser!.lexer(source);
  if (tokens.map(({ raw }) => raw).join("") !== source) return markdown;
  // shortcut: leave replies with display math alone until repairs can use Pi's math ranges.
  if (tokens.some((token) => token.type === "paragraph" && DISPLAY_MATH.test(token.raw))) return markdown;
  const result = tokens.map((token) => token.type === "paragraph" ? rewrite(token.raw, token.tokens ?? []) : token.raw).join("");
  return result === source ? markdown : result;
}

const BOX_TOP = /^([\t ]*)[\u256d\u250c]([\u2500-]+)[\u256e\u2510][\t ]*$/;
const BOX_BOTTOM = /^([\t ]*)[\u2570\u2514]([\u2500-]+)[\u256f\u2518][\t ]*$/;
const BOX_ROW = /^([\t ]*)\u2502(.*)\u2502[\t ]*$/;
/** A diagram rather than a command list: arrows, tees and corners inside the box. */
const DIAGRAM = /[\u25b6\u25c0\u2192\u2190\u252c\u2534\u253c\u251c\u2524\u256d\u256e\u2570\u256f\u250c\u2510\u2514\u2518]/;
const SHELL = new Set([
  "awk", "bash", "brew", "bun", "cargo", "cat", "cd", "chmod", "chown", "cp", "curl", "date", "df",
  "dig", "docker", "du", "echo", "env", "export", "find", "fish", "git", "go", "grep", "head", "java", "jq", "kill",
  "kubectl", "ln", "ls", "lsof", "lua", "make", "mkdir", "mv", "nc", "node", "npm", "npx", "nvim", "open",
  "perl", "php", "pi", "pip", "pip3", "pnpm", "powershell", "ps", "psql", "pwd", "pwsh", "python", "python3",
  "redis-cli", "rm", "rsync", "ruby", "sed", "sh", "sleep", "sort", "source", "ssh", "sudo", "swift", "systemctl",
  "tail", "tar", "tee", "tmux", "touch", "uv",
  "vim", "wc", "wget", "which", "whoami", "xargs", "yarn", "yq", "zsh",
]);
const PROSE_VERB = new Set(["date", "find", "go", "head", "kill", "make", "open", "sort", "source", "tail", "touch"]);

/** Prefer `console` for prompt lines so Pi's shell grammar colours them the same way as a fence. */
function commandLanguage(lines: readonly string[]): string {
  return lines.some((line) => /^[$>] /.test(line.trim())) ? "console" : "bash";
}

/** Conservatively decide whether a box holds commands, so prose and diagram boxes are left alone. */
function looksLikeCommands(lines: readonly string[]): boolean {
  const content = lines.map((line) => line.trim()).filter(Boolean);
  if (content.length === 0) return false;
  if (content.some((line) => DIAGRAM.test(line))) return false;
  const shellish = content.filter((line) => {
    if (/^(?:\$\s|\/|~\/|\.\.?\/)/.test(line)) return true;
    const [word, ...args] = line.replace(/^[>#]\s+/, "").split(/\s+/);
    if (!SHELL.has(word)) return false;
    return !PROSE_VERB.has(word) || args.length === 0 ||
      ((word === "make" || word === "go") && args.length === 1) ||
      /\s(?:&&|\|\||\|)\s/.test(line) ||
      args.some((arg) => /^(?:--?\w|~(?:\/|$)|\.{1,2}(?:\/|$)|[A-Za-z_]\w*=)|[/\\]|\.[\w-]+$/.test(arg));
  }).length;
  return shellish * 2 > content.length;
}

/**
 * Use the same frame and copy path for command boxes and fenced blocks.
 */
function convertCommandBoxes(markdown: string): string {
  if (!markdownParser || !/[\u256d\u250c]/.test(markdown) || !markdown.includes("\u2502")) return markdown;
  return rewriteParagraphs(markdown, (raw, inline) => {
    // shortcut: leave the paragraph alone if inline markup crosses lines; use source ranges if mixed cases matter.
    return inline.some((token) => token.type !== "text" && token.type !== "br" && token.raw.includes("\n"))
      ? raw : convertBoxesInText(raw);
  });
}

function convertBoxesInText(text: string): string {
  const lines = text.split("\n");
  const output: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const top = BOX_TOP.exec(lines[index]);
    if (!top) {
      output.push(lines[index]);
      continue;
    }
    const indent = top[1];
    let end = index + 1;
    let ambiguousPadding = false;
    const body: string[] = [];
    for (; end < lines.length; end++) {
      if (BOX_BOTTOM.exec(lines[end])) break;
      const row = BOX_ROW.exec(lines[end]);
      if (!row || row[1] !== indent) break;
      const content = row[2].replace(/^ /, "");
      const line = content.trimEnd();
      // An escaped trailing space and a padded line continuation look identical in a box.
      ambiguousPadding ||= content !== line && ((/\\+$/.exec(line)?.[0].length ?? 0) % 2 === 1);
      body.push(line);
    }
    if (end >= lines.length || !BOX_BOTTOM.exec(lines[end])) {
      output.push(lines[index]);
      continue;
    }
    if (ambiguousPadding || !looksLikeCommands(body)) {
      for (let row = index; row <= end; row++) output.push(lines[row]);
      index = end;
      continue;
    }
    const longest = body.reduce((max, line) => {
      for (const run of line.matchAll(/`+/g)) max = Math.max(max, run[0].length);
      return max;
    }, 2);
    const fence = "`".repeat(longest + 1);
    output.push(`${indent}${fence}${commandLanguage(body)}`);
    for (const line of body) output.push(indent + line);
    output.push(indent + fence);
    index = end;
  }
  return output.join("\n");
}

/** What the transcript renders for a reply: command boxes become fences, then one-line fences are repaired. */
function displayMarkdown(markdown: string): string {
  return normalizeOneLineFences(convertCommandBoxes(markdown));
}

function codeMarker(id: number): string {
  return `${MARKER_PREFIX}${id}\x07`;
}

function rowMarker(id: number): string {
  return `${ROW_MARKER_PREFIX}${id}\x07`;
}

function findScrollViewBox(layout: LayoutFrameLike | undefined, scrollView: unknown): LayoutBoxLike | undefined {
  const visit = (box: LayoutBoxLike | undefined): LayoutBoxLike | undefined => {
    if (!box) return undefined;
    if (box.scrollView === scrollView) return box;
    for (const child of box.children ?? []) {
      const found = visit(child);
      if (found) return found;
    }
    return undefined;
  };
  return visit(layout?.root ?? layout);
}

function lastReplyBlocks(session: ExtensionContext["sessionManager"], slot: Slot, unwrapShell: boolean): string[] {
  const blocks: string[] = [];
  const entries = session.buildContextEntries?.() ?? session.getBranch();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    for (const part of entry.message.content) {
      if (part.type !== "text" || !part.text.trim()) continue;
      const markdown = new Markdown(displayMarkdown(part.text.trim()), 0, 0, getMarkdownTheme()) as unknown as MarkdownLike;
      const bodies: string[] = [];
      // Use Pi's tokenizer so math and partial fences are handled as on screen.
      markdown.renderToken = function (token, ...args) {
        if (token?.type !== "code" || typeof token.text !== "string") return slot.original.token.call(this, token, ...args);
        const lang = clean(String(token.lang ?? "")).trim().split(/\s+/, 1)[0];
        const text = copyTextForBlock(clean(token.text), lang, unwrapShell);
        return text.trim() ? [codeMarker(bodies.push(text) - 1)] : [];
      };
      // A cached token can appear more than once; count each marker in output order.
      for (const line of slot.original.draw.call(markdown, 80)) {
        for (const [, id] of line.matchAll(MARKER)) {
          const body = bodies[Number(id)];
          if (body !== undefined) blocks.push(body);
        }
      }
    }
    break;
  }
  return blocks;
}

function canClick(event: tui.TuiMouseEvent): boolean {
  return event?.type === "click" && event.button === "left" && !event.shift && !event.alt && !event.ctrl;
}

function copyAt(state: State, event: tui.TuiMouseEvent): CopyRegion | undefined {
  if (!canClick(event)) return undefined;
  return state.regions.find((region) => event.y === region.row &&
    event.x >= region.col - (state.copied === region ? COPY_GROWTH : 0) && event.x < region.col + region.width);
}

function sidesAt(state: State, event: tui.TuiMouseEvent): CopyRegion | undefined {
  if (!canClick(event)) return undefined;
  return state.regions.find((region) => {
    if (region.toggleCol === undefined || event.y !== region.row) return false;
    const col = region.toggleCol - (state.copied === region ? COPY_GROWTH : 0);
    const labelWidth = state.hiddenSides.has(region.index) ? BORDERED_LABEL.length : BORDERLESS_LABEL.length;
    return event.x >= col && event.x < col + labelWidth;
  });
}

const OFF_VALUES = new Set(["0", "false", "no", "off"]);

/** Blank or missing keeps the default; `0`, `false`, `no` and `off` turn a flag off. */
function flag(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value ? !OFF_VALUES.has(value) : fallback;
}

export default function codeBlocks(pi: ExtensionAPI) {
  const proto = Markdown.prototype as unknown as MarkdownLike & Record<PropertyKey, unknown>;
  const originalToken = proto.renderToken;
  const originalDraw = proto.render;
  const originalMouse = proto.handleMouse;
  if (typeof originalToken !== "function" || typeof originalDraw !== "function" || typeof proto.invalidate !== "function" || (
    !proto[PATCH] && (!Object.isExtensible(proto) || !Object.getOwnPropertyDescriptor(proto, "renderToken")?.writable)
  )) {
    let warned = false;
    pi.on("session_start", (_event, ctx) => {
      if (ctx.mode !== "tui" || warned) return;
      warned = true;
      ctx.ui.notify("pi-codeblocks: Markdown renderer unavailable; using Pi's default rendering.", "warning");
    });
    return;
  }

  let scope: { owner: MarkdownLike; state: State } | undefined;
  if (markdownParser) {
    pi.registerMarkdownTransformer?.((markdown, { messageType, isStreaming }) => {
      if (scope) {
        const copying = scope.state.fullscreen && !isStreaming;
        // Pi runs this hook before it looks up cached block lines.
        if (copying !== scope.state.copying) scope.owner.invalidate();
        scope.state.copying = copying;
      }
      return messageType === "assistant" && !isStreaming ? displayMarkdown(markdown) : markdown;
    }, { messageTypes: ["assistant", "assistant-thinking"] });
  }

  let attempt = 0;
  pi.registerCommand("codeblocks", {
    description: "Copy a code block from the last reply: /codeblocks copy [n]",
    handler: async (args, ctx) => {
      // Clipboard fallback can write terminal escapes to stdout, which RPC and JSON reserve for data.
      if (ctx.mode !== "tui") {
        ctx.ui.notify("pi-codeblocks: copy needs the interactive TUI", "warning");
        return;
      }
      const [action = "copy", count = "1", ...extra] = args.trim().split(/\s+/).filter(Boolean);
      const offset = Number(count);
      if (action !== "copy" || extra.length || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(offset)) {
        ctx.ui.notify("Usage: /codeblocks copy [n] (n must be a positive integer)", "warning");
        return;
      }
      if (!markdownParser) {
        ctx.ui.notify("pi-codeblocks: /codeblocks needs Pi 0.85.1 or later", "warning");
        return;
      }
      const blocks = lastReplyBlocks(ctx.sessionManager, slot, unwrapShell);
      if (blocks.length === 0) {
        ctx.ui.notify("pi-codeblocks: no code block in the last reply", "warning");
        return;
      }
      const text = blocks[offset - 1];
      if (text === undefined) {
        ctx.ui.notify(`pi-codeblocks: the last reply has ${blocks.length} code block(s)`, "warning");
        return;
      }
      attempt++;
      try {
        await writeClipboard(slot, text);
      } catch (error) {
        ctx.ui.notify(`pi-codeblocks: copy failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
      ctx.ui.notify(`Copied code block ${offset} of ${blocks.length}`, "info");
    },
  });

  const showLang = flag("PI_CODEBLOCKS_LANG", true);
  const bar = flag("PI_CODEBLOCKS_BAR", false);
  const ascii = flag("PI_CODEBLOCKS_ASCII", false);
  const copyEnabled = flag("PI_CODEBLOCKS_COPY", true);
  const unwrapShell = flag("PI_CODEBLOCKS_UNWRAP", true);
  const dash = ascii ? "-" : "─";
  const corners = ascii ? { top: "++", bottom: "++", wall: "|" } : { top: "╭╮", bottom: "╰╯", wall: "│" };
  // Reserve the longer label's cells without changing the right edge of the button.
  const copyTag = `${dash.repeat(COPY_GROWTH)} ${COPY_LABEL} `;
  // Keep the Copy button aligned even when the side-toggle label is shorter.
  const sidesTag = (hidden: boolean) =>
    `${dash.repeat(COPY_GROWTH)} ${(hidden ? BORDERED_LABEL : BORDERLESS_LABEL).padEnd(BORDER_LABEL_WIDTH)} ${COPY_LABEL} `;
  const fill = flag("PI_CODEBLOCKS_FILL", false);
  let background: (() => string | undefined) | undefined;
  let notifyCopyError: ((message: string) => void) | undefined;
  let registered = false;

  const blocksByOwner = new Map<MarkdownLike, RenderedBlock[]>();
  const blocksByLine = new Map<string, Set<RenderedBlock>>();

  const untrackOwner = (owner: MarkdownLike) => {
    const previous = blocksByOwner.get(owner);
    if (!previous) return;
    blocksByOwner.delete(owner);
    for (const block of previous) {
      for (const row of block.rows) {
        const set = blocksByLine.get(row.line);
        if (!set) continue;
        set.delete(block);
        if (set.size === 0) blocksByLine.delete(row.line);
      }
    }
  };

  const trackOwner = (owner: MarkdownLike, blocks: RenderedBlock[]) => {
    untrackOwner(owner);
    if (blocks.length === 0) return;
    while (blocksByOwner.size >= MAX_TRACKED_OWNERS) {
      const oldest = blocksByOwner.keys().next().value;
      if (!oldest) break;
      untrackOwner(oldest);
    }
    blocksByOwner.set(owner, blocks);
    for (const block of blocks) {
      for (const row of block.rows) {
        let set = blocksByLine.get(row.line);
        if (!set) {
          set = new Set();
          blocksByLine.set(row.line, set);
        }
        set.add(block);
      }
    }
  };

  const existing = proto[PATCH] as Slot | undefined;
  const slot: Slot = existing ?? { original: { token: originalToken, draw: originalDraw, mouse: originalMouse } };
  slot.clipboard = copyToClipboard;
  slot.screen = undefined;
  if (!existing) {
    // Keep the wrappers in place so reload cannot remove another extension's wrapper.
    proto[PATCH] = slot;
    proto.renderToken = function (...args) {
      return slot.handlers?.token?.apply(this, args) ?? slot.original.token.apply(this, args);
    };
    proto.render = function (width) {
      if (slot.handlers?.draw) return slot.handlers.draw.call(this, width);
      if (this[STATE]) {
        clearTimeout(this[STATE].timer);
        delete this[STATE];
        this.invalidate();
      }
      return slot.original.draw.call(this, width);
    };
    proto.handleMouse = function (event) {
      return slot.handlers?.click?.call(this, event) ?? slot.original.mouse?.call(this, event);
    };
  }

  const altProto = (tui.TuiAltScreen as unknown as { prototype?: AltScreenLike & Record<PropertyKey, unknown> } | undefined)?.prototype;
  let selectionSlot: SelectionSlot | undefined;
  if (altProto && typeof altProto.getActiveSelectionText === "function" &&
    typeof sliceByColumn === "function" && typeof stripTerminalSequences === "function" && (
    altProto[SELECTION_PATCH] || (Object.isExtensible(altProto) && Object.getOwnPropertyDescriptor(altProto, "getActiveSelectionText")?.writable)
  )) {
    const existingSelection = altProto[SELECTION_PATCH] as SelectionSlot | undefined;
    selectionSlot = existingSelection ?? { original: altProto.getActiveSelectionText };
    if (!existingSelection) {
      altProto[SELECTION_PATCH] = selectionSlot;
      altProto.getActiveSelectionText = function () {
        const activeSelection = selectionSlot?.handlers?.selection;
        return activeSelection ? activeSelection.call(this, selectionSlot!.original) : selectionSlot!.original.call(this);
      };
    }
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (fill) background = () => ctx.ui.theme.getBgAnsi?.("toolPendingBg");
    if (!copyEnabled || typeof tui.TuiAltScreen !== "function" || typeof pi.registerMarkdownTransformer !== "function") return;
    // A zero-row widget gives us Pi's live TUI reference without taking over the mouse.
    ctx.ui.setWidget(WIDGET, (screen) => {
      slot.screen = screen;
      return { render: () => [], invalidate() {} };
    }, { placement: "belowEditor" });
    registered = true;
    notifyCopyError = (message) => ctx.ui.notify(message, "error");
  });

  const handlers: Handlers = {};
  slot.handlers = handlers;
  if (selectionSlot) selectionSlot.handlers = handlers;
  const fullscreen = () => copyEnabled && slot.screen?.mode === "fullscreen";
  const redraw = () => {
    try {
      slot.screen?.requestRender();
    } catch {
      // Pi may have stopped the renderer while copying.
    }
  };

  handlers.token = function (token, width, next) {
    const theme = this.theme;
    if (token?.type !== "code" || typeof token.text !== "string" || !Number.isInteger(width) || width < MIN_WIDTH ||
      typeof theme?.codeBlock !== "function" || typeof theme.codeBlockBorder !== "function") return;
    const lang = clean(String(token.lang ?? "")).trim().split(/\s+/, 1)[0];
    const language = lang.toLowerCase();
    if (language === "mermaid") return;

    const code = clean(token.text);
    const isShell = isShellCopyLanguage(language);
    const active = scope?.owner === this ? scope.state : undefined;
    const index = active ? active.nextId++ : -1;
    const hiddenSides = !bar && active?.hiddenSides.has(index) === true;
    const borderless = bar || hiddenSides;
    let tag = "";
    if (active?.copying && width >= COPY_MIN_WIDTH && code.trim()) {
      active.ids.set(index, copyTextForBlock(code, language, unwrapShell));
      const controls = !bar && width >= SIDES_MIN_WIDTH ? sidesTag(hiddenSides) : copyTag;
      active.controls.set(index, controls);
      tag = codeMarker(index) + controls;
    }

    const inner = borderless ? width : width - 4;
    const rawLines = code.split("\n");
    const styledLines = highlightedLines(theme, code, language);
    const rows: string[] = [];
    for (let i = 0; i < styledLines.length; i++) {
      const wrapped = wrapTextWithAnsi(styledLines[i], inner);
      if (borderless && active) {
        const rawLine = rawLines[i] ?? "";
        let cursor = 0;
        for (let k = 0; k < wrapped.length; k++) {
          const piece = wrapped[k];
          const plain = clean(piece);
          let wrapSep: string | undefined;
          if (k === 0) {
            const found = rawLine.indexOf(plain);
            cursor = found >= 0 ? found + plain.length : plain.length;
          } else {
            const found = rawLine.indexOf(plain, cursor);
            if (found >= 0) {
              wrapSep = rawLine.slice(cursor, found);
              cursor = found + plain.length;
            } else {
              wrapSep = "";
            }
          }
          const rowId = active.nextRowId++;
          active.rowMetas.set(rowId, {
            blockId: index,
            shell: isShell,
            wrapSep,
            contentWidth: visibleWidth(piece),
          });
          rows.push(rowMarker(rowId) + piece);
        }
      } else {
        rows.push(...wrapped);
      }
    }
    const top = theme.codeBlockBorder(rule(showLang ? displayName(lang) : "", width, corners.top, dash, tag));
    const wall = borderless ? "" : theme.codeBlockBorder(corners.wall);
    const bottom = theme.codeBlockBorder(rule("", width, corners.bottom, dash));
    let lines = bar ? [top, ...rows] : hiddenSides ? [top, ...rows, bottom] : [
      top,
      ...rows.map((row) => `${wall} ${row}${" ".repeat(Math.max(0, inner - visibleWidth(row)))} ${wall}`),
      bottom,
    ];
    const bg = background?.();
    if (bg && bg !== "\x1b[49m") {
      lines = lines.map((line) => {
        const pad = " ".repeat(Math.max(0, width - visibleWidth(line)));
        return `${bg}${line.replace(/\x1b\[(?:0|49)?m/g, `$&${bg}`)}${pad}\x1b[49m`;
      });
    }
    if (next && next !== "space") lines.push("");
    return lines;
  };

  handlers.draw = function (width) {
    const enabled = fullscreen();
    let state = this[STATE];
    if (!state || state.handlers !== handlers || state.fullscreen !== enabled) {
      clearTimeout(state?.timer);
      this.invalidate();
      state = this[STATE] = {
        handlers, fullscreen: enabled, copying: enabled, ids: new Map(), controls: new Map(),
        rowMetas: new Map(), hiddenSides: new Set(), nextId: 0, nextRowId: 0, regions: [],
      };
    }
    // Stable block indexes let each toggle survive invalidation and terminal resizing.
    state.nextId = 0;
    state.nextRowId = 0;
    state.ids.clear();
    state.controls.clear();
    state.rowMetas.clear();
    const previous = scope;
    scope = { owner: this, state };
    let lines: string[];
    try {
      lines = slot.original.draw.call(this, width);
    } finally {
      scope = previous;
    }
    if (lines !== state.lines) {
      const copiedIndex = state.copied ? state.regions.indexOf(state.copied) : -1;
      const copiedText = state.copied?.text;
      const regions: CopyRegion[] = [];
      const seen = new Set<number>();
      const renderedByBlock = new Map<number, RenderedBlock>();
      for (let row = 0; row < lines.length; row++) {
        let line = lines[row];
        if (line.includes(MARKER_PREFIX)) {
          const match = line.matchAll(MARKER).next().value;
          if (match) {
            line = line.replace(MARKER, "");
            lines[row] = line;
            const id = Number(match[1]);
            const text = state.ids.get(id);
            const controls = state.controls.get(id);
            const offset = match.index;
            if (text !== undefined && controls !== undefined && line.startsWith(controls, offset)) {
              const col = visibleWidth(line.slice(0, offset)) + visibleWidth(controls) - COPY_LABEL.length - 1;
              const toggleCol = controls === copyTag ? undefined : col - BORDER_LABEL_WIDTH - 1;
              regions.push({ row, col, width: COPY_LABEL.length, offset, text, index: id, controls, toggleCol });
              seen.add(id);
            }
          }
        }
        if (line.includes(ROW_MARKER_PREFIX)) {
          const rowMatch = line.matchAll(ROW_MARKER).next().value;
          if (rowMatch) {
            const contentStartCol = visibleWidth(line.slice(0, rowMatch.index));
            line = line.replace(ROW_MARKER, "");
            lines[row] = line;
            const meta = state.rowMetas.get(Number(rowMatch[1]));
            if (meta) {
              let block = renderedByBlock.get(meta.blockId);
              if (!block) {
                block = { shell: meta.shell, rows: [] };
                renderedByBlock.set(meta.blockId, block);
              }
              block.rows.push({
                line: stripOsc133(line),
                contentStartCol,
                contentEndCol: contentStartCol + meta.contentWidth,
                wrapSep: meta.wrapSep,
              });
            }
          }
        }
      }
      for (const id of state.ids.keys()) if (!seen.has(id)) {
        state.ids.delete(id);
        state.controls.delete(id);
      }
      trackOwner(this, [...renderedByBlock.values()]);
      state.regions = regions;
      // A frame drawn again at another width keeps the feedback on the same block.
      const kept = copiedIndex >= 0 ? regions[copiedIndex] : undefined;
      state.copied = copiedText !== undefined && kept?.text === copiedText ? kept : undefined;
      if (!state.copied) clearTimeout(state.timer);
      state.lines = lines;
    }
    if (!state.copied) return lines;
    const { row, offset, controls } = state.copied;
    const line = lines[row];
    const feedback = lines.slice();
    feedback[row] = `${line.slice(0, offset)}${controls.slice(COPY_GROWTH).replace(COPY_LABEL, COPIED_LABEL)}${line.slice(offset + controls.length)}`;
    return feedback;
  };

  handlers.selection = function (original) {
    if (blocksByLine.size === 0 || !this.getSelectionBounds || !this.getSelectionColumns) {
      return original.call(this);
    }
    const selection = this.getSelectionBounds();
    if (!selection) return undefined;
    let sourceLines = this.previousScreen;
    if (selection.start.scrollView) {
      const box = findScrollViewBox(this.currentLayout, selection.start.scrollView);
      if (!box?.scrollContentLines) return original.call(this);
      sourceLines = box.scrollContentLines;
    }
    if (!sourceLines) return original.call(this);

    const rowMatches = new Map<number, { block: RenderedBlock; rowIndex: number; row: RenderedRow }>();
    for (let row = selection.start.row; row <= selection.end.row; row++) {
      if (rowMatches.has(row)) continue;
      const key = stripOsc133(sourceLines[row] ?? "");
      const candidates = blocksByLine.get(key);
      if (!candidates) continue;
      let matched = false;
      for (const block of candidates) {
        for (let k = 0; k < block.rows.length; k++) {
          if (block.rows[k].line !== key) continue;
          const blockStart = row - k;
          if (blockStart < 0 || blockStart + block.rows.length > sourceLines.length) continue;
          let fullMatch = true;
          for (let j = 0; j < block.rows.length; j++) {
            if (stripOsc133(sourceLines[blockStart + j] ?? "") !== block.rows[j].line) {
              fullMatch = false;
              break;
            }
          }
          if (!fullMatch) continue;
          for (let j = 0; j < block.rows.length; j++) {
            rowMatches.set(blockStart + j, { block, rowIndex: j, row: block.rows[j] });
          }
          matched = true;
          break;
        }
        if (matched) break;
      }
    }

    if (rowMatches.size === 0) return original.call(this);

    const lines: string[] = [];
    let prevColumns: { start: number; end: number } | undefined;
    let prevMatch: { block: RenderedBlock; rowIndex: number; row: RenderedRow } | undefined;
    let allShell = true;

    for (let row = selection.start.row; row <= selection.end.row; row++) {
      const rawLine = sourceLines[row] ?? "";
      const columns = this.getSelectionColumns(rawLine, row, selection);
      const match = rowMatches.get(row);
      if (!match?.block.shell) allShell = false;

      let sliceStart = columns.start;
      if (match && columns.start < match.row.contentStartCol && columns.end > match.row.contentStartCol) {
        sliceStart = match.row.contentStartCol;
      }
      const piece = stripTerminalSequences(
        sliceByColumn(rawLine, sliceStart, Math.max(0, columns.end - sliceStart), true),
      ).trimEnd();

      const isContinuation = match !== undefined &&
        prevMatch !== undefined &&
        match.block === prevMatch.block &&
        match.rowIndex === prevMatch.rowIndex + 1 &&
        match.row.wrapSep !== undefined &&
        prevColumns !== undefined &&
        prevColumns.end >= prevMatch.row.contentEndCol &&
        columns.start <= match.row.contentStartCol;

      if (isContinuation && lines.length > 0) {
        lines[lines.length - 1] += match.row.wrapSep + piece;
      } else {
        lines.push(piece);
      }

      prevColumns = columns;
      prevMatch = match;
    }

    let text = lines.join("\n");
    if (text.length === 0) return undefined;
    if (unwrapShell && allShell) text = unwrapShellCommands(text);
    return text.length === 0 ? undefined : text;
  };

  handlers.click = function (event) {
    const state = this[STATE];
    if (!fullscreen() || !state || state.handlers !== handlers) return;
    const toggle = sidesAt(state, event);
    if (toggle) {
      if (state.hiddenSides.has(toggle.index)) state.hiddenSides.delete(toggle.index);
      else state.hiddenSides.add(toggle.index);
      clearTimeout(state.timer);
      state.copied = undefined;
      this.invalidate();
      redraw();
      return { handled: true };
    }
    const region = copyAt(state, event);
    if (!region) return;
    const current = ++attempt;
    const stillVisible = () => current === attempt && slot.handlers === handlers && fullscreen() &&
      this[STATE] === state && state.regions.includes(region);
    void (async () => {
      try {
        await writeClipboard(slot, region.text);
      } catch (error) {
        if (stillVisible()) notifyCopyError?.(`pi-codeblocks: copy failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (!stillVisible()) return;
      clearTimeout(state.timer);
      state.copied = region;
      state.timer = setTimeout(() => {
        state.copied = undefined;
        if (slot.handlers === handlers && this[STATE] === state) redraw();
      }, COPIED_MS);
      state.timer.unref?.();
      redraw();
    })();
    return { handled: true };
  };

  pi.on("session_shutdown", (_event, ctx) => {
    if (slot.handlers !== handlers) return;
    slot.handlers = undefined;
    slot.screen = undefined;
    if (selectionSlot?.handlers === handlers) selectionSlot.handlers = undefined;
    blocksByOwner.clear();
    blocksByLine.clear();
    if (!registered) return;
    registered = false;
    try {
      ctx.ui.setWidget(WIDGET, undefined);
    } catch {
      // A reload retires this ctx before shutdown reaches it.
    }
  });
}
