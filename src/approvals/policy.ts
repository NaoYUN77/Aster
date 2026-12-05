import { isAbsolute, relative, resolve } from "node:path";
import type { ToolRecord } from "../tools.js";

export type ApprovalRuleId =
  | "destructive_shell"
  | "workspace_escape"
  | "external_write"
  | "subagent_write_escalation";

export type ApprovalCaller =
  | { readonly kind: "main"; readonly conversationId: string }
  | { readonly kind: "subagent"; readonly subagentId: string; readonly task: string };

export type ApprovalPolicyContext = {
  readonly workspace: string;
  readonly cwd?: string;
  readonly caller: ApprovalCaller;
  /** For sub-agents: whether this run holds workspace write authority. Defaults to true for main. */
  readonly workspaceWriteAllowed?: boolean;
};

export type ApprovalEvaluation =
  | { readonly sensitive: false }
  | {
      readonly sensitive: true;
      readonly rule: ApprovalRuleId;
      readonly reason: string;
      readonly categoryKey: string;
      readonly summary: string;
    };

const DESTRUCTIVE_SHELL_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /(?:^|[;&|(]\s*)rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\b/, label: "递归强制删除 (rm -rf)" },
  { pattern: /(?:^|[;&|(]\s*)rm\s+-[a-zA-Z]*r[a-zA-Z]*\s+(?:\/|~|\$HOME|\.\.)/, label: "跨目录递归删除" },
  { pattern: /\bgit\s+push\b[^\n;&|]*(?:--force(?:-with-lease)?|\s-f\b)/, label: "强制推送 (git push --force)" },
  { pattern: /\bgit\s+reset\s+--hard\b/, label: "强制重置工作区 (git reset --hard)" },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f[a-zA-Z]*d|\bgit\s+clean\s+-[a-zA-Z]*d[a-zA-Z]*f/, label: "强制清理未跟踪文件 (git clean -fd)" },
  { pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b/, label: "远程脚本管道执行" },
  { pattern: /(?:^|[;&|(]\s*)sudo\s+/, label: "提权执行 (sudo)" },
  { pattern: /\bchmod\s+(?:-R\s+)?777\b/, label: "全局开放权限 (chmod 777)" },
  { pattern: /(?:^|[;&|(]\s*)chown\s+/, label: "修改文件所有者 (chown)" },
  { pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|shutdown\b|reboot\b|halt\b|poweroff\b)/, label: "系统级破坏或重启命令" },
  { pattern: /\bRemove-Item\b[^\n;&|]*(?:-Recurse[^\n;&|]*-Force|-Force[^\n;&|]*-Recurse)/i, label: "递归强制删除 (Remove-Item -Recurse -Force)" },
  { pattern: /\b(?:del|erase)\s+\/[a-zA-Z]*s[a-zA-Z]*\b|\b(?:rd|rmdir)\s+\/[a-zA-Z]*s[a-zA-Z]*\b/i, label: "递归删除目录 (Windows)" },
  { pattern: /\bfind\b[^\n;&|]*-exec(?:dir)?\s+(?:sudo\s+)?(?:rm|shred|dd|mv|cp|chmod|chown|mkfs|tee|sed\b[^\n;&|]*-i)\b/, label: "find -exec 执行修改命令" },
];

const WORKSPACE_MUTATING_TOOLS = new Set(["write", "edit", "bash"]);
const FILE_WRITE_TOOLS = new Set(["write", "edit"]);
const BENIGN_REDIRECT_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "NUL", "nul"]);

// Only commands that cannot execute other programs or write files. `awk`/`env`/`sort`/`tree` are
// absent on purpose: awk programs can system()/redirect, env runs its operands, and output-file
// options live behind per-command guards below (sort -o, tree -o, rg --pre, ag --pager).
const READONLY_SHELL_COMMANDS = new Set([
  "cd", "ls", "ll", "dir", "pwd", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep",
  "stat", "file", "du", "df", "which", "where", "whoami", "id", "date", "uname", "printenv",
  "echo", "printf", "uniq", "cut", "tr", "jq", "realpath", "dirname",
  "basename", "readlink", "test", "[", "true", "false", "ps", "uptime",
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "describe",
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Prefixes that only wrap another command (`env F=x rm`, `timeout 5 rm`, `xargs rm`, `nice rm`,
 * `command rm`, …). Analysis strips them to reach the payload — otherwise every destructive
 * pattern and every write-command check can be evaded by a one-word prefix.
 */
const COMMAND_WRAPPERS = new Set([
  "env", "command", "nice", "nohup", "time", "stdbuf", "ionice", "timeout", "xargs",
  "watch", "chrt", "busybox",
]);

/** Privilege-escalation prefixes: unwrapped like wrappers, but never read-only themselves. */
const PRIVILEGED_WRAPPERS = new Set(["sudo", "doas", "su", "pkexec"]);

/** Wrapper options that consume the NEXT token as a value (`env -u NAME`, `sudo -u root`). */
const WRAPPER_VALUE_OPTS: Readonly<Record<string, readonly string[]>> = {
  env: ["-u", "-C", "-S", "--unset", "--chdir", "--split-string"],
  nice: ["-n", "--adjustment"],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  ionice: ["-c", "-n", "-p", "--class", "--classdata", "--pid"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  chrt: ["-p"],
  watch: ["-n", "--interval"],
  xargs: ["-d", "-e", "-E", "-I", "-J", "-L", "-n", "-P", "-s", "-R",
    "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars"],
  sudo: ["-u", "-g", "-h", "-p", "-r", "-t", "-T", "-C", "-U", "-D", "-R",
    "--user", "--group", "--host", "--prompt", "--role", "--type", "--login-class"],
  doas: ["-u", "-C"],
  time: ["-o", "--output", "-f", "--format"],
};

/** Wrappers followed by one positional operand before the payload (`timeout DURATION`, `chrt PRIO`). */
const WRAPPER_POSITIONAL_OPS = new Set(["timeout", "chrt"]);

/** Shells whose `-c`/`/c` argument is an inline script (`bash -c`, `pwsh -c`, `cmd /c`, `su -c`). */
const INLINE_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ash", "ksh", "pwsh", "powershell", "cmd", "su"]);

const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const INLINE_SCRIPT_CMD = /^(?:python3?|node|perl|ruby)$/;
const MAX_ANALYSIS_DEPTH = 3;

function extractStringField(args: unknown, keys: readonly string[]): string | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function stripQuotes(token: string): string {
  if (token.length >= 2 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))) {
    return token.slice(1, -1);
  }
  return token;
}

/** Split a shell string into top-level command segments on `&&`, `||`, `;`, `|`, `\n` outside quotes. */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      if (current.trim() !== "") segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      if (current.trim() !== "") segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === "|" && command[i - 1] !== ">") {
      if (current.trim() !== "") segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") segments.push(current.trim());
  return segments;
}

/** Tokenize a single shell command segment respecting single and double quotes. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

type SegmentAnalysis = {
  /** Tokens of the segment as written. */
  readonly tokens: readonly string[];
  /** Tokens after leading assignments and wrapper prefixes are stripped — the effective command. */
  readonly effective: readonly string[];
  /** KEY=VALUE assignments found at the head or inside an `env` wrapper (GIT_* side channels). */
  readonly assignments: readonly string[];
  /** A sudo/doas/su/pkexec prefix was seen while unwrapping. */
  readonly privileged: boolean;
  /** Option values a wrapper consumed (`time -o FILE`): dropped from tokens but still writes. */
  readonly wrapperOpts: readonly { readonly head: string; readonly opt: string; readonly value: string }[];
  /** Inline scripts that run their own shell: `sh -c …`, `eval …`, `find -exec …`, `su -c …`. */
  readonly nested: readonly string[];
};

/**
 * Skip one wrapper command's option surface and return the payload tokens.
 * Option values consumed here (`env -u NAME`, `sudo -u root`) never reach `effective`,
 * but they are recorded in `wrapperOpts` — `time -o FILE` writes even though `time` itself is a wrapper.
 */
function skipWrapperArgs(
  tokens: readonly string[],
  head: string,
  assignments: string[],
  wrapperOpts: { head: string; opt: string; value: string }[],
): string[] {
  const valueOpts = WRAPPER_VALUE_OPTS[head] ?? [];
  let j = 1;
  for (; j < tokens.length; j++) {
    const tok = tokens[j]!;
    if (tok === "--") { j++; break; }
    if (head === "env" && ASSIGNMENT.test(tok)) { assignments.push(tok); continue; }
    if (valueOpts.includes(tok)) {
      const value = tokens[j + 1];
      if (value !== undefined) wrapperOpts.push({ head, opt: tok, value });
      j++;
      continue;
    }
    if (tok.startsWith("-")) continue;
    break;
  }
  if (WRAPPER_POSITIONAL_OPS.has(head) && j < tokens.length) j++;
  return tokens.slice(j);
}

/** Analyze one command segment: strip env assignments + wrappers, collect inline scripts. */
function analyzeSegment(segment: string): SegmentAnalysis {
  const tokens = tokenizeSegment(segment);
  const assignments: string[] = [];
  let start = 0;
  while (start < tokens.length && ASSIGNMENT.test(tokens[start]!)) {
    assignments.push(tokens[start]!);
    start++;
  }
  let effective = tokens.slice(start);
  let privileged = false;
  const wrapperOpts: { head: string; opt: string; value: string }[] = [];
  for (let depth = 0; depth < 4; depth++) {
    const head = effective[0];
    if (head === undefined) break;
    const isPriv = PRIVILEGED_WRAPPERS.has(head);
    if (isPriv) privileged = true;
    else if (!COMMAND_WRAPPERS.has(head)) break;
    effective = skipWrapperArgs(effective, head, assignments, wrapperOpts);
  }
  const nested: string[] = [];
  const cmd = effective[0];
  if (cmd === "eval") {
    if (effective.length > 1) nested.push(effective.slice(1).join(" "));
  } else if (cmd !== undefined && INLINE_SHELLS.has(cmd)) {
    const flagIdx = effective.findIndex((tok, i) => i > 0 && (tok === "-c" || tok === "/c"));
    const script = flagIdx > 0 ? effective[flagIdx + 1] : undefined;
    if (script !== undefined) nested.push(script);
  } else if (cmd === "find") {
    for (let i = 1; i < effective.length; i++) {
      if (!FIND_EXEC_FLAGS.has(effective[i]!)) continue;
      const inner: string[] = [];
      for (let j = i + 1; j < effective.length; j++) {
        const arg = effective[j]!;
        if (arg === ";" || arg === "+") break;
        inner.push(arg);
      }
      if (inner.length > 0) nested.push(inner.join(" "));
    }
  }
  return { tokens, effective, assignments, privileged, wrapperOpts, nested };
}

/**
 * Quote-aware scan for output redirections (`>`, `>>`, `>|`, `2>`, `&>`) in one segment.
 * Unlike a regex pass, this sees `cmd>file` with no preceding space and skips `>` inside quotes.
 */
function redirectTargets(segment: string, targets: string[]): void {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const n = segment.length;
  for (let i = 0; i < n; i++) {
    const ch = segment[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote !== null) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch !== ">") continue;
    let j = i + 1;
    if (segment[j] === ">" || segment[j] === "|") j++;
    while (j < n && /\s/.test(segment[j]!)) j++;
    if (j >= n) { i = n; continue; }
    const open = segment[j]!;
    if (open === '"' || open === "'") {
      const end = segment.indexOf(open, j + 1);
      if (end === -1) { i = j; continue; }
      const val = segment.slice(j + 1, end).trim();
      if (val !== "" && !val.startsWith("&") && !BENIGN_REDIRECT_TARGETS.has(val)) targets.push(val);
      i = end;
      continue;
    }
    let end = j;
    while (end < n && !/[\s;&|()<>]/.test(segment[end]!)) end++;
    const val = segment.slice(j, end).trim();
    if (val !== "" && !val.startsWith("&") && !BENIGN_REDIRECT_TARGETS.has(val)) targets.push(val);
    i = end - 1;
  }
}

function collectWriteTargets(command: string, depth: number, targets: string[]): void {
  for (const segment of splitShellSegments(command)) {
    redirectTargets(segment, targets);
    const info = analyzeSegment(segment);
    // Wrapper options that carry a write destination: `time -o FILE` writes its report there.
    for (const opt of info.wrapperOpts) {
      if (opt.head === "time" && (opt.opt === "-o" || opt.opt === "--output") && !BENIGN_REDIRECT_TARGETS.has(opt.value)) {
        targets.push(opt.value);
      }
    }
    const tokens = info.effective;
    const cmd = tokens[0];
    if (cmd === "tee") {
      for (const tok of tokens.slice(1)) {
        if (tok.startsWith("-")) continue;
        if (!BENIGN_REDIRECT_TARGETS.has(tok)) targets.push(tok);
      }
    } else if (cmd === "cp" || cmd === "mv" || cmd === "install" || cmd === "ln" || cmd === "rsync" || cmd === "scp") {
      let explicitDir: string | undefined;
      const positionals: string[] = [];
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === "-t" && tokens[i + 1] !== undefined) {
          explicitDir = tokens[++i]!;
          continue;
        }
        if (tok.startsWith("--target-directory=")) {
          explicitDir = tok.slice("--target-directory=".length);
          continue;
        }
        if (tok.startsWith("-")) continue;
        positionals.push(tok);
      }
      if (explicitDir !== undefined) targets.push(explicitDir);
      else if (positionals.length >= 2) targets.push(positionals[positionals.length - 1]!);
    } else if (cmd === "touch" || cmd === "mkdir" || cmd === "truncate" || cmd === "rm") {
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (cmd === "truncate" && (tok === "-s" || tok === "--size")) {
          i++;
          continue;
        }
        if (tok.startsWith("-")) continue;
        targets.push(tok);
      }
    } else if (cmd === "dd") {
      for (const tok of tokens.slice(1)) {
        if (tok.startsWith("of=")) {
          const dest = tok.slice(3);
          if (dest !== "" && !BENIGN_REDIRECT_TARGETS.has(dest)) targets.push(dest);
        }
      }
    } else if (cmd === "sed") {
      const hasInPlace = tokens.some((tok) => tok === "-i" || tok.startsWith("-i") || tok === "--in-place");
      if (hasInPlace) {
        const positionals = tokens.slice(1).filter((tok) => !tok.startsWith("-"));
        // First positional is usually the sed script unless -e was used; check trailing file args.
        const fileArgs = tokens.includes("-e") ? positionals : positionals.slice(1);
        for (const file of fileArgs) targets.push(file);
      }
    } else if (cmd === "sort" || cmd === "tree") {
      // sort -o FILE, tree -o FILE (tree writes its listing there).
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === "-o" || tok === "--output") {
          const dest = tokens[++i];
          if (dest !== undefined && !BENIGN_REDIRECT_TARGETS.has(dest)) targets.push(dest);
          continue;
        }
        if (tok.startsWith("--output=")) {
          const dest = tok.slice("--output=".length);
          if (dest !== "" && !BENIGN_REDIRECT_TARGETS.has(dest)) targets.push(dest);
        }
      }
    } else if (cmd === "tar") {
      // tar -cf FILE … / tar cf FILE … create an archive at FILE.
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok.startsWith("--file=")) {
          const dest = tok.slice("--file=".length);
          if (tokens.some((t) => /^-?[a-zA-Z]*c/.test(t)) && dest !== "") targets.push(dest);
          continue;
        }
        if (/^-?[a-zA-Z]*c[a-zA-Z]*f/.test(tok) && tokens[i + 1] !== undefined) {
          targets.push(tokens[++i]!);
        }
      }
    } else if (cmd === "zip") {
      // zip [-flags] ARCHIVE files… — first positional is the archive being written.
      const archive = tokens.slice(1).find((tok) => !tok.startsWith("-"));
      if (archive !== undefined) targets.push(archive);
    } else if (cmd === "curl" || cmd === "wget") {
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === "-o" || tok === "-O" || tok === "--output" || tok === "--output-document") {
          const dest = tokens[++i];
          if (dest !== undefined && !BENIGN_REDIRECT_TARGETS.has(dest)) targets.push(dest);
          continue;
        }
        const inline = tok.match(/^--output(?:-document)?=(.+)$/);
        if (inline?.[1] !== undefined && !BENIGN_REDIRECT_TARGETS.has(inline[1])) targets.push(inline[1]);
      }
    } else if (cmd !== undefined && INLINE_SCRIPT_CMD.test(cmd) && /(?:write|open\(|Path\(|fs\.)/.test(segment)) {
      // Inline script one-liners writing to explicit external paths (e.g. python3 -c "open('/tmp/x','w')...").
      for (const match of segment.matchAll(/['"]((?:\/|\.\.[/\\]|~[/\\]|[a-zA-Z]:[/\\])[^'"]+)['"]/g)) {
        const p = match[1]?.trim();
        if (p && !BENIGN_REDIRECT_TARGETS.has(p)) targets.push(p);
      }
    }
    if (depth < MAX_ANALYSIS_DEPTH) {
      for (const script of info.nested) collectWriteTargets(script, depth + 1, targets);
    }
  }
}

/** Extract candidate destination file/directory paths written by a shell command. */
export function extractShellWriteTargets(command: string): string[] {
  const targets: string[] = [];
  collectWriteTargets(command, 0, targets);
  return targets.map(stripQuotes);
}

/** Destructive-rule label for a command, or null. Sees through wrappers and inline scripts. */
function destructiveLabel(command: string, depth = 0): string | null {
  for (const { pattern, label } of DESTRUCTIVE_SHELL_PATTERNS) {
    if (pattern.test(command)) return label;
  }
  if (depth >= MAX_ANALYSIS_DEPTH) return null;
  for (const segment of splitShellSegments(command)) {
    const info = analyzeSegment(segment);
    // The effective command text re-anchors `^`-bound patterns after wrappers are stripped:
    // `env -i rm -rf /` analyzes to `rm -rf /`.
    const effectiveText = info.effective.join(" ").trim();
    if (effectiveText !== "" && effectiveText !== segment.trim()) {
      for (const { pattern, label } of DESTRUCTIVE_SHELL_PATTERNS) {
        if (pattern.test(effectiveText)) return label;
      }
    }
    for (const script of info.nested) {
      const hit = destructiveLabel(script, depth + 1);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** True when a single `sed` command segment is strictly read-only (no in-place edit, file write, or command exec). */
function isSafeReadOnlySed(tokens: readonly string[]): boolean {
  const expressions: string[] = [];
  let explicitExpr = false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--") break;
    if (tok === "--in-place" || tok.startsWith("--in-place=")) return false;
    if (tok === "-f" || tok === "--file" || tok.startsWith("--file=")) return false;
    if (tok === "-e" || tok === "--expression") {
      explicitExpr = true;
      if (tokens[i + 1] !== undefined) expressions.push(tokens[++i]!);
      continue;
    }
    if (tok.startsWith("--expression=")) {
      explicitExpr = true;
      expressions.push(tok.slice("--expression=".length));
      continue;
    }
    if (tok.startsWith("-") && !tok.startsWith("--")) {
      // Short option cluster: reject `-i` (in-place) or `-f` (external script file).
      if (/[if]/.test(tok.slice(1))) return false;
      continue;
    }
    if (!explicitExpr && expressions.length === 0) {
      expressions.push(tok);
    }
  }
  for (const expr of expressions) {
    // Reject GNU sed `w`/`W` (write to file) and `e` (execute shell command) commands and s///e, s///w flags.
    if (/(?:^|[;\n}])\s*(?:(?:\d+|\$|\/(?:\\.|[^/])*\/)(?:\s*,\s*(?:\d+|\$|\+\d+|\/(?:\\.|[^/])*\/))?\s*!?\s*)?(?:[wW]\s+\S|e(?:\s|$|;))/.test(expr)) {
      return false;
    }
    if (/(?:^|[;\n}])\s*(?:(?:\d+|\$|\/(?:\\.|[^/])*\/)(?:\s*,\s*(?:\d+|\$|\+\d+|\/(?:\\.|[^/])*\/))?\s*!?\s*)?s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*[eEwW]/.test(expr)) {
      return false;
    }
  }
  return true;
}

const UNSAFE_FIND_FLAGS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"]);

/** Quote-aware check for process substitution `<(cmd)` / `>(cmd)`, which executes a command. */
function hasProcessSubstitution(text: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < text.length - 1; i++) {
    const ch = text[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote !== null) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if ((ch === "<" || ch === ">") && text[i + 1] === "(") return true;
  }
  return false;
}

/** True when a shell command is strictly composed of safe read-only operations (no writes/redirections). */
export function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "") return false;
  // Disallow command substitution or backticks.
  if (trimmed.includes("$(") || trimmed.includes("`")) return false;
  // Disallow any output redirection other than benign fd/null redirects like 2>/dev/null or 2>&1.
  const strippedBenign = trimmed
    .replace(/\b\d*>&\d+\b/g, "")
    .replace(/\b\d*&?>{1,2}\s*(?:\/dev\/null|\/dev\/stderr|\/dev\/stdout|NUL)\b/gi, "");
  if (/>/.test(strippedBenign)) return false;
  // Process substitution (<(cmd), >(cmd)) executes its payload — never read-only.
  if (hasProcessSubstitution(strippedBenign)) return false;

  const segments = splitShellSegments(strippedBenign);
  if (segments.length === 0) return false;

  for (const segment of segments) {
    const info = analyzeSegment(segment);
    // Privilege escalation is never read-only.
    if (info.privileged) return false;
    // A wrapper that writes (`time -o FILE`) is never read-only.
    if (info.wrapperOpts.some((opt) => opt.head === "time" && (opt.opt === "-o" || opt.opt === "--output"))) return false;
    // Inline scripts run their own parser: re-verify each recursively, then let the outer
    // command's own verdict stand (`sh`/`eval` are not in the read-only set anyway).
    for (const script of info.nested) {
      if (!isSafeReadOnlyShellCommand(script)) return false;
    }
    const tokens = info.effective;
    const cmd = tokens[0];
    if (cmd === undefined) return false;

    if (cmd === "find") {
      if (tokens.some((tok) => UNSAFE_FIND_FLAGS.has(tok))) return false;
      continue;
    }

    if (cmd === "sed") {
      if (!isSafeReadOnlySed(tokens)) return false;
      continue;
    }

    if (cmd === "git") {
      // GIT_EXTERNAL_DIFF / GIT_PAGER-style assignments hand execution to an arbitrary program.
      if (info.assignments.length > 0) return false;
      const sub = tokens[1];
      if (sub === undefined) return false;
      if (READONLY_GIT_SUBCOMMANDS.has(sub)) {
        // `git diff --output=FILE` (and --output FILE) is a write, not a read.
        if (tokens.some((tok) => tok === "--output" || tok.startsWith("--output="))) return false;
        continue;
      }
      if (sub === "branch" && !tokens.some((tok) => /^-[dDmM]$/.test(tok) || tok === "--delete" || tok === "--move")) {
        continue;
      }
      return false;
    }

    // Write-capable options on otherwise read-only tools.
    if (cmd === "sort") {
      if (tokens.some((tok) => tok === "-o" || tok.startsWith("--output") || tok.startsWith("--compress-program"))) return false;
      continue;
    }
    if (cmd === "tree") {
      if (tokens.some((tok) => tok === "-o" || tok.startsWith("--output"))) return false;
      continue;
    }
    if (cmd === "rg") {
      // rg --pre / --pre=COMMAND pipes every file through an arbitrary program.
      if (tokens.some((tok) => tok === "--pre" || tok.startsWith("--pre="))) return false;
      continue;
    }
    if (cmd === "ag") {
      // ag --pager="cmd" hands output to an arbitrary program.
      if (tokens.some((tok) => tok === "--pager" || tok.startsWith("--pager="))) return false;
      continue;
    }

    if (!READONLY_SHELL_COMMANDS.has(cmd)) return false;
  }

  return true;
}

/** resolve() memoization: isOutsideWorkspace runs per tool call against a tiny key space. */
const RESOLVE_CACHE_MAX = 256;
const resolveCache = new Map<string, string>();
function cachedResolve(base: string, target?: string): string {
  const key = target === undefined || target === "" ? base : `${base}\u0000${target}`;
  let out = resolveCache.get(key);
  if (out === undefined) {
    out = target === undefined ? resolve(base) : resolve(base, target);
    if (resolveCache.size >= RESOLVE_CACHE_MAX) resolveCache.clear();
    resolveCache.set(key, out);
  }
  return out;
}

/** True when `targetPath` resolves strictly outside `workspace`. */
export function isOutsideWorkspace(workspace: string, cwd: string | undefined, targetPath: string): boolean {
  const trimmed = targetPath.trim();
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\") || trimmed.startsWith("$HOME") || trimmed.startsWith("${HOME}")) {
    return true;
  }
  const root = cachedResolve(workspace);
  const base = cwd === undefined ? root : cachedResolve(cwd);
  const resolved = cachedResolve(base, trimmed);
  const rel = relative(root, resolved);
  return rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

/**
 * Deterministic host-enforced check for whether a tool call requires owner approval.
 * Read-only tools are never intercepted unless they fail another explicit host boundary.
 */
export function evaluateSensitiveOperation(
  toolName: string,
  args: unknown,
  record: Pick<ToolRecord, "source" | "authz">,
  context: ApprovalPolicyContext,
): ApprovalEvaluation {
  // 1. Destructive shell commands & shell workspace-escape writes (always checked first for bash).
  if (toolName === "bash") {
    const command = extractStringField(args, ["command", "cmd", "script"]);
    if (command !== undefined) {
      const label = destructiveLabel(command);
      if (label !== null) {
        return {
          sensitive: true,
          rule: "destructive_shell",
          reason: `命中危险 Shell 规则：${label}`,
          categoryKey: "bash:destructive_shell",
          summary: `bash: ${command.slice(0, 120)}`,
        };
      }
      for (const targetPath of extractShellWriteTargets(command)) {
        if (isOutsideWorkspace(context.workspace, context.cwd, targetPath)) {
          return {
            sensitive: true,
            rule: "workspace_escape",
            reason: `Shell 命令试图写入工作区 (${context.workspace}) 之外的路径：${targetPath}`,
            categoryKey: "bash:workspace_escape",
            summary: `bash -> ${targetPath}`,
          };
        }
      }
    }
  }

  // 2. Workspace escape on file write/edit tools.
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const targetPath = extractStringField(args, ["path", "file_path", "filePath", "target", "targetPath"]);
    if (targetPath !== undefined && isOutsideWorkspace(context.workspace, context.cwd, targetPath)) {
      return {
        sensitive: true,
        rule: "workspace_escape",
        reason: `目标路径越出允许的工作区 (${context.workspace})：${targetPath}`,
        categoryKey: `${toolName}:workspace_escape`,
        summary: `${toolName}: ${targetPath}`,
      };
    }
  }

  // 3. Sub-agent workspace write escalation (no workspace write authority / mutex).
  if (
    context.caller.kind === "subagent"
    && context.workspaceWriteAllowed === false
    && WORKSPACE_MUTATING_TOOLS.has(toolName)
  ) {
    // Allow strictly read-only shell commands (e.g. ls, cat, find, git status) without noisy prompts.
    const command = toolName === "bash" ? extractStringField(args, ["command", "cmd", "script"]) : undefined;
    if (toolName !== "bash" || command === undefined || !isSafeReadOnlyShellCommand(command)) {
      return {
        sensitive: true,
        rule: "subagent_write_escalation",
        reason: `Sub-agent (${context.caller.subagentId}) 未获得工作区写权限或写锁，尝试执行 ${toolName}`,
        categoryKey: `subagent:${toolName}:write_escalation`,
        summary: `${toolName} (subagent ${context.caller.subagentId})`,
      };
    }
  }

  // 4. Irreversible external write operations (MCP / plugin / connector write tools).
  if (
    record.authz === "write"
    && (record.source.kind !== "builtin" || toolName.startsWith("connector_"))
  ) {
    const sourceLabel = record.source.kind === "mcp"
      ? `mcp:${record.source.server}`
      : record.source.kind === "plugin"
        ? `plugin:${record.source.plugin}`
        : `builtin:${record.source.extension}`;
    return {
      sensitive: true,
      rule: "external_write",
      reason: `外部写操作需要审批 (${sourceLabel} / ${toolName})`,
      categoryKey: `external_write:${sourceLabel}:${toolName}`,
      summary: `${toolName} (${sourceLabel})`,
    };
  }

  return { sensitive: false };
}
