# Human constraints and their knobs

Every setting in the persona file, and whether code acts on it yet. "Validated" means the value is checked when the file loads but nothing uses it so far.

When she reads a new message that @-mentions her or calls her by name, the reply model always decides whether to speak. This skips both the gate's random choice and the chance of just reacting with an emoji. The model can still choose silence. Only an admin's `/akanebot do` request requires an answer.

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
| `reactions` | The only reactions it uses, per platform. `discord` lists emoji; `qq` maps each name to a QQ `emoji_id`, either a face ID or a decimal code point | Active |

## Recent context across groups

Set `contextPool` under each participating group in `control.groups` in `config.yaml` and restart. Use a single label such as `contextPool: friends` or a list such as `contextPool: [friends, university]`. The latter group can share recent context with both circles. A friends-only group and a university-only group still cannot see each other's excerpts. Each source counts once even if several labels match.

Omitting `contextPool` keeps this off. Both groups must be disclosed and allow memory sharing. A private chat can never take part. This setting leaves the existing rules for long-term memories and pictures unchanged.

**Only connect groups whose members are comfortable with this.** The reply model sees actual chat text. Filtering and a check for copied phrases reduce the risk of disclosure, but the models can misclassify a line or paraphrase something from another group.

When someone speaks, Akane looks for the same person among the last 20 messages she attended in each connected group, within the past hour. Accounts match through `people`, never by nickname. Only messages still in the live window can qualify. Restarting clears eligibility. The gate marks potentially suitable lines during its usual call. A missing judgment leaves the line in its group.

### Per-person settings

Set `control.contextPoolDefault` to `filtered` (the default) or `none`. A person's `contextPools` rules apply across their linked accounts when Akane is responding to them. To give just one person access to recent context, set the default to `none` and add a rule for that person.

```yaml
control:
  contextPoolDefault: none
  groups:
    - { platform: discord, channelId: "111", disclosed: true, contextPool: friends }
    - { platform: qq, channelId: "222", disclosed: true, contextPool: [friends, university] }
    - { platform: qq, channelId: "333", disclosed: true, contextPool: university }
people:
  - name: Example
    ids: ["discord:123", "qq:456"]
    contextPools: { friends: full, university: filtered }
```

| Mode | Recent context in the reply request |
|---|---|
| `none` | No recent conversation from that pool. |
| `filtered` | Up to two exchanges ranked by topic overlap and recency. Each can include up to two adjacent lines on either side of the speaker within five minutes. The filtered excerpts share a 500 UTF-8 byte budget. |
| `full` | All eligible lines in chronological order from the last 20 attended messages within one hour in each matching group. Only available as a personal rule. Full windows skip ranking and the filtered group and byte limits, so input costs grow with each qualifying group. |

Akane compares each source group with the current group. If they share multiple labels, only explicit rules on shared labels compete. The strictest wins, in order of `none`, `filtered`, then `full`. The default applies if no rule matches. If the model explicitly chooses a different person after seeing recent context, Akane drops the draft.

Each qualifying group must contain an eligible line from the person Akane is answering. Both sharing modes keep the same privacy checks. Personal remarks are eligible only for the matching speaker. Other participants can contribute anonymous, impersonal comments. These controls govern what Akane sees when answering someone. Everyone in the current group can still read a posted reply. There is no extra model call.

Pictures, forwards, quotes, links, commands and requests for secrecy stay out. No recent context goes into an explicit or high-stakes reply or an admin task. Only the current chat can supply reply targets and pings. The `reply.context` trace reports the number of groups and lines used. With `replay.capture` on, the saved request includes the excerpt and is deleted with any source message or participant, including on edits and opt-outs.
