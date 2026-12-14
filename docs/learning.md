# Learning with Codex

Akane can research an image source service, test its response mapping and save it for review in the operator console. Once approved, a compatible service works without another config edit or deployment. For anime stills, the built-in trace.moe connector also learns when to crop and how to handle close matches.

The feature defaults to off. The operator can also ask Codex to research an unfamiliar task outside chat. The [design proposal](skill-learning-proposal.md) covers longer-term plans.

## Try it locally

Use Node 24+, pnpm and a local Docker engine on Linux x64 or arm64. Run commands in the repository root. Prefer rootless Docker. Use a trusted local checkout and a private host.

```sh
pnpm install
pnpm learn demo
pnpm learn build
pnpm learn verify
```

The demo uses an in-memory database and synthetic proposal. The build packages the installed SDK, CLI binary, worker and schema files. Rebuild after updating these files or dependencies. Verification runs the packaged CLI offline, without the account volume. None of these steps uses subscription quota.

### Sign in with ChatGPT

```sh
pnpm learn login
pnpm learn status
```

Complete the [Codex device login](https://developers.openai.com/codex/auth/) privately in your terminal and browser. Keep the device code and login files out of chat. If your account needs device login enabled, follow the instructions on that page. The worker checks for ChatGPT sign-in and has no API-key fallback. The bot's regular model roles keep their existing configuration.

This consumes the signed-in account's Codex allowance, outside the bot's dollar meter. [Codex documents saved authentication for non-interactive use](https://developers.openai.com/codex/noninteractive/). Keep this workflow on a trusted machine. Never provision this login in public CI. The Docker volume `akanebot-learning-account` stores the dedicated login and refreshed credentials. Protect it like a password. Anyone who controls the Docker engine can access it.

### Optional anime scene training

```sh
pnpm learn train
pnpm learn list
pnpm learn approve 1
```

Use the actual version ID from the list. Training calls Codex once with a fixed prompt and synthetic practice cases. The held-out examples stay on the host. A candidate must identify at least one of two known scenes and make zero false attributions on the fixture set. These tests check decision logic. Real recognition quality remains unmeasured.

To suggest a correction, use one of the following commands.

| Command | Change requested |
| --- | --- |
| `pnpm learn improve borders` | Crop only when the detector finds black bars |
| `pnpm learn improve miss` | Relax a match threshold |
| `pnpm learn improve false-credit` | Require stronger evidence |

Only the active recipe's numeric and enum fields and a fixed category go to Codex. Changes have to address that category and preserve benchmark hits. Review and approve the new ID separately. To roll back, approve a previous ID. `pnpm learn disable` clears the active recipe. Versions and activation history live in `data/skills.db`.

## Private chat

List each account you want to use under `learning.operators`, `control.admins` and `control.privateChats`. Merge these entries into your existing config and replace the placeholders. Each private chat needs `disclosed: true` and effective `shadow: false` for live use. Granting admin rights also enables other admin commands on that account.

```yaml
learning:
    enabled: true
    operators:
        - "discord:REPLACE_WITH_DISCORD_ID"
        - "qq:REPLACE_WITH_QQ_ID"
    permissions:
        research: automatic
        createSkills: automatic
        installTools: approval
        externalUploads: approval
```

The four permissions shown are the defaults. You can omit the whole `permissions` block or set individual entries to `disabled`. Research and skill creation together enable automatic discovery. Skill creation also enables automatic scene training. Installation and uploads always need approval. Disabling installation stops new installations. Disabling uploads suspends all uploads and preserves saved decisions. To permanently remove consent, revoke uploads in the console.

**Migrating from the first pilot** — replace `practice` and `traceMoe` with `enabled: true` and use the plural `operators` list. Old configurations still run the original fixed connector until you migrate. Your approved scene recipe survives. The new mode starts without any upload grant on first use. Rebuild the worker with `pnpm learn build` and restart both processes. This keeps the existing Docker login volume.

Linking accounts under `people` shares person-level protections such as opt-out. It grants no additional access. Each account submits its own pictures in its own chat. All accounts share the same service grant, recipes, worker login and daily limits.

## Discover and approve a service

The **Learning worker** panel on the Learning tab checks the local socket every three seconds while the tab is visible. It shows the current automatic job, the last outcome since startup and whether the UTC day's run is available. Checking status consumes no allowance. This measures worker reachability. Use `pnpm learn status` separately to verify ChatGPT sign-in. Manual CLI jobs run outside this listener.

1. Start `pnpm learn serve` and `pnpm start` in separate terminals. Use the operator console's **Learning** tab. To use the built-in [trace.moe](https://github.com/soruly/trace.moe-api/blob/master/swagger.yaml) service, allow uploads on its card and approve a scene recipe. You can skip unrelated provider discovery.
2. For a new service, send an eligible source request while no service has upload permission and no earlier discovery report exists. Codex receives a fixed public research task for reverse illustration search. The local socket accepts only fixed jobs. An automatic attempt, including failure, uses the single shared daily allowance for discovery and training. To request another proposal yourself run `pnpm learn discover`. CLI jobs use subscription quota separately.
3. Refresh **Learning**. Inspect the service's documentation, terms, exact destination, request fields and result mapping. Verify them independently. The test checks a synthetic JSON response supplied by Codex. It cannot prove the actual API works. Unsupported APIs produce a report without an install button.
4. Select **Install tool** to accept a mapping. If a key is needed, the panel shows a service-specific environment variable. Put its value in the untracked `.env` and restart the bot. Keys never go in chat, config, worker prompts or the console.
5. Select **Allow uploads** and confirm. Only one destination can be active. To switch, choose **Revoke uploads** first. Changed mappings require fresh approvals. Ask again with a new attachment after approval. Decisions survive restarts in `data/skills.db`. No worker is needed for approved lookups.

Compatible connectors accept a resized WebP via HTTPS multipart POST, optional constant fields, and optional bearer or multipart API-key authentication. Results must expose a JSON array of scored work titles. An ambiguous match yields no title. A title alone cannot establish authorship. Other protocols and arbitrary scripts require separate development.

Send **`/akanebot do source`** with exactly one still attached in the configured private chat. A group, shadow chat, sensitive or explicit picture, forward, quote, animation, concurrent messages or failed download cannot trigger the external lookup. The worker never sees the picture. An approved lookup sends one re-encoded image without the platform URL. The normal vision and reply models still follow the bot's picture rules.

Search requires room under the persona's daily search limit and `pictures.maxEdge` above zero. Withdrawing a message cancels outstanding work but cannot take back a completed upload. Responses include only candidate titles and, for anime scenes, episode numbers and timings. These turns skip replay capture.

## Research a missing tool

```sh
pnpm learn research "Find an illustration's original artist using a documented reverse image search API"
```

Supply a public, single-line goal of 5–400 characters. It goes to Codex with web search enabled. Keep chat details and credentials out of it. This command is available only from the operator CLI. Review the JSON file under `data/research/` for source links, authentication, cost, retention, uncertainties and any proposed connector and mock tests. Treat these as untrusted drafts. The runner never installs or executes them. A new service requires a reviewed integration.

## Isolation limits

Each job has a fresh non-root container with a read-only root, temporary scratch space, dropped Linux capabilities and resource limits. No host checkout, personal Codex home, bot environment or Docker socket is mounted. The worker copies its dedicated login into temporary storage and preserves credential refreshes. The agent runs with read-only sandbox settings, shell tools, apps, plugins and hooks disabled. Only research jobs enable Codex web search. One named container runs at a time. The host gives inference jobs two minutes, with an additional container-side timeout.

The container needs outbound connectivity to Codex. This pilot uses Docker networking without a destination firewall. It does not provide the proposed disposable VM, a credential relay, arbitrary MCP execution or a sandbox for running generated code. Keep unreviewed extensions and code outside the credentialed worker.
