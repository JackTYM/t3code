# Code Mode permissions

Code Mode gives Claude one MCP tool, `execute_script`, and turns its built-in file and shell tools off. User guide: [Code Mode](../user/providers-claude.md#code-mode-experimental). This page records why the permission design is shaped the way it is.

## Enforcement lives in the `tool.before` hook, not in Claude's permission system

`allowedTools` pre-approves every `mcp__t3-code__*` tool, so Claude never prompts for `execute_script` or for anything inside it, and neither `canUseTool` nor the CLI ever sees an inner call. The decision for each inner call is therefore made by T3, in the interpreter's `tool.before` hook, and it asks the person through the same MCP elicitation path `pull_request_create` uses. Removing the `allowedTools` pre-approval to get Claude's own prompt would ask once per script, not once per write or command, which is the wrong unit.

The hook keys are flat strings (`"tool.before"`); a nested `hooks.tool.before` is silently ignored and would turn the whole policy into a no-op. A test must prove a denied call really does not run.

## The built-ins cannot be called from the tool

Claude's Read, Edit, and Bash run inside the Claude binary. `execute_script` runs in the T3 server and cannot invoke them, so the host tools are a re-implementation, and the built-ins have to be off (`disallowedTools`) or the model would simply use them and skip the bridge. The disallowed list is part of the live-query reuse key: without it, toggling the setting would keep serving the old process and the old tool set.

## Asks are serial

An approval card is matched to its elicitation by message text, and only a handful are kept. Two simultaneous asks with the same wording are ambiguous, and `Promise.all` makes simultaneous asks easy to write. The bridge allows one outstanding ask per run and puts the step number in the message. "Allow for session" is not offered for T3's own requests, so every write or command asks every time in the asking modes; that is a deliberate difference from built-in Bash and Edit.

## Containment is separate from policy

Policy answers "may this kind of call run in this mode". Containment answers "where". `read`, `glob`, `grep`, `write`, and `edit` can only reach the thread's workspace roots in every mode, symlink escapes included, because Full access is a statement about approval prompts and not an invitation to read outside the project. `bash` cannot be contained, so its working directory is confined and the approved command is the unit of trust. There is no command denylist. `bash` runs with the server's environment minus its `T3CODE_` and `VITE_` keys, as the integrated terminal does, and not the Claude instance's, so a provider's API keys and base URL never reach a script's commands.

## What Claude's own rules no longer see

Claude's deny rules and `PreToolUse` hooks apply to the built-ins only, so they do not run for an inner call. The policy asks per call instead, and a write to a file that later runs commands (`.claude/`, `.mcp.json`, git hooks, editor tasks, workflows, package manifests, shell startup files) asks even in the modes that allow edits, because a silent write there is a shell command nobody approved. The bridge reads the thread's own modes, not the mode Claude settled on, so where they differ the adapter keeps the built-ins and turns `execute_script` off instead: a read-only sandbox, and a full-access thread whose managed settings disable bypass.

## The interpreter shares the server's heap

The library caps time, call count and output, not memory, and a script that only allocates makes no call to approve. `CodeModeService` stops a run whose heap grows past `heapGrowthBytes` while the script runs. The interpreter runs in time slices on the server's thread, which is what lets the poll fire; moving it to a worker would need every host tool and approval to cross a message boundary.

## The setting is server-wide

`codeMode.enabled` is one server setting read when a session's MCP credential is issued, and the credential is re-issued when it changes. A per-thread control would need a thread field, an event, a projection column, a migration, and a composer control on every client. The capability is issued only to adapters that declare `tools.supportsCodeMode`, which is the per-provider decision: an adapter that cannot turn its own tools off would just get an extra tool. If the settings or the adapter capabilities cannot be read, no capability is issued and the built-ins stay on.
