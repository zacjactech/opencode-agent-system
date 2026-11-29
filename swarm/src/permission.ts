/**
 * Permission policy for unattended swarm sessions.
 *
 * This module is the single security boundary for permission decisions. The
 * swarm manager, integration manager and CLI all import it, so shell commands
 * coming from a model, a plan file or a verification step face the same
 * allow-list and containment checks.
 */

import { realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import type { OpenCodeClient, PermissionRequest } from "./ocapi.ts";
import type { SwarmStore } from "./store.ts";
import { redactMessageContent } from "./iscp.ts";

export interface PermissionPolicy {
  /** Commands that may be auto-approved. */
  allow: RegExp[];
  /** Commands that must always be rejected. */
  deny: RegExp[];
}

// --- Finding #4: destructive git subcommands stay out of the allow list ---
// `git -C <dir> …` is the legitimate way to address another managed directory,
// so every deny rule must match with and without that prefix.
const GIT_PREFIX = String.raw`^git(?:\s+-C\s+\S+)?\s+`;
const GIT_DENY: RegExp[] = [
  new RegExp(`${GIT_PREFIX}stash\\s+(drop|clear)\\b`),
  new RegExp(`${GIT_PREFIX}remote\\s+(add|set-url|rm|remove|prune|update)\\b`),
  new RegExp(`${GIT_PREFIX}(branch\\s+-D|tag\\s+-d)\\b`),
  new RegExp(`${GIT_PREFIX}reset\\s+--hard\\b`),
  new RegExp(`${GIT_PREFIX}push\\b`),
  new RegExp(`${GIT_PREFIX}clean\\s+-f\\b`),
  // Network operations are outward-facing and must never run unattended.
  new RegExp(`${GIT_PREFIX}(fetch|pull|clone|submodule\\s+update)\\b`),
];

/**
 * Archive tools can materialise member paths that never appear in argv (tar
 * transforms, absolute names, directory/exclude/wildcard options, zip entry
 * names). Containment cannot inspect those members, so the whole family is
 * denied rather than pretending a read-only listing exception is safe.
 */
const ARCHIVE_COMMANDS = new Set([
  "tar", "gtar", "bsdtar",
  "unzip", "zip", "7z", "7za", "7zr",
  "gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "lzma", "unlzma",
  "zstd", "unzstd", "cpio", "ar", "jar",
]);
const ARCHIVE_DENY = new RegExp(
  `^\\s*(?:\\S*[/\\\\])?(?:${[...ARCHIVE_COMMANDS].join("|")})(?:\\s|$)`,
  "i",
);

/**
 * Package-manager invocations that are verification, not arbitrary execution.
 * `exec`, `dlx`, `run <arbitrary script>`, `dev`, `start` and `publish` are
 * deliberately absent: each can fetch or run code the policy never inspected.
 */
const SAFE_PM_SUBCOMMANDS = new Set([
  "install",
  "ci",
  "test",
  "lint",
  "typecheck",
  "type-check",
  "build",
  "check",
  "format",
  "verify",
]);

/** Named scripts that `pnpm|npm|yarn run <script>` may invoke. */
const SAFE_PM_SCRIPTS = new Set([
  "test",
  "typecheck",
  "type-check",
  "lint",
  "build",
  "check",
  "format",
  "verify",
]);

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = {
  // The allow list is the ONLY approval path for shell commands. Anything not
  // listed is rejected: an unattended session gets a deterministic deny and
  // reports a blocker, instead of silently running arbitrary commands.
  // These patterns are a readable index of the approved families; the
  // authoritative check is the argv-level `isApprovedShellCommand` below.
  allow: [
    /^(pnpm|npm|yarn)\s+(install|ci|test|lint|typecheck|type-check|build|check|format|verify|run)\b/,
    /^(node|tsc|python3?|pytest|go|cargo|make|eslint|prettier|biome|ruff|mypy|dotnet|swift|dart|flutter|tsx)\s+/,
    /^git\s+(status|diff|log|show|branch|rev-parse|ls-files|blame|stash|remote|describe|shortlog|ls-tree|cat-file)\b/,
    /^git\s+(add|commit|checkout|switch|merge|cherry-pick|revert|tag)\b/,
    /^git\s+-C\s+\S+\s+(status|diff|log|show|branch|rev-parse|ls-files|blame|stash|remote|describe|shortlog|ls-tree|cat-file|add|commit|checkout|switch|merge)\b/,
    /^(ls|cat|head|tail|wc|find|rg|grep|echo|printf|mkdir|touch|cp|mv|pwd|which|basename|dirname|realpath|sort|uniq|sed|awk|cut|file|stat|du)(\s|$)/,
    /^(test|true|false|date|uname|whoami|id|expr|jq)(\s|$)/,
    /^opencode-swarm\s+(iscp|status|report|models|doctor|recover)\b/,
  ],
  deny: [
    // Irreversible or outward-facing operations — never approved, whatever the
    // session asks for.
    /rm\s+-[a-zA-Z]*r/i,
    /git\s+reset\s+--hard/i,
    /git\s+push/i,
    /git\s+clean\s+-f/i,
    /\bsudo\s/i,
    /(curl|wget)[^|]*\|\s*(ba|z|k)?sh/i,
    /\bdd\s+if=/i,
    /mkfs/i,
    /chmod\s+-R\s+777/i,
    /:\(\)\s*\{/,
    /\b(shutdown|reboot|halt|poweroff)\b/,
    /\b(npm|pnpm|yarn)\s+publish\b/,
    // Archive creation/extraction can write outside every managed root through
    // member names and transform options that argv-only containment cannot see.
    ARCHIVE_DENY,
    // Package-manager escape hatches: these fetch or execute arbitrary code.
    /\b(npm|pnpm|yarn|npx)\s+(exec|dlx|run-script)\b/i,
    /\bopencode-swarm\s+iscp\s+(register|ack)\b/,
    ...GIT_DENY,
    // Secret-bearing environment files are protected by the global baseline
    // for the `edit` action; the gate must not reopen that category through
    // shell reads or redirection. `.env.example` stays writable.
    /(^|[\s;|&])(cat|head|tail|less|more|grep|rg|sed|awk|cp|mv|tee|source|\.)\s+[^\n;|&]*\.env(?!\.example\b)/i,
    /\.env(?!\.example\b)/i,
    /\btee\s+[^\n]*\.env(?!\.example\b)/i,
    /\bsource\s+[^\n]*\.env/i,
  ],
};

/**
 * Constructs checked independently of the allow list, so a permitted command
 * shape cannot be bent into something the allow list never intended.
 */
const RED_FLAGS: RegExp[] = [
  /\bsudo\s/i,
  /rm\s+-[a-zA-Z]*r/i,
  /\bgit\s+push\b/i,
  /(curl|wget)[^|]*\|\s*(ba|z|k)?sh/i,
  /\bdd\s+if=/i,
  /mkfs/i,
  /\bchmod\s+-R\b/i,
  /\b(npm|pnpm|yarn)\s+publish\b/,
  // Command / process substitution executes commands the allow list never sees.
  /\$\(/,
  /`/,
  /<\(/,
  />\(/,
  // A compound command hides later segments from the anchored allow list.
  /[\r\n]/,
  /[;&|]/,
  // Any `~` token can expand outside the managed roots (`~root`, `~/…`).
  /(^|[\s'"(=])~/,
  /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/,
  // Lowercase `-c` / `--config-env` can define an alias that executes code,
  // including the attached `--config-env=…` form. Uppercase `-C <dir>` is the
  // legitimate "run in directory" form.
  /\bgit\b[^\n]*\s(?:-c|--config-env)(?:\s|=|\b)/,
  // Allow-listed command families can otherwise shell out invisibly. The
  // interpreter/find/sed cases below are checked against tokenised argv so a
  // flag in any position cannot slip past an anchored prefix regex.
  /\bsystem\s*\(/,
];

/* Argv-level guards. RED_FLAGS catches shell syntax; these catch executable
 * behaviour hidden inside otherwise allow-listed command families. */

const INLINE_CODE_INTERPRETERS = new Set([
  "node",
  "nodejs",
  "ts-node",
  "tsx",
  "deno",
  "bun",
  "python",
  "python3",
  "ruby",
  "perl",
  "php",
  "swift",
  "sh",
  "bash",
  "zsh",
  "ksh",
  "dash",
  "awk",
  "gawk",
  "mawk",
  "env",
  "xargs",
  "nohup",
  "command",
  "builtin",
  "eval",
  "npx",
  "pnpm",
  "npm",
  "yarn",
]);

const INLINE_CODE_FLAGS = new Set([
  "-c",
  "-e",
  "-E",
  "-p",
  "-P",
  "-r",
  "-R",
  "-ce",
  "-ec",
  "--command",
  "--eval",
  "--exec",
  "--print",
  "--source",
  "--run",
]);

const FIND_EXECUTION_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprintf",
  "-fls",
]);

/** Tokens that separate a shell command into pieces; all are rejected earlier. */
const REDIRECTION = new Set([">", ">>", "<", "<<", "2>", "&>", "2>>"]);

/**
 * Minimal shell tokenizer for safety checks; never executes the command.
 * Redirection operators are emitted as their own tokens so `echo x>/tmp/y`
 * cannot hide a target inside the preceding word.
 */
export function parseShellArgv(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let started = false;

  const flush = (): void => {
    if (started || current) tokens.push(current);
    current = "";
    started = false;
  };

  // Inside double quotes POSIX shells preserve `\` before any character other
  // than `"`, `\`, `$`, `` ` `` or newline. Treating it as an escape would hide
  // sed's alternative-address delimiter (`\%regex%`) from the argv guards.
  const doubleQuoteEscape = new Set(['"', "\\", "$", "`", "\n"]);

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    const next = command[i + 1];
    if (escaped) {
      current += char;
      escaped = false;
      started = true;
      continue;
    }
    if (
      char === "\\" &&
      quote !== "'" &&
      (quote !== '"' || (next !== undefined && doubleQuoteEscape.has(next)))
    ) {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === ">" || char === "<") {
      flush();
      let operator = char;
      if (char === ">" && next === ">") {
        operator = ">>";
        i += 1;
      }
      if (char === "<" && next === "<") {
        operator = "<<";
        i += 1;
      }
      tokens.push(operator);
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    current += char;
    started = true;
  }
  flush();
  return tokens;
}

function baseName(token: string): string {
  const parts = token.split("/");
  return parts[parts.length - 1] ?? token;
}

/**
 * Inline-code / wrapper detection across *all* argv tokens. A token such as
 * `npm exec -- node -e …` used to pass because only argv[0] was inspected.
 */
function hasInlineCodeFlag(argv: string[]): boolean {
  const hasInterpreter = argv.some((token) => INLINE_CODE_INTERPRETERS.has(baseName(token)));
  if (!hasInterpreter) return false;
  return argv.slice(1).some((token) => {
    if (INLINE_CODE_FLAGS.has(token.replace(/=.*$/, ""))) return true;
    // getopt-style clusters (`node -pe`, `python3 -Bc`, `python3 -Oc`) can hide
    // an eval flag after a benign leading flag. Reject the whole cluster.
    if (!/^-[^-]/.test(token)) return false;
    const flags = token.slice(1).split("=")[0] ?? "";
    return [...flags].some((flag) => INLINE_CODE_FLAGS.has(`-${flag}`));
  });
}

/** Tokens that hand the following word to an unaudited executor. */
const EXEC_WRAPPERS = new Set(["exec", "dlx", "run-script", "--"]);
const EXEC_WRAPPER_INTERPRETERS = new Set([
  "npx", "npm", "pnpm", "yarn", "env", "xargs", "nohup", "command", "builtin", "eval",
]);

/**
 * Detect nested executors without treating ordinary flag *values* as commands.
 * A word like `node` in a commit message or an ISCP body is data; the same word
 * after `exec`, `dlx`, `--` or another wrapper is an unaudited execution path.
 */
function hasNestedExecutor(argv: string[]): boolean {
  for (let i = 1; i < argv.length; i += 1) {
    const name = baseName(argv[i] ?? "");
    if (!INLINE_CODE_INTERPRETERS.has(name)) continue;
    const previous = argv[i - 1] ?? "";
    if (argv.slice(0, i).includes("--")) return true;
    if (
      EXEC_WRAPPERS.has(previous) ||
      (EXEC_WRAPPER_INTERPRETERS.has(baseName(previous)) && INLINE_CODE_INTERPRETERS.has(baseName(previous)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Attached path-valued short options (`grep -f/tmp/p`, `sort -o/tmp/out`,
 * `tar -cf/tmp/a.tar`, `git -C/tmp/repo`) are rejected outright. A separate
 * operand is safe because the containment pass inspects it as its own token.
 */
function hasAttachedShortPathOption(argv: string[]): boolean {
  const command = baseName(argv[0] ?? "");
  const pattern = (() => {
    switch (command) {
      case "grep":
      case "awk":
      case "sed":
        return /^-[A-Za-z]*f[^\s-]/;
      case "cp":
      case "mv":
        return /^-[A-Za-z]*t[^\s-]/;
      case "sort":
        return /^-[A-Za-z]*o[^\s-]/;
      case "jq":
        return /^-[A-Za-z]*[fL][^\s-]/;
      case "tar":
        return /^-[A-Za-z]*[fCTX][^\s-]/;
      case "find":
        return /^-(?:fprint0|fprint|fprintf|fls)[^\s-]/;
      case "git":
        return /^-C[^\s-]/;
      default:
        return undefined;
    }
  })();
  return pattern ? argv.slice(1).some((token) => pattern.test(token)) : false;
}

function hasFindExecution(argv: string[]): boolean {
  if (baseName(argv[0] ?? "") !== "find") return false;
  return argv.some(
    (token) =>
      FIND_EXECUTION_FLAGS.has(token) ||
      /^-(?:exec|execdir|ok|okdir)=/.test(token),
  );
}

/** Detect GNU sed's `e` command and `s///e` flag, both of which execute code. */
const SED_NUMBER = String.raw`(?:\d+(?:~\d+)?|\$|[+~]\d+)`;
const SED_REGEX_A = String.raw`(?:\/(?:\\.|[^/])*\/[IM]*|\\([\s\S])(?:\\.|(?!\1).)*\1[IM]*)`;
const SED_REGEX_B = String.raw`(?:\/(?:\\.|[^/])*\/[IM]*|\\([\s\S])(?:\\.|(?!\2).)*\2[IM]*)`;
const SED_ADDRESS_A = `(?:${SED_NUMBER}|${SED_REGEX_A})`;
const SED_ADDRESS_B = `(?:${SED_NUMBER}|${SED_REGEX_B})`;
const SED_ADDRESSED_E = new RegExp(
  `(?:^|[;{}\\n])\\s*(?:${SED_ADDRESS_A}(?:,${SED_ADDRESS_B})?)?!?\\s*e\\b`,
);

function sedScriptExecutes(script: string): boolean {
  // GNU sed allows `e` with no address, a numeric/line address, a regex
  // address, a range, or negated addresses (`!`). All forms execute a shell.
  if (SED_ADDRESSED_E.test(script)) return true;
  // GNU sed accepts any single character (except newline/backslash) as the
  // `s` delimiter. Any `e` in the trailing flag string can execute the
  // replacement, including combined flags such as `ge`, `Ie` and `gIe`.
  return /s([^\\\n])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[^\s;{}]*e/.test(script);
}

/** Expand GNU sed's attached/equals options into plain token pairs. */
function normalizeSedOptions(argv: string[]): string[] {
  const out: string[] = [];
  for (const token of argv) {
    if (token.startsWith("--")) {
      // getopt_long accepts unique abbreviations: --e, --exp, --fil, etc.
      const equals = token.indexOf("=");
      const name = token.slice(2, equals >= 0 ? equals : undefined);
      const value = equals >= 0 ? token.slice(equals + 1) : undefined;
      if (name && "expression".startsWith(name)) {
        out.push("--expression");
        if (value !== undefined) out.push(value);
        continue;
      }
      if (name && "file".startsWith(name)) {
        out.push("--file");
        if (value !== undefined) out.push(value);
        continue;
      }
      out.push(token);
      continue;
    }
    if (/^-[^-]/.test(token)) {
      const flags = token.slice(1);
      for (let i = 0; i < flags.length; i += 1) {
        const flag = flags[i]!;
        out.push(`-${flag}`);
        // `-e` and `-f` take the rest of the cluster as their argument.
        if (flag === "e" || flag === "f") {
          const rest = flags.slice(i + 1);
          if (rest) out.push(rest);
          break;
        }
      }
      continue;
    }
    out.push(token);
  }
  return out;
}

function hasSedExecution(argv: string[]): boolean {
  const normalized = normalizeSedOptions(argv);
  if (baseName(normalized[0] ?? "") !== "sed") return false;

  for (let i = 1; i < normalized.length; i += 1) {
    const token = normalized[i] ?? "";
    if (token === "-e" || token === "--expression") {
      const script = normalized[i + 1];
      if (script === undefined || sedScriptExecutes(script)) return true;
      i += 1;
      continue;
    }
    // A script file is untrusted content too; fail closed rather than parse it.
    if (token === "-f" || token === "--file") return true;
    if (token.startsWith("-")) continue;
    return sedScriptExecutes(token);
  }
  return false;
}

/** Archive executables are denied outright; argv-only checks cannot see members. */
function hasArchiveCommand(argv: string[]): boolean {
  return ARCHIVE_COMMANDS.has(baseName(argv[0] ?? "").toLowerCase());
}

/** `-c` / `--config-env[=…]` can redefine git behaviour before any subcommand. */
function hasGitConfigOverride(argv: string[]): boolean {
  if (baseName(argv[0] ?? "") !== "git") return false;
  return argv.slice(1).some((token) =>
    token === "-c" ||
    /^-c[=\S]/.test(token) ||
    token === "--config-env" ||
    token.startsWith("--config-env="),
  );
}

function argvRiskVerdict(command: string): PermissionDecision | undefined {
  const argv = parseShellArgv(command);
  if (hasGitConfigOverride(argv)) {
    return { decision: "reject", reason: "git config overrides are not allowed in delegated commands" };
  }
  if (hasArchiveCommand(argv)) {
    return {
      decision: "reject",
      reason:
        "archive creation/extraction is not allowed for managed sessions; request an operator-approved policy extension " +
        "(tar aliases and long-option forms such as --xform, --transform, --absolute-names, --directory, --exclude and --wildcards included)",
    };
  }
  if (hasAttachedShortPathOption(argv)) {
    return { decision: "reject", reason: "attached path-valued short options are not allowed; use a separate operand" };
  }
  if (hasNestedExecutor(argv)) {
    return { decision: "reject", reason: "nested interpreter or package-manager wrapper is not allowed" };
  }
  if (hasInlineCodeFlag(argv)) {
    return { decision: "reject", reason: "inline interpreter code is not allowed in any flag position" };
  }
  if (hasFindExecution(argv)) {
    return { decision: "reject", reason: "find execution predicates (-exec/-execdir/-delete/-fprint) are not allowed" };
  }
  if (hasSedExecution(argv)) {
    return { decision: "reject", reason: "sed execution scripts (e command or s///e flag) are not allowed" };
  }
  return undefined;
}

/* ---------------------------------------------------------------------- */
/* Narrow verification allow-list                                          */
/* ---------------------------------------------------------------------- */

/** A conservative token shape: no shell metacharacters, spaces or `..`. */
function safeToken(token: string): boolean {
  return token.length > 0 && token.length <= 256 && /^[A-Za-z0-9_.:/@=+-]+$/.test(token) && token !== "--";
}

function allSafe(tokens: string[]): boolean {
  return tokens.every(safeToken);
}

function isSafePackageManagerArgs(args: string[]): boolean {
  const first = args[0];
  if (!first) return false;
  if (first === "run") {
    const script = args[1];
    return !!script && SAFE_PM_SCRIPTS.has(script) && allSafe(args.slice(2));
  }
  if (!SAFE_PM_SUBCOMMANDS.has(first)) return false;
  // Install/ci execute package lifecycle scripts; keep them bare.
  if (first === "install" || first === "ci") return args.length === 1;
  return allSafe(args.slice(1));
}

const SAFE_GIT_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "blame",
  "stash", "remote", "describe", "shortlog", "ls-tree", "cat-file",
  "add", "commit", "checkout", "switch", "merge", "cherry-pick", "revert", "tag",
]);

function isSafeGitArgs(args: string[]): boolean {
  const offset = args[0] === "-C" ? 2 : 0;
  if (args[0] === "-C" && !args[1]) return false;
  const subcommand = args[offset];
  return !!subcommand && SAFE_GIT_SUBCOMMANDS.has(subcommand) && allSafe(args.slice(offset + 1));
}

const SAFE_CLI_SUBCOMMANDS = new Set(["status", "report", "models", "doctor", "recover"]);
const SAFE_ISCP_SUBCOMMANDS = new Set(["discover", "send", "inbox", "pending", "conversations", "flush", "health"]);

function isSafeCliArgs(args: string[]): boolean {
  const first = args[0];
  if (first === "iscp") {
    const sub = args[1];
    return !!sub && SAFE_ISCP_SUBCOMMANDS.has(sub) && allSafe(args.slice(2));
  }
  return !!first && SAFE_CLI_SUBCOMMANDS.has(first) && allSafe(args.slice(1));
}

/**
 * Authoritative allow-list check. Each family names the exact verification
 * invocation shape; a broad `tool <anything>` pattern is never accepted.
 */
/**
 * Output redirection is allowed only when its target is a contained path; the
 * containment pass inspects the original argv separately. Input redirection is
 * deliberately not approved: reading an arbitrary file needs its own policy.
 */
function commandArgvWithoutOutputRedirections(argv: string[]): string[] | undefined {
  const filtered: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "<" || token === "<<") return undefined;
    if (token === ">" || token === ">>") {
      const target = argv[i + 1];
      if (!target || REDIRECTION.has(target)) return undefined;
      continue;
    }
    filtered.push(token);
  }
  return filtered;
}

export function isApprovedShellCommand(command: string): boolean {
  const parsed = parseShellArgv(command);
  const argv = commandArgvWithoutOutputRedirections(parsed);
  if (!argv || argv.length === 0) return false;
  const name = argv[0];
  const args = argv.slice(1);

  switch (name) {
    case "pnpm":
    case "npm":
    case "yarn":
      return isSafePackageManagerArgs(args);
    case "node":
    case "tsx":
      return args[0] === "--test" && allSafe(args.slice(1));
    case "tsc":
      return args[0] === "--noEmit" && allSafe(args.slice(1));
    case "python":
    case "python3":
      return (
        args[0] === "-m" &&
        (args[1] === "pytest" || args[1] === "unittest") &&
        allSafe(args.slice(2))
      );
    case "pytest":
      return allSafe(args);
    case "go":
      return (args[0] === "test" || args[0] === "vet") && allSafe(args.slice(1));
    case "cargo":
      return ["test", "check", "clippy", "fmt"].includes(args[0] ?? "") && allSafe(args.slice(1));
    case "make":
      return ["test", "check", "lint", "verify"].includes(args[0] ?? "") && args.length === 1;
    case "eslint":
    case "mypy":
      return allSafe(args);
    case "prettier":
      return args[0] === "--check" && allSafe(args.slice(1));
    case "biome":
    case "ruff":
      return args[0] === "check" && allSafe(args.slice(1));
    case "dotnet":
      return (args[0] === "test" || args[0] === "build") && allSafe(args.slice(1));
    case "swift":
    case "dart":
    case "flutter":
    case "composer":
      return args[0] === "test" && allSafe(args.slice(1));
    case "git":
      return isSafeGitArgs(args);
    case "ls":
    case "cat":
    case "head":
    case "tail":
    case "wc":
    case "find":
    case "rg":
    case "grep":
    case "echo":
    case "printf":
    case "mkdir":
    case "touch":
    case "cp":
    case "mv":
    case "pwd":
    case "which":
    case "basename":
    case "dirname":
    case "realpath":
    case "sort":
    case "uniq":
    case "sed":
    case "awk":
    case "cut":
    case "file":
    case "stat":
    case "du":
    case "test":
    case "date":
    case "uname":
    case "whoami":
    case "id":
    case "expr":
    case "jq":
      return allSafe(args);
    case "true":
    case "false":
      return args.length === 0;
    case "opencode-swarm":
      return isSafeCliArgs(args);
    default:
      return false;
  }
}

export interface PermissionDecision {
  decision: "once" | "reject";
  reason: string;
}

/**
 * Decide a pending permission request for an unattended swarm session.
 *
 * This is the security boundary for unattended execution: the global
 * permission baseline still asks, and this policy answers. It never widens the
 * global deny rules — `rm -rf`, `git reset --hard`, `git push` and `.env`
 * edits remain rejected regardless of what the session asks for.
 *
 * Shell commands are **allow-list only** and never compound: an unlisted
 * command, a chained command or a command with shell separators is rejected.
 */
export function evaluatePermission(
  request: { action: string; resources: string[] },
  policy: PermissionPolicy = DEFAULT_PERMISSION_POLICY,
  /** One working directory, or every directory this session may legitimately touch. */
  workdir?: string | string[],
  /**
   * Coordination roots derived from the configured state directory (plus the
   * project-specific store path). An empty list keeps the historical default
   * `.opencode-swarm` protection for direct callers.
   */
  coordinationDirs: string[] = [],
): PermissionDecision {
  const text = request.resources.join(" ");

  for (const pattern of policy.deny) {
    if (pattern.test(text)) {
      return { decision: "reject", reason: `denied by the policy baseline (${pattern})` };
    }
  }

  for (const flag of RED_FLAGS) {
    if (flag.test(text)) return { decision: "reject", reason: `risky construct (${flag})` };
  }

  const argvVerdict = argvRiskVerdict(text);
  if (argvVerdict) return argvVerdict;

  // Containment applies to every action, before any approval path. A session
  // works in a worktree but legitimately references the project root (and
  // vice versa), so a path is acceptable when it sits inside ANY known root.
  const roots = (Array.isArray(workdir) ? workdir : workdir ? [workdir] : []).filter(Boolean);
  if (roots.length > 0) {
    for (const resource of request.resources) {
      const verdict = resourcePathVerdict(resource, roots, request.action, coordinationDirs);
      if (verdict) return verdict;
    }
  }

  if (request.action === "shell") {
    if (isApprovedShellCommand(text) && policy.allow.some((p) => p.test(text))) {
      return { decision: "once", reason: "matches the approved command allow list" };
    }
    return {
      decision: "reject",
      reason: "command is not on the approved allow list; request a policy extension instead",
    };
  }

  return { decision: "once", reason: "within the working directory" };
}

/** Path fragments that are sensitive regardless of the state directory name. */
const SENSITIVE_COORDINATION_PATH =
  /(?:^|\/)iscp\/(?:registry|messages\.jsonl)(?:\/|$)|(?:^|\/)(?:state\.json|decisions\.jsonl|model-decisions\.jsonl|brief\.md)(?:\/|$)/;

/** Containment verdict for one resource, or undefined when acceptable. */
function resourcePathVerdict(
  resource: string,
  roots: string[],
  action: string,
  coordinationDirs: string[],
): PermissionDecision | undefined {
  if (!resource) return undefined;
  const looksLikePath =
    resource.startsWith("/") || resource.startsWith("~") || resource.includes("../") || resource.includes("..\\");
  if (!looksLikePath) {
    // A shell command may still embed paths inside its arguments.
    if (action === "shell") return shellPathVerdict(resource, roots, coordinationDirs);
    return nonShellPathVerdict(resource, roots, coordinationDirs);
  }
  if (resource.startsWith("~")) {
    return { decision: "reject", reason: `home-relative path is not allowed: ${resource}` };
  }
  if (/(^|[/\\])\.\.([/\\]|$)/.test(resource)) {
    return { decision: "reject", reason: `path traversal is not allowed: ${resource}` };
  }
  if (!pathContainedInAny(resource, roots)) {
    return { decision: "reject", reason: `path outside the working directories: ${roots.join(", ")}` };
  }
  return coordinationStateVerdict(resource, roots, action, coordinationDirs);
}

/**
 * Verify every path-like token of a shell command — relative or absolute,
 * including redirection targets, `@file` and `--flag=<path>` values — against
 * every managed root, with symlinks resolved.
 */
function shellPathVerdict(command: string, roots: string[], coordinationDirs: string[]): PermissionDecision | undefined {
  // All `~` forms are rejected earlier by RED_FLAGS; keep this defensive.
  if (/(^|[\s'"(=])~/.test(command)) {
    return { decision: "reject", reason: "home-relative path is not allowed" };
  }
  const argv = parseShellArgv(command);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (REDIRECTION.has(token) || token === "--") continue;
    // argv[0] is the executable name, not a path argument to inspect.
    if (i === 0) continue;
    const verdict = tokenPathVerdict(token, roots, "shell", coordinationDirs);
    if (verdict) return verdict;
  }
  return undefined;
}

/** Non-shell actions get the same containment, including relative paths. */
function nonShellPathVerdict(path: string, roots: string[], coordinationDirs: string[]): PermissionDecision | undefined {
  return tokenPathVerdict(path, roots, "edit", coordinationDirs);
}

/** Resolve one argv token as a path candidate and check containment. */
function tokenPathVerdict(
  token: string,
  roots: string[],
  action: string,
  coordinationDirs: string[],
): PermissionDecision | undefined {
  let candidate = token;
  // `@file` arguments and `--out=/path` / `--config /path` flag values are
  // paths even though the token does not start with `/`.
  if (candidate.startsWith("@")) candidate = candidate.slice(1);
  const equals = candidate.indexOf("=");
  if (candidate.startsWith("--") && equals > 2) candidate = candidate.slice(equals + 1);
  if (!candidate || candidate.startsWith("-")) return undefined;
  if (/(^|[/\\])\.\.([/\\]|$)/.test(candidate)) {
    return { decision: "reject", reason: `path traversal is not allowed: ${candidate}` };
  }
  if (candidate === "/" || candidate === ".") {
    return { decision: "reject", reason: "filesystem root is not an allowed target" };
  }
  const sensitive = sensitivePathVerdict(candidate);
  if (sensitive) return sensitive;
  // A relative token can resolve differently in each managed directory. Check
  // every candidate: a symlink planted in a secondary worktree must not hide
  // behind the same relative name being harmless in the primary root.
  const candidates = candidate.startsWith("/") ? [candidate] : roots.map((root) => resolve(root, candidate));
  for (const absolute of candidates) {
    if (!pathContainedInAny(absolute, roots)) {
      return { decision: "reject", reason: `references a path outside the working directories (${roots.join(", ")})` };
    }
  }
  for (const absolute of candidates) {
    const verdict = coordinationStateVerdict(absolute, roots, action, coordinationDirs);
    if (verdict) return verdict;
  }
  return undefined;
}

function sensitivePathVerdict(path: string): PermissionDecision | undefined {
  const normalized = path.replace(/\\/g, "/");
  if (SENSITIVE_COORDINATION_PATH.test(normalized) || SENSITIVE_COORDINATION_PATH.test(safeRealpath(path).replace(/\\/g, "/"))) {
    return { decision: "reject", reason: "access to coordination credentials or audit state is not allowed" };
  }
  return undefined;
}

/** Coordination state (ISCP tokens, audit state, briefs) is off-limits. */
function coordinationStateVerdict(
  path: string,
  roots: string[],
  action: string,
  coordinationDirs: string[],
): PermissionDecision | undefined {
  const sensitive = sensitivePathVerdict(path);
  if (sensitive) return sensitive;
  const resolved = safeRealpath(path);
  const stateDirs = coordinationDirs.length
    ? coordinationDirs
    : roots.map((root) => join(root, ".opencode-swarm"));
  for (const stateDir of stateDirs) {
    const state = safeRealpath(stateDir);
    if (resolved === state || resolved.startsWith(`${state}/`)) {
      // Agents still publish handoffs through edit; shell access to the
      // coordination tree is never needed for that.
      if (action === "shell") {
        return { decision: "reject", reason: "shell access to coordination state is not allowed" };
      }
      const relative = resolved === state ? "" : resolved.slice(state.length + 1);
      if (
        /(^|\/)iscp\//.test(relative) ||
        /(^|\/)registry\//.test(relative) ||
        /(^|\/)(state|decisions|model-decisions|messages|brief)(\.|$)/.test(relative)
      ) {
        return { decision: "reject", reason: "access to coordination credentials or audit state is not allowed" };
      }
    }
  }
  return undefined;
}

/**
 * Derive every coordination root this run manages. `store.stateDir` includes
 * the project id, so its parent is the configured state directory; that same
 * relative directory is applied to each worktree managed by the run.
 */
export function coordinationDirsFor(store: Pick<SwarmStore, "root" | "stateRoot" | "stateDir">, roots: string[]): string[] {
  const relativeStateDir = relative(store.root, store.stateRoot);
  const derived = relativeStateDir && !relativeStateDir.startsWith("..")
    ? roots.map((root) => resolve(root, relativeStateDir))
    : [];
  return [...new Set([store.stateRoot, store.stateDir, ...derived].map((p) => safeRealpath(p)))];
}

/** Contained in at least one of the known roots (project root, worktrees). */
export function pathContainedInAny(path: string, roots: string[]): boolean {
  return roots.some((root) => pathContained(path, root));
}

/**
 * True when `path` resolves inside `root`.
 *
 * Symlinks are resolved, so a link planted inside the working tree cannot
 * reach outside it, and a sibling directory sharing a name prefix (`/proj` vs
 * `/proj-evil`) does not count as contained.
 */
export function pathContained(path: string, root: string): boolean {
  if (/(^|[/\\])\.\.([/\\]|$)/.test(path)) return false;
  const resolvedRoot = safeRealpath(root);
  const resolved = safeRealpath(path);
  return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}/`);
}

/**
 * Resolve a caller-supplied path and fail unless it stays inside at least one
 * known root. Used at point of use by the CLI and the store, not only by the gate.
 */
export function assertContainedPath(path: string, roots: string[], label: string): string {
  if (/(^|[/\\])\.\.([/\\]|$)/.test(path)) {
    throw new Error(`${label} must not contain path traversal: ${path}`);
  }
  const absolute = resolve(path);
  if (!pathContainedInAny(absolute, roots)) {
    throw new Error(`${label} is outside the working directories (${roots.join(", ")}): ${absolute}`);
  }
  return absolute;
}

/** `realpath` that tolerates paths which do not exist yet. */
function safeRealpath(path: string): string {
  const absolute = path.startsWith("/") ? path : `/${path}`;
  try {
    return realpathSync(absolute);
  } catch {
    const segments = absolute.split("/").filter(Boolean);
    const rest: string[] = [];
    while (segments.length > 0) {
      const candidate = `/${segments.join("/")}`;
      try {
        return join(realpathSync(candidate), ...rest);
      } catch {
        const last = segments.pop();
        if (last === undefined) break;
        rest.unshift(last);
      }
    }
    return absolute;
  }
}

/**
 * Approves or rejects pending permission requests for sessions this control
 * plane owns, so an unattended swarm never stalls on a permission prompt — and
 * never answers for somebody else's session.
 */
export class PermissionGate {
  private readonly client: OpenCodeClient;
  private readonly store: SwarmStore;
  private readonly policy: PermissionPolicy;
  private readonly directories: () => string[];
  private readonly managedSessions: () => Set<string>;
  private readonly decided = new Set<string>();

  constructor(
    client: OpenCodeClient,
    store: SwarmStore,
    options: {
      policy?: PermissionPolicy;
      directories?: () => string[];
      managedSessions?: () => Set<string>;
    } = {},
  ) {
    this.client = client;
    this.store = store;
    this.policy = options.policy ?? DEFAULT_PERMISSION_POLICY;
    this.directories = options.directories ?? (() => []);
    this.managedSessions = options.managedSessions ?? (() => new Set());
  }

  /** Process pending requests for managed sessions. Returns the number decided. */
  async poll(): Promise<number> {
    const managed = this.managedSessions();
    const directories = this.directories();
    const seen = new Set<string>();
    let decided = 0;

    for (const directory of directories) {
      let requests: PermissionRequest[] = [];
      try {
        requests = await this.client.listPermissionRequests(directory);
      } catch {
        continue;
      }
      for (const request of requests) {
        if (!request?.id || seen.has(request.id) || this.decided.has(request.id)) continue;
        seen.add(request.id);
        // Fail closed: never answer for a session this control plane does not own.
        if (!managed.has(request.sessionID)) {
          this.decided.add(request.id);
          await this.store.logDecision({
            kind: "permission.skipped",
            requestID: request.id,
            sessionID: request.sessionID,
            reason: "session is not managed by this swarm run",
          });
          continue;
        }
        // Containment is evaluated against every directory this run manages
        // (project root plus each swarm worktree), with coordination roots
        // derived from the configured stateDir rather than a hard-coded name.
        const verdict = evaluatePermission(
          request,
          this.policy,
          directories,
          coordinationDirsFor(this.store, directories),
        );
        try {
          await this.client.replyPermission(request.sessionID, request.id, verdict.decision, verdict.reason);
          this.decided.add(request.id);
          decided += 1;
          await this.store.logDecision({
            kind: "permission.decided",
            requestID: request.id,
            sessionID: request.sessionID,
            action: request.action,
            resources: request.resources.map(redactSecrets),
            decision: verdict.decision,
            reason: redactSecrets(verdict.reason),
          });
        } catch {
          /* the request may have been answered elsewhere */
        }
      }
    }
    return decided;
  }
}

/** Strip secret-looking values from anything written to the audit log. */
export function redactSecrets(text: string): string {
  return redactMessageContent(text);
}
