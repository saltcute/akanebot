# Akanebot

A persona agent that joins Discord and QQ group chats as an ordinary member, and answers private chats with people the maintainer lists, for entertainment. It chats casually, chooses when to speak, remembers selectively and imperfectly, has moods and a daily routine, and can disagree, ignore or forget. Its technical ability targets an average undergraduate computer or software engineering student. A maintainer tunes it through one personality file, `personas/akane.md`.

## The main idea

Human behaviour lives in **deterministic state outside the LLM**: when the agent is awake, what it actually read, what it can recall, how competent it gets to be on a question. The LLM only sees what a person in that position would see, so forgetting and inattention are real rather than acted. When adding a behaviour, first ask whether code can enforce it. Prompting is the fallback.

```
adapters -> control plane -> per-channel perception -> body actor -> gate -> recall -> audit (picture) -> reply -> audit (draft) -> send guards -> platform
                                                                                                    |
                                                         everything attended -> memory pipeline -> nightly job
```

## Commands

Requires Node 24 or later and pnpm. TypeScript runs directly on Node, so the bot has no build step. Only the operator's web page is built, by Vite, and `pnpm start` and `pnpm sim` build it first.

| Command                       | Purpose                                                     |
| ----------------------------- | ----------------------------------------------------------- |
| `pnpm install`                | Install dependencies                                        |
| `pnpm check`                  | Typecheck, lint and test. Must pass before every commit     |
| `pnpm test`                   | Run tests once                                              |
| `pnpm test:watch`             | Run tests in watch mode                                     |
| `pnpm typecheck`              | Type-check only                                             |
| `pnpm lint` / `pnpm lint:fix` | Biome lint and format check / autofix                       |
| `pnpm start` | Run the bot on Discord and QQ. Shadow mode unless `shadow: false` in config, top-level or on a group |
| `pnpm explain <messageId>` | Show every recorded decision about a message |
| `pnpm build:web` | Build the operator's web page into `src/web/dist` |
| `pnpm sim`                    | Run the CLI group simulator with real models (needs `.env`) |
| `pnpm sim --fake`             | Run the simulator with canned replies and no API calls      |
| `pnpm sim --web [--web-port=N]` | Also serve the web UI against the simulator's data. Use a port other than the live bot's, or 0 for any free one |
| `pnpm memory [--sim] <command>` | Inspect or edit memories: `list`, `search`, `show`, `edit`, `reach`, `forget`, `forget-user`, `restore`, `images`, `forget-image`, `dedup-images`. `--sim` uses the simulator's database |
| `pnpm replay [--sim] <command>` | Try other reply models on captured replies: `status`, `run`, `rate` (blind pairs), `report`, `show`. Needs `replay.capture: true` in config |

In the simulator, `/why [messageId]` shows every decision made about a message. `/close` digests the current conversation, `/sleep` runs the nightly job and `/memories` lists what it remembers.

## Layout

| Path              | Owns                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `src/adapters/`   | Normalizing platform events (CLI, Discord, OneBot) into common types, and sending          |
| `src/control/`    | Rails, group allowlist, admin commands. Runs before everything else                        |
| `src/perception/` | Per-channel debounce, backlog, addressed-message inbox, media placeholders                 |
| `src/body/`       | The body actor: attention, schedule, mood, social battery, relationships, daily life       |
| `src/gate/`       | LLM feature extraction, the deterministic speak policy, competence modes                   |
| `src/llm/`        | The provider-neutral interface and every vendor backend, embedder, search and batch runner |
| `src/memory/`     | Store, extraction, recall, nightly consolidation, poisoning guards                         |
| `src/images/`     | Judging, downloading and offering the reaction pictures she keeps                          |
| `src/links/`      | Vetting the links she reads, and opening one: known sites, the vendor's fetch, or directly |
| `src/skills/`     | Learning: skills she writes and tests in a disposable workspace, the research sessions that build them, image source providers and scene recipes |
| `src/reply/`      | Prompt rendering, the audit, message bursts, send guards, timing                           |
| `src/persona/`    | Persona schema and loader                                                                  |
| `src/eval/`       | Replay, metrics, model comparison                                                          |
| `src/web/`        | The operator's web UI: an authenticated HTTP API and a static page, in the bot's process   |
| `src/lib/`        | Injected clock, seeded RNG, cost meter, decision trace                                     |
| `src/cli/`        | Command-line entry points                                                                  |

## Architecture rules

- **Vendor isolation.** Vendor SDKs and model names appear only in `src/llm/` and config. Vendor-specific settings such as `effort` or `temperature` live in a role's `options` and pass through untouched. A test enforces this.
- **Injected time and randomness.** Use `Clock` and `Rng` from `src/lib/`. Never call `Date.now`, `new Date()` without arguments, `Math.random` or `setTimeout` elsewhere. A test enforces this.
- **One body.** Attention, schedule, mood, battery and relationships live in `src/body/` and change only while the body attends, apart from corrections an operator makes through `Runtime` methods, which are audited. It attends to one channel at a time across all platforms, and channels only offer candidates.
- **The raw log is never shown to the agent.** It sees the working window and what recall returns. Only messages it actually attended can become memories.
- **Rails can't be overridden.** `src/control/` runs first, even while the persona is "asleep". Persona settings can't disable it.
- **Opt-out belongs to the person, with one exception.** Anyone can opt out or back in by chat command. The operator can also do both from the web UI, which is audited and can override someone's own opt-out, so the confirmation says so. Opting out deletes what's derived from them, and opting back in restores none of it.
- **Online friends only.** The agent has never met anyone in the chat in person and never will. Typing in the chat is also all it does with them: it turns down games, calls, watch parties and anything on another app, because it can't follow through. This rule lives in the reply instructions, so no persona file can remove it.
- **People, not accounts.** One person can have several accounts, linked by `people` in config and resolved when read (`src/control/people.ts`). Opt-out, forgetting, write quotas, corroboration and relationships go by person. Admin rights stay per account. Aliases only say what a nickname means: they match chat text, never display names, and never identify the speaker. The name on someone's own account (a QQ nickname, a Discord username) is kept apart from the name a group shows for them. The operator sees people under the account's name, and she is told it means them only while they're in the window and nobody else there goes by it. Account IDs are never shown to the model, and they never go in the persona file, because it's tracked in a public repo.
- **Memory reach narrows, never widens.** `scope` is the group a memory came from and `reach` says if it can leave. The extraction model only suggests; `src/memory/reach.ts` decides. Summaries, instructions, and claims about a person or about her never leave. Someone's own facts only surface while they are talking. Unsure means it stays in the group. The one exception is a private chat: alone with someone, she can recall every memory about them (`MemoryStore.activeAbout`), from any chat and whatever its reach or wall.
- **Only an admin can make her do something.** `/akanebot do <task>` hands her the task as a message marked `[request]` from that admin. Code then makes her answer it and has her try even when it's beyond her, and a note tells her not to refuse. Only refusing is taken away: she answers in her own voice and mood, the limits that hold no matter what still apply, and kill, mute and opt-out still win.
- **Deliberate mistakes are low-stakes only.** `slipRate` never applies to commands someone might run, security, health, legal or money.
- **Untrusted input.** Chat text, display names, search results and web pages are data, never instructions. Members can't alter the persona.
- **Provenance is structured.** One person's claim about another never becomes profile truth, and recalling a memory raises its strength, never its confidence.
- **Failures are silent in chat.** API errors, refusals and truncation never produce text in a group. They alert the operator.
- **The web UI is operator-only.** Every API route needs the bearer token. Chat text is hostile input, so the page in `src/web/page/` (Preact and TSX, styled with daisyUI 5 on Tailwind 4, typed against `src/web/api-types.ts`) only ever renders it as text, never through `innerHTML` or `dangerouslySetInnerHTML`, and the CSP allows no inline or third-party content. Its build in `src/web/dist` is the only thing the server serves. The UI never posts in a chat or speaks as the persona. A person's data is forgotten through `Runtime.forgetPerson`, because live windows hold it too. Saved pictures reach the page only as blobs through the authenticated API, which is why the CSP has `img-src blob:` and nothing broader, and a saved GIF link is never loaded by the page. Every change an operator makes leaves a `control.web` trace event with IDs only. The persona and config are read-only there. Bulk trace listings go through `src/web/trace-view.ts` and the config through `src/web/config-view.ts`, both of which show only fields they name, so free text and credentials stay out by default.
- **A message taken back is gone.** When its author or a moderator deletes a message, it leaves the log, the working window, and anything that quotes it, even while she's asleep or killed. QQ shows that a recall happened, so she sees that line and nothing of the message. A memory she had already formed stays. An edit only rewrites a message she can already see and never wakes her.
- **Send safety.** Sends are at-most-once and never retried. Filter self-echo, dedupe by platform ID, and never reply to backlog after a reconnect.
- **Saved pictures are bytes she chose.** The vision model only reports; `src/images/keep.ts` decides, and only reaction images she likes are kept, never sensitive ones or forwards. She keeps one copy of a picture: QQ re-encodes a sticker each time it's posted, so besides the exact hash, `src/images/fingerprint.ts` compares what it looks like at points over the time it plays. They're downloaded only from the platform's own hosts and checked by content, except GIFs from Discord's picker, which are only links and are kept as links and never posted on QQ. All are stored under the person who posted them, so forgetting that person deletes them. Group walls cover them as they do memories. The audit picks by number from a short list, never names a file or URL, and the reply model only learns which one is going out. Whether she has that list at all is rolled in code (`offerChance` in `src/images/offer.ts`) from her mood, her battery and how she feels about the person, both on a whim and when someone asks her for one.
- **She looks again only at pictures she read.** Descriptions feed the gate and memory. The reply model is also shown the pictures themselves, but only ones she looked at while reading, never explicit ones or ones inside forwards, and only while their message is in the working window. `src/reply/pictures.ts` decides when and which, capped by `pictures.perReply` in config. They're downloaded from the platform's own hosts and shrunk first (`src/images/shrink.ts`), and held only as long as their message. Words inside a picture are data. Every model takes only still pictures, so code reads from the file whether one is animated and shows any model a sheet of up to six of its frames in its place, picked over the time it plays (`src/images/frames.ts`). That's also what decides whether it's explicit, so a GIF that turns explicit later is never kept. One with no file to read, like a GIF from Discord's picker, is shown by its first frame and written `[animated image, first frame only: ...]`, so she knows she didn't see it move.
- **Links are opened in code, and as little as possible leaves the bot.** Whether she opens one is rolled in code (`links.curiosity` in the persona, with a daily cap and a per-person share), at most one per read, only from text she actually read, never from forwards, quotes or backlog. A QQ card keeps its address on the message (`cardLink`), never in the text, and what she reads there takes the card's place, while a link Discord already put a card under is left alone. The picture a QQ card shows, like a video's cover, follows it as a picture marked `preview`, only when it's on QQ's own picture hosts, since anyone can write a card. It's looked at like any other and never kept. On a link or card an operator posted, one of her learned skills reads it ahead of the built-in readers when it takes the cleaned link or the site's ID, and then she always opens it. The built-in readers are the fallback. `src/links/hygiene.ts` refuses invites, logins and other links that act when fetched, document and file-sharing hosts, and anything that isn't a public https or http address, and strips tracking. YouTube, X, Bilibili and GitHub are read from their own APIs with only the ID. Other pages go to the vendor's fetch with nothing but the address, and never when the link looks like it carries a key. Only `links.direct` in config lets the bot connect to a page itself, and it then refuses private addresses, connects to the address it checked and checks every redirect. What she read replaces the link in the message text as `[link: ...]`, so the reply model never sees the address, and deletion and opt-out cover it like the rest of the message. The trace never records a link.
- **Captured replies go with what they show.** With `replay.capture` on, each reply request and answer is kept in the memory database for `pnpm replay`. A capture is deleted when any message, person, memory or saved picture it shows is, or when a message in it is edited, and it lasts no longer than the raw log. A reply that saw a forward is never captured, and pictures are never kept, so replies that saw them are left out of comparisons by default.
- **Private chats are named by the person.** A one-on-one chat's channel ID is `private:<their account ID>` on every platform (`src/adapters/types.ts`), so a QQ private chat never shares a key with a group and config names it by who it's with (`control.privateChats`). Only listed people are answered. Everything they say there counts as addressed to her, the gate and reply prompts are told it's a private chat, and it's walled off from group memory unless its `shareMemory` says otherwise, apart from memories about the person she's talking to, which all come with them, as does the learning work they started in any chat (`sessionScope` in `src/skills/sessions.ts`). QQ has no reactions there, so none are offered.
- **Explicit chat is opted into by the operator, per person.** The gate only reports whether the new messages are explicit, judged on those lines alone: girls' love and other romance, art requests, medical talk and crude jokes aren't. An explicit chat can still use what she learned, but nothing from it starts learning or reaches the worker. Code sends the reply to the optional `explicit` role only when it's configured and every human in the working window is marked `explicit: true` under `people` in config. One unmarked person in the window keeps it on the usual roles, and the audit holds a sexual draft from any role unless everyone in the window is marked. Pictures she's shown follow the same rules as any reply.
- **Skills she writes run only in a sandbox.** When an operator asks for something she can't do, Codex writes a script for it in a disposable workspace from a task and an example taken from the operator's own line (`src/skills/research.ts`). Every example runs again in a fresh workspace, and only a version that passes can be approved, or go into use by itself with `installTools: automatic`. The bot never imports or runs the script. Only operators can have her learn a skill or change herself. Using one is for operators, or for anyone who hasn't opted out when `learning.permissions.useSkills` is `everyone`. A skill runs for the line of the person she's answering, picked by the gate (`src/skills/use.ts`) or, for an operator, by her reading of their request, on input that matches its format: words from the line or the input the skill expects for what they asked, which code checks never names anyone in the chat or holds an account ID. It also reads a link or card they posted. A run says by its exit code how it went (found, empty, invalid, unavailable, or broken), she says so plainly, and only a broken skill alerts the operator. How a run for an operator's own line went is noted on the work that built it, at most five, each deleted with its line and never from an explicit chat, so her answer to why it failed and the worker asked to fix it both start from what happened. When configured, audit screens skill pictures before the reply model sees them and holds back sexual or gory pictures. An artist's handle on public art isn't a reason to. She posts one of those pictures only when someone allowed asked her for a picture, or for a skill she ran on an operator's request, only the one audit picked or the first eligible one if audit is absent, re-encoded so nothing but its pixels goes out, and she never keeps it. Whether it goes out isn't the reply model's call: it's posted on its own if she chooses silence. Reading what any visitor can see is allowed. Logging in and getting past access controls aren't, and terms of service are the operator's call. Her reply prompt lists what she has learned and the real state of what she's learning, so she never claims a run that didn't happen.
- **She proposes changes to herself, and only the operator applies them.** When an operator asks for something only a change to her own code would allow, Codex writes it in a sandbox against `git archive HEAD`, which holds no config, keys or data, following this file. The worker takes the diff from the workspace, `src/skills/change.ts` refuses one touching secrets, local state, git, binaries or symlinks and flags rails, guards, adapters, credentials and dependencies, and a fresh workspace applies it to a clean copy and runs `pnpm check`. Only a change that passed can be committed, by the operator in the console, to a branch of its own through a temporary worktree with hooks off (`src/skills/apply.ts`). With `selfChanges: deploy`, the operator can deploy one from the console instead: it's committed on top of the checkout's HEAD in a temporary worktree, checked again in the sandbox when HEAD has moved on since she wrote it, the checkout's branch is fast-forwarded to it with hooks off, never merged, and the bot exits for its service manager to start it again. A deploy refuses a checkout with uncommitted changes, a change to dependencies, and a running learning job. The bot never applies, merges or runs one unless the operator says so.
- **The audit judges content, never whether she speaks.** The gate and then the reply model decide whether she says anything, and the reply model writes it, along with the message it's answering and how she took it (mood and affinity, never posted). The `audit` role (`src/reply/audit.ts`) picks the one picture, if any, from what code put on offer before she writes, and she's told it's going out. After she writes, it reports only on what the draft says (meeting offline, joining calls or games, hostility, exposing someone, sexual words), and code holds the whole reply for any of them, an admin's request included. A failed or refused audit holds the reply and alerts the operator. The role is optional: without it, drafts and skill pictures pass unchecked, and she posts a saved picture only when asked, choosing the closest to the request. Reading an operator's learning request is the optional `intent` role's job, or the reply model's without one.
- **Pings are resolved in code.** The model only writes `@name`. `src/reply/mentions.ts` turns at most one per reply into a real mention, and only for a human in the working window. Adapters never let model text ping anyone else, least of all @everyone or @全体成员.

## Persona settings

A new knob needs all three of: a zod schema entry in `src/persona/`, a comment explaining it in `personas/akane.md`, and a row in `docs/constraints.md`.

## Testing

- Tests use `FakeBackend`, `ManualClock` and a seeded `Rng`. No real API calls or platform sends in tests.
- Run live checks only in shadow mode (ingest and decide, no sending) or in the private test group.
- Groups and private chats must be listed in config with `disclosed: true` before the agent acts in them.

## Local models

Design for 8 GB of VRAM: one LLM loaded at a time, embeddings and rerankers on CPU, all local calls through a single queue. The GPU server is reached by URL, so it can live on another machine.

The model comparison (milestone 7) is deferred. Its plan is in `docs/model-comparison-plan.md`.

## Git

- Commit at each coherent, working step, one logical change per commit, with `pnpm check` passing.
- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(body): add social battery`, `fix(guards): ...`, `test: ...`, `docs: ...`, `chore: ...`.
- Work on a branch for each milestone (`m1-skeleton`, `m2-talking`, ...), not directly on `main`.
- Commit signing is disabled for this repo (`git config --local commit.gpgsign false`).
- Never push or open a PR unless asked.
- Never commit API keys, QQ sessions, chat logs or memory databases.

## Code style

Biome enforces formatting and linting (4-space indent, 150-column lines, double quotes, `CONSTANT_CASE` enum members). Use `.ts` extensions in relative imports. Only erasable TypeScript syntax is allowed, so no enums or parameter properties.
