# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live. Each message they send waits for your approval, unless you let that link skip it.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Choose how long the link lasts (up to 30 days; 24 hours by default) and whether the guest's messages need your approval.
3. Send the copied link to one person. It works in one browser.
4. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

### Let a guest send without approval

Turn on **Run messages without approval** when you create the link, or later for a guest who already joined. Their messages then go straight to the agent as normal turns, with the thread's current permission mode and no limit on how many they send. Only do this for someone you would let use the agent yourself.

To change approval or reset the expiry without a new link, choose **Share with guest** on the thread again and save. Turning approval back on applies to the next message. Messages already waiting stay until you send or dismiss them.

Choose **Stop sharing** in the thread anytime to revoke immediately. To see every shared thread, open **Settings → Sharing & access** and pick the machine (on mobile, one list covers every machine the filter shows). **Shared threads** lists each link that has not expired, used or not, and when it ends, with its own **Stop sharing** (on mobile, tap the thread). Archiving the thread, generating a new link, or unlinking T3 Connect also ends the link.

## What guests can see and attach

- **Visible**: Messages in the thread and in the subagents it started, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: Guests can read subagents but only message the shared thread. No forks or side chats, diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
