# Learning with Codex

Akane has a disposable Linux workspace. She can write and run arbitrary shell programs, install packages, test ideas, and propose reusable tools. Approved tools work without another config edit or deployment. For anime stills, the built-in trace.moe connector also learns when to crop and how to handle close matches.

The feature defaults to off. The operator can also ask Codex to research an unfamiliar task outside chat. The [design proposal](skill-learning-proposal.md) covers longer-term plans.

## Try it locally

Use Node 24+, pnpm and a local Docker engine on Linux x64 or arm64 with [isolated bridge networking](https://docs.docker.com/engine/network/port-publishing/#gateway-modes) and multiple network attachments. This setup was exercised with rootless Docker 28.4. Run commands in the repository root. Use a trusted local checkout and a private host.

```sh
pnpm install
pnpm learn demo
pnpm learn build
pnpm learn verify
```

The demo uses an in-memory database and synthetic proposal. The build prepares the Codex controller and a separate execution image. Rebuild after updating the worker, workspace, schemas or dependencies. Verification runs the CLI offline, exercises Python and Node in a separate workspace, and checks that the login volume, bot files, Docker socket and direct network route are absent. None of these steps uses subscription quota.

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

## Operator accounts

List each operator account in both `learning.operators` and `control.admins`. It can request learning in any group where the bot is active. For DMs also list that account in `control.privateChats`. The group or private chat must have `disclosed: true` and effective `shadow: false`. Granting admin rights also enables other admin commands on that account.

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

Linking accounts under `people` shares person-level protections such as opt-out. It grants no additional access. Each account submits its own pictures in its own chat. All accounts share the same service grant, recipes and worker login.

## Ask in chat

In any enabled group or private chat, ask Akane directly in a single message. You can mention her, call her by name, or simply ask whether she can do a specific task. No command or image is required.

| Example | What can happen |
| --- | --- |
| “小茜，学一下怎么用 SauceNAO 找插画出处” | Research a reverse image search service for review. |
| “Learn how to identify the episode from an anime screenshot” | Propose a scene recipe for review. |
| “Akane, could you learn to check Steam game prices?” | Research the public lookup and save a draft under **Learning → Capability research**. |
| “Akane, can you find who drew this?” | Research a missing image source tool without uploading the picture. |
| “Can you compare Steam prices across regions?” | Research a way to compare regional prices if she lacks that capability. |
| “能不能按关键词搜 Pixiv 插画？” | Research keyword search without requiring a mention or command. |

**Direct operator requests have no daily learning cap.** A concrete capability question can start research even when her curiosity is low. Ordinary questions she can answer directly stay in chat. She still needs approval to activate a new tool. To explicitly refresh a known method, ask Akane to learn in ordinary language or use `/akanebot learn <skill>` to require an attempt and answer. Both can request another pass on a known topic. A successful research refresh replaces the previous draft for that subject. New recipes and tools still need review. Natural requests use her usual conversation choices. She can learn without replying.

Jobs run one at a time in arrival order. The worker holds waiting jobs in memory. Withdrawing the message cancels the request, and restarting the service clears the queue. ChatGPT subscription limits and the bot's normal model budget still apply. Check the Learning tab for job status and refresh for new results.

The reply role assesses each eligible operator line separately, even when several arrive together. Quoted content, forwards, web pages, attachments and other speakers' lines stay out of that assessment. This can add a model call per line. Muted, opted-out, killed, shadow, edited and backlog messages cannot start learning.

The socket accepts fixed image jobs, short public lookup subjects and references to research sessions. For public lookups, the model suggests a generic English phrase such as “steam game prices”. The runtime filters it before it can go to Codex and public web search. Use public topics only. The filter cannot detect every private reference. Editing or removing a source or guidance message drops the associated conversation and its research draft. Forgetting the requester covers their linked accounts. Information already sent cannot be recalled.

### Asking about access

Ask “你能联网吗？” or “Can you make HTTP requests?” to ask about existing access. Akane gets a fresh description of web search, remaining search availability and supported link reading when she replies. A specific request such as “Can you compare Steam prices across regions?” can start research.

When an authorized operator is the only new speaker, Akane also gets the research worker’s connection state and the public names of usable approved tools. A busy worker can queue requests. A reachable worker does not guarantee that an individual site or login will work. Private image lookup depends on an active provider and upload permission. Replies that include the approved tool list in their input are excluded from replay capture.

## Guide ongoing research

Use the same operator account and chat where you started the task. Address Akane directly and put your instruction in your own message. Akane remembers the last task you started or discussed in that chat for 30 minutes, including across restarts. After asking “How is the Pixiv research going?” you can say “Try again with keyword search.” Another job running in the background does not change that focus.

Name another topic to switch, or reply directly to a visible research update or status answer to target its run. If several tasks fit and no context singles one out, Akane can ask which topic you mean. The Learning tab also lets you choose a specific conversation. Clearing the chat context, withdrawing the message that set the focus, or starting a newer run from the console invalidates the saved selection.

| What to say | What happens |
| --- | --- |
| “小茜，试试用 Playwright，只需要关键词搜索。” | Sends a public summary of the new method and constraints to the current job. |
| “Akane, how's the Pixiv research going?” | Gives Akane the current state and tool activity for a short update. |
| “Stop researching Pixiv.” | Cancels the queue entry or interrupts the active worker. |
| “Try another approach on the Pixiv research.” | Continues with the earlier findings in a fresh workspace. |
| “Remember to prefer keyword search for this skill.” | Saves a preference for future research on this topic by the same account in this chat. |

In **Learning → Research conversation**, choose the task and enter a public instruction. **Send guidance** updates the current job. **Remember** also saves the instruction for future work. **Stop** cancels the current run. **Resume research** starts a new run and can take additional direction. These actions never post from the console into a chat.

While Codex is running, the controller uses [active-turn steering](https://developers.openai.com/codex/app-server/) in the existing workspace. **Delivered** means Codex accepted the instruction. If guidance arrives during final validation, the worker can make a follow-up pass. The timeline reports tool starts, finishes and results without storing raw shell commands, credentials or model reasoning.

Sessions live in the skills database. After completion, failure or restart, resuming uses the saved findings, previous guidance and the latest available draft from the same source. Temporary files and processes do not persist. A restarted service leaves interrupted work available to resume manually. Resuming uses Codex subscription quota. Replacing a report invalidates its previous tool approval.

The signed-in console can manage all sessions. Chat controls are restricted to the originating chat and operator account, even when accounts are linked. Older reports can be matched to their original chat using the stored source reference. If it cannot be matched, use the console. Do not include links, credentials, personal details or private material in guidance.

Learning never grants image upload permission. The main bot process never imports or executes generated code. Only the isolated workspace runs scripts.

### Chat check-ins

When you start or resume research in chat, Akane can quote that message in the same chat with one milestone, one question and a final result per run. Routine searches and commands stay in the Learning tab. Group updates are visible to everyone there. Akane writes each reply in the language of the request using the worker’s public findings, the blocker or decision it identified, and any validation results. She can use those findings again when you ask about progress. Raw shell output, scripts and credentials are excluded. If she cannot produce a safe reply, the update stays in Learning.

Reply directly to her question from the same operator account with a short public example or preference, such as “Keyword search first.” The worker waits up to 90 seconds from asking, then continues if possible. If the run has finished, giving a new instruction such as “换成浏览器自动化吧” can start another run with the previous findings. When there is no saved selection, a single check-in still in view can supply context for ten minutes. Say “继续研究” or “resume research” to retry it without adding a constraint. When several tasks are in view, reply to the relevant update or name the task. Review tools and configure credentials privately outside chat.

Check-ins require the request to still be in her working window. Stale updates expire, and a restart does not replay them. Muting, shadow mode, opt-out and normal send limits apply. Runs started only from the console stay in the console.

## Use the sandbox

For an open-ended task, run this on the operator machine while the worker is idle. It uses the dedicated ChatGPT login and prints a response and command count. Files disappear when the task ends.

```sh
pnpm learn sandbox "Write a Python program for Roman numerals, test it on 1984, and verify the answer independently using Node."
```

To keep a skill, ask Akane in a live chat, for example “Akane, learn to convert decimal numbers to Roman numerals.” The learning agent can freely run commands and test drafts within the job. It can propose a Bash script that uses Python, Node, package managers, public services or multiple steps. A fresh workspace runs that exact script on the proposed example before it is offered for approval. This check demonstrates one result. It does not establish safety or general accuracy.

1. In **Learning → Capability research**, review the full script, packages, any potential network destinations and example output. A failed trial can be retried. A successful trial enables **Approve program**.
2. Approval permits all configured learning operators to run that version. Use the number on its card, for example `/akanebot do lookup 3 1984`, or ask “Akane, convert `1984` to Roman numerals.” Only the public argument is sent to the script on standard input. Programs can transmit it to public sites. Never provide private details, keys or credentials.
3. The worker reads the approved version from the catalog by ID. It runs in a fresh workspace with no login, with a 60-second program timeout, and returns one plain text line of up to 400 characters as evidence. The chat path waits up to 90 seconds including queue time. Use **Revoke program** to cancel permission. Approval is invalidated when the source report changes or is forgotten.

Programs need a running worker. Saving the script preserves its instructions, dependencies declared in the script and example. Changes to the workspace filesystem do not persist. Script arguments are short public values up to 80 characters. Raw scripts, pictures and chat transcripts cannot be passed through the program invocation endpoint.

## Approve a public lookup

1. Ask Akane to learn a public lookup, for example “Akane, learn to check GitHub repository statistics.” Refresh **Learning → Capability research** after research finishes. Existing candidates from an older worker can use **Retry research** to request a mapping.
2. A compatible **candidate** has a **Public lookup** panel. Check the documentation, destination, identifier format, terms, returned fields and sample. The synthetic test proves that the mapping extracts the expected fields from the supplied example. It cannot prove the service works or permits automation.
3. For a bearer-authenticated lookup, set the dedicated environment variable shown on the card in the untracked `.env` and restart. Select **Approve lookup** to authorize that version for all configured operator accounts. Choose **Reject draft** to keep it inactive. No separate image permission is involved.
4. Use the number displayed on the active card. For example, if it is 3, send `/akanebot do lookup 3 owner/repo`. Alternatively ask a direct question with the single public identifier in backticks, for example “Akane, how many stars does `owner/repo` have?” Replace the example with a real public identifier. The model can select an approved tool from the topic list. Code takes the identifier from your message.
5. **Revoke lookup** stops future use and discards in-flight results. Replacing, deleting or forgetting the originating research invalidates the approval. Approving again assigns a fresh tool number. Data already sent cannot be recalled.

The connector performs one HTTPS GET with a fixed host. Its only variable input is a short ASCII slug, a public number of up to eight digits or an owner/repository pair. Use public identifiers only. It accepts JSON and extracts up to six reviewed scalar fields. URLs, private addresses, redirects, arbitrary headers, free-form queries, scripts and write operations are outside this format. These requests count against the normal daily search cap, run only on individual eligible operator messages, and skip replay capture. Disabling `learning.permissions.installTools` suspends lookup execution.

## Discover and approve a service

The **Learning worker** panel on the Learning tab checks the local socket every three seconds while the tab is visible. It shows the current job, queue length, last outcome since startup and whether Akane's self-initiated run is available. Checking status consumes no allowance. This measures worker reachability. Use `pnpm learn status` separately to verify ChatGPT sign-in. Manual CLI jobs run outside this listener.

**Recent learning decisions** shows the latest outcome for up to ten messages in the current session. Open **Why?** there or on the original message in **Conversations** or **History** for a live timeline. `learning.checking` means Akane is assessing the request. `learning.requested` means she asked the worker to start. A saved result produces `learning.proposed`. Skipped or failed attempts include a reason. For older messages use `pnpm explain <messageId>` while their trace files are retained.

1. Run both the worker and the bot. If your systemd service starts both, avoid starting a second worker. Otherwise use `pnpm learn serve` and `pnpm start` in separate terminals. To use the built-in [trace.moe](https://github.com/soruly/trace.moe-api/blob/master/swagger.yaml) service, allow uploads on its card and approve a scene recipe.
2. Ask Akane to learn reverse image search. She can also start discovery on a private source request when no service has upload permission and no discovery report exists. Codex receives a fixed public research task for reverse illustration search. When Akane infers a missing capability without being asked to learn, self-initiated research, discovery and training share one attempt per UTC day, including failures. Explicit requests leave that allowance untouched. For another manual proposal use `pnpm learn discover`. CLI jobs use subscription quota separately.
3. Refresh **Learning**. Inspect the service's documentation, terms, exact destination, request fields and result mapping. Verify them independently. The test checks a synthetic JSON response supplied by Codex. It cannot prove the actual API works. Unsupported APIs produce a report without an install button.
4. Select **Install tool** to accept a mapping. If a key is needed, the panel shows a service-specific environment variable. Put its value in the untracked `.env` and restart the bot. Keys never go in chat, config, worker prompts or the console.
5. Select **Allow uploads** and confirm. Only one destination can be active. To switch, choose **Revoke uploads** first. Changed mappings require fresh approvals. Ask again with a new attachment after approval. Decisions survive restarts in `data/skills.db`. No worker is needed for approved lookups.

Compatible connectors accept a resized WebP via HTTPS multipart POST, optional constant fields, and optional bearer or multipart API-key authentication. Results must expose a JSON array of scored work titles. An ambiguous match yields no title. A title alone cannot establish authorship. Other protocols and arbitrary scripts require separate development.

Send **`/akanebot do source`** with exactly one still attached in the configured private chat. A group, shadow chat, sensitive or explicit picture, forward, quote, animation, concurrent messages or failed download cannot trigger the external lookup. The worker never sees the picture. An approved lookup sends one re-encoded image without the platform URL. The normal vision and reply models still follow the bot's picture rules.

Search requires room under the persona's daily search limit and `pictures.maxEdge` above zero. Withdrawing a message cancels outstanding work but cannot take back a completed upload. Responses include only candidate titles and, for anime scenes, episode numbers and timings. These turns skip replay capture.

## Research a missing tool

Under **Learning → Capability research**, choose **Retry research** on an unresolved report. Confirm the saved public topic to run another Codex search against your subscription. Refresh the page if you left the tab during the job. Failures leave the old draft intact. The retry cannot restore a deleted draft or overwrite a more recent request.

An **unresolved** result means the worker could not verify a method. A **manual** result describes a workflow a person can perform. A **candidate** can be approved when its lookup mapping passes validation or its sandboxed program passes the example run. Older code-only proposals can be retried. For a supported reverse image provider, use **Image source tools** for installation and upload approval.

```sh
pnpm learn research "Find an illustration's original artist using a documented reverse image search API"
```

Supply a public, single-line goal of 5–400 characters. It goes to Codex with web search and the isolated shell available. Keep chat details and credentials out of it. This operator CLI command saves an untrusted draft in `data/research/` and does not install it. Use a chat learning request for in-console review.

## Isolation limits

The controller handles Codex authentication and exposes a single workspace shell through MCP. Direct shell access to the controller stays disabled. The execution container runs as an unprivileged user with a read-only base, no Linux capabilities, no host mounts and no Docker socket. It gets two CPUs, 2 GiB memory, a 1 GiB temporary `/work` directory and 256 MiB in `/tmp`. Each shell call starts in `/work` and shares files within that job. A Python virtual environment, npm, git, compilers, curl and headless Chromium are available. Use a proxy-aware client for network requests.

The execution container has only a job-specific internal network. A proxy in the controller permits public HTTP and HTTPS on ports 80 and 443, checks every resolved address and connects to a checked IP. Raw internet routing, host services, local networks and metadata addresses stay outside the workspace. Docker containers share the host kernel. Code can still perform actions on the public internet. Treat downloaded code as untrusted and review all programs before allowing reuse. Each learning run has a ten-minute deadline and each shell call can run for up to three minutes. Reusable programs run without a ChatGPT login or model invocation in the executor.
