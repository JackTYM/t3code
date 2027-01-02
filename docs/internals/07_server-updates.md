# Server updates

The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Remote updates replace the child only. Preflight exact staged versions against the running
launcher's advertised behavior. A unit file or protocol version cannot tell you whether
migration progress extends its trial deadline. Keep local `t3 update --yes` outside T3 available
without that deadline.

## Commit and rollback

- Persist pending intent before shutdown. Require space for a SQLite snapshot. A live clone needs
  WAL protection and validation against the stopped database. Fall back to an offline copy.
  Never overwrite a published snapshot on retry. Attachments are outside rollback.
- Report prepared only after migrations, dependency acquisition and binding. Gate work until
  durable launcher commit. An accepted RPC is pending. Match the update ID on reconnect.
  Desktop must return the prepare token before stopping its own backend.
- Stop failed trials before restoring. Never overwrite a file another reader holds.
  Restore under SQLite's exclusive lock or replace via a new file when readers remain.
  Retry disk exhaustion inside the launcher to avoid exhausting service restart limits.
  Retain the snapshot across restarts until the outcome is recorded.

## UI bundles

A server can switch its served web client to a newer one from the release feed
without restarting, so running agents are untouched. The
[UiBundleService](../../apps/server/src/uiBundles/UiBundleService.ts) stages and
verifies a bundle, then flips the static root. Compatibility is a hash of the wire
contracts plus the desktop bridge files, written by
[compute-ui-compat.ts](../../scripts/compute-ui-compat.ts), and an equal version core.
`orchestrationProtocol` is too coarse: contracts drift without a bump. The bridge files
count because the Electron preload is not swapped with the UI. The hash cannot see
main-process IPC handler changes, so a UI that calls a new handler can pass the check
and fail at runtime; changes to what a channel does need the full update.

The new UI is untrusted until it mounts and confirms, so each apply starts a timer and
an unconfirmed bundle reverts when it expires. A server that restarts before
confirmation also reverts, because it cannot know the UI ever booted. A reverted version is
not offered again. The bundle is trusted as far as the release feed: sha256 detects
corruption, and there is no signature.

## Mobile JS updates on a fork

The iOS app bundles its own JavaScript, so UI bundles do not reach it; it uses
`expo-updates` against a static site on GitHub Pages. expo-updates refuses a manifest
without an `expo-protocol-version` response header and Pages cannot set headers, so
[scripts/ota-proxy](../../scripts/ota-proxy/worker.ts) is a stateless Worker that adds the
headers. Assets are fetched from Pages directly. Compatibility is expo-updates' own runtime
version, the native fingerprint read from the archived app, so a native change is never
applied as a JS update. With `T3CODE_MOBILE_UPDATES_URL` unset the app does not enable
updates at all, because the default would be T3's Expo project, which serves T3's JavaScript.

## Interrupted work

Retire lost-process effects before admitting work. Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret. A settled captain
still works, so its turns do resume.
