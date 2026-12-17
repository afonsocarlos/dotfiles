// Adapted from YuGiMob/pi-git-commit 1.3.3 (MIT, see LICENSE).
// A guard for recognizable shell invocations, not a sandbox for arbitrary code.
const PREFIXES = new Set(["sudo", "env", "command", "nohup", "nice", "time", "exec", "builtin", "doas", "eval", "timeout", "runuser", "pkexec", "setsid", "ionice", "strace", "ltrace", "flock", "unshare", "nsenter", "setpriv", "fakeroot", "busybox", "stdbuf", "watch", "run0", "systemd-run", "xargs"]);
const CONTROL_KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "case", "select"]);

const queries = new Set([
  "blame", "cat-file", "check-attr", "check-ignore", "check-mailmap", "cherry",
  "count-objects", "describe", "diff", "diff-files", "diff-index", "diff-tree",
  "for-each-ref", "grep", "help", "log", "ls-files", "ls-remote", "ls-tree",
  "merge-base", "name-rev", "range-diff", "rev-list", "rev-parse", "shortlog",
  "show", "show-branch", "show-ref", "status", "version", "whatchanged",
]);

function readOnly(args: string[]): boolean {
  while (args.length) {
    if (args[0] === "-C" || args[0] === "--git-dir" || args[0] === "--work-tree") {
      args.splice(0, 2);
    } else if (/^--(no-pager|no-optional-locks|literal-pathspecs|no-replace-objects|git-dir=.+|work-tree=.+)$/.test(args[0])) {
      args.shift();
    } else break;
  }
  const cmd = args.shift();
  if (!cmd || cmd === "--version" || cmd === "--help") return true;
  // Some otherwise informational commands can write files.
  if (args.some(arg => /^--(out(?:p(?:u(?:t)?)?)?|open-files-in-pager|ext-diff|exec)(=|$)/.test(arg))) return false;
  if (queries.has(cmd)) return true;
  switch (cmd) {
    case "branch":
      return args.every(a => /^(-[arvl]+|--(list|all|remotes|verbose|show-current|merged|no-merged))$/.test(a));
    case "tag":
      return !args.length || (["-l", "--list"].includes(args[0]) && args.slice(1).every(a => !a.startsWith("-")));
    case "config":
      return ["--list", "-l", "--get", "--get-all", "--get-regexp", "get", "list"].includes(args[0])
        && args.slice(1).every(a => !a.startsWith("-"));
    case "remote": return !args.length || ["-v", "--verbose", "show", "get-url"].includes(args[0]);
    case "stash": return ["list", "show"].includes(args[0]);
    case "worktree": return args[0] === "list";
    case "submodule": return !args.length || args[0] === "status";
    case "reflog": return !args.length || args[0] === "show";
    case "symbolic-ref": return args.filter(a => !a.startsWith("-")).length === 1
      && args.every(a => !a.startsWith("-") || ["-q", "--short", "--quiet"].includes(a));
    default: return false; // Includes aliases and unknown subcommands.
  }
}

const stripSurrounding = (segment: string): string => segment.replace(/^[\s'"(){}!]+/, "").replace(/[\s'"()!}]+$/, "");
const stripQuotes = (value: string): string => value.trim().replace(/^['"]/, "").replace(/['"]$/, "");

const stripEnvAssignments = (segment: string): string => {
  let rest = segment;
  for (;;) {
    const match = rest.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:(?:[^'"\s])|(?:'[^']*')|(?:"[^"]*"))*(?:\s|$)/);
    if (!match) break;
    rest = rest.slice(match[0].length).trimStart();
    if (!rest) break;
  }
  return rest;
};

const stripDurations = (value: string): string => {
  let rest = value;
  for (;;) {
    const match = rest.match(/^\d+(?:\.\d+)?[a-z]*\s+/);
    if (!match) return rest;
    rest = rest.slice(match[0].length).trimStart();
  }
};

const stripPrefixes = (segment: string): string => {
  let rest = segment;
  for (;;) {
    rest = stripEnvAssignments(rest);
    if (!rest) break;
    const match = rest.match(/^(?:\S*\/)?([A-Za-z_][A-Za-z0-9_-]*)(?:\s|$)/);
    if (!match) break;
    const word = match[1].toLowerCase();
    if (!PREFIXES.has(word) && !CONTROL_KEYWORDS.has(word)) break;
    rest = stripDurations(rest.slice(match[0].length).trimStart());
    if (!rest) break;
    while (rest.startsWith("-")) {
      const flag = rest.match(/^(\S+)(?:\s|$)/);
      if (!flag) break;
      rest = stripDurations(rest.slice(flag[0].length).trimStart());
      if (!rest) break;
      if (rest.startsWith("-")) continue;
      const next = rest.match(/^([^\s-][^\s]*)(?:\s|$)/);
      if (!next) break;
      const nextWord = next[1].toLowerCase();
      if (/(^|[\\/])git(\.exe)?$/.test(nextWord) || PREFIXES.has(nextWord) || CONTROL_KEYWORDS.has(nextWord)) break;
      rest = stripDurations(rest.slice(next[0].length).trimStart());
    }
  }
  return rest;
};

export function blocksGit(command: string, depth = 0): boolean {
  if (depth > 4) return true;
  return command.replace(/\\\r?\n/g, "").split(/\n|;|\||&|`|\$\(|<\(|>\(/).some(segment => {
    const rest = stripSurrounding(stripPrefixes(stripSurrounding(segment.trim())));
    if (/^(?:\S*\/)?find\s/.test(rest)) {
      return [...rest.matchAll(/\s-(?:exec|ok)(?:dir)?\s+(.+?)(?=\s+\\?$|\s+\+|$)/g)]
        .some(match => blocksGit(match[1], depth + 1));
    }
    const shell = rest.match(/^(?:\S*[\\/])?(?:sh|bash|zsh|dash|ksh|ash|fish|su)\s+.*?-[a-z]*c\s+(.+)$/i)
      ?? rest.match(/^(?:pwsh|powershell)(?:\.exe)?\s+.*?-(?:command|c)\s+(.+)$/i);
    if (shell) return blocksGit(stripQuotes(shell[1]), depth + 1);
    const git = rest.match(/^(?:[^\s]*[\\/])?git(?:\.exe)?['"]?(?:\s+|$)(.*)$/i);
    if (!git) return false;
    const tokens = git[1].match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? [];
    return !readOnly(tokens.map(token => token.replace(/['"]/g, "")));
  });
}
