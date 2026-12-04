# Automatic calendar scheduler

This existing Cloudflare Worker starts all four GitHub sync workflows every 15 minutes:
Tasks, Projects/Shoots, Meeting / Notes, and Admin Meetings/Notes.

The original scheduler dispatched only Tasks. GitHub scheduled runs for the other repositories were sporadic, leaving Joseph's correctly dated new Project missing from Cerne Shoots on 4 December 2026.

## Authentication

Private GitHub App: Cerne Calendar Sync Scheduler (App ID 6053605; installation 188899434).
Installed only on notion-tasks-sync, notion-shoots-sync, notion-meetings-sync and notion-dealmeetings-sync.
Permissions: Actions write and required Metadata read. No Notion or Calendar credentials are stored here.

Store its signing key as the encrypted Cloudflare production secret GITHUB_APP_PRIVATE_KEY.
Never commit the private key. Each timer invocation signs an App JWT and requests a fresh one-hour installation token, explicitly scoped to these four repositories and Actions write. There is no personal-token fallback in index.mjs.

## Validation and deployment

Run: node --test scheduler/test-app-auth.mjs
Seven tests cover both GitHub PKCS#1 and PKCS#8 key formats, JWT signature verification, scope, renewed tokens, rejected expiry/authentication, and the full four-target dispatch.

Production Worker name remains cerne-tasks-sync-scheduler; the name is retained to update the existing system.
Deploy scheduler/index.mjs with scheduler/wrangler.toml after the production private-key secret is saved.
Do not claim deployment from this source commit alone. Verify the active Cloudflare production version, actual scheduled ticks, all four GitHub run logs, and representative calendar records.

Source prepared 4 December 2026. App registered and installed; app-authentication cutover still requires the one-time private-key secret entry and live verification.
