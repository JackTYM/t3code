# Code Mode permissions

Code Mode gives Claude one MCP tool, `execute_script`, and turns its built-in file and shell tools off, except Read for PDFs. User guide: [Code Mode](../user/providers-claude.md#code-mode-experimental). This page records why the permission design is shaped the way it is.

## Enforcement lives in the `tool.before` hook, not in Claude's permission system

`allowedTools` pre-approves every `mcp__t3-code__*` tool, so Claude never prompts for `execute_script` or for anything inside it, and neither `canUseTool` nor the CLI ever sees an inner call. The decision for each inner call is therefore made by T3, in the interpreter's `tool.before` hook, and it asks the person through the same MCP elicitation path `pull_request_create` uses. Removing the `allowedTools` pre-approval to get Claude's own prompt would ask once per script, not once per write or command, which is the wrong unit.

The hook keys are flat strings (`"tool.before"`); a nested `hooks.tool.before` is silently ignored and would turn the whole policy into a no-op. A test must prove a denied call really does not run.

## The built-ins cannot be called from the tool

Claude's Read, Edit, and Bash run inside the Claude binary. `execute_script` runs in the T3 server and cannot invoke them, so the host tools are a re-implementation, and the built-ins have to be off (`disallowedTools`) or the model would simply use them and skip the bridge. The disallowed list is part of the live-query reuse key: without it, toggling the setting would keep serving the old process and the old tool set.

## Asks are serial

An approval card is matched to its elicitation by message text, and only a handful are kept. Two simultaneous asks with the same wording are ambiguous, and `Promise.all` makes simultaneous asks easy to write. The bridge allows one outstanding ask per run and puts the step number in the message. "Allow for session" is not offered for T3's own requests, so every write or command asks every time in the asking modes; that is a deliberate difference from built-in Bash and Edit.

A script that asks waits where it stands. A client that cannot be asked over a live session is asked by ending the tool call with the question and calling it again with the answer. A script cannot be re-run for that, because its earlier calls have effects, so T3 keeps the script's fiber alive, parked in the asking call's hook, under a random token the client echoes in `requestState`. The token only selects a run of the same thread, provider session and code. The answer is still checked against the adapter's record of the person's card. The Claude CLI collects at most 10 answers per tool call, so a run asks at most 8 times. Stopping the thread's turn releases its parked runs (`McpProviderSessions.turnStopped`, called from the session's `interruptTurn`); a card nobody answers otherwise ends at 30 minutes. Suspend/resume was rejected because it interrupts and re-runs in-flight sibling calls. Waits count against `scriptTimeoutMs`.

## A steer ends the call, not the script

Claude reads a steer only between tool calls, and Claude Code refuses to move an MCP call to the background (`backgroundTasks` answers false for one). So when the user steers, the Claude adapter asks T3's own MCP side to let go of the call (`McpProviderSessions.handOffTool`), matched by the `claudecode/toolUseId` Claude Code puts in the request, so a subagent's script is left alone. The call returns an id while the script runs on, and `execute_script` with `resume` collects it. Any session of the thread may collect it, since the id is all the agent has after a session restart. Notices from T3 or other agents do not end a call early, and neither does a steer while the script shows an approval card, because the card belongs to that call.

If the agent's turn ends first, T3 sends the thread a message once it is idle; sent during the turn, it would itself be a steer. The result stays in memory only, so a server restart loses it. Stopping the turn ends the script. After the turn has ended there is no turn to stop, and the script runs to its end or its time limit.

## Containment is separate from policy

Policy answers "may this kind of call run in this mode". Containment answers "where". `read`, `glob`, `grep`, `write`, and `edit` can only reach the thread's workspace roots in every mode, symlink escapes included, because Full access is a statement about approval prompts and not an invitation to read outside the project. `view` is the exception: screenshots usually land in temporary folders, and it returns only sniffed image bytes, so a wall would just send the model through a `bash` copy. Outside the workspace, links included, it asks, and Full access allows it. `bash` cannot be contained (a command can `cd` anywhere), so its `cwd` is not confined either: the approved command is the unit of trust, and a read-only command whose `cwd` leaves the workspace asks like one whose arguments do. There is no command denylist. `bash` runs with the server's environment minus its `T3CODE_` and `VITE_` keys, as the integrated terminal does, and not the Claude instance's, so a provider's API keys and base URL never reach a script's commands.

## Read-only commands are parsed, not sandboxed

`bash` asks in the modes that do not allow everything, but `ls` and `git status` asking in Supervised would make Code Mode noisier than the built-in Bash it replaces. `readOnlyShell.ts` decides which commands skip the question. It is a parser with a fixed grammar and a fixed program and flag table, not a denylist: anything it does not recognize is not read-only and asks. Unknown flags ask because tools accept abbreviations (`git diff --ext` is `--ext-diff`, which runs a program), so options are matched whole against what is listed. `2>&1` and `2>/dev/null` are the only redirects, since neither names a file.

The parser sees spellings, not the disk. A link inside the workspace can lead out, so the bridge resolves every argument that could be a file through links (`shellPaths.ts`) before it allows the command, and a failed check falls back to the normal approval card instead of denying. The same check applies the server-internal refusal `tools.read` has: a command that names the secrets directory or a state database, or walks a folder that holds them (`rg` and `find` with no path walk the working folder), asks. `git diff`, `show` and `log -p` read the whole repository, not the paths named, so they run unasked only when scoped (`--relative` or `-- <path>`) or when the repository's top is inside the workspace; `rev:path` and pathspec magic are refused outright because git resolves them from the repository root. Plan mode and a read-only sandbox still deny shell, even for these commands.

What this does not prove: a git config the user wrote (`core.fsmonitor`, `diff.external`) can still run a program under `git status` or `git diff`, a FIFO or huge folder in the workspace can make an allowed `cat` or `rg` slow until the timeout, and `git status` may refresh `.git/index`. Growing the tables needs adversarial tests for the new entry.

## What Claude's own rules no longer see

Claude's deny rules and `PreToolUse` hooks apply to the built-ins only, so they do not run for an inner call. T3's own Read guard is the exception, and the adapter's `mcp_call` path applies deny rules itself. The policy asks per call instead, and a write to a file that later runs commands (`.claude/`, `.mcp.json`, git hooks, editor tasks, workflows, package manifests, shell startup files) asks even in the modes that allow edits, because a silent write there is a shell command nobody approved. The bridge reads the thread's own modes, not the mode Claude settled on, so where they differ the adapter keeps the built-ins and turns `execute_script` off instead: a read-only sandbox, and a full-access thread whose managed settings disable bypass.

## The interpreter shares the server's heap

The library caps time, call count and output, not memory, and a script that only allocates makes no call to approve. `CodeModeService` stops a run whose heap grows past `heapGrowthBytes` while the script runs. The interpreter runs in time slices on the server's thread, which is what lets the poll fire; moving it to a worker would need every host tool and approval to cross a message boundary. The poll follows the heap while the script waits on a person, so a long wait cannot trip the budget.

## The setting is server-wide

`codeMode.enabled` is one server setting read when a session's MCP credential is issued, and the credential is re-issued when it changes. A per-thread control would need a thread field, an event, a projection column, a migration, and a composer control on every client. The capability is issued only to adapters that declare `tools.supportsCodeMode`, which is the per-provider decision: an adapter that cannot turn its own tools off would just get an extra tool. If the settings or the adapter capabilities cannot be read, no capability is issued and the built-ins stay on.

## `search` is allowed without a row

The interpreter's own `search("keyword")` lookup reaches the bridge as a call named `search`. It reads tool signatures and touches no file, command or network, so the bridge returns early: no approval, no entry in the call list, one audit line. Giving it a row would widen the closed `CodeModeCall.tool` set that older clients decode, and a script that browses would fill the row list with lookups. Only the exact name `search` is exempt; anything else unknown still fails closed.

## Pictures and PDFs

Interpreter values are JSON, so image bytes cannot ride a script's return value. `tools.view` puts them in a per-run host collector, and the handler hands the collector's contents to `registerToolkit`'s `content` mapper, which emits the JSON as block 0 and each picture as an MCP image block. A mapped tool has no `structuredContent` or `outputSchema`, so consumers read block 0. Claude Code may append `[Image source: ...]` text blocks, which is why the client formatter falls back to the first line.

Read stays on for PDFs, because its native document blocks have no script equivalent. `disallowedTools` is all-or-nothing per tool, so a `PreToolUse` hook is the gate (`claudeCodeModeReadGuard.ts`): it allows only a `.pdf` inside the thread's folders. It has to be a hook because `canUseTool` does not run in `bypassPermissions`, and it is registered with `onFailure: "block"` so a hook that throws fails closed. The guard's roots include the attachments directory; `tools.view`'s do not.

## Per-edit timeline rows

`tools.write` and `tools.edit` tell a sink after each successful change, and the sink dispatches the internal `file_change.record` command, which commits a `file_change` item as it happens, so an interrupted script keeps the rows of files it already changed. The event sink places each new item at the end of its run, so rows follow the script's own row in commit order. Files changed by `tools.bash` produce no row. The command is internal so no client can add a change to the history that did not happen.

## Third-party MCP tools go through the CLI, and T3 decides

Calls use the CLI's own connections via `mcp_call`, not a T3 MCP client: claude.ai connectors and OAuth servers are unreachable to any other client, and stdio servers are stateful and must stay single. The CLI reports no tool schemas, so tools are schema-less and the model learns arguments from its own tool list or the server's error. `check_permissions` is deliberately not used (it would double the prompt and old CLIs ignore it); the gate is T3's bridge plus the adapter's conservative refusal when a Claude deny rule might cover the tool. A failed call reaches the script as the server's own text: on a CLI that advertises `mcp_call_soft_error_result_v1` a tool's `isError` result arrives as data and its text is thrown, and otherwise the adapter forwards a cleaned, labelled CLI message ("The MCP server answered:" or "The MCP call failed:"). `cause` never reaches the script.

`readOnlyHint` is a server's claim, trust-gated by Claude's ask and deny rules, not a security boundary, so it skips the card only for a tool that is not also `destructiveHint` or `openWorldHint`: a script can hand a read-only tool that reaches the internet a file's contents. The policy decides on the target, the modes and those hints only, and never reads a result or a description, so a tool cannot talk its way past an approval. Tools marked app-only are hidden because the adapter facade does not hide them. Names `read`, `glob`, `grep`, `bash`, `write`, `edit`, `view`, `search` and `mcp_servers` are reserved, and a host tool wins a name clash.
