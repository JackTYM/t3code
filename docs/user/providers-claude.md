# Claude

Choose **Set up** on Welcome or **Settings → Providers → Claude Code**. Choose **Claude subscription** or **Anthropic Console** and sign in at claude.ai. For a remote host paste the returned code into T3 Code. Alternatively run `claude auth login` there.

## Multiple accounts and presets

Isolate separate Claude accounts or router presets with distinct `CLAUDE_CONFIG_DIR` directories:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add a second Claude instance with **Add provider** in **Settings → Providers**, pointing **Config folder** to `~/.claude_personal` (leave empty for the default directory). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- Existing threads can switch between Claude instances. The Claude session resumes when both instances use the same config directory or link to the same `projects` folder. Otherwise a new session starts with the thread's history handed over.
- Put API keys and endpoint overrides in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

Send `/compact` or set **Auto-compact after** on the instance. For threads over 200k tokens use **Settings → Providers → Advanced → Compact idle threads**. Choose **Keep** at send time for full history, or **Never** to disable idle and scheduled compaction. **Settings → Labs → Background compaction** can use tokens even for unused summaries. Set `"precomputeCompactionEnabled": false` in Claude settings to skip them.

## Code Mode (experimental)

Code Mode changes how Claude reads and edits your project. Instead of its own Write, Edit, Glob, Grep, and Bash tools, Claude gets one tool, **Run a script**. (Its Read tool stays on, for PDFs only.) It writes a short script that reads, searches, edits, and runs commands, and the script's result comes back in one step. That usually means fewer round trips on tasks that touch many files.

Turn it on with **Settings → Labs → Code Mode**. It applies when the agent session next starts, such as in a new thread, and it covers every Claude thread on that environment. Turn it off the same way and Claude's own tools come back. It applies to Claude only; other providers keep their own tools.

- **Approvals still work.** Reading and searching inside the project never asks. Writes, edits, and commands (except plain read-only ones such as `ls` or `git status`) ask for each call, and the card shows the whole command, or the start of what a file will contain. See [Permission modes](./permission-modes.md#code-mode-scripts).
- **File access stays inside the project.** A script's reads, searches, writes, and edits reach only the thread's workspace and its task folders. Pictures can come from elsewhere, after asking. Commands are different: a command runs for real with the workspace as its working directory and can reach anything your user account can, including the network. That is why each one asks, and why Full access runs them without asking.
- **Claude's own rules mostly do not apply to script calls.** Deny rules and hooks in your Claude settings cover Claude's built-in tools, which Code Mode turns off. Claude's deny rules still block a script's call to an MCP tool, and its Read tool, kept for PDFs, still follows them. Hooks do not run for script calls. If you rely on them, leave Code Mode off. In a read-only sandbox, or where your organization's settings disable Full access, Claude keeps its own tools and the script tool is not offered.
- **Every step is listed.** The **Run a script** row in the thread shows the script and each call it made, with whether it was allowed, approved, declined, or denied.
- **Your MCP servers work inside scripts.** Tools from the servers you have connected, including claude.ai connectors, appear to the script as `tools.<server>.<tool>`. Tools a server marks read-only run without asking; every other tool asks per call, and Plan mode refuses them. Images in a tool's result are not passed to the script. A server that needs sign-in or failed to connect is skipped; reconnect it from the thread's MCP list.
- **Pictures and PDFs.** A script looks at an image with `tools.view` (png, jpeg, gif, or webp, up to 5 MiB, 3 per script). A picture outside the project, such as a screenshot in a temporary folder, asks first unless the thread has Full access. PDFs still open with Claude's Read tool, limited to PDFs inside the project.
- **File changes.** Each file a script writes or edits appears as its own "Changed" row after the **Run a script** row, with its diff. Files changed by a command do not get a row.
- **Steering.** You can steer while a script runs. Claude reads your message right away and the script carries on. If Claude's turn ends before the script does, the thread wakes when the script finishes. **Stop** ends the script while Claude is still working. A script that is waiting for your approval keeps waiting until you answer.
- **Background tasks.** If a background task is running when you switch the setting, it applies once that task ends.

## Claude Cloud (Early Access)

Claude Cloud runs a thread in Anthropic's cloud sandbox, the same one behind claude.ai/code,
instead of on your machine. The session also appears on claude.ai/code and in the Claude app.

It is off by default. Turn it on in **Settings > Providers > Claude Cloud**. It uses the login the
`claude` command saved, so it needs a Claude subscription sign-in (`claude auth login`). An API key
or a router setup does not work. If the provider card asks you to sign in, run `claude` once. T3 Code
only reads that login and never refreshes it, so run `claude` again when it expires.

When the project's remote is on GitHub, the cloud session clones that repository through the Claude
GitHub app. If the app cannot reach it, the session runs without a repository and the thread says
so. Projects with other hosts run without one.

Things that differ from a local Claude thread:

- The agent works in the sandbox, so nothing it does appears in your folder. Diffs, checkpoints,
  and revert are not available, and a worktree or checkout choice has no effect.
- It has full access inside the sandbox and never asks for permission, whatever the thread's
  permission mode.
- Messages are text only; a message with images or files is refused.
- Its usage and cost do not appear on the Usage page.

Stopping a thread, or leaving it idle, keeps the cloud session so you can continue. Deleting the
thread archives it. If the session was archived elsewhere, the next message starts a new one and
the thread says so. A reply the cloud finishes while T3 Code is closed shows on claude.ai but not in
the thread.

## Skills and MCP sign-in

Use `$` for skills from `<CLAUDE_CONFIG_DIR>/skills`, project `.claude/skills` or plugins. The config directory wins name conflicts. Send `disable-model-invocation` skills one per message. Claude expands only the last skill you mention.

For connectors added on claude.ai, sign in on claude.ai. For MCP servers in **Settings → Tools**, choose **Sign in**, approve in the browser and paste the redirect into **Finish sign-in**.

## Claude in Chrome

Install [Claude in Chrome](https://code.claude.com/docs/en/chrome) on the host and sign in to the same direct Anthropic account. New sessions can use your signed-in browser. API keys, setup tokens, Bedrock, Vertex, WSL and some organizations don't support it.

If detection fails add `--chrome` to **Launch arguments**. To disable, replace it with `--no-chrome` and restart the session. **Agent browser access** only controls automatic enablement.

## OpenRouter and local routers

Create a separate Claude instance with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.

**CLIProxyAPI**: To keep Claude's prompt cache working through a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub:

1. Add `t3-code` to `upstream.claude.header-defaults.native-entrypoints` in the hub's config. Without it, the hub rewrites T3 Code's requests, and a thread can write most of its conversation to the cache again.
2. Then add `ENABLE_PROMPT_CACHING_1H=1` to the Claude instance's **Environment variables**. Without it, the cache lasts 5 minutes instead of 1 hour.
