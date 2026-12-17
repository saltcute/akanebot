import { DiscordAdapter } from "./adapters/discord.ts";
import { OneBotAdapter } from "./adapters/onebot.ts";
import { TelegramAdapter, TelegramError } from "./adapters/telegram.ts";
import { type Adapter, channelKey } from "./adapters/types.ts";
import { printTraceEvent } from "./cli/print-trace.ts";
import { loadConfig, resolveGroups } from "./config.ts";
import { People } from "./control/people.ts";
import { JsonFileControlStore } from "./control/state.ts";
import { fetchedOnlyByBot, fetchOverHttp, type ImageFetcher } from "./images/download.ts";
import { SystemClock } from "./lib/clock.ts";
import { CostMeter } from "./lib/cost.ts";
import { Rng } from "./lib/rng.ts";
import { DecisionTrace } from "./lib/trace.ts";
import { appendTraceEvent, deleteTracesBefore, TraceArchive } from "./lib/trace-file.ts";
import { createLinkOpener } from "./links/config.ts";
import { createEmbedder } from "./llm/embedder.ts";
import { BACKEND_FACTORIES, createSearchBackend, missingKeys, toolsNeedAnthropicKey, unsupportedOptions } from "./llm/factories.ts";
import { LlmRegistry } from "./llm/registry.ts";
import { createSpeechBackend, missingSpeechKey } from "./llm/speech.ts";
import { TRACE_DIRECTORY } from "./main-settings.ts";
import { MemoryStore } from "./memory/store.ts";
import { loadPersona } from "./persona/loader.ts";
import { watchPersona } from "./persona/watch.ts";
import { Runtime } from "./runtime.ts";
import { Catalog, SKILL_PATH } from "./skills/catalog.ts";
import { discover, learnSkill, practice, requestChange, runSkill, verifyDeploy, workerStatus } from "./skills/practice.ts";
import { createUpload } from "./skills/provider.ts";
import { traceMoe } from "./skills/scene.ts";
import type { SessionKey } from "./skills/sessions.ts";
import { createConfigView } from "./web/config-view.ts";
import { startWebConsole } from "./web/start.ts";

const DAY_MS = 86_400_000;
/** EX_TEMPFAIL. She exits with it after a deploy, for her service manager to start her again. */
const DEPLOY_EXIT_CODE = 75;

function fail(message: string): never {
    console.error(`\n${message}\n`);
    process.exit(1);
}

const { config, path: configPath } = loadConfig();
const timezoneOverride = process.env.AKANEBOT_TIMEZONE || undefined;
const persona = loadPersona(config.persona, timezoneOverride);

const missing = [
    ...new Set([
        ...(toolsNeedAnthropicKey(config.search, config.links.reader) && !process.env.ANTHROPIC_API_KEY ? ["ANTHROPIC_API_KEY"] : []),
        ...missingKeys(config, process.env),
        ...[missingSpeechKey(config.speech, process.env)].filter((key) => key !== undefined),
    ]),
];
if (missing.length > 0) fail(`${missing.join(", ")} is empty. Add it to .env.`);
const unsupported = unsupportedOptions(config);
if (unsupported.length > 0) fail(unsupported.join("\n"));

const placeholder = /REPLACE_WITH/;
const groups = resolveGroups(config).filter((group) => group.disclosed && !placeholder.test(group.channelId));
if (groups.length === 0) fail(`No chats to join. Add a group under control.groups or a person under control.privateChats in ${configPath}.`);
const admins = config.control.admins.filter((admin) => !placeholder.test(admin));

const clock = new SystemClock();
deleteTracesBefore(TRACE_DIRECTORY, clock.now() - config.memory.rawRetentionDays * DAY_MS);
const trace = new DecisionTrace(clock, {
    sink: (event) => {
        appendTraceEvent(TRACE_DIRECTORY, event);
        printTraceEvent(event);
    },
});
const memoryStore = new MemoryStore(config.memory.path);
const cost = new CostMeter({ clock, prices: config.prices, dailyBudgetUsd: config.dailyBudgetUsd, store: memoryStore });
const llm = new LlmRegistry({ backends: config.backends, roles: config.roles }, BACKEND_FACTORIES, (usage, _role, model) => cost.add(usage, model));
const reportStatus = (platform: string) => (status: string, detail?: string) =>
    trace.record("alert", { detail: { reason: `${platform}_${status}`, ...(detail ? { detail } : {}) } });

const adapters: Adapter[] = [];
let discord: DiscordAdapter | undefined;
if (groups.some((group) => group.platform === "discord")) {
    const token = process.env.DISCORD_TOKEN;
    if (!token) fail("DISCORD_TOKEN is empty. Add your bot token to .env.");
    discord = new DiscordAdapter({ token, onStatus: reportStatus("discord") });
    adapters.push(discord);
}
if (groups.some((group) => group.platform === "qq")) {
    if (!config.qq) fail(`A QQ group is listed, but ${configPath} has no qq.url for the OneBot server.`);
    adapters.push(
        new OneBotAdapter({
            url: config.qq.url,
            token: process.env.ONEBOT_TOKEN || undefined,
            clock,
            selfName: persona.name,
            onStatus: reportStatus("qq"),
        }),
    );
}
let telegram: TelegramAdapter | undefined;
if (groups.some((group) => group.platform === "telegram")) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) fail("TELEGRAM_BOT_TOKEN is empty. Add the token @BotFather gave you to .env.");
    telegram = new TelegramAdapter({ token, clock, selfName: persona.name, onStatus: reportStatus("telegram") });
    adapters.push(telegram);
}
// Telegram's pictures can only be fetched with the bot's token, which only its adapter holds.
const fetchImage: ImageFetcher = (url, maxBytes, signal) =>
    telegram && fetchedOnlyByBot(url) ? telegram.fetchFile(url, maxBytes, signal) : fetchOverHttp(url, maxBytes, signal);

const settings = config.learning;
const catalog = settings && (!("enabled" in settings) || settings.enabled) ? new Catalog(SKILL_PATH, clock) : undefined;
const permissions = settings && "permissions" in settings ? settings.permissions : undefined;
if (permissions) catalog?.enableProviderReview();
const runtime = new Runtime({
    repoDir: process.cwd(),
    workerStatus: () => workerStatus(clock),
    ...(permissions?.selfChanges === "deploy"
        ? {
              deploy: {
                  verify: (base: string, commit: string, signal: AbortSignal) => verifyDeploy(base, commit, signal),
                  // Any failure exit has the service manager start her again, now on the checkout the deploy moved forward.
                  restart: () => void shutdown(DEPLOY_EXIT_CODE),
              },
          }
        : {}),
    ...(catalog && settings
        ? {
              learning: {
                  catalog,
                  operators: settings.operators,
                  ...(permissions ? { useSkills: permissions.useSkills } : {}),
                  ...(("practice" in settings ? settings.practice : settings.permissions.createSkills === "automatic")
                      ? { practice: (signal, origin, session) => practice(signal, undefined, origin, session) }
                      : {}),
                  ...(("traceMoe" in settings ? settings.traceMoe : settings.permissions.externalUploads === "approval") ? { match: traceMoe } : {}),
                  ...(permissions
                      ? {
                            review: {
                                install: permissions.installTools !== "disabled",
                                autoActivate: permissions.installTools === "automatic",
                                ...(permissions.installTools !== "disabled" ? { run: (id, input, signal) => runSkill(id, input, signal) } : {}),
                                ...(permissions.research === "automatic" && permissions.createSkills === "automatic"
                                    ? {
                                          discover: (signal, origin, session) => discover(signal, undefined, origin, session),
                                          build: (task, signal, origin, session) => learnSkill(task, signal, undefined, origin, session),
                                          ...(permissions.selfChanges !== "disabled"
                                              ? {
                                                    propose: (task: string, signal: AbortSignal, session?: SessionKey) =>
                                                        requestChange(task, signal, undefined, session),
                                                }
                                              : {}),
                                      }
                                    : {}),
                                ...(permissions.externalUploads === "approval"
                                    ? { upload: createUpload({ blockedHosts: config.links.blockedHosts }) }
                                    : {}),
                            },
                        }
                      : {}),
              },
          }
        : {}),
    clock,
    rng: new Rng(clock.now()),
    trace,
    shadowArchive: new TraceArchive(TRACE_DIRECTORY, "send.shadow"),
    llm,
    cost,
    persona,
    adapters,
    timing: config.timing,
    limits: config.limits,
    control: {
        commandPrefix: config.control.commandPrefix,
        bots: config.control.bots,
        admins,
        groups,
        contextPoolDefault: config.control.contextPoolDefault,
        contextPoolDefaults: config.control.contextPoolDefaults,
    },
    controlStore: new JsonFileControlStore(config.control.statePath),
    memoryStore,
    embedder: createEmbedder(config.embedder, (message) => trace.record("alert", { detail: { reason: "embedder_failed", message } })),
    people: new People(config.people),
    memorySettings: {
        segmentGapMs: config.memory.segmentGapMinutes * 60_000,
        maxSegmentMessages: config.memory.maxSegmentMessages,
        rawRetentionMs: config.memory.rawRetentionDays * DAY_MS,
        dailyWritesPerUser: config.memory.dailyWritesPerUser,
    },
    pacing: config.pacing,
    picturesPerReply: config.pictures.perReply,
    pictureMaxEdge: config.pictures.maxEdge,
    routine: true,
    search: createSearchBackend(config.search, (usage, model) => cost.add(usage, model)),
    links: createLinkOpener(config.links, {
        clock,
        onUsage: (usage, model) => cost.add(usage, model),
        youtubeApiKey: process.env.YOUTUBE_API_KEY || undefined,
    }),
    fetchImage,
    speech: createSpeechBackend(config.speech, process.env, (usage, model) => cost.add(usage, model)),
    captureReplies: config.replay.capture,
});

const stopWatching = watchPersona({
    path: config.persona,
    ...(timezoneOverride ? { timezoneOverride } : {}),
    clock,
    onReload: (updated) => {
        runtime.setPersona(updated);
        console.log(`  [persona] reloaded ${config.persona}`);
    },
    onError: (message) => console.log(`  [persona] kept the previous version, the file has a problem:\n${message}`),
});

try {
    await runtime.start();
} catch (error) {
    const message = String(error);
    if (error instanceof TelegramError && (error.code === 401 || error.code === 404)) {
        fail("Telegram rejected the token. Check TELEGRAM_BOT_TOKEN in .env (send /token to @BotFather).");
    }
    if (/disallowed intent/i.test(message)) {
        fail("Discord refused the connection: turn on MESSAGE CONTENT INTENT under Bot > Privileged Gateway Intents in the Developer Portal.");
    }
    if (/invalid token|TokenInvalid/i.test(message)) fail("Discord rejected the token. Check DISCORD_TOKEN in .env (Bot > Reset Token).");
    fail(`Couldn't start: ${message}`);
}

const accounts = [discord && `${discord.botTag} on Discord`, telegram?.username && `@${telegram.username} on Telegram`].filter(Boolean);
console.log(`${persona.name} is online${accounts.length > 0 ? ` as ${accounts.join(" and ")}` : ""} (config: ${configPath})`);
console.log(`Watching ${groups.length} channel(s):`);
for (const group of groups) console.log(`  ${channelKey(group)}: ${group.shadow ? "SHADOW, she decides but sends nothing" : "LIVE, she will post"}`);
if (admins.length === 0) console.log(`No admins set, so ${config.control.commandPrefix} kill and mute won't work for anyone.`);

const webConsole = await startWebConsole(
    config.web,
    runtime,
    process.env.AKANEBOT_WEB_TOKEN,
    (message) => trace.record("alert", { detail: { reason: "web_failed", message } }),
    createConfigView(config, configPath),
);

let stopping = false;
async function shutdown(code = 0): Promise<void> {
    if (stopping) return;
    stopping = true;
    console.log(code === DEPLOY_EXIT_CODE ? "\nRestarting to run a deployed change..." : "\nShutting down...");
    stopWatching();
    await webConsole?.stop();
    await runtime.stop();
    catalog?.close();
    console.log(cost.summary());
    process.exit(code);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
