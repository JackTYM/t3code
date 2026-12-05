import * as Schema from "effect/Schema";

import { CODE_MODE_LIMITS as LIMITS } from "./limits.ts";

type ShellVerdict =
  | {
      readonly readOnly: true;
      /** Every argument that could name a file, for the caller's realpath containment check. */
      readonly paths: ReadonlyArray<string>;
      /**
       * A git command that reads the whole repository, history included, not the paths named. The
       * caller must see that the repository lies inside the workspace before it runs unasked.
       */
      readonly repoWide: boolean;
    }
  | { readonly readOnly: false; readonly reason: string };

type Operator = "&&" | "||" | ";" | "|";
type Piece =
  | { readonly kind: "word"; readonly text: string }
  | { readonly kind: "op"; readonly op: Operator }
  | { readonly kind: "redirect" };

// Thrown to leave the nested scanners at once; it never escapes `analyzeShellCommand`.
class Reject extends Schema.TaggedError<Reject>()("Reject", { reason: Schema.String }) {}
const isReject = Schema.is(Reject);
const reject = (reason: string): never => {
  throw new Reject({ reason });
};

// Controls, format characters (bidi, zero-width), line and paragraph separators and every
// non-ASCII space make a command read differently to the person than to the shell.
const FORBIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

const isSpace = (character: string) => character === " " || character === "\t";
const isWordBoundary = (character: string | undefined) =>
  character === undefined ||
  isSpace(character) ||
  character === ";" ||
  character === "&" ||
  character === "|";

// The only redirections accepted: neither names a file.
const NO_FILE_REDIRECTS = ["2>&1", "2>/dev/null"] as const;

const lex = (command: string): ReadonlyArray<Piece> => {
  for (const character of command) {
    if (isSpace(character)) continue;
    if (FORBIDDEN_CHARACTER.test(character))
      reject("control, invisible or non-ASCII space character");
  }
  const pieces: Array<Piece> = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) pieces.push({ kind: "word", text: word });
    word = "";
    inWord = false;
  };
  for (let index = 0; index < command.length;) {
    const character = command[index] as string;
    if (isSpace(character)) {
      endWord();
      index += 1;
      continue;
    }
    if (!inWord) {
      const redirect = NO_FILE_REDIRECTS.find(
        (candidate) =>
          command.startsWith(candidate, index) && isWordBoundary(command[index + candidate.length]),
      );
      if (redirect !== undefined) {
        pieces.push({ kind: "redirect" });
        index += redirect.length;
        continue;
      }
    }
    switch (character) {
      case "'": {
        const end = command.indexOf("'", index + 1);
        if (end === -1) reject("unterminated quote");
        const body = command.slice(index + 1, end);
        if (body.includes("\t")) reject("tab inside quotes");
        word += body;
        inWord = true;
        index = end + 1;
        continue;
      }
      case '"': {
        const end = command.indexOf('"', index + 1);
        if (end === -1) reject("unterminated quote");
        const body = command.slice(index + 1, end);
        if (/[$`\\\t]/.test(body)) reject("expansion or escape inside double quotes");
        word += body;
        inWord = true;
        index = end + 1;
        continue;
      }
      case "&": {
        if (command[index + 1] !== "&") reject("background job or redirection");
        endWord();
        pieces.push({ kind: "op", op: "&&" });
        index += 2;
        continue;
      }
      case "|": {
        endWord();
        if (command[index + 1] === "|") {
          pieces.push({ kind: "op", op: "||" });
          index += 2;
        } else if (command[index + 1] === "&") {
          reject("|& pipes stderr");
        } else {
          pieces.push({ kind: "op", op: "|" });
          index += 1;
        }
        continue;
      }
      case ";": {
        endWord();
        pieces.push({ kind: "op", op: ";" });
        index += 1;
        continue;
      }
      case "#":
        if (!inWord) reject("comment");
        break;
      case "~":
        if (!inWord || word.endsWith("=") || word.endsWith(":")) reject("tilde expansion");
        break;
      case "<":
      case ">":
      case "(":
      case ")":
      case "{":
      case "}":
      case "`":
      case "$":
      case "\\":
      case "*":
      case "?":
      case "[":
      case "]":
      case "!":
        reject(`shell syntax ${character}`);
    }
    word += character;
    inWord = true;
    index += 1;
  }
  endWord();
  return pieces;
};

const splitCommands = (pieces: ReadonlyArray<Piece>): Array<Array<string>> => {
  const commands: Array<Array<string>> = [];
  let current: Array<string> = [];
  for (const piece of pieces) {
    if (piece.kind === "word") {
      current.push(piece.text);
    } else if (piece.kind === "redirect") {
      if (current.length === 0) reject("redirect before a command");
    } else {
      if (current.length === 0) reject("empty command");
      commands.push(current);
      current = [];
    }
  }
  if (current.length === 0) reject("empty command");
  commands.push(current);
  return commands;
};

interface Spec {
  /** One-letter boolean flags, as in `-la`. */
  readonly short?: string;
  /** One-letter flags that take a value, attached or as the next word. */
  readonly shortValue?: string;
  readonly long?: ReadonlyArray<string>;
  /** `--name=value` or `--name value`; the pattern is the whole accepted value. */
  readonly longValue?: Readonly<Record<string, RegExp>>;
  /** Accepted values of `shortValue` flags; any text when absent. */
  readonly shortValuePattern?: Readonly<Record<string, RegExp>>;
  /** `-5`, as in `head -5`. */
  readonly numeric?: boolean;
  readonly maxPositional?: number;
  /** The first positional is a pattern, not a path (grep, rg), unless -e/--regexp gave one. */
  readonly patternFirst?: boolean;
  readonly patternFlags?: ReadonlyArray<string>;
  /** Flags after which there is no pattern, so every positional is a path (`rg --files DIR`). */
  readonly noPatternFlags?: ReadonlyArray<string>;
  /** Positionals are text, not file names (echo, tr, basename). */
  readonly textArguments?: boolean;
  /** Every argument is printed as it is and none is an option (echo); `-n` and `---` need no table. */
  readonly verbatimArguments?: boolean;
}

const NUMBER = /^\d{1,9}$/;
// `head -n -5` is every line but the last five.
const HEAD_COUNT = /^-?\d{1,9}$/;
const KEY_LIST = /^[\d,-]{1,40}$/;
const ONE_CHARACTER = /^.$/u;
const COLOR = /^(never|auto|always|ansi)$/;
const SHORT_TEXT = /^.{1,200}$/;
const TYPE_NAME = /^[A-Za-z0-9_+-]{1,40}$/;
const SORT_ORDER = /^(path|modified|accessed|created|none)$/;
const FROM_START = /^\+?\d{1,9}$/;

// No flag may follow links out of the workspace, name an output file or run a program.
const SPECS: Readonly<Record<string, Spec>> = {
  ls: {
    short: "aAlh1RdtrSFpisnCgokmxG",
    long: [
      "--all",
      "--almost-all",
      "--human-readable",
      "--recursive",
      "--directory",
      "--reverse",
      "--classify",
      "--inode",
      "--size",
      "--no-group",
    ],
    longValue: { "--color": COLOR },
  },
  cat: { short: "nbsETvAet" },
  head: {
    short: "qv",
    shortValue: "nc",
    shortValuePattern: { n: HEAD_COUNT, c: HEAD_COUNT },
    long: ["--quiet", "--verbose"],
    longValue: { "--lines": HEAD_COUNT, "--bytes": HEAD_COUNT },
    numeric: true,
  },
  // `-f` and `--follow` never end, so they would only run into the timeout.
  tail: {
    short: "qv",
    shortValue: "nc",
    shortValuePattern: { n: FROM_START, c: FROM_START },
    long: ["--quiet", "--verbose"],
    longValue: { "--lines": FROM_START, "--bytes": FROM_START },
    numeric: true,
  },
  wc: { short: "lwcmL", long: ["--lines", "--words", "--bytes", "--chars"] },
  pwd: { short: "LP", maxPositional: 0 },
  echo: { verbatimArguments: true },
  stat: {
    shortValue: "cf",
    longValue: { "--format": SHORT_TEXT, "--printf": SHORT_TEXT },
  },
  file: { short: "bihIN", long: ["--brief", "--mime", "--mime-type", "--mime-encoding"] },
  du: {
    short: "shacxk",
    shortValue: "d",
    shortValuePattern: { d: NUMBER },
    long: ["--summarize", "--human-readable", "--all", "--total", "--apparent-size"],
    longValue: { "--max-depth": NUMBER },
  },
  df: { short: "hkPTi", long: ["--human-readable"] },
  which: { short: "as", textArguments: true },
  basename: { short: "az", shortValue: "s", textArguments: true },
  dirname: { short: "z", textArguments: true },
  sort: {
    short: "rnufbdhVscimMg",
    shortValue: "kt",
    shortValuePattern: {
      k: /^\d+(\.\d+)?[bdfghiMnRrV]*(,\d+(\.\d+)?[bdfghiMnRrV]*)?$/,
      t: ONE_CHARACTER,
    },
    long: [
      "--reverse",
      "--numeric-sort",
      "--unique",
      "--ignore-case",
      "--version-sort",
      "--stable",
      "--human-numeric-sort",
    ],
  },
  // The second positional of uniq is an output file.
  uniq: {
    short: "cduiD",
    shortValue: "fsw",
    shortValuePattern: { f: NUMBER, s: NUMBER, w: NUMBER },
    maxPositional: 1,
  },
  cut: {
    short: "s",
    shortValue: "dfcb",
    shortValuePattern: { d: ONE_CHARACTER, f: KEY_LIST, c: KEY_LIST, b: KEY_LIST },
    long: ["--complement"],
  },
  tr: { short: "dscCt", textArguments: true, maxPositional: 2 },
  grep: {
    short: "rinvclLowxFEGHhsqIaz",
    shortValue: "eAmBC",
    shortValuePattern: { A: NUMBER, B: NUMBER, C: NUMBER, m: NUMBER },
    long: [
      "--recursive",
      "--ignore-case",
      "--line-number",
      "--invert-match",
      "--count",
      "--files-with-matches",
      "--files-without-match",
      "--only-matching",
      "--word-regexp",
      "--line-regexp",
      "--fixed-strings",
      "--extended-regexp",
      "--with-filename",
      "--no-filename",
      "--no-messages",
      "--quiet",
      "--text",
      "--null",
    ],
    longValue: {
      "--include": SHORT_TEXT,
      "--exclude": SHORT_TEXT,
      "--exclude-dir": SHORT_TEXT,
      "--color": COLOR,
      "--max-count": NUMBER,
      "--context": NUMBER,
      "--after-context": NUMBER,
      "--before-context": NUMBER,
      "--regexp": /^.*$/,
    },
    patternFirst: true,
    patternFlags: ["-e", "--regexp"],
  },
  // No --pre, -z or -L: they run a program, read archives or follow links out.
  rg: {
    short: "iswSvnNlcoFHhIuqxbpaUP0",
    shortValue: "eAmBCgtTjrMd",
    shortValuePattern: {
      A: NUMBER,
      B: NUMBER,
      C: NUMBER,
      m: NUMBER,
      j: NUMBER,
      M: NUMBER,
      d: NUMBER,
      t: TYPE_NAME,
      T: TYPE_NAME,
    },
    long: [
      "--files",
      "--files-with-matches",
      "--files-without-match",
      "--count",
      "--count-matches",
      "--no-heading",
      "--heading",
      "--line-number",
      "--no-line-number",
      "--column",
      "--hidden",
      "--no-ignore",
      "--no-ignore-vcs",
      "--no-ignore-parent",
      "--ignore-case",
      "--smart-case",
      "--case-sensitive",
      "--fixed-strings",
      "--word-regexp",
      "--line-regexp",
      "--invert-match",
      "--only-matching",
      "--stats",
      "--no-messages",
      "--text",
      "--binary",
      "--json",
      "--multiline",
      "--pcre2",
      "--null",
      "--no-filename",
      "--with-filename",
      "--trim",
      "--vimgrep",
      "--unrestricted",
      "--quiet",
      "--no-config",
      "--crlf",
      "--no-column",
      "--pretty",
      "--type-list",
      "--sort-files",
    ],
    longValue: {
      "--glob": SHORT_TEXT,
      "--iglob": SHORT_TEXT,
      "--type": TYPE_NAME,
      "--type-not": TYPE_NAME,
      "--max-count": NUMBER,
      "--after-context": NUMBER,
      "--before-context": NUMBER,
      "--context": NUMBER,
      "--regexp": /^.*$/,
      "--replace": /^.{0,200}$/,
      "--max-columns": NUMBER,
      "--max-depth": NUMBER,
      "--threads": NUMBER,
      "--color": COLOR,
      "--sort": SORT_ORDER,
      "--sortr": SORT_ORDER,
    },
    patternFirst: true,
    patternFlags: ["-e", "--regexp"],
    noPatternFlags: ["--files", "--type-list"],
  },
};

interface Checked {
  readonly paths: Array<string>;
  readonly repoWide?: boolean;
}

const checkWithSpec = (name: string, spec: Spec, args: ReadonlyArray<string>): Checked => {
  if (spec.verbatimArguments === true) return { paths: [] };
  const paths: Array<string> = [];
  const positionals: Array<string> = [];
  const seenFlags = new Set<string>();
  let havePatternFlag = false;
  let optionsEnded = false;
  const takeValue = (
    flag: string,
    attached: string | undefined,
    index: number,
    pattern: RegExp | undefined,
  ) => {
    const value = attached ?? args[index + 1];
    if (value === undefined) reject(`${name}: ${flag} needs a value`);
    if (pattern !== undefined && !pattern.test(value as string))
      reject(`${name}: value for ${flag}`);
    if (spec.patternFlags?.includes(flag)) havePatternFlag = true;
    return attached === undefined ? 1 : 0;
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (optionsEnded || arg === "-" || !arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const attached = equals === -1 ? undefined : arg.slice(equals + 1);
      seenFlags.add(flag);
      if (spec.long?.includes(flag)) {
        if (attached !== undefined) reject(`${name}: ${flag} takes no value`);
      } else if (spec.longValue !== undefined && Object.hasOwn(spec.longValue, flag)) {
        index += takeValue(flag, attached, index, spec.longValue[flag]);
      } else {
        reject(`${name}: unknown option ${flag}`);
      }
      continue;
    }
    if (spec.numeric === true && /^-\d+$/.test(arg)) continue;
    for (let at = 1; at < arg.length; at += 1) {
      const letter = arg[at] as string;
      if (spec.short?.includes(letter)) continue;
      if (spec.shortValue?.includes(letter)) {
        const rest = arg.slice(at + 1);
        index += takeValue(
          `-${letter}`,
          rest === "" ? undefined : rest,
          index,
          spec.shortValuePattern?.[letter],
        );
        break;
      }
      reject(`${name}: unknown option -${letter}`);
    }
  }
  if (spec.maxPositional !== undefined && positionals.length > spec.maxPositional) {
    reject(`${name}: too many arguments`);
  }
  if (spec.textArguments === true) return { paths };
  const noPattern = spec.noPatternFlags?.some((flag) => seenFlags.has(flag)) === true;
  positionals.forEach((value, position) => {
    if (position === 0 && spec.patternFirst === true && !havePatternFlag && !noPattern) return;
    paths.push(value);
  });
  // A search with no path walks the working folder, which the path check must then look at.
  if (spec.patternFirst === true && paths.length === 0) paths.push(".");
  return { paths };
};

const FIND_FLAGS = new Set([
  "-print",
  "-print0",
  "-prune",
  "-empty",
  "-readable",
  "-writable",
  "-executable",
  "-true",
  "-false",
  "-not",
  "-and",
  "-or",
  "-o",
  "-a",
  "-ls",
  "-depth",
  "-xdev",
  "-mount",
  "-nouser",
  "-nogroup",
]);
const FIND_TEXT_VALUE = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-type",
  "-xtype",
  "-maxdepth",
  "-mindepth",
  "-size",
  "-mtime",
  "-atime",
  "-ctime",
  "-mmin",
  "-amin",
  "-cmin",
  "-perm",
  "-user",
  "-group",
  "-uid",
  "-gid",
  "-lname",
  "-ilname",
  "-links",
  "-inum",
  "-regextype",
]);
const FIND_PATH_VALUE = new Set(["-newer", "-samefile"]);

// find runs programs (-exec, -ok), writes files (-fprint, -fls) and deletes, so only the
// tests and the zero-argument actions above are accepted.
const checkFind = (args: ReadonlyArray<string>): Checked => {
  const paths: Array<string> = [];
  let index = 0;
  while (
    index < args.length &&
    !(args[index] as string).startsWith("-") &&
    args[index] !== "!" &&
    args[index] !== "("
  ) {
    paths.push(args[index] as string);
    index += 1;
  }
  // find with no start path walks the working folder.
  if (paths.length === 0) paths.push(".");
  for (; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "(" || arg === ")" || arg === "!" || arg === "," || FIND_FLAGS.has(arg)) continue;
    if (FIND_TEXT_VALUE.has(arg) || FIND_PATH_VALUE.has(arg)) {
      const value = args[index + 1];
      if (value === undefined) reject(`find: ${arg} needs a value`);
      if (FIND_PATH_VALUE.has(arg)) paths.push(value as string);
      index += 1;
      continue;
    }
    reject(`find: option ${arg} is not on the read-only list`);
  }
  return { paths };
};

// Only printing a range of lines: any other sed script can write a file or run a command.
const SED_PRINT_SCRIPT = /^(\d{1,9}|\$)(,(\d{1,9}|\$))?p$/;

const checkSed = (args: ReadonlyArray<string>): Checked => {
  const paths: Array<string> = [];
  let script: string | undefined;
  let optionsEnded = false;
  for (const arg of args) {
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      if (arg === "-n" || arg === "--quiet" || arg === "--silent") continue;
      reject(`sed: option ${arg}`);
    }
    if (script === undefined) script = arg;
    else paths.push(arg);
  }
  if (script === undefined || !SED_PRINT_SCRIPT.test(script)) {
    reject("sed: only printing a range of lines is read-only");
  }
  return { paths };
};

// git accepts any unambiguous prefix of a long option (`--ext` is `--ext-diff`, which runs a
// program), so every option is matched whole against these tables and a denylist would leak.
const GIT_DIFF_OPTIONS = [
  "--stat",
  "--numstat",
  "--shortstat",
  "--name-only",
  "--name-status",
  "--summary",
  "--patch",
  "--no-patch",
  "--raw",
  "--color",
  "--no-color",
  "--word-diff",
  "--word-diff-regex",
  "--color-words",
  "--minimal",
  "--patience",
  "--histogram",
  "--diff-algorithm",
  "--ignore-space-change",
  "--ignore-all-space",
  "--ignore-space-at-eol",
  "--ignore-blank-lines",
  "--ignore-cr-at-eol",
  "--unified",
  "--abbrev",
  "--full-index",
  "--binary",
  "--no-renames",
  "--find-renames",
  "--find-copies",
  "--find-copies-harder",
  "--diff-filter",
  "--check",
  "--function-context",
  "--ignore-submodules",
  "--submodule",
  "--compact-summary",
  "--dirstat",
  "--inter-hunk-context",
  "--stat-width",
  "--stat-name-width",
  "--stat-count",
  "--src-prefix",
  "--dst-prefix",
  "--no-prefix",
  "--relative",
  "--text",
  "--pickaxe-all",
  "--pickaxe-regex",
  "--cc",
];
const GIT_LOG_OPTIONS = [
  "--oneline",
  "--graph",
  "--decorate",
  "--no-decorate",
  "--decorate-refs",
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--max-count",
  "--skip",
  "--since",
  "--until",
  "--after",
  "--before",
  "--author",
  "--committer",
  "--grep",
  "--regexp-ignore-case",
  "--extended-regexp",
  "--fixed-strings",
  "--all-match",
  "--invert-grep",
  "--format",
  "--pretty",
  "--abbrev-commit",
  "--no-abbrev-commit",
  "--date",
  "--relative-date",
  "--merges",
  "--no-merges",
  "--first-parent",
  "--reverse",
  "--topo-order",
  "--date-order",
  "--author-date-order",
  "--follow",
  "--source",
  "--left-right",
  "--cherry-pick",
  "--cherry-mark",
  "--cherry",
  "--boundary",
  "--ancestry-path",
  "--simplify-by-decoration",
  "--full-history",
  "--simplify-merges",
  "--sparse",
  "--dense",
  "--parents",
  "--children",
  "--left-only",
  "--right-only",
  "--walk-reflogs",
  "--notes",
  "--no-notes",
  "--use-mailmap",
  "--no-walk",
  "--do-walk",
  "--min-parents",
  "--max-parents",
  "--show-pulls",
];
const GIT_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  status: new Set([
    "--short",
    "--branch",
    "--porcelain",
    "--long",
    "--untracked-files",
    "--ignored",
    "--ignore-submodules",
    "--column",
    "--no-column",
    "--show-stash",
    "--ahead-behind",
    "--no-ahead-behind",
    "--renames",
    "--no-renames",
    "--find-renames",
  ]),
  diff: new Set([
    ...GIT_DIFF_OPTIONS,
    "--cached",
    "--staged",
    "--merge-base",
    "--exit-code",
    "--quiet",
  ]),
  log: new Set([...GIT_DIFF_OPTIONS, ...GIT_LOG_OPTIONS]),
  show: new Set([...GIT_DIFF_OPTIONS, ...GIT_LOG_OPTIONS]),
  "ls-files": new Set([
    "--cached",
    "--deleted",
    "--modified",
    "--others",
    "--ignored",
    "--stage",
    "--unmerged",
    "--killed",
    "--directory",
    "--no-empty-directory",
    "--exclude-standard",
    "--full-name",
    "--eol",
    "--deduplicate",
    "--abbrev",
    "--error-unmatch",
    "--exclude",
  ]),
};
// Letters that never take a value, per subcommand; `-p`/`-u` patches, `-s` and `-z` formatting.
const GIT_SHORT_CLUSTER: Readonly<Record<string, RegExp>> = {
  // No `v`: `git status -v` prints the staged diff of the whole repository.
  status: /^-[sbz]+$/,
  diff: /^-[pusbwazRW]+$/,
  log: /^-[pusbwazRWiEFgm]+$/,
  show: /^-[pusbwazRWiEFgm]+$/,
  "ls-files": /^-[cdmoiskuzvtf]+$/,
};
// Letters that take a number or text attached to them (`-U3`, `-M50%`, `-Sneedle`, `-n10`).
const GIT_SHORT_VALUE: Readonly<Record<string, RegExp>> = {
  status: /^-u(no|normal|all)$/,
  diff: /^-(U\d*|[MCB]\d*%?|l\d+|[SG].*|\d+)$/,
  log: /^-(U\d*|[MCB]\d*%?|l\d+|[SG].*|n\d*|\d+)$/,
  show: /^-(U\d*|[MCB]\d*%?|l\d+|[SG].*|n\d*|\d+)$/,
};
const GIT_REV_PARSE_FLAGS = new Set([
  "--show-toplevel",
  "--git-dir",
  "--absolute-git-dir",
  "--git-common-dir",
  "--abbrev-ref",
  "--verify",
  "--is-inside-work-tree",
  "--is-bare-repository",
  "--show-prefix",
  "--show-cdup",
  "-q",
  "--quiet",
  "--short",
  "--symbolic-full-name",
  "--symbolic",
]);
const GIT_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--list",
  "-l",
  "--show-current",
  "--no-color",
  "--color",
  "-i",
  "--ignore-case",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
]);
const GIT_BRANCH_ATTACHED =
  /^--(sort|format|abbrev|points-at|merged|no-merged|contains|no-contains|color)=[A-Za-z0-9_.,:/@%^~+-]{0,100}$/;

// What makes `git log` print file names or contents; without one it prints commit messages only.
const GIT_DIFF_OUTPUT = new Set([
  "--patch",
  "--stat",
  "--numstat",
  "--shortstat",
  "--name-only",
  "--name-status",
  "--summary",
  "--raw",
  "--dirstat",
  "--compact-summary",
  "--check",
  "--cc",
  "--word-diff",
  "--color-words",
  "--function-context",
  "--unified",
]);
const GIT_BRANCH_REVISION_FLAGS = new Set([
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
]);

const checkGit = (args: ReadonlyArray<string>): Checked => {
  let start = 0;
  let directory: string | undefined;
  for (;;) {
    if (args[start] === "--no-pager") {
      start += 1;
    } else if (args[start] === "-C" && directory === undefined && args[start + 1] !== undefined) {
      directory = args[start + 1];
      start += 2;
    } else {
      break;
    }
  }
  const sub = args[start];
  const known =
    sub !== undefined &&
    (Object.hasOwn(GIT_OPTIONS, sub) || sub === "branch" || sub === "rev-parse");
  if (!known) return reject("git: subcommand is not on the read-only list");
  const subcommand = sub;
  // What follows `-C dir` is relative to dir, so the check is given the spelling from the cwd.
  const paths: Array<string> = directory === undefined ? [] : [directory];
  let optionsEnded = false;
  let listing = false;
  let revisionExpected = false;
  let positionals = 0;
  let pathsAfterDashes = 0;
  let relative = false;
  let printsDiff = false;
  for (const arg of args.slice(start + 1)) {
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      revisionExpected = false;
      continue;
    }
    if (optionsEnded || arg === "-" || !arg.startsWith("-")) {
      // `rev:path` and `:(top)path` are read from the repository root, whatever the folder.
      if (arg.includes(":")) reject("git: a revision:path or pathspec magic can leave the folder");
      if (optionsEnded) pathsAfterDashes += 1;
      if (revisionExpected) revisionExpected = false;
      else positionals += 1;
      paths.push(directory === undefined ? arg : `${directory}/${arg}`);
      continue;
    }
    revisionExpected = false;
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (subcommand === "rev-parse") {
      if (
        !(
          GIT_REV_PARSE_FLAGS.has(name) &&
          (equals === -1 || /^--(short=\d{1,2}|abbrev-ref=(strict|loose))$/.test(arg))
        )
      ) {
        reject("git rev-parse: option");
      }
      continue;
    }
    if (subcommand === "branch") {
      if (GIT_BRANCH_FLAGS.has(arg)) {
        if (arg === "--list" || arg === "-l") listing = true;
        // `--merged main`: the next word is the revision, not a branch to create.
        revisionExpected = GIT_BRANCH_REVISION_FLAGS.has(arg);
        continue;
      }
      if (!GIT_BRANCH_ATTACHED.test(arg)) reject("git branch: option");
      continue;
    }
    if (arg.startsWith("--")) {
      if (!GIT_OPTIONS[subcommand]?.has(name)) reject(`git ${subcommand}: option ${name}`);
      // `--relative=<path>` would scope the output to a folder of the caller's choosing.
      if (name === "--relative") {
        if (equals !== -1) reject("git: --relative takes no value here");
        relative = true;
      }
      if (GIT_DIFF_OUTPUT.has(name)) printsDiff = true;
      continue;
    }
    const cluster = GIT_SHORT_CLUSTER[subcommand]?.test(arg) === true;
    if (!cluster && !GIT_SHORT_VALUE[subcommand]?.test(arg)) {
      reject(`git ${subcommand}: option ${arg}`);
    }
    if ((cluster && /[pu]/.test(arg)) || arg.startsWith("-U")) printsDiff = true;
  }
  // A branch name without --list creates the branch.
  if (subcommand === "branch" && positionals > 0 && !listing) {
    reject("git branch with names creates a branch");
  }
  const scoped = relative || pathsAfterDashes > 0;
  const readsContents =
    subcommand === "diff" || subcommand === "show" || (subcommand === "log" && printsDiff);
  return { paths, repoWide: readsContents && !scoped };
};

// `:` too, since `HEAD:../x` is a path in a revision spec.
const PATH_ESCAPE = /(^|[/:])\.\.(\/|$)/;
const ABSOLUTE = /^([/~]|[A-Za-z]:[\\/])/;

const checkPaths = (paths: ReadonlyArray<string>) => {
  for (const candidate of paths) {
    if (candidate === "") continue;
    if (ABSOLUTE.test(candidate)) reject("absolute path");
    if (PATH_ESCAPE.test(candidate)) reject("path leaves the folder");
  }
};

/**
 * Proves a command only reads, from its shape alone: a fixed grammar, a fixed program and flag
 * table, no expansion of any kind. Anything not proven is not read-only, so the caller asks.
 */
export const analyzeShellCommand = (command: string): ShellVerdict => {
  try {
    if (command.trim() === "") return { readOnly: false, reason: "empty" };
    if (command.length > LIMITS.bashReviewableMaxChars)
      return { readOnly: false, reason: "too long" };
    const commands = splitCommands(lex(command));
    if (commands.length > LIMITS.shellMaxSimpleCommands) reject("too many commands");
    const paths: Array<string> = [];
    let repoWide = false;
    for (const words of commands) {
      if (words.length > LIMITS.shellMaxWords) reject("too many words");
      const [program, ...args] = words as [string, ...Array<string>];
      let checked: Checked;
      if (program === "find") checked = checkFind(args);
      else if (program === "git") checked = checkGit(args);
      else if (program === "sed") checked = checkSed(args);
      else {
        const spec = Object.hasOwn(SPECS, program) ? SPECS[program] : undefined;
        if (spec === undefined) return reject(`${program} is not on the read-only list`);
        checked = checkWithSpec(program, spec, args);
      }
      checkPaths(checked.paths);
      paths.push(...checked.paths);
      repoWide ||= checked.repoWide === true;
    }
    if (paths.length > LIMITS.shellMaxPaths) reject("too many paths");
    return { readOnly: true, paths, repoWide };
  } catch (error) {
    if (isReject(error)) return { readOnly: false, reason: error.reason };
    throw error;
  }
};
