# Human constraints and their knobs

Every setting in the persona file, and whether code acts on it yet. "Validated" means the value is checked when the file loads but nothing uses it so far.

When she reads a new message from a person that @-mentions her or calls her by name, the reply model always decides whether to speak. This skips both the gate's random choice and the chance of just reacting with an emoji. The model can still choose silence. Only an admin's `/akanebot do` request requires an answer. When configured, the audit can hold a reply whose content breaks a limit, including a forced reply.

For other messages, `talkativeness` and `ignoreDirectAsks` affect the gate's first decision. Whenever the reply model gets a turn, it reads the conversation before deciding whether to draft anything.

| Knob | Controls | Status |
|---|---|---|
| `name`, `aliases` | Names that trigger a reply decision. Plain text matches need at least two characters. Pings to other people are excluded | Active |
| `timezone` | Local time shown to the model, as an IANA zone so daylight saving is automatic. `AKANEBOT_TIMEZONE` in `.env` overrides it | Active |
| `talkativeness` | How likely it joins a conversation it wasn't pulled into | Active |
| `ignoreDirectAsks` | Chance of leaving a direct question on read before the reply model sees it, unless it pings or names her | Active |
| `maxCharsRead` | Messages longer than this are cut off before the model sees them | Active |
| `skills` | Competence per subject, compared with each question's difficulty | Active |
| `slipRate` | Chance of a mistake when working something out, never on high-stakes topics | Active |
| `maxCodeLines` | Code longer than this is never sent | Active |
| `stubbornness` | How rarely it concedes on matters of taste | Prompt only |
| `schedule` | Sleep and busy hours. While busy it only checks its phone now and then | Active |
| `schedule.busy[].mentionUrgency` | Share of the wait for the next phone check that each direct mention takes off, so repeated mentions get a reply sooner. Never wakes it from sleep | Active |
| `forgetfulness` | How strong a memory must be to come to mind. Higher recalls less | Active |
| `socialBattery` | Messages per day before it gets short with people, then stops joining in | Active |
| `dailyLife` | One is picked each morning and colours the whole day | Active |
| `search` | How curious it is about unfamiliar topics, and how many searches a day. Asked to search, it always does while the cap has room | Active |
| `links` | Chance of opening a link it reads, raised when the link is sent to it and halved on a low battery, and how many a day. One person can use at most part of the day's share. Off by default | Active |
| `lowEffort` | Chance of reacting with an emoji instead of writing something, unless she was pinged or named | Active |
| `repeatRate` | Chance of joining in each time it reads people repeating the same line word for word | Active |
| `savedImages.taste` | What it likes enough to keep, shown only to the model judging pictures | Prompt only |
| `savedImages.pickiness` | How much it has to like a reaction image before saving it | Active |
| `savedImages.useRate` | Chance a casual reply has its saved pictures to choose from, on an ordinary day with someone it's neutral about. A good mood and liking the person raise it, a bad mood, a grudge or a low battery lower it. It still sends one only if one fits | Active |
| `savedImages.requestRate` | The same chance when someone asks it for a picture, moved by the same things. A request skips the wait between pictures | Active |
| `savedImages.maxKept` | How many it holds at most. Past this, what it has never sent and likes least is deleted | Active |
| `voice.dailyCap` | The reply model can mix voice and text in one reply, even when asked for voice. Each recording counts toward the daily limit. Extra messages are typed. Zero disables them | Active |
| `voice.maxChars` | The most it says in one, cues not counted. A longer one, or one with code in it, is typed instead | Active |
| `reactions` | The only reactions it uses, per platform. `discord` and `telegram` list emoji, and Telegram takes only those in its own reaction set; `qq` maps each name to a QQ `emoji_id`, either a face ID or a decimal code point | Active |

## How a group turn works

A read can contain several messages. Akane numbers only new human lines. The gate and the reply roles see the same numbers. In the decision trace, `gate.decision` shows the gate's `focusLine` and `audience`, the `turn` code accepted and the probability of proceeding. A successful roll is an opportunity to reply. Look for `reply.consider` to see which writer was called, `reply.chose_silence` for a deliberate pass and the send events for delivery. A send carries the outgoing message ID, so use the channel timeline to check delivery.

| Turn | How code handles it |
|---|---|
| `forced`, `mention`, `name` | Take the request, ping or typed name to the writer. Mentions of other members and names in picture or page descriptions don't count as typed names. |
| `direct`, `personal` | Platform replies and private messages are direct. The gate can also recognize an unmistakable personal request that makes sense on its own. Once at least two earlier lines and the current line involve multiple people talking without her within two minutes, an inferred personal request is too uncertain. Otherwise apply the direct-answer roll. |
| `followUp` | The gate identifies a specific answer. Code checks the first read after a direct response, the actual line Akane answered and the sender. That person must have pinged, named or replied to her within two minutes. Give it at most half the usual answer probability. Her answer to a follow-up creates no new invitation. |
| `room` | An open topic she understands can draw her in. Start with twice `talkativeness` times the cube of interest, then apply mood, battery, age and whether someone already answered. Only an open room can trigger a repeat chain. |
| `others`, `unclear` | Leave other people's exchanges and ambiguous targets alone, including quotes of other people even if the preview is missing. No casual reaction or repeat. |
| `cooldown` | While her last post is in view, wait two minutes before joining the room again. After a spontaneous post or unquoted follow-up, a model inference alone cannot restart the conversation during that wait. A fresh ping, name or platform reply still works. Emoji reactions don't start the wait. |

### Model responsibilities

1. Code applies the control rules, attention schedule, budget and working window. `vision` describes attended pictures. `gate` identifies the audience and reports interest, competence cues, requests and content flags. Code checks the target, rolls for participation and may use a quick reaction or repeat. A gate failure stays silent and alerts the operator.
2. `intent` interprets operator requests for learning and skills, falling back to `reply` when absent. Code controls permission and execution. Recall, search and picture offers supply context. `extract` and `consolidate` work on memory separately.
3. One writer chooses silence or a draft, its target, expression and voice. Code selects `explicit` only for eligible explicit chat, otherwise `technical` for computing or maths and `reply` for casual conversation. The writer judges the transcript independently. If the invitation was inferred and the writer picks a different target or the whole room, code drops the draft. A saved picture stays back on silence. A selected skill picture can still go out on its own.
4. Optional `audit` describes skill pictures, selects a picture before writing and checks draft content afterward. It has no say in taking the turn. Without it, drafts aren't checked and skill pictures have no descriptions. Code still checks the target, length, context and timing. Send guards enforce rate and share limits, loop prevention, shadow mode and at-most-once delivery.

Command confirmations, repeat chains and operator research updates have separate send paths. A completed skill can supply a result if drafting fails. A missing reply, a deliberately empty reply and a blocked send have distinct trace events.

### Incoming voice

Set `audio: true` alongside `model` on each compatible `gate`, `reply`, `technical` or `explicit` target in config, including each fallback you want to hear audio. The model must accept WAV `input_audio` through its backend's API and return the role's structured text. `openai-compatible` and `vertex` send it in chat completions, and `openai-responses` in the Responses API. GPT-6.3 Astra takes recordings only through the Responses API, so it needs an `openai-responses` backend. The `anthropic` backend takes no audio. A gate without audio sees only the placeholder and cannot use the recording to decide whether to speak or route the reply. Outgoing speech settings are independent.

During a read, the two newest eligible voice messages from people can go directly to those models, labelled by chat line number. The bot skips forwards and backlog. It uses ffmpeg on PATH to decode up to 5 MB and two minutes per recording to 16 kHz mono WAV in memory. QQ needs a bridge returning base64 audio from `get_record`. Unavailable recordings stay as `[voice message]`. Try `[voice:https://example.com/clip.ogg]` with a recording you control in the simulator.

There is no transcription step. Only the placeholder remains in chat history and memory input. The bot skips replay capture for replies with audio and discards the audio after that turn.

## Recent context between linked private chats

When one person switches accounts, Akane can follow what they were saying in private. List each account in `control.privateChats` with `disclosed: true` and put their account IDs together in one `people` entry. After a restart, this works automatically across platforms and between accounts on the same platform. Matching display names or aliases never link accounts.

```yaml
control:
  privateChats:
    - { platform: discord, userId: "123", disclosed: true }
    - { platform: qq, userId: "456", disclosed: true }
people:
  - name: Example
    ids: ["discord:123", "qq:456"]
```

For each of the person's other private chats, Akane considers the last 20 messages she attended within the past hour. Only the person's own eligible lines can appear as background in a private reply. Akane's replies, unread lines, sensitive content and requests for secrecy stay out. Only live messages approved by the gate qualify. Restarting clears those approvals.

This works with `shareMemory: false` and no `contextPool`. Private excerpts never go to groups or other people. Each private chat keeps its own group pool settings, so giving one account access to a group leaves the others unchanged.

## Other bots in groups

Akane sees up to five recent bot posts in the working window, marked `[bot]`. She can discuss them when a person speaks. Even a direct mention from a bot leaves her attention and reply timing alone. When she reads the chat, she can look at bot pictures, including pictures in forwards, and open links and cards under the usual limits. She never adds their pictures to her collection. Bot posts stay out of reply targets, reactions, relationship updates and memory extraction. The usual raw log retention applies.

Discord and Telegram supply bot flags. Telegram posts sent as a channel or anonymous admin also count as bot posts. For QQ or other unmarked accounts, list platform account IDs under `control.bots` in `config.yaml`, for example `bots: ["qq:123456789"]`. Restart to apply the list across groups. Private chats keep their usual rules.

## Recent group context

Set `contextPool` under each participating group in `control.groups` in `config.yaml` and restart. Use a single label such as `contextPool: friends` or a list such as `contextPool: [friends, university]`. The latter group can share recent context with both circles. A friends-only group and a university-only group still cannot see each other's excerpts. Each source counts once even if several labels match.

Omitting `contextPool` keeps group context off. Every participating chat must have `disclosed: true`. A group with `shareMemory: false` can neither supply nor receive excerpts.

To let Akane follow a group conversation into a private chat, set `contextPool` on that account's entry in `control.privateChats`. The same labels and per-person rules apply. You can leave the private chat's `shareMemory` at its default of `false`. Adding a pool leaves long-term memory and picture sharing unchanged.

**Only connect groups whose members are comfortable with this.** The reply model sees actual chat text. Filtering and a check for copied phrases reduce the risk of disclosure, but the models can misclassify a line or paraphrase something from another group. To keep other people's comments out of a private reply, use a dedicated pool with `speakerOnly` as in the example below.

When someone speaks, Akane looks for the same person among the last 20 messages she attended in each connected group, within the past hour. Accounts match through `people`, never by nickname. Only messages still in the live window can qualify. Restarting clears eligibility. The gate marks potentially suitable lines during its usual call. A missing judgment leaves the line in its group.

### Defaults and personal rules

Use `control.contextPoolDefaults` to set defaults by label. Each unlisted label inherits `control.contextPoolDefault`, which starts as `filtered`. Both settings accept `none`, `speakerOnly` and `filtered`. A person's `contextPools` rules override the defaults across their linked accounts when Akane is responding to them.

For two social circles, put each group in its own circle and a common pool. In this example, only Example gets recent context across circles, and only their own eligible lines cross. Their QQ private chat uses just the common pool, so it can draw on their own lines from both circles. Within each circle they get full context. Everyone else gets filtered excerpts within their own circle.

```yaml
control:
  contextPoolDefault: none
  contextPoolDefaults: { friends: filtered, university: filtered, personal: none }
  groups:
    - { platform: discord, channelId: "111", disclosed: true, contextPool: [friends, personal] }
    - { platform: qq, channelId: "222", disclosed: true, contextPool: [friends, personal] }
    - { platform: qq, channelId: "333", disclosed: true, contextPool: [university, personal] }
    - { platform: qq, channelId: "444", disclosed: true, contextPool: [university, personal] }
  privateChats:
    - { platform: qq, userId: "456", disclosed: true, contextPool: personal }
people:
  - name: Example
    ids: ["discord:123", "qq:456"]
    contextPools: { friends: full, university: full, personal: speakerOnly }
```

| Mode | Recent context in the reply request |
|---|---|
| `none` | No recent conversation from that pool. |
| `speakerOnly` | Only eligible messages written by the person Akane is answering, including their linked accounts. Even anonymous comments by others stay out. |
| `filtered` | Up to two exchanges ranked by topic overlap and recency. Each can include up to two adjacent lines on either side of the speaker within five minutes. The filtered excerpts share a 500 UTF-8 byte budget. |
| `full` | All eligible lines in chronological order per matching group. Only available as a personal rule. |

Akane compares each source group directly with the current chat. Only labels they share count. When several labels match, she uses the first applicable mode in the following order.

1. Personal rules take priority, in order of `none`, `filtered`, `full`, then `speakerOnly`. An explicit personal `none` blocks the pair. A shared circle's `full` or `filtered` rule still applies when the two chats also share a `speakerOnly` pool.
2. If there is no matching personal rule, defaults apply in order of `filtered`, `speakerOnly`, then `none`. A default of `none` for the common pool leaves the circles' own defaults intact.

If the model explicitly chooses a different person after seeing recent context, Akane drops the draft. Both `speakerOnly` and `full` use the same 20-message, one-hour window and skip the filtered group and byte limits, so input costs grow with each qualifying group.

Each qualifying group must contain an eligible line from the person Akane is answering. All modes keep the same privacy checks. Personal remarks are eligible only for the matching speaker. In `filtered` and `full`, other participants can contribute anonymous, impersonal comments. These controls govern what Akane sees when answering someone. Everyone in the current group can still read a posted reply. There is no extra model call.

## Safeguards for all recent context

Pictures, forwards, quotes, links, commands and requests for secrecy stay out. No recent context goes into an explicit or high-stakes reply or an admin task. Only the current chat can supply reply targets and pings. The `reply.context` trace reports the number of groups, linked private chats and lines used. With `replay.capture` on, the saved request includes the excerpt and is deleted with any source message or participant, including on edits and opt-outs.
