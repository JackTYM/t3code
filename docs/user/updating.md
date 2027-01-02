# Updating T3 Code

On web or desktop hover over **Update** in the sidebar to preview affected apps, servers and providers. Check active threads before confirming. Choose **Later** to postpone desktop restart.

Use **Settings → Environments** for a single server or **Settings → Providers → Update** for one agent. Running chats keep their CLI until the session ends. On mobile use **Update all** in either section and the app store for the app itself.

## UI updates

A release can include a newer interface for the server you are connected to. T3 Code
downloads it in the background, and you switch to it without reinstalling or
restarting anything. Running threads and agents are not touched.

When one is ready, a **UI update ready** button appears in the sidebar. Click it and
this window reloads on the new interface; other open windows keep the old one until
you reload them. **Settings → About** shows the active interface version, with
**Check now**, **Update now** and **Revert to built-in**. The server looks for a new
interface when it starts and every 6 hours; **Update now** checks, installs and reloads
this window in one step without waiting for the button to appear.

- It only offers an interface built against the same server contracts as your server.
  A release that changes the server or those contracts still needs the full update
  described on this page.
- If a new interface fails to start, T3 Code returns to the previous one after about
  three minutes. Restarting the server before the new interface has started does the
  same.
- If the interface is unusable, open the app with `?ui=builtin` added to its address to
  load the built-in interface for that page load.
- To remove every downloaded interface, stop the server and run `t3 ui reset`.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `t3 update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed. A settled captain is, because it keeps working.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.

## Update a connected server manually

| Situation                           | Action                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).        |
| Installed `t3` CLI                  | Run `t3 update <version>` on the host (then `t3 service restart` if you declined the restart prompt). |
| `npx` server                        | Stop the server and relaunch with `npx t3@<version>` and your usual flags.                            |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                      |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Unsigned macOS builds from the fork

A Mac app that is not signed with an Apple Developer ID cannot update itself, and a DMG
downloaded in a browser is blocked until you run `xattr -cr` on it. On these builds the
update button downloads the DMG for you without that block, then asks before it opens the
installer and quits T3 Code and its background servers. Drag the new app into Applications
to finish. Running threads are interrupted and continue after you reopen the app.

### Sideloaded iOS builds from the fork

An IPA from the fork's releases updates two ways. JavaScript-only releases arrive in
the background through an in-app update prompt. A release that changes native
code needs a new IPA: add `https://jacktym.github.io/t3code/source.json` as a source in
Feather and its **Updates** tab offers the latest `-unsigned-appgroup` build to re-sign.

The app only looks for JavaScript updates when the build was made with the repository
variable `T3CODE_MOBILE_UPDATES_URL` set to the deployed update proxy (see
`scripts/ota-proxy`). Without it, updates are off. An update is only taken by a build
with the same native code, so an older install quietly ignores one meant for a newer IPA.

## Troubleshooting

For a version mismatch, update the side named in the notice. Reload the web app. Check that only one server owns the T3 home. If desktop reports incompatible migrations, use the last build that wrote the database or a compatible update.

### Update refused: old service launcher

If the error gives a `t3 service restart` command, run it on the host including any `--base-dir`, wait for reconnect and retry the app update. Otherwise, for an unverified launcher or database timeout directing you to update manually, follow these steps.

**Manual updates make no automatic database backup.** Work from a terminal outside T3 Code. Stopping the service closes integrated terminals.

1. Identify the home with `t3 service status`. Check `T3CODE_HOME` in the systemd unit or macOS LaunchAgent, or `--base-dir` in Windows Task Scheduler. Substitute that path throughout.
2. Disconnect all desktop SSH environments for this home until recovery finishes. Stop the service without uninstalling it. Wait for both launcher and server to exit.
   - If you ran `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - Linux: `systemctl --user stop t3code.service` then check `systemctl --user status t3code.service` for inactive.
   - macOS: `launchctl bootout gui/$(id -u)/com.t3tools.t3code.service` then wait until `launchctl print gui/$(id -u)/com.t3tools.t3code.service` reports no service.
   - Windows: disable then end `t3code-<domain>-<user>` in Task Scheduler. Verify no `t3.exe` for this home remains.
3. Copy the database and any `-wal` and `-shm` files to a **new directory**. Verify all copies before proceeding. Before 0.1.0 use `state.sqlite`. For the default home on Linux or macOS:

   ```sh
   mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/
   ```

   On Windows use PowerShell:

   ```powershell
   New-Item -ItemType Directory "$HOME\t3-backup" -ErrorAction Stop | Out-Null
   Copy-Item "$HOME\.t3\userdata\statev2.sqlite*" "$HOME\t3-backup\" -ErrorAction Stop
   ```

4. Run the host's update command, typically `t3 update --yes --base-dir ~/.t3`. Use `"$HOME\.t3"` in PowerShell. Keep the correct home and add `--channel nightly` for Nightly. Follow database progress in `userdata/logs/boot-service.log`.
5. Check `t3 service status --base-dir <home>`. If stopped, disabled or missing, run `t3 service install --base-dir <home>` with the updated CLI. Reconnect SSH once running.

## Recover V1 threads

First launch copies `state.sqlite` to `statev2.sqlite`. Later changes don't sync. Messages carry over, live sessions and checkpoints don't. Repeat key constraints on the next turn.

T3 Code does not have a whole-thread export command. Before a major server update, stop the server and back up your `userdata` directory (`~/.t3/userdata` by default, or `<base-dir>/userdata`).

If a migrated transcript is missing, inspect your backup read-only without pointing a server at it:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

```sql
-- List legacy threads
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;

-- Print one transcript
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```
