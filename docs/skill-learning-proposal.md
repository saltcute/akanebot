# How Akane could learn new skills

**Design proposal · 2026-12-13 · Pilot implemented**

See [Learning with Codex](learning.md) for the working commands, privacy controls and current limitations. The pilot uses ChatGPT subscription authentication, disposable Docker containers and manual approval. The VM and automatic promotion below are future design options.

I'd give Akane two ways to improve. She can **learn a better way to use tools she already has** and **work out how to add a tool she's missing**. Let her do the first on her own within limits the operator sets. For the second, have her research the service, draft the integration and demonstrate it on examples. The operator reviews the change and decides what data may leave the bot.

Give the work a separate `orchestrator` role. Start it on the same model as `reply`, in a fresh context. Akane stays in charge of the conversation. The orchestrator plans and tests methods. Code controls access, evaluates results and remembers the methods that worked. There's no model training involved.

## What this would feel like

Suppose you've opted your private chat into trying new skills. These are illustrative exchanges.

> **You** (with a still) — Which anime is this from?
>
> **Akane** — looks like a tunnel scene, i can't place it though

She has no scene lookup yet. She records a request to learn `identify anime scene`. Those three words are the only information from this chat that the research job receives. It finds a service, checks how to use it, drafts a connector and tries it against mock responses. You see a proposal with the data it sends, cost, limitations, tests and patch. This service can work without a key. You approve the connector and allow that service to receive stills you explicitly submit for lookup in this chat.

> **You** (with a new still) — `/akanebot do source`
>
> **Akane** — looks like lantern town ep 4 around 12:30, wouldn't bet on it tho

Later you point out that she keeps missing letterboxed frames. She tests a border-cropping option against labelled examples. If it helps without hurting the other cases, she remembers when to use it. Next time she takes the better route straight away. She doesn't have to remember who taught her, and she doesn't send the picture twice to compare.

An illustration takes a different route. Suppose she has learned to use SauceNAO but its connector needs a credential.

> **Akane, privately to the operator** — i can try saucenao for drawings if you set up the key on the bot. don't paste it here

That's the one deliberate break in character. Show setup details in the operator interface. In a group she sticks to what she could tell from the picture. She never starts a DM to ask for setup or returns to an old conversation when a skill becomes available.

## Which model drives the agent?

| Approach | What it buys | What it costs |
| --- | --- | --- |
| Reply model chooses each tool in its usual conversation | Can read nuance like “who actually drew this?” | Every planning turn carries personal context. Tool output can influence both the next action and what she says. |
| Dedicated orchestrator handles every request | Small task context, independent model choice and easy testing | Extra calls on familiar tasks. It can miss what the person meant. |
| **Hybrid** | The conversational side identifies the goal. A separate planner handles unfamiliar work. Code reuses proven methods. | Needs a precise handoff and a way to decline an ambiguous task. |

Use the existing gate for obvious intents. For an ambiguous question, the reply role can choose a structured goal or ask for clarification in character. Planning steps have no effect on mood, affinity or who gets an answer. Ordinary chat gets no extra model call.

**Model choice and agent framework are separate decisions.** Reusing the reply model lets a local deployment fit one LLM in VRAM. Serialize local inference through one queue and give live chat priority over practice. Try a different planner only if held-out tasks show a gain worth the latency and cost.

## Agent runner and isolation

**Decision — use the [Codex TypeScript SDK](https://github.com/openai/codex/blob/main/sdk/typescript/README.md) for agent jobs.** The orchestrator gives Codex one scoped task. Codex can use its native tools, reviewed skills and configured MCP servers within that job. It has its own model configuration. A known recipe runs directly through Akane's tool registry, with no Codex startup on the live reply path.

**Proposed deployment — a disposable Linux VM per learning job**, cloned from a clean image on the bot host or a separate machine. Run one at a time. A VM costs startup time and RAM, which matters less for background learning. A rootless container is a lighter prototype for trusted fixtures. I'd pick the VM before letting Codex try unfamiliar packages or generated code.

```text
Akane → job controller → disposable VM → proposed changes → review
              │              │
              │              └── Codex, scratch files, offline tests
              └── approved services and credential handling
```

- **Outside the VM**, the controller owns authorization, budget, cancellation and artifact storage. It sends a typed brief, minimal source skeleton, approved skill versions and synthetic fixtures. No shared host directories, bot checkout, platform sessions, memory database, personal home or container management socket. Give the VM no route to the bot, operator UI, LAN or cloud metadata.
- **Inside the VM**, start a fresh thread with an empty home, dedicated `CODEX_HOME`, explicit environment and read-only configuration. Run as an unprivileged user. Allow writes to scratch space, disable shell networking and deny permission escalation. Enforce time, CPU, RAM, process and disk limits outside the guest. The [Codex sandbox](https://developers.openai.com/codex/sandboxing/) adds restrictions to spawned commands. Verify it actually works in the guest before starting a job.
- **Network and accounts.** Use a dedicated ChatGPT subscription login for Codex and keep it separate from personal agent sessions. The pilot limits automatic practice attempts. A future VM deployment should restrict outbound traffic and isolate the account from any guest running experimental code. Follow the [guidance for saved authentication](https://developers.openai.com/codex/noninteractive/) on trusted hosts.
- **MCP and skills.** Build each job's catalog from reviewed versions. A documentation job can use a read-only documentation tool. A coding job gets a snapshot of those docs and offline dependencies. Disable other search, plugins and MCP servers explicitly. Use [per-server tool allowlists](https://developers.openai.com/codex/config-reference/) and check each request independently at the gateway. A local MCP process or skill script is executable code. Evaluate unknown packages in a second offline guest without model access, credentials or tools.
- **Example.** Codex can write a SauceNAO connector against mock results. Only after review can the live runtime call it with a picture handle. The gateway verifies the exact provider, authorized image, expiry and remaining uses, retrieves the pixels and attaches the key. Codex never needs the person's picture or the SauceNAO key.
- **After the job**, accept only size-limited, schema-checked reports and proposed diffs. Treat both as untrusted. Re-run checks independently in a clean guest. Destroy the workspace, credentials and session on completion, timeout or cancellation. Persist approved recipes, pinned tools, evaluation results and audit records outside the guest. Keep pending diffs in restricted review storage until rejected, expired or promoted. No guest can modify its own future permissions.

Before enabling real work, demonstrate that a job cannot read a seeded host secret, contact a forbidden destination, call an unapproved MCP tool or leave a file visible to the next job. Cancel a running job and verify the controller revokes its access and discards late output.

## What she learns

A **tool** is a reviewed function with typed inputs, outputs and fixed permissions. A **skill** is a versioned recipe for a goal using those functions. Keep recipes separate from personal memory. A recipe can select an approved operation, bind a typed input, branch on a result and stop. It can't contain arbitrary prompts, executable code, credentials, URLs or chat examples.

For example, here's a candidate recipe she could produce once the scene connector exists. The policy already permits either border setting on a single request.

```yaml
goal: identify_anime_scene
version: 2
requires: [detect_black_borders@1, scene_match@1]
input: attended_still
steps:
  - detect_black_borders: input
  - scene_match:
      picture: input
      crop: if_borders_detected
  - report: best_scene_or_uncertain
```

The learner chose to crop conditionally. Code supplies the pixels, enforces the one-upload limit and decides which results qualify as evidence. The [service specification](https://github.com/soruly/trace.moe-api/blob/master/swagger.yaml) supports choosing original or cropped search. Its combined mode can use two credits, so leave that mode out of the tool.

For another goal, “which release fixed this issue?”, the same framework could combine approved public issue and release lookups. It would need its own evidence rules and tests. Neither goal gives the live planner a browser, a shell or access to a platform account.

### Learning between conversations

1. **Notice a gap.** On a missing method, an uncertain result or an operator correction, create one pending item per goal and failure type. Start with operator requests only. A normal member's suggestion or a provider's response can never install a skill. A human correction is a reason to test a hypothesis. Map feedback to a finite tag such as `missed_letterbox` before the job leaves the chat context. For a completely new goal, ask the operator for a generic brief outside chat.
2. **Try existing tools first.** Give the orchestrator the goal, the relevant tool contracts, the current recipe and labelled practice cases. It can propose a different sequence, parameter choice or stopping rule. Validate the recipe against a closed schema, reject loops and unknown operations, and calculate its worst-case calls before running it.
3. **If a tool is missing, research it separately.** Use a generic brief such as “find a reverse illustration search API that accepts uploaded bytes.” A documentation reader needs source links and excerpts. The current [`SearchBackend`](../src/llm/search.ts) deliberately returns only a gist. Keep research separate, prefer official sources and treat pages as untrusted. Record evidence for authentication, data retention, quota, acceptable use and unresolved questions. If no suitable API exists, offer a manual route.
4. **Build a candidate.** For a new connector, give a coding agent the brief, reviewed documentation, a minimal project skeleton and synthetic fixtures in a disposable workspace. Isolate its home, credentials and network from the bot. Use fake transports and disable network access during tests. Collect a diff, tests and a permission summary. Never load generated code into the running bot. Review dependencies, endpoints and data handling, run `pnpm check` and ship through the normal repository workflow. Enabling a provider remains a separate operator choice.
5. **Compare and promote.** Use a fixed evaluation set the planner can't edit or see while tuning. Compare with the active recipe on the same cases. Require zero policy violations, no new false attributions, no worse accuracy in each supported category and an improvement in correct answers or cost within the latency budget. Sparse or inconclusive evidence leaves the incumbent in place. Start with manual promotion. Later, allow automatic promotion for recipes within an explicitly approved set of operations, providers and costs. New access always needs review.

For the border example, include clean frames, letterboxed frames, dark scenes that resemble borders, ambiguous near-duplicates and unrelated drawings. Mock responses check the logic. To establish whether a service actually improves recognition, use a separate benchmark of operator-owned or licensed images with known answers and explicit permission for that service. Never experiment on incoming chat pictures. Save approved benchmark results for repeatable offline comparisons.

Keep recipe versions, tool versions, evaluation scores and activation history in a small persistent store. Pin one version for a turn. Disable a broken version immediately and allow rollback to a still-permitted predecessor. Revoking a provider invalidates every recipe that depends on it. Operator controls should show what changed, what improved and how to undo it.

## How a live request works

```text
control → perception → body lease → gate and speak decision
    → resolve goal and input → approved recipe or bounded planner
    → check each action → tool → validated evidence
    → normal reply role → send guards
```

On a first attempt with a newly installed tool, the exchange could look like this. Each line is a separate, validated message. Once the recipe is active, code supplies the tool call and the two planner messages disappear.

```text
Runtime → planner    {goal: identify_anime_scene, input: picture_1, allowed: [scene_match], callsLeft: 1}
Planner → runtime    {call: scene_match, picture: picture_1, crop: false}
Tool → runtime       {kind: candidate, work: "Lantern Town", episode: 4, seconds: 750, margin: narrow}
Runtime → reply      {evidence: 1, claim: possible_scene, work: "Lantern Town", episode: 4, seconds: 750}
```

- **Entry.** In [`Runtime.#attend`](../src/runtime.ts), route eligible requests alongside `#maybeLookUp` after the speak decision. Choose one lookup path so a picture request doesn't also trigger a text search. Keep the usual competence, silence and explicit-chat rules. [`/akanebot do`](../src/control/admin.ts) forces an attempt and an answer within the rails. It grants no extra tools or upload rights.
- **Handoff.** Pass the planner a goal, coarse input type, turn-local handles such as `picture 1`, permitted operations and remaining budget. Keep the raw log, transcript, memories, names, account IDs, credentials and other chats out. The planner can request a tool, finish with evidence IDs or report a missing capability. Only the runtime resolves handles and performs actions. Validate every call even when a framework already checked it.
- **Bound the work.** Suggested pilot limits are two planning calls, one external lookup and eight seconds of extra time. Charge searches against the daily cap, meter model calls, and separately reserve provider quota and cost before dispatch. Use per-person limits across linked accounts. No automatic retries, service switching or background replies. Research and practice have their own budget and yield to conversation.
- **Cancel cleanly.** Bind work to the [body lease](../src/body/actor.ts), channel, request, picture and message revisions. Recheck before dispatch and before each send. Abort on preemption, kill, mute, edit, deletion, opt-out, eviction or revoked permission. Discard late results. A preempted request can be requeued, so mark the lookup spent before dispatch and deduplicate by the original request. An upload already made can't be recalled.
- **Report what happened.** Return bounded fields such as work, episode, timestamp, match type and uncertainty. The reply role writes the line and may choose silence where allowed. Bind the answer to the original requester. A valid search with no match can yield “couldn't place it.” Provider errors, refusals and truncation stay silent in groups and raise a redacted operator alert.

## First skill family — finding an image's source

“What is this from?” might mean a scene, a creator's original post or simply another page carrying the image. Preserve the distinction in the result.

| Route | What Akane could learn | Setup |
| --- | --- | --- |
| Visible clues | Read a title or recognize a work from what she already saw. Label it a guess. | No new service, upload or key. |
| Anime still | Use [trace.moe](https://github.com/soruly/trace.moe-mcp) to get a candidate episode and time. | Key optional. Quotas and upload permission still apply. |
| Illustration | Try [SauceNAO](https://saucenao.com/about.html) for a possible work or artist. Its [policy](https://saucenao.com/legal.html) describes temporary image storage and account limits. | Plan for an operator-supplied key. Verify the current API contract and permitted bot usage before enabling. |
| General image | [Cloud Vision Web Detection](https://docs.cloud.google.com/vision/docs/detecting-web) returns full and partial matches, similar images and pages containing matches. | Requires a configured Google Cloud project and authentication. [Google Lens](https://support.google.com/websearch/answer/1325808?hl=en) is a manual option for the person asking. |

A matching page may be a repost. Only credit an original creator when a checked source record supports that claim. On conflicting results, give a lead or abstain. For the pilot, return a title, episode or public work identifier. To later share a clickable source, have code construct it from a vetted public site and validated work ID. Use [link hygiene](../src/links/hygiene.ts), reject private or action links, and keep URLs out of model input, traces and replay. Don't fetch arbitrary result pages or thumbnails.

### Upload and setup rules

Start disabled. For the pilot, name one operator account in config and limit external lookup to its disclosed private chat. Require an explicit per-provider grant and one fresh still attached by that account to the lookup request. Reserve the exact task `source` in `/akanebot do source` for this opt-in. Check the authenticated admin account, task and attachment in code, independently of the gate. Natural-language questions can use visible clues and suggest the command. Group uploads would need a separate design for the poster's consent.

[`seenImage`](../src/reply/pictures.ts) means she looked. A [vision assessment](../src/images/look.ts) can still mark it sensitive. Require a successful assessment of that same image with both sensitive and explicit flags clear, verified still bytes and a live message. Fail closed for unknowns, multiple images, forwards, quotes, backlog, picker links and animations. Send one resized, metadata-stripped copy through a fixed provider endpoint. Never send a platform URL, chat text or identity. Shadow mode uses fakes for these tools.

Route setup requests to a deduplicated operator notice. Allow the private line above only when the verified operator asked in that chat and opted into setup hints. Show the proposed environment variable name, such as `SAUCENAO_API_KEY`, and setup instructions. The operator sets it outside chat in the untracked `.env` and restarts. Only the connector reads the secret. Models see availability alone. A missing credential never causes an upload or a later retry.

Keep pending learning requests separate from reusable methods. Expire pending items with their source and purge them on edits, deletion or forgetting across linked accounts. Persist only methods reproduced from public documentation and independent practice cases. Keep images, handles, provider payloads and task transcripts ephemeral. Skip replay capture for tool-assisted turns initially. Trace only IDs, version, outcome codes, timing and cost. Audit operator changes through `Runtime` and `control.web` if exposed on the authenticated page.

## First milestones

1. **Prove the boundary.** Add a typed tool registry, policy and recipe runner under `src/skills/`. Use a fake scene lookup, `FakeBackend`, `ManualClock` and seeded RNG. Test absent grants, hostile results, mixed senders, sensitive images, duplicate delivery, cancellation during upload, opt-out and budget exhaustion. Assert no leaked data or extra calls on ordinary chat.
2. **Prove learning.** Start without a scene recipe. Have the planner assemble one, save it, restart and reuse it without planning. Give it the letterbox failures and compare versions blindly. Reject a faster recipe that invents credits. Demonstrate rollback.
3. **Prove acquisition.** Start without the illustration connector. Have the research and coding job produce a reviewable SauceNAO proposal with mocked tests and a missing-key notice. Verify that enabling it changes only the approved scope. Measure completion, incorrect attribution, latency and spend.

**Success means the second request benefits from the first.** She can explain a limitation naturally, learn a reusable method, show evidence that it improved, and apply it later without carrying the first person's picture or conversation with her.
