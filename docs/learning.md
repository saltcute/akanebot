# Learning with Codex

Akane can learn how to match an anime still to an episode. Codex proposes how to handle borders, how close a match must be, and how far ahead of the second result it must rank. The bot checks the proposal against synthetic cases. After operator approval, later lookups use the saved recipe directly.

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

### Train, inspect and approve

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
    operators:
        - "discord:REPLACE_WITH_DISCORD_ID"
        - "qq:REPLACE_WITH_QQ_ID"
    practice: true
    traceMoe: false
```

The original `learning.operator` setting still works for one account. Use only one of the two spellings. Linking accounts under `people` shares person-level protections such as opt-out. It grants no additional access. Each account submits its own pictures in its own chat. All accounts share the approved recipe, the worker login and the daily limits.

Restart after config changes. Each switch is independent.

- With `practice` on, run `pnpm learn serve` in a separate terminal alongside the bot. When there is no active recipe, an eligible request can start a practice job over `data/learn.sock`. The socket accepts a fixed scene request. It takes no prompt, path or image. The worker reserves one automatic attempt per UTC day, including failures. Manual CLI jobs are separate. Check `pnpm learn list` for review. If the server is offline, check the operator alerts.
- Set `traceMoe: true` only if you agree to sending a resized copy of the image to [trace.moe](https://github.com/soruly/trace.moe-api/blob/master/swagger.yaml). Search requires an approved recipe, room under the persona's daily search limit, and `pictures.maxEdge` above zero. Turn both switches off or remove `learning` to stop the feature completely.

Send **`/akanebot do source`** with exactly one still attached in the configured private chat. A group, shadow chat, sensitive or explicit picture, forward, quote, animation, concurrent messages or failed download cannot trigger the external lookup. The worker never sees the picture. An approved lookup sends one re-encoded image without the platform URL. The normal vision and reply models still follow the bot's picture rules.

A request that started practice never uploads automatically after approval. Ask again with a fresh attachment. Withdrawing a message cancels outstanding work but cannot take back a completed upload. Responses include only candidate titles, episode numbers and timings. These turns skip replay capture.

## Research a missing tool

```sh
pnpm learn research "Find an illustration's original artist using a documented reverse image search API"
```

Supply a public, single-line goal of 5–400 characters. It goes to Codex with web search enabled. Keep chat details and credentials out of it. This command is available only from the operator CLI. Review the JSON file under `data/research/` for source links, authentication, cost, retention, uncertainties and any proposed connector and mock tests. Treat these as untrusted drafts. The runner never installs or executes them. A new service requires a reviewed integration.

## Isolation limits

Each job has a fresh non-root container with a read-only root, temporary scratch space, dropped Linux capabilities and resource limits. No host checkout, personal Codex home, bot environment or Docker socket is mounted. The worker copies its dedicated login into temporary storage and preserves credential refreshes. The agent runs with read-only sandbox settings, shell tools, apps, plugins and hooks disabled. Only research jobs enable Codex web search. One named container runs at a time. The host gives inference jobs two minutes, with an additional container-side timeout.

The container needs outbound connectivity to Codex. This pilot uses Docker networking without a destination firewall. It does not provide the proposed disposable VM, a credential relay, arbitrary MCP execution or a sandbox for running generated code. Keep unreviewed extensions and code outside the credentialed worker.
