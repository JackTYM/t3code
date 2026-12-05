import { describe, expect, it } from "vite-plus/test";

import { analyzeShellCommand } from "./readOnlyShell.ts";

const pathsOf = (command: string) => {
  const verdict = analyzeShellCommand(command);
  return verdict.readOnly ? verdict.paths : `rejected: ${verdict.reason}`;
};

const isReadOnly = (command: string) => analyzeShellCommand(command).readOnly;

const expectRejected = (commands: ReadonlyArray<string>) => {
  expect(commands.filter(isReadOnly)).toEqual([]);
};

describe("analyzeShellCommand accepts", () => {
  it.each([
    "ls",
    "ls -la",
    "ls -lh --color=never src/a",
    "pwd",
    "echo hello world",
    "echo 'a;b|c'",
    "cat package.json",
    "cat -n a.ts b.ts",
    "head -20 a.ts",
    "head -n 20 a.ts",
    "head -n20 a.ts",
    "tail -n 5 a.log",
    "tail -n +5 a.log",
    "wc -l a.ts b.ts",
    "rg foo src",
    "rg -n 'foo bar' src/a.ts",
    "rg -i --glob '*.ts' foo",
    "rg -e foo -e bar src",
    "rg --files -g '!node_modules' src",
    "rg -- -weird src",
    "ls -- -file",
    "grep -rn foo src",
    "grep -rn --include='*.ts' foo src",
    "grep -n foo a.ts | head -5",
    "find . -name '*.ts' -not -path './node_modules/*'",
    "find src -type f -name '*.ts' -maxdepth 3",
    "find . -type f -newer a.ts",
    "find . '(' -name a -o -name b ')' -print0",
    "sort a.txt | uniq -c | sort -rn | head -20",
    "cut -d, -f1,3 data.csv",
    "cut -d ',' -f 1 a.csv",
    "tr 'a-z' 'A-Z'",
    "echo x | tr -d '\\n'",
    "basename a/b.ts .ts",
    "dirname a/b.ts",
    "stat -c %s a.ts",
    "file a.png",
    "file -b --mime-type a.png",
    "du -sh .",
    "du -sh src",
    "df -h",
    "which node",
    "uniq a.txt",
  ])("%s", (command) => {
    expect(isReadOnly(command)).toBe(true);
  });

  it.each([
    "git status",
    "git status --porcelain=v1 -b",
    "git status -sb",
    "git status -uno",
    "git diff",
    "git diff --stat HEAD~1",
    "git diff --cached --name-only",
    "git diff main..HEAD -- src/a.ts",
    "git diff -U5 --no-color",
    "git log --oneline -n 10",
    "git log --oneline -10",
    "git log --format='%h %s' -5",
    "git log --since='2 weeks ago' --author=jack",
    "git log -p --follow -- src/a.ts",
    "git log origin/main..HEAD",
    "git log -Sneedle --stat",
    "git show --stat --relative abc123",
    "git branch",
    "git branch -a",
    "git branch --list 'feat/*'",
    "git branch x --list",
    "git branch -vv",
    "git branch --show-current",
    "git branch --sort=-committerdate",
    "git rev-parse HEAD",
    "git rev-parse --show-toplevel",
    "git rev-parse --abbrev-ref HEAD",
    "git ls-files",
    "git ls-files src | head",
    "git --no-pager log -3",
  ])("%s", (command) => {
    expect(isReadOnly(command)).toBe(true);
  });

  it.each([
    "ls && pwd",
    "ls || echo none",
    "ls; pwd",
    "rg foo 2>&1 | head",
    "rg foo 2>/dev/null",
    "git status 2>&1",
    "echo 'it has $dollar and `tick` and > redirect'",
    'echo "quoted > text; && ok"',
    "rg 'a\\.b' src",
    "cat 'file with spaces.txt'",
    "cat café.txt",
    "ls\tsrc",
  ])("%s", (command) => {
    expect(isReadOnly(command)).toBe(true);
  });

  it("returns the arguments that could name a file, and only those", () => {
    expect(pathsOf("ls")).toEqual([]);
    expect(pathsOf("ls -la src")).toEqual(["src"]);
    expect(pathsOf("cat a b")).toEqual(["a", "b"]);
    expect(pathsOf("cat -n a.ts b.ts")).toEqual(["a.ts", "b.ts"]);
    expect(pathsOf("rg foo src")).toEqual(["src"]);
    expect(pathsOf("rg '/api/users' src")).toEqual(["src"]);
    expect(pathsOf("rg -e '/api' src")).toEqual(["src"]);
    expect(pathsOf("rg -i --glob '*.ts' foo")).toEqual(["."]);
    expect(pathsOf("find -name '*.ts'")).toEqual(["."]);
    expect(pathsOf("rg --files -g '!node_modules' src")).toEqual(["src"]);
    expect(pathsOf("grep -n foo a.ts | head -5")).toEqual(["a.ts"]);
    expect(pathsOf("find . -type f -newer a.ts")).toEqual([".", "a.ts"]);
    expect(pathsOf("cat 'file with spaces.txt'")).toEqual(["file with spaces.txt"]);
    expect(pathsOf("echo /etc/passwd")).toEqual([]);
    expect(pathsOf("git diff main..HEAD -- src/a.ts")).toEqual(["main..HEAD", "src/a.ts"]);
    expect(pathsOf("git log --grep=/etc/passwd")).toEqual([]);
    expect(pathsOf("ls && cat a")).toEqual(["a"]);
  });
});

describe("analyzeShellCommand accepts the common forms that used to ask", () => {
  it.each([
    'echo "--- a ---"',
    "echo -n hi",
    "echo -e 'a\\nb'",
    "sed -n 1,20p a.ts",
    "sed -n '$p' a.ts",
    "sed -n 5p a.ts | head -3",
    "head -n -5 a.ts",
    "head -c -100 a.ts",
    "git branch --merged main",
    "git branch --no-merged origin/main --list",
    "git branch --contains abc123 -a",
    "git -C src status",
    "git -C src log --oneline -5",
    "git -C src diff --stat -- a.ts",
  ])("%s", (command) => {
    expect(isReadOnly(command)).toBe(true);
  });

  it("checks the folder git is pointed at, and prefixes what follows it", () => {
    expect(pathsOf("git -C src diff --stat -- a.ts")).toEqual(["src", "src/a.ts"]);
    expectRejected(["git -C /x status", "git -C ../x status", "git -C src -C src status"]);
  });
});

describe("analyzeShellCommand marks the git commands that read the whole repository", () => {
  const repoWide = (command: string) => {
    const verdict = analyzeShellCommand(command);
    return verdict.readOnly ? verdict.repoWide : `rejected: ${verdict.reason}`;
  };

  it.each([
    "git diff",
    "git diff HEAD",
    "git diff --cached",
    "git diff main..HEAD",
    "git show",
    "git show --stat HEAD",
    "git log -p",
    "git log --stat -5",
    "git log --name-only",
    "git log -U3",
    "git --no-pager diff",
  ])("%s", (command) => {
    expect(repoWide(command)).toBe(true);
  });

  it.each([
    "git diff --relative",
    "git diff HEAD -- src",
    "git show --relative HEAD",
    "git show HEAD -- src/a.ts",
    "git log -p -- src/a.ts",
    "git log --oneline",
    "git log --oneline -10 --author=jack",
    "git log -Sneedle",
    "git status",
    "git branch",
    "git ls-files",
    "git rev-parse HEAD",
    "rg foo src",
  ])("%s is not", (command) => {
    expect(repoWide(command)).toBe(false);
  });

  it("refuses what reads from the repository root whatever the folder", () => {
    expectRejected([
      "git show HEAD:other/secret.txt",
      "git show :other/secret.txt",
      "git show HEAD:src/a.ts",
      "git diff HEAD -- :/other",
      "git diff -- ':(top)other'",
      "git log -- :/other",
      "git diff --relative=../other",
      "git diff --relative=src",
      "git status -v",
      "git status -vv",
      "git status --verbose",
    ]);
  });
});

describe("analyzeShellCommand rejects", () => {
  it("redirections", () => {
    expectRejected([
      "ls > out.txt",
      "ls >> out.txt",
      "ls 2> err.txt",
      "ls &> all.txt",
      "cat < a.ts",
      "cat <<EOF",
      "cat <<< hi",
      "ls >&2",
      "echo hi >/dev/null",
      "ls 2>&1 > x",
      "ls 2>&1x",
      "ls 3>&1",
      "ls 1>&2",
      "2>&1 ls",
    ]);
  });

  it("expansion and substitution", () => {
    expectRejected([
      "echo $(id)",
      "echo `id`",
      "echo $HOME",
      "echo ${HOME}",
      'echo "$(id)"',
      'echo "`id`"',
      'echo "$HOME"',
      "echo $'x'",
      'echo $"x"',
      "cat <(ls)",
      "ls >(cat)",
      "echo ~",
      "cat ~/.ssh/id_rsa",
      "ls ~root",
      "echo a=~",
      "echo a:~",
    ]);
  });

  it("assignments, wrappers and builtins that run something else", () => {
    expectRejected([
      "FOO=bar ls",
      "A=1 B=2 git status",
      "ls; FOO=1",
      "PATH=/tmp ls",
      "env ls",
      "export X=1",
      "cd src && ls",
      "cd src",
      "source x",
      ". ./x",
      "exec ls",
      "eval ls",
      "time ls",
      "command ls",
      "builtin ls",
      "nohup ls",
      "sudo ls",
    ]);
  });

  it("grouping, jobs and malformed operators", () => {
    expectRejected([
      "(ls)",
      "{ ls; }",
      "ls &",
      "ls & ls",
      "ls |& cat",
      "ls ;; ls",
      "ls &&",
      "&& ls",
      "; ls",
      "ls ||",
      "| ls",
      "ls ;",
      "ls; ;",
      "",
      "   ",
    ]);
  });

  it("newlines, invisible and look-alike characters, escapes", () => {
    expectRejected([
      "ls\nrm -rf x",
      "ls\rrm",
      "ls\u2028rm",
      "ls\u2029rm",
      "ls\u0085rm",
      "ls\u0000",
      "ls\u200brm",
      "ls\u202ersx",
      "ls\u00a0-la",
      "ls\u3000-la",
      "ls\u2003-la",
      "ls\ufeff",
      "ｌｓ",
      "ls\ud800",
      "ls \ue000",
      "ls\\ -la",
      "ls \\\n-la",
      "echo \\;",
      "echo a\\ b",
    ]);
  });

  it("globs, braces, history, comments and unterminated quotes", () => {
    expectRejected([
      "ls *",
      "cat *.ts",
      "ls ?",
      "ls [a]",
      "ls {a,b}",
      "echo {1..3}",
      "ls a{,b}",
      "echo !",
      "! ls",
      "ls !x",
      "!!",
      "echo # comment",
      "ls #x",
      "echo 'unterminated",
      'echo "unterminated',
      "echo 'a\tb'",
      'echo "a\tb"',
    ]);
  });

  it("programs that are not on the list, however they are spelled", () => {
    expectRejected([
      "/bin/ls",
      "./ls",
      "../ls",
      "ls/../ls",
      "bash -c ls",
      "sh -c ls",
      "xargs ls",
      "tee a",
      "ls | tee a",
      "ls | xargs cat",
      "ls | sh",
      "awk '{print}'",
      "awk 'BEGIN{system(\"id\")}'",
      "sed -i s/a/b/ a",
      "sed 's/a/b/e' a",
      "perl -e 1",
      "python -c 1",
      "node -e 1",
      "curl http://x",
      "wget x",
      "rm a",
      "mv a b",
      "cp a b",
      "touch a",
      "mkdir a",
      "chmod +x a",
      "dd if=a of=b",
      "ln -s a b",
      "kill 1",
      "env",
      "printenv",
      "date -s x",
      "hostname x",
      "jq . a",
      "less a",
      "man ls",
      "vim a",
      "open a",
      "make",
      "npm test",
      "tar xf a",
      "echo a | sh",
      "echo a; touch b",
      "ls && rm x",
      "ls || rm x",
      "ls | rm",
    ]);
  });

  it("names that are properties of every object", () => {
    expectRejected(["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf x"]);
  });

  it("flags that write, run a program or follow links out of the folder", () => {
    expectRejected([
      "find . -exec rm {} ;",
      "find . -exec rm '{}' ';'",
      "find . -execdir ls ';'",
      "find . -ok rm x ';'",
      "find . -okdir rm x ';'",
      "find . -delete",
      "find . -fprint out",
      "find . -fprint0 out",
      "find . -fprintf out x",
      "find . -fls out",
      "find . -L -name x",
      "find -L .",
      "find . -follow",
      "find . -name",
      "find . -printf x",
      "find . -quit",
      "rg --pre cat foo",
      "rg --pre=cat foo",
      "rg --pre-glob '*.x' foo",
      "rg -z foo",
      "rg --search-zip foo",
      "rg --hostname-bin x foo",
      "rg -L foo",
      "rg --follow foo",
      "rg -f pats foo",
      "rg --file pats foo",
      "rg --ignore-file x foo",
      "rg --config-path x",
      "rg --no-ignore-global --pre x foo",
      "rg --pr=cat foo",
      "rg --unknown foo",
      "grep -f pats a",
      "grep -R foo .",
      "grep --exclude-from=x foo a",
      "grep -P foo a",
      "sort -o out a",
      "sort -oout a",
      "sort --output=out a",
      "sort --out=out a",
      "sort --compress-program=sh a",
      "sort -T /tmp a",
      "sort --files0-from=x",
      "sort -ro out a",
      "sort -m a b -o c",
      "uniq a b",
      "uniq in out",
      "head -f a",
      "tail -f a",
      "tail -F a",
      "tail --follow a",
      "tail --pid=1 a",
      "wc --files0-from=x",
      "file -C",
      "file -m x a",
      "file -f x",
      "file --compile a",
      "stat -L a",
      "du -L a",
      "du --exclude-from=x",
      "ls -L",
      "ls -H",
      "ls --dereference",
      "echo x | tr a b c",
    ]);
  });

  it("paths that leave the workspace", () => {
    expectRejected([
      "ls /etc",
      "cat /etc/passwd",
      "cat ../x",
      "cat a/../../x",
      "cat ..",
      "cat a/..",
      "cat C:\\x",
      "cat C:/x",
      "cat ~",
      "head ../../x",
      "cat -- /etc/passwd",
      "cat -- ../x",
      "rg --files /etc",
      "rg --files ../..",
      "rg --type-list /etc",
      "rg foo /etc",
      "rg foo ../x",
      "rg foo ~/x",
      "grep foo /etc/passwd",
      "grep -r foo ..",
      "find / -name x",
      "find ../x",
      "find . -newer /etc/passwd",
      "find . -samefile /etc/passwd",
      "git show HEAD:../x",
      "git diff -- /etc/passwd",
    ]);
  });

  it("git options that run a program, write a file or reach another repository", () => {
    expectRejected([
      "git -c core.pager=sh log",
      "git -c core.fsmonitor=x status",
      "git --git-dir=/x log",
      "git --work-tree=/x status",
      "git -C /x status",
      "git -C .. status",
      "git --exec-path=/x log",
      "git --paginate log",
      "git -p log",
      "git --no-pager -c x=y log",
      "git --config-env=a=b log",
      "git diff --output=out",
      "git log --output=out",
      "git show --output out HEAD",
      "git diff --out=out",
      "git diff --ext-diff",
      "git diff --ext",
      "git diff --ext-",
      "git diff --no-index a b",
      "git diff --no-ex",
      "git log --textconv",
      "git show --textconv HEAD:a",
      "git diff -O orderfile",
      "git diff -Oorderfile",
      "git log --open-files-in-pager",
      "git log --exec-path",
      "git log --upload-pack=x",
      "git log --show-signature",
      "git log --exe",
      "git log --git-dir=x",
      "git ls-files --exclude-from=x",
      "git ls-files -X x",
      "git status --pager",
      "git diff --unknown",
    ]);
  });

  it("git subcommands that change anything or are not listed", () => {
    expectRejected([
      "git push",
      "git commit -m x",
      "git add .",
      "git checkout .",
      "git reset --hard",
      "git clean -fd",
      "git stash",
      "git stash list",
      "git config --get user.name",
      "git remote -v",
      "git fetch",
      "git pull",
      "git merge x",
      "git rebase x",
      "git tag x",
      "git tag",
      "git grep foo",
      "git blame a",
      "git apply x",
      "git am x",
      "git gc",
      "git filter-branch",
      "git worktree list",
      "git submodule update",
      "git archive HEAD",
      "git bundle",
      "git",
      "git --no-pager",
      "git status && git push",
      "git log; git push",
      "echo x | git status --output=a",
    ]);
  });

  it("every git branch form that creates, deletes, renames or configures", () => {
    expectRejected([
      "git branch x",
      "git branch -d x",
      "git branch -D x",
      "git branch -m a b",
      "git branch -M a b",
      "git branch -c a b",
      "git branch --delete x",
      "git branch --set-upstream-to=origin/x",
      "git branch -u origin/x",
      "git branch --unset-upstream",
      "git branch -f x HEAD",
      "git branch --edit-description",
      "git branch --track x",
      "git branch -t x",
      "git branch --force x HEAD",
      "git branch --list --delete x",
      "git branch --create-reflog x",
      "git branch --contains abc --delete",
      "git rev-parse --git-path x",
      "git rev-parse --resolve-git-dir=x",
      "git rev-parse --local-env-vars",
      "git rev-parse --sq-quote x",
    ]);
  });

  it("commands over the limits", () => {
    expect(analyzeShellCommand(`ls ${"a".repeat(4_000)}`).readOnly).toBe(false);
    expect(isReadOnly(Array.from({ length: 24 }, () => "ls").join(" && "))).toBe(true);
    expect(isReadOnly(Array.from({ length: 25 }, () => "ls").join(" && "))).toBe(false);
    expect(isReadOnly(`ls ${Array.from({ length: 63 }, (_, i) => `f${i}`).join(" ")}`)).toBe(true);
    expect(isReadOnly(`ls ${Array.from({ length: 64 }, (_, i) => `f${i}`).join(" ")}`)).toBe(false);
    expect(isReadOnly(`cat ${Array.from({ length: 65 }, (_, i) => `f${i}`).join(" ")}`)).toBe(
      false,
    );
  });
});

// A seeded fuzz: whatever the analyzer accepts must have no shell syntax outside quotes.
describe("analyzeShellCommand never accepts shell syntax", () => {
  const FRAGMENTS = [
    "ls",
    " ",
    "'",
    '"',
    ";",
    "&",
    "|",
    "<",
    ">",
    "$",
    "`",
    "\\",
    "*",
    "?",
    "[",
    "]",
    "{",
    "}",
    "(",
    ")",
    "~",
    "!",
    "#",
    "=",
    "-",
    "a",
    "/",
    "..",
    "\n",
    "\u00a0",
    "2>&1",
    "git",
    "status",
    "rg",
    "--pre",
    "find",
    "-exec",
    "cat",
    "é",
  ];

  it("over 60000 random strings", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const suspicious: Array<string> = [];
    let accepted = 0;
    for (let round = 0; round < 60_000; round += 1) {
      let candidate = "";
      const count = 1 + Math.floor(next() * 12);
      for (let at = 0; at < count; at += 1) {
        candidate += FRAGMENTS[Math.floor(next() * FRAGMENTS.length)];
      }
      if (!isReadOnly(candidate)) continue;
      accepted += 1;
      const bare = candidate
        .replace(/'[^']*'/g, "''")
        .replace(/"[^"]*"/g, '""')
        .replace(/2>&1/g, "")
        .replace(/&&|\|\||;|\|/g, " ");
      if (/[<>$`\\*?[\]{}()!&\n]/.test(bare) || /(^|\s)[#~]/.test(bare)) suspicious.push(candidate);
    }
    expect(suspicious).toEqual([]);
    expect(accepted).toBeGreaterThan(0);
  });
});
