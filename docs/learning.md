# Learning with Codex

Akane has a disposable Linux workspace. When an operator asks her for something she can't do yet, she writes a program for it there, tests it on real input, and keeps it as a **skill**: a script with one input that returns text and up to two pictures. Once a skill is in use she runs it whenever the operator asks for what it does, without another config edit or deployment. For anime stills, the built-in trace.moe connector also learns when to crop and how to handle close matches.

The feature defaults to off. The operator can also ask Codex to research an unfamiliar task outside chat. The [design proposal](skill-learning-proposal.md) covers longer-term plans.

## Try it locally

Use Node 24+, pnpm and a local Docker engine on Linux x64 or arm64 with [isolated bridge networking](https://docs.docker.com/engine/network/port-publishing/#gateway-modes) and multiple network attachments. This setup was exercised with rootless Docker 28.4. Run commands in the repository root. Use a trusted local checkout and a private host.

```sh
pnpm install
pnpm learn demo
pnpm learn build
pnpm learn verify
```

The demo uses an in-memory database and synthetic proposal. The build prepares the Codex controller and a separate execution image. Rebuild after updating the worker, workspace, schemas or dependencies. `pnpm learn serve` also rebuilds by itself when it starts and finds the images older than the files they're made from or the code that builds them, as after you deploy a change to the worker. It makes everything it copies in readable by the job's user, since the service runs with umask 077. It never builds them the first time. Verification runs the CLI offline, exercises Python and Node in a separate workspace, and checks that the login volume, bot files, Docker socket and direct network route are absent. None of these steps uses subscription quota.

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

In any enabled group or private chat, ask Akane directly in a single message. You can mention her, call her by name, ask whether she can do something, or just tell her to. No command is required. A line that does none of these, like a follow-up while you're already talking with her, is checked too when the gate judges it was meant for her. Put an example in the same line when there is one, such as a video ID, so she tests on what you actually meant.

| Example | What can happen |
| --- | --- |
| “你能看 b 站视频的封面和简介吗 BV1xx411c7mD” | She writes and tests a program that reads a video's description and cover from its ID, then answers about that video. |
| “Akane, could you learn to check Steam game prices?” | She builds a price lookup skill. |
| “能不能按关键词搜 Pixiv 插画？” | She builds a keyword search skill. |
| “Learn to convert decimal numbers to Roman numerals” | She builds a local conversion skill. |
| “小茜，学一下怎么用 SauceNAO 找插画出处” | Research a reverse image search service for review. |
| “Learn how to identify the episode from an anime screenshot” | Propose a scene recipe for review. |

She only starts something new when none of her abilities already does it. Reading a link only gives a page's title, author and short description, so pictures or other parts of a page count as new. Anything she does just by writing or speaking her reply, like singing a few lines in a voice message or saying something in another language, is never new, so “你会唱歌吗” or “用日文再说一遍” only gets an answer. Ask her to learn it to have her work on doing it better. To tell a line that only answers her from a request, the intent model also sees up to three lines she said in the ten minutes before it, and is told never to take a task or guidance from them.

**What the worker gets.** The intent model turns your line into a short English label, a task of one or two sentences that keeps your constraints, and an example copied word for word from your line. Code checks that the example really is in your line. That task and example go to Codex, together with any guidance. Guidance goes as the intent model paraphrased your line, or as you typed it in the console, and nothing screens it for keys, names or personal details, so keep out what Codex shouldn't see. From chat, forwards, quotes, cards and other people's lines never go, and a line containing someone's account ID or a run of 32 or more letters and digits isn't considered at all.

**How it's built.** Codex searches, writes the script, and runs it for real on your example and other real inputs until it works. It may read anything a visitor can see without logging in, including the public JSON endpoints a site's own pages use. It may use an API key or token you give the task (see [Keys](#keys)), but it may not log in, use passwords or cookies, get past paywalls, captchas or rate limits, or act on anyone's account. Terms of service are your call: Codex notes anything relevant on the skill's card but doesn't refuse because of it. Your guidance overrides its own choices of method, source and scope. It reports `ready` with the skill, or `blocked` with exactly what it needs from you, such as a key or another source. When it needs a key, Akane says what it's for and asks you to add it in the console.

**How it's checked.** A fresh workspace runs every example again. Each must exit cleanly and contain the pieces of text Codex said a correct answer contains. Only then is the version usable. Then, depending on `installTools`, it waits for approval or goes into use. If it went into use and your line had an example, she runs it on that example and replies to your request with the result.

**Direct operator requests have no daily learning cap.** A concrete request can start work even when her curiosity is low. Ordinary questions she can answer directly stay in chat. To explicitly refresh a known skill, ask her to learn it again or use `/akanebot learn <skill>`. A refresh saves a new version, and an active one replaces the old. Natural requests use her usual conversation choices. She can learn without replying.

Jobs run one at a time in arrival order. The worker holds waiting jobs in memory. Withdrawing the message cancels the request, and restarting the service clears the queue. ChatGPT subscription limits and the bot's normal model budget still apply. Check the Learning tab for job status.

The reply role assesses each eligible operator line separately, even when several arrive together. Quoted content, forwards, web pages, attachments and other speakers' lines stay out of that assessment. This can add a model call per line. Muted, opted-out, killed, shadow, edited and backlog messages cannot start learning. Neither can a line the gate finds explicit, though she still uses the skills she has there, and can answer about work in progress or stop it. Editing or removing a source or guidance message drops the associated conversation and the skills it produced. Forgetting the requester covers their linked accounts. Information already sent cannot be recalled.

### Asking about access

Ask “你能联网吗？” or “Can you make HTTP requests?” to ask about existing access. Akane gets a fresh description of web search, remaining search availability and which links she can read when she replies.

When an authorized operator is the only new speaker, Akane is also told that she can build skills, whether her sandbox is up or busy, the skills she has learned, and the real state of anything she's working on in that chat. She's told that list overrides older memories of not being able to do something, and that she can't see inside the work, so she never claims she ran or queued something herself. A reachable worker does not guarantee that an individual site will work. Private image lookup depends on an active provider and upload permission. Replies that include the learned skill list in their input are excluded from replay capture.

## Guide ongoing research

Use the same operator account, in the chat where you started the task or in a private chat with her, which reaches every task that account started anywhere. Address Akane directly and put your instruction in your own message. Akane remembers the last task you started or discussed in each chat for 30 minutes, including across restarts. After asking “How is the Pixiv research going?” you can say “Try again with keyword search.” Another job running in the background does not change that focus.

A finished task starts another run from a line that doesn't mention her, name her or reply to her only while it's in that focus, or she reported on it in the last ten minutes. Otherwise a passing remark that happens to read like a direction would set an old task going again.

Name another topic to switch, or reply directly to a visible research update or status answer to target its run. If several tasks fit and no context singles one out, Akane can ask which topic you mean. The Learning tab also lets you choose a specific conversation. Clearing the chat context, withdrawing the message that set the focus, or starting a newer run from the console invalidates the saved selection.

| What to say | What happens |
| --- | --- |
| “小茜，试试用 Playwright，只需要关键词搜索。” | Sends a summary of the new method and constraints to the current job. |
| “不要管协议，直接用这个 api” | Overrides an objection the work raised. Codex follows it. |
| “Akane, how's the Pixiv research going?” | Gives Akane the current state and tool activity for a short update. |
| “Stop researching Pixiv.” | Cancels the queue entry or interrupts the active worker. |
| “Try another approach on the Pixiv research.” | Continues with the earlier findings in a fresh workspace. |
| “Remember to prefer keyword search for this skill.” | Saves a preference for future research on this topic by the same account in this chat. |
| “为啥坏了” right after a skill failed | Answers from how that run went, without guessing why. |
| “看一下为什么搜索失败” / “Check why it fails.” | Starts another run on that skill, telling Codex the input, outcome, stderr line and output of your recent uses. |

**Uses of a skill.** When a skill runs for your own line, how it went is noted on the work that built it: the input, whether it found something, found nothing, broke or never reported back, the last line of its diagnostics and the start of what it printed. Up to five are kept, each deleted with the line it ran for, and none from anyone else's line. In a chat that reaches the work, that run becomes what you're talking about for 30 minutes, so "it" means that skill. Akane is told how her last use went and that she can't know why without looking. A question about why is answered from the record, and asking her to look into it or fix it passes the recent uses to Codex with your guidance.

In **Learning → Research conversation**, choose the task and enter a public instruction. **Send guidance** updates the current job. **Remember** also saves the instruction for future work. **Stop** cancels the current run. **Resume research** starts a new run and can take additional direction. These actions never post from the console into a chat.

Under **Remembered notes**, use **Add note**, **Edit** or **Delete** to manage preferences for the selected research conversation. New notes also go to an active worker. Changes cannot undo instructions already read or change copies in other conversations. When research resumes, the worker receives the last ten saved preferences. Keep secrets under **Keys**.

### Keys

Some services need an API key or token, like an API you deployed yourself or a site's free developer key. When Codex finds that the best method needs one, it reports the run as blocked and lists each key by an environment variable name ending in `_KEY`, `_TOKEN` or `_SECRET`, with what it's for and where to get it. Akane tells you so in chat and points you to the console. She never asks for a key in chat, so don't paste one there.

Enter the key under **Keys** on the task's research conversation, then **Resume research**. You can also add a key before it's asked for, under the name you want Codex to use. A task holds up to four keys. Each value is at least eight characters with no spaces.

- The value goes to the bot once and is never shown again. The console shows only whether each key is set. The trace records only which task changed.
- Keys are stored in `data/skills.db` with the task, and are deleted with it, as when you delete the line that asked for it or forget the requester. Removing a key stops the skill from running: Akane says it's unavailable until you add the key again.
- The learning service reads keys from the database itself, so they never cross the socket from the bot. Codex's shell calls and every run of the skill get them as environment variables, never as files, and a skill run gets only the keys its program says it reads.
- Codex is told to read a key only from its variable and send it only to the service it's for. Wherever a key's value shows up in shell output, findings, the report or what the skill printed, it's replaced by its name, such as `[PIXIV_API_KEY]`. A script that writes a key into itself then fails its fresh run. Codex can still see a key if it tries to, so only give it keys you're willing to have used by the sandbox and seen by the Codex service.

While Codex is running, the controller uses [active-turn steering](https://developers.openai.com/codex/app-server/) in the existing workspace. **Delivered** means Codex accepted the instruction. If guidance arrives during final validation, the worker can make a follow-up pass. The timeline reports tool starts, finishes and results without storing raw shell commands, credentials or model reasoning.

Sessions live in the skills database. After completion, failure or restart, resuming uses the saved findings, previous guidance and the latest available draft from the same source. Temporary files and processes do not persist. A restarted service leaves interrupted work available to resume manually. Resuming uses Codex subscription quota. Replacing a report invalidates its previous tool approval.

The signed-in console can manage all sessions. Chat controls are restricted to the operator account that started the task, even when accounts are linked, and to the chat it started in or a private chat with that account. A group never reaches a task from another chat. Updates on a run go to the chat you asked from. Guidance goes to Codex as written, links included, so keep keys and private material out of it. Put keys under [Keys](#keys).

Learning never grants image upload permission. The main bot process never imports or executes generated code. Only the isolated workspace runs scripts.

### Chat check-ins

When you start or resume work in chat, Akane can quote that message in the same chat with one progress note, one question and a final result per run. A progress note waits two minutes and is dropped if the run finishes or asks first, so a quick run only reports its result. If her question goes unanswered and the run then ends blocked or unverified, she doesn't repeat it as a result. Routine searches and commands stay in the Learning tab. Group updates are visible to everyone there. Akane writes each reply in the language of the request from the worker's public findings and test results. The final result depends on the outcome:

| Outcome | What she says |
| --- | --- |
| learned | The skill is in use. If your line had an example, she answers your request from its result and can describe the pictures it returned. |
| review | It works and waits for your approval in the Learning tab. |
| blocked | What was tried and what she needs from you. |
| unverified | It didn't pass its fresh-workspace run. |

She can use those findings again when you ask about progress. Raw shell output, scripts and credentials are excluded. If she cannot produce a safe reply, the update stays in Learning.

Reply directly to her question from the same operator account with a short example or preference, such as “Keyword search first.” The worker waits up to 90 seconds from asking, then continues if possible. If the run has finished, giving a new instruction such as “换成浏览器自动化吧” can start another run with the previous findings and draft. When there is no saved selection, a single check-in still in view can supply context for ten minutes. Say “继续研究” or “resume research” to retry it without adding a constraint. When several tasks are in view, reply to the relevant update or name the task. Review skills and add keys privately in the console, never in chat.

Check-ins require the request to still be in her working window. Stale updates expire, and a restart does not replay them. Muting, shadow mode, opt-out and normal send limits apply. Runs started only from the console stay in the console.

## Changes to herself

Some things no skill can do, because they're about how she herself works: what she notices in a message, what she can send, when she answers. When an operator asks her for one of those, she writes the change to her own code instead, for you to review.

| Example | What happens |
| --- | --- |
| “你能不能改一下自己，让你能把技能拿到的图发出来” | She writes a change that lets her post those pictures. |
| “Make yourself able to read voice messages” | She writes a change for voice messages, if the platform makes it possible. |

1. **Writing it.** The worker gets `git archive HEAD` of the repository she runs from, so nothing ignored by git, like `config.yaml`, `.env` or `data/`, is in it. Codex reads AGENTS.md, makes the change with tests on a disk volume of its own, and runs `pnpm check` until it passes. Your guidance in chat steers it like any other research.
2. **Checking it.** The worker takes the diff from the workspace itself. A diff that touches secrets, local state, `node_modules`, git, binaries or symlinks is refused. Then a fresh workspace with no login applies it to a clean copy and runs `pnpm check`. Only that result counts.
3. **Reviewing it.** **Learning → Proposed changes** shows the title, summary, risks, the files it touches, a warning for anything touching rails, send guards, adapters, keys, memory, the console or dependencies, the check output and the whole diff. She tells you in chat when one is waiting.
4. **Applying it.** **Commit to a branch** applies the diff to the commit it was written against and commits it to `akane/change-<id>`, in a temporary worktree with git hooks off, so your checkout stays as it is and nothing in the change runs. Review the branch, merge it yourself and restart. The worker rebuilds its images when it starts if the change reached them. Until then the change does nothing.
5. **Deploying it.** With `learning.permissions.selfChanges: deploy`, **Deploy** does all of that from the console. It commits the change on top of what the checkout runs now, in a temporary worktree with hooks off. If the checkout has moved on since she wrote it, the sandbox runs `pnpm check` again with the change on top, and a failure applies nothing and shows the output. Then the checkout's branch is fast-forwarded to that commit, never merged, and the bot exits with code 75 for its service manager to start it again on the new code. The page follows each step and picks up again when she's back. A deploy refuses a checkout with uncommitted changes or no branch, a change to `package.json` or the lockfile, which needs `pnpm install`, and a running learning job, which the restart would cut off. Only use it under a service manager that restarts the bot when it exits with an error, like a systemd unit with `Restart=on-failure`. Started any other way, the bot just stops. To undo a deploy, revert its commit and restart.

Read the whole diff before committing or deploying. Once running, a change has the bot's access to its tokens, chat logs and memories. Set `learning.permissions.selfChanges: disabled` to turn this off. A change is never started on her own initiative, only when an operator asks. To try one outside chat, run `pnpm learn change "<task>"`, which saves the report and diff in `data/research/` and applies nothing.

## Use the sandbox

For an open-ended task, run this on the operator machine while the worker is idle. It uses the dedicated ChatGPT login and prints a response and command count. Files disappear when the task ends.

```sh
pnpm learn sandbox "Write a Python program for Roman numerals, test it on 1984, and verify the answer independently using Node."
```

To keep an ability, ask Akane in a live chat instead.

## Learned skills

**Learning → Learned skills** lists every version with its state, what it does, when she uses it, its input format and any flag for adult results, the example runs, the hosts it contacts, any terms Codex noted, and the full script.

| State | Meaning |
| --- | --- |
| pending | Passed every example in a fresh workspace. Approve it to put it in use. |
| active | In use. Only one version of a skill, and one skill per name, is active at a time. |
| draft | Blocked, or failed its fresh-workspace run. Never runs. Guide or resume the research to try again. |
| superseded | A newer version took over. |
| revoked / rejected | Stopped by you. A revoked version can be approved again. |

**Who can use one.** By default only operators. With `learning.permissions.useSkills: everyone`, anyone who hasn't opted out can have her use what she learned, with no limit on how often, while learning and changes to herself stay with operators. An operator's link that a skill reads is always opened. Anyone else's is opened when it's sent to her or when she's curious.

**How she uses one.** When someone allowed talks to her, the gate is shown her active skills and may pick one, and writes its input, such as the tag 百合 for “来张女同”. When the gate misses, her reading of an operator's request, on the stronger reply model, can pick one too. Code runs it only if she decided to answer, and hands it the input exactly as the model wrote it. Nothing checks the format or looks for names, account IDs or adult words. The model is told the format and asked to leave out names and personal details, and the skill itself says when it can't use something. The skill runs in a fresh workspace with no login, a 60-second limit and a 90-second wait in total. Skill runs have a lane of their own, two at a time, so they never wait behind research or a change, and the worker keeps one pair of fresh containers set up ahead, so a run waits only for the script. Every pair runs once and is thrown away, so nothing from one person's run reaches the next. She reads its text exactly as printed, links included. Only the value of a key you gave it is replaced by the key's name. A skill that prints more than 64 KB fails rather than being cut short, and she's told when files it saved couldn't be passed on: it can return two pictures of up to 4 MB each. When configured, audit describes the pictures, including whether one looks sexual or gory, and holds none back. The models look at shrunk copies. She answers from the result in her own words. A skill never starts her learning the same thing again.

**Adult results.** A skill whose source can return adult results leaves them out by default and names a flag that lets them in, such as `--allow-r18`, shown on its card. The model that writes the input is told about the flag and decides whether to use it, in any chat. The gate is also told whether everyone talking is marked `explicit: true`. Code never adds, removes or blocks the flag, so a skill can return adult results in a chat where not everyone is marked. Audit is still told not to pick a picture that looks sexual or gory to post, and still holds a sexual draft there. With audit empty, the first skill picture goes out whatever it shows.

**How a run went.** A skill's script says so by how it exits: 0 with a result, 3 when nothing matches, 4 when the input doesn't work (like an ID that doesn't exist), and 5 when the site refused or is down. Any other code, or running out of time, means the skill is broken. The script's explanation and the last line of its diagnostics come back with it. She tells the person plainly that nothing turned up, what the input needs, or that the site isn't answering, and you get an alert only for a broken skill. Examples can expect "found nothing" or "invalid" too, so a version is checked on those cases before it's used. Skills written before this exit with an error when they find nothing, so ask her to work on one again to bring it up to date.

**Posting what a skill brings back.** When someone allowed asked her for a picture and a skill brought one back, or a skill she ran on an operator's request did, the audit may pick it to go after her reply, or on its own if she says nothing: whether it goes out isn't hers to judge. Without audit, the first eligible skill picture goes out. It goes out as the file the skill saved, metadata included, and it's never saved. Anyone else asking gets her words only.

**Links and cards.** When someone who may use her skills posts a link, or a QQ card with one behind it, and she decides to open it, the gate's model is asked whether a learned skill reads it, and writes the skill's input. That's one extra model call per link. It's given the cleaned link and the site's own ID (a Bilibili BV, a YouTube video ID, an X post ID or a GitHub owner/repo, with b23.tv links followed to their video). She's shown all it returned when she replies. A one-line record takes the link's place as `[link: …]`, shortened and without links, with what its pictures show. If it fails, the built-in readers read the link as before, and everyone else's links always go to them. An operator's link that one of her skills reads is always opened, whatever her curiosity. So to teach her a better way to read some kind of link, ask her while sharing one, for example "这种卡片你能看到封面吗" with the card: the card's link is the example she builds and tests on. A QQ card's own picture, like a video's cover, is also shown to her as a picture when it's on QQ's own picture hosts, and never kept.

**Revoking** stops a skill, and a result still in flight is discarded. Deleting or editing the request that produced it, or forgetting the operator, removes it. Data already sent cannot be recalled. Disabling `learning.permissions.installTools` stops all skills.

## Discover and approve a service

The **Learning worker** panel on the Learning tab checks the local socket every three seconds while the tab is visible. It shows the current job, queue length, last outcome since startup and whether Akane's self-initiated run is available. Checking status consumes no allowance. This measures worker reachability. Use `pnpm learn status` separately to verify ChatGPT sign-in. Manual CLI jobs run outside this listener.

**Recent learning decisions** shows the latest outcome for up to ten messages in the current session. Open **Why?** there or on the original message in **Conversations** or **History** for a live timeline. `learning.checking` means Akane is assessing the request. `learning.requested` means she asked the worker to start. A saved result produces `learning.proposed`. Skipped or failed attempts include a reason. For older messages use `pnpm explain <messageId>` while their trace files are retained.

1. Run both the worker and the bot. If your systemd service starts both, avoid starting a second worker. Otherwise use `pnpm learn serve` and `pnpm start` in separate terminals. To use the built-in [trace.moe](https://github.com/soruly/trace.moe-api/blob/master/swagger.yaml) service, allow uploads on its card and approve a scene recipe.
2. Ask Akane to learn reverse image search. She can also start discovery on a private source request when no service has upload permission and no discovery report exists. Codex receives a fixed public research task for reverse illustration search. When Akane infers a missing capability without being asked to learn, self-initiated research, discovery and training share one attempt per UTC day, including failures. Explicit requests leave that allowance untouched. For another manual proposal use `pnpm learn discover`. CLI jobs use subscription quota separately.
3. Refresh **Learning**. Inspect the service's documentation, terms, exact destination, request fields and result mapping. Verify them independently. The test checks a synthetic JSON response supplied by Codex. It cannot prove the actual API works. Unsupported APIs produce a report without an install button.
4. Select **Install tool** to accept a mapping. If a key is needed, the panel shows a service-specific environment variable. Put its value in the untracked `.env` and restart the bot. Keys never go in chat, config, worker prompts or the console.
5. Select **Allow uploads** and confirm. Only one destination can be active. To switch, choose **Revoke uploads** first. Changed mappings require fresh approvals. Ask again with a new attachment after approval. Decisions survive restarts in `data/skills.db`. No worker is needed for approved image lookups.

Compatible connectors accept a resized WebP via HTTPS multipart POST, optional constant fields, and optional bearer or multipart API-key authentication. Results must expose a JSON array of scored work titles. An ambiguous match yields no title. A title alone cannot establish authorship. Other protocols and arbitrary scripts require separate development.

Send **`/akanebot do source`** with exactly one still attached in the configured private chat. A group, shadow chat, sensitive or explicit picture, forward, quote, animation, concurrent messages or failed download cannot trigger the external lookup. The worker never sees the picture. An approved lookup sends one re-encoded image without the platform URL. The normal vision and reply models still follow the bot's picture rules.

Search requires room under the persona's daily search limit and `pictures.maxEdge` above zero. Withdrawing a message cancels outstanding work but cannot take back a completed upload. Responses include only candidate titles and, for anime scenes, episode numbers and timings. These turns skip replay capture.

## Build a skill from the command line

```sh
pnpm learn research "Given a Bilibili video ID, return its title, description and cover." BV1xx411c7mD
```

Supply a single-line task of 5 to 600 characters and optionally one example input. It goes to Codex with web search and the isolated shell, and every example is run again in a fresh workspace. This saves an untrusted report in `data/research/` and installs nothing. Ask in chat to keep a skill.

## Isolation limits

The controller handles Codex authentication and exposes a single workspace shell through MCP. Direct shell access to the controller stays disabled. The execution container runs as an unprivileged user with a read-only base, no Linux capabilities, no host mounts and no Docker socket. It gets two CPUs, 2 GiB memory, a 1 GiB temporary `/work` directory and 256 MiB in `/tmp`. Each shell call starts in `/work` and shares files within that job. A Python virtual environment, npm, git, compilers, curl and headless Chromium are available. Use a proxy-aware client for network requests.

The execution container has only a job-specific internal network. A proxy in the controller permits public HTTP and HTTPS on ports 80 and 443, checks every resolved address and connects to a checked IP. Raw internet routing, host services, local networks and metadata addresses stay outside the workspace. Docker containers share the host kernel. Code can still perform actions on the public internet. Treat downloaded code as untrusted and review all programs before allowing reuse. Each learning run has a ten-minute deadline and each shell call can run for up to three minutes. Reusable programs run without a ChatGPT login or model invocation in the executor.
