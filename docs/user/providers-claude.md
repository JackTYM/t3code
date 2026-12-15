# Claude

T3 Code drives your Claude Code installation, login, skills, and plugins.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in **Settings → Providers**. T3 Code installs Claude Code with Anthropic's installer if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser. T3 Code never asks for your Claude password.
- **Another device**: claude.ai shows a code after you sign in. Paste it into T3 Code.
- **Sign-in method**: Choose **Claude subscription** or **Anthropic Console**.
- You can still run `claude auth login` yourself, or choose **Do it in a terminal instead**. See [provider setup](./install.md#providers).

## Plan with Opus, build with Sonnet

**Claude Opus Planning · Sonnet** in the model picker is a policy rather than a
single model: Claude plans with Opus and does the building with Sonnet. Choose it
when you want the stronger model shaping the approach without running it for the whole
session. It needs a Claude Code version that supports `opusplan`.

The Opus half applies only while the composer is set to **Plan**. In **Build** the same
selection runs as ordinary Sonnet, and nothing in the thread marks the difference.
Planning also falls back to Sonnet once a conversation grows past roughly 200,000
tokens.

Usage limits count against whichever model a turn actually used, so a planning turn can
draw down a different limit than a build turn.

## Multiple accounts and presets

Isolate separate Claude accounts or router presets with distinct `CLAUDE_CONFIG_DIR` directories:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add a second Claude instance in **Settings → Providers** (or **Add Claude account** on mobile) pointing **CLAUDE_CONFIG_DIR path** to `~/.claude_personal` (leave empty for the default directory). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- Existing threads can only switch between Claude instances sharing the same config directory.
- Put API keys and endpoint overrides in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

- **Auto-compact threshold**: Set **Auto-compact after** (`100000`–`1000000` tokens) in the Claude instance settings to trigger summarization earlier without changing the model's context window.
- **Background compaction** in **Settings → Labs** lets T3 prepare a summary on a copy of the conversation. Each summary [counts toward Claude usage](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled), even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude's settings to skip background summaries while keeping automatic and manual compaction.
- **Manual compaction**: Send `/compact` in chat.
- **Idle compaction (>200k tokens)**: Configure **Settings → Providers → Advanced → Compact idle threads** (overridable per instance):
  - **When you return** (default): Shows a **Compact** chip next to Send once Claude's prompt cache expires (~1 hour on subscriptions, 5 min on API/Bedrock/Vertex). Click it to switch to **Keep** if you want full history.
  - **Before the cache expires (beta)**: Automatically sends `/compact` shortly before the cache expires while history is still cached (falls back to **When you return** if missed).
  - **Never**: Disables idle compaction prompts.
  - **Scheduled tasks**: A task that continues the same thread sends `/compact` right after its run when its next run comes after the cache expires. **Never** turns this off.

## Steering, usage limits, and tasks

- **Steering**: If Claude hasn't read your message and a shell command or subagent has been running for three seconds, T3 asks Claude to move that work to the background. Claude can then read your message while the work continues. Other tools may need to finish first. If Claude exits or drops the message, T3 queues it for the next turn.
- **Usage limits**: Mid-turn limit hits display the window and reset time; Claude holds the turn until reset, or you can stop and resume later.
- **Task lists**: Add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the instance's **Environment → Variables** to show Claude's task list progress in web and desktop threads.
- **Auto mode**: Uses Claude Code's native auto mode (disabled if `disableAutoMode` is set in Claude's managed, user, or project settings). See [Permission modes](./permission-modes.md).

## Skills and MCP sign-in

- **Skills**: Loaded from `<CLAUDE_CONFIG_DIR>/skills`, the project's `.claude/skills` (config dir wins on name collisions), and enabled Claude plugins (e.g. `plugin:review`). Invoke via `$`. Send `disable-model-invocation` skills one per message.
- **MCP OAuth**: When a Claude MCP server needs sign-in, open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into T3 Code (**Finish sign-in**). Connectors added on `claude.ai` authenticate there instead.

## Code Mode (experimental)

Code Mode changes how Claude reads and edits your project. Instead of its own Write, Edit, Glob, Grep, and Bash tools, Claude gets one tool, **Run a script**. (Its Read tool stays on, for PDFs only.) It writes a short script that reads, searches, edits, and runs commands, and the script's result comes back in one step. That usually means fewer round trips on tasks that touch many files.

Turn it on with **Settings → Labs → Code Mode**. It applies when the agent session next starts, such as in a new thread, and it covers every Claude thread on that environment. Turn it off the same way and Claude's own tools come back. It applies to Claude only; other providers keep their own tools.

- **Approvals still work.** Reading and searching inside the project never asks. Writes, edits, and commands (except plain read-only ones such as `ls` or `git status`) ask for each call, and the card shows the whole command, or the start of what a file will contain. See [Permission modes](./permission-modes.md#code-mode-scripts).
- **File access stays inside the project.** A script's reads, searches, writes, and edits reach only the thread's workspace and its task folders. Commands are different: a command runs for real with the workspace as its working directory and can reach anything your user account can, including the network. That is why each one asks, and why Full access runs them without asking.
- **Claude's own rules mostly do not apply to script calls.** Deny rules and hooks in your Claude settings cover Claude's built-in tools, which Code Mode turns off. Claude's deny rules still block a script's call to an MCP tool, and its Read tool, kept for PDFs, still follows them. Hooks do not run for script calls. If you rely on them, leave Code Mode off. In a read-only sandbox, or where your organization's settings disable Full access, Claude keeps its own tools and the script tool is not offered.
- **Every step is listed.** The **Run a script** row in the thread shows the script and each call it made, with whether it was allowed, approved, declined, or denied.
- **Your MCP servers work inside scripts.** Tools from the servers you have connected, including claude.ai connectors, appear to the script as `tools.<server>.<tool>`. Tools a server marks read-only run without asking; every other tool asks per call, and Plan mode refuses them. Images in a tool's result are not passed to the script. A server that needs sign-in or failed to connect is skipped; reconnect it from the thread's MCP list.
- **Pictures and PDFs.** A script looks at an image with `tools.view` (png, jpeg, gif, or webp, up to 5 MiB, 3 per script, inside the project). PDFs still open with Claude's Read tool, limited to PDFs inside the project.
- **File changes.** Each file a script writes or edits appears as its own "Changed" row after the **Run a script** row, with its diff. Files changed by a command do not get a row.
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

## Claude in Chrome

When the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) is installed in a common Chrome, Edge, Brave, or other Chromium browser profile on the machine that runs Claude, new Claude sessions start with Claude in Chrome on. Ask Claude to use your browser when a task needs your signed-in sites. Claude still uses T3 Code's own browser for normal preview work.

- You need a direct Anthropic `/login` plan. The extension must be on and signed in to the same Claude account. Claude Code keeps Chrome off for API keys, `setup-token`, Bedrock/Vertex, WSL, and organizations that block it. The first connection can ask you to restart your browser.
- T3 Code looks for the extension only on the machine that runs Claude. Claude Code picks the browser it connects to.
- If T3 Code does not find your browser profile, add `--chrome` to **Launch arguments**.
- To turn it off, add `--no-chrome` to **Launch arguments**. You can also set `CLAUDE_CODE_ENABLE_CFC=0` in the instance's **Environment → Variables** or in your user or managed Claude settings. Or turn off **Enabled by default** in Claude Code's `/chrome` menu.
- Turning off **Settings → Browser → Agent browser access** only stops T3 Code from turning it on automatically. Your explicit Claude in Chrome settings still apply. Project settings cannot turn it on.
- Claude acts on sites under your normal Claude permissions. Your permission mode and rules decide when it asks first.

## OpenRouter and local routers

Create a separate Claude instance with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.
