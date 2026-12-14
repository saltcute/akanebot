import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { People } from "../src/control/people.ts";
import { downloadImage, type ImageFetcher, isImageSource, MAX_IMAGE_BYTES, sniffImageType } from "../src/images/download.ts";
import { findDuplicates, fingerprint, fingerprintSavedImages, isSamePicture, type PrintedImage } from "../src/images/fingerprint.ts";
import { frameSheet, pickFrames, sheetGrid } from "../src/images/frames.ts";
import { judgeImage } from "../src/images/keep.ts";
import { renderVisionInstructions } from "../src/images/look.ts";
import { canUseHere, offerChance } from "../src/images/offer.ts";
import { shrinkImage } from "../src/images/shrink.ts";
import { ManualClock } from "../src/lib/clock.ts";
import type { SavedImage } from "../src/memory/store.ts";
import { MemoryStore, type SavedImageDraft } from "../src/memory/store.ts";
import { PERSONA } from "./fixtures.ts";

function draft(overrides: Partial<SavedImageDraft> = {}): SavedImageDraft {
    return {
        sha256: "a",
        scope: "cli:group",
        messageId: "m1",
        userKey: "cli:alice",
        mime: "image/gif",
        bytes: Uint8Array.of(1, 2, 3),
        description: "一只瞪眼的猫",
        useFor: "无语",
        appeal: 0.8,
        embedding: undefined,
        embeddingModel: null,
        savedAt: 1000,
        ...overrides,
    };
}

describe("saved images in the store", () => {
    it("keeps the bytes but lists without them", () => {
        const store = new MemoryStore(":memory:");
        const id = store.saveImage(draft()) ?? 0;
        expect(store.savedImages()[0]).toMatchObject({ id, size: 3, description: "一只瞪眼的猫", timesSent: 0 });
        expect(store.savedImages()[0]).not.toHaveProperty("bytes");
        expect(store.savedImageContent(id)).toMatchObject({ mime: "image/gif" });
        expect([...(store.savedImageContent(id)?.bytes ?? [])]).toEqual([1, 2, 3]);
    });

    it("doesn't keep the same picture twice", () => {
        const store = new MemoryStore(":memory:");
        expect(store.saveImage(draft())).toBeDefined();
        expect(store.saveImage(draft({ messageId: "m2" }))).toBeUndefined();
        expect(store.savedImages()).toHaveLength(1);
    });

    it("goes when the person who posted it is forgotten, on any linked account", () => {
        const store = new MemoryStore(":memory:");
        const people = new People([{ name: "alice", ids: ["cli:alice", "discord:7"], aliases: [] }]);
        store.saveImage(draft());
        store.saveImage(draft({ sha256: "b", userKey: "discord:7" }));
        store.saveImage(draft({ sha256: "c", userKey: "cli:bob" }));
        expect(store.forgetImpact("cli:alice", people).images).toBe(2);
        store.forgetUser("cli:alice", people);
        expect(store.savedImages().map((image) => image.userKey)).toEqual(["cli:bob"]);
    });

    it("goes when the message it came from is deleted", () => {
        const store = new MemoryStore(":memory:");
        store.saveImage(draft());
        store.deleteLogged("cli:group", "m1");
        expect(store.savedImages()).toEqual([]);
    });

    it("over the limit, drops what she never used and likes least", () => {
        const store = new MemoryStore(":memory:");
        const used = store.saveImage(draft({ sha256: "used", appeal: 0.1 })) ?? 0;
        store.saveImage(draft({ sha256: "liked", appeal: 0.9 }));
        store.saveImage(draft({ sha256: "meh", appeal: 0.2 }));
        store.noteImageSent(used, 2000);
        expect(store.trimSavedImages(2)).toBe(1);
        expect(store.savedImages().map((image) => image.appeal)).toEqual([0.1, 0.9]);
    });
});

describe("where a picture can go", () => {
    const image = (overrides: Partial<SavedImage>) => ({ scope: "discord:a", link: null, ...overrides }) as SavedImage;
    const sharing = new Set(["discord:a", "discord:b", "qq:c"]);

    it("sends a saved file to any group sharing memories", () => {
        expect(canUseHere(image({}), "qq:c", sharing)).toBe(true);
    });

    it("keeps a GIF link off QQ, where it would be a bare URL", () => {
        const gif = image({ link: "https://tenor.com/view/a" });
        expect(canUseHere(gif, "discord:b", sharing)).toBe(true);
        expect(canUseHere(gif, "qq:c", sharing)).toBe(false);
    });
});

describe("whether her pictures come to mind", () => {
    const rates = { useRate: 0.15, requestRate: 0.7 };
    const ordinary = { requested: false, mood: 0, affinity: 0, battery: 1 };
    const asked = { ...ordinary, requested: true };

    it("uses the persona's rates on an ordinary day with someone she's neutral about", () => {
        expect(offerChance(rates, ordinary)).toBeCloseTo(0.15);
        expect(offerChance(rates, asked)).toBeCloseTo(0.7);
    });

    it("posts more on a good day and less on a bad one", () => {
        expect(offerChance(rates, { ...ordinary, mood: 1 })).toBeGreaterThan(0.25);
        expect(offerChance(rates, { ...ordinary, mood: -1 })).toBeLessThan(0.08);
    });

    it("posts more around people she likes", () => {
        expect(offerChance(rates, { ...ordinary, affinity: 0.5 })).toBeGreaterThan(offerChance(rates, ordinary));
        expect(offerChance(rates, { ...ordinary, affinity: -0.5 })).toBeLessThan(offerChance(rates, ordinary));
    });

    it("rarely turns down a friend who asks, and mostly turns down someone who's annoyed her", () => {
        expect(offerChance(rates, { ...asked, affinity: 0.5 })).toBeGreaterThan(0.8);
        expect(offerChance(rates, { ...asked, affinity: -0.5 })).toBeLessThan(0.5);
        expect(offerChance(rates, { ...asked, affinity: -1 })).toBeLessThan(0.25);
    });

    it("runs out of energy for it", () => {
        expect(offerChance(rates, { ...asked, battery: 0.15 })).toBeCloseTo(0.35);
        expect(offerChance(rates, { ...asked, battery: 0 })).toBe(0);
    });

    it("leaves a rate of never or always alone", () => {
        const bad = { requested: false, mood: -1, affinity: -1, battery: 1 };
        expect(offerChance({ useRate: 1, requestRate: 1 }, bad)).toBe(1);
        expect(offerChance({ useRate: 0, requestRate: 0 }, { ...bad, mood: 1, affinity: 1 })).toBe(0);
    });
});

describe("downloading", () => {
    const pngBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 0);

    it.each([
        ["discord", "https://cdn.discordapp.com/attachments/1/2/a.png?ex=1", true],
        ["discord", "https://evil.example/a.png", false],
        ["discord", "https://cdn.discordapp.com.evil.example/a.png", false],
        ["qq", "https://multimedia.nt.qq.com.cn/download?fileid=1", true],
        ["qq", "http://gchat.qpic.cn/gchatpic_new/1", true],
        ["qq", "http://127.0.0.1:6099/a.png", false],
        ["qq", "file:///etc/passwd", false],
        ["cli", "not a url", false],
        ["cli", "https://example.com/cat.png", true],
    ] as const)("%s %s allowed: %s", (platform, url, allowed) => {
        expect(isImageSource(platform, url)).toBe(allowed);
    });

    it("recognizes the formats it keeps from the file itself, and nothing else", () => {
        expect(sniffImageType(pngBytes)).toBe("image/png");
        expect(sniffImageType(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
        expect(sniffImageType(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
        expect(sniffImageType(new TextEncoder().encode("RIFF....WEBPVP8 "))).toBe("image/webp");
        expect(sniffImageType(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeUndefined();
    });

    it("never calls out to a host it doesn't expect", async () => {
        let called = false;
        const fetcher: ImageFetcher = async () => {
            called = true;
            return pngBytes;
        };
        await expect(downloadImage(fetcher, "discord", "https://evil.example/a.png", new ManualClock(0))).resolves.toMatchObject({
            kind: "failed",
            reason: "unexpected_host",
        });
        expect(called).toBe(false);
    });

    it("refuses an oversized file even from a fetcher that didn't stop", async () => {
        const fetcher: ImageFetcher = async () => new Uint8Array(MAX_IMAGE_BYTES + 1).fill(0x89);
        await expect(downloadImage(fetcher, "cli", "https://x.test/a", new ManualClock(0))).resolves.toMatchObject({ reason: "too_large" });
    });

    it("gives up on a download that hangs", async () => {
        const clock = new ManualClock(0);
        const hanging: ImageFetcher = (_url, _max, signal) =>
            new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("timed out"))));
        const download = downloadImage(hanging, "cli", "https://x.test/a", clock);
        await clock.advance(60_000);
        await expect(download).resolves.toMatchObject({ kind: "failed" });
    });
});

describe("shrinkImage", () => {
    const picture = (width: number, height: number) =>
        sharp({ create: { width, height, channels: 4, background: "#0af8" } })
            .png()
            .toBuffer();
    const sizeOf = async (data: string | undefined) => {
        const { width, height, format, hasAlpha } = await sharp(Buffer.from(data ?? "", "base64")).metadata();
        return { width, height, format, hasAlpha };
    };

    it("fits a large picture inside the limit, keeping its shape and transparency", async () => {
        const small = await shrinkImage(await picture(600, 1200), 300);
        expect(small?.mediaType).toBe("image/webp");
        expect(await sizeOf(small?.data)).toEqual({ width: 150, height: 300, format: "webp", hasAlpha: true });
    });

    it("never enlarges a small one", async () => {
        const small = await shrinkImage(await picture(40, 20), 300);
        expect(await sizeOf(small?.data)).toMatchObject({ width: 40, height: 20 });
    });

    it("gives up on bytes that aren't a picture", async () => {
        await expect(shrinkImage(Uint8Array.of(1, 2, 3), 300)).resolves.toBeUndefined();
    });
});

describe("frameSheet", () => {
    const gif = async (colours: readonly string[], delay?: number[], size = 20) => {
        const frames = await Promise.all(
            colours.map((background) =>
                sharp({ create: { width: size, height: size, channels: 3, background } })
                    .png()
                    .toBuffer(),
            ),
        );
        return sharp(frames, { join: { animated: true } })
            .gif(delay ? { delay } : {})
            .toBuffer();
    };
    const decode = (data: string | undefined) => sharp(Buffer.from(data ?? "", "base64"));

    it("spreads the frames over the time it plays, keeping the first and the last", () => {
        expect(pickFrames([100, 100, 100, 100, 100, 100, 100, 100, 100, 100], 6)).toEqual([0, 2, 4, 6, 8, 9]);
        // Most of its time is on frame 1, so most of the picks are too.
        expect(pickFrames([100, 2000, 100, 100], 4)).toEqual([0, 1, 3]);
        expect(pickFrames([100, 100], 6)).toEqual([0, 1]);
        expect(pickFrames([], 6)).toEqual([]);
    });

    it("lays the frames out as square as it can", () => {
        expect([2, 3, 4, 5, 6].map(sheetGrid)).toEqual([
            { columns: 2, rows: 1 },
            { columns: 2, rows: 2 },
            { columns: 2, rows: 2 },
            { columns: 3, rows: 2 },
            { columns: 3, rows: 2 },
        ]);
    });

    it("shows the chosen frames in order, left to right and top to bottom", async () => {
        const colours = ["#ff0000", "#00ff00", "#0000ff", "#ffff00"];
        const sheet = await frameSheet(await gif(colours, [100, 100, 100, 100]), 1000);
        expect(sheet).toMatchObject({ frames: 4, seconds: 0.4 });
        const image = decode(sheet?.sheet.data);
        expect(await image.metadata()).toMatchObject({ width: 44, height: 44, format: "webp" });
        const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
        const at = (x: number, y: number) =>
            Array.from(data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3));
        const close = (pixel: number[], expected: number[]) => pixel.every((value, index) => Math.abs(value - (expected[index] ?? 0)) < 40);
        expect(close(at(10, 10), [255, 0, 0])).toBe(true);
        expect(close(at(34, 10), [0, 255, 0])).toBe(true);
        expect(close(at(10, 34), [0, 0, 255])).toBe(true);
        expect(close(at(34, 34), [255, 255, 0])).toBe(true);
    });

    it("fits the sheet inside the limit and shows at most six frames", async () => {
        const colours = Array.from({ length: 12 }, (_, index) => `#${(index * 20).toString(16).padStart(2, "0")}0000`);
        const sheet = await frameSheet(await gif(colours, undefined, 200), 300);
        expect(sheet).toMatchObject({ frames: 6, seconds: 1.2 });
        const { width = 0, height = 0 } = await decode(sheet?.sheet.data).metadata();
        expect(Math.max(width, height)).toBeLessThanOrEqual(300);
        expect(width).toBeGreaterThan(height);
    });

    it("gives up on a still picture or bytes that aren't one", async () => {
        const still = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#fff" } })
            .png()
            .toBuffer();
        await expect(frameSheet(still, 300)).resolves.toBeUndefined();
        await expect(frameSheet(Uint8Array.of(1, 2, 3), 300)).resolves.toBeUndefined();
    });
});

describe("fingerprints", () => {
    /** A blocky picture of greys that differ from seed to seed, since a flat colour looks like every other flat colour. */
    const pattern = (seed: number, size = 64) => {
        const cells = 8;
        const pixels = Buffer.alloc(size * size * 3);
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const cell = Math.floor((y * cells) / size) * cells + Math.floor((x * cells) / size);
                pixels.fill(((cell + 1) * (seed * 37 + 11) * 2654435761) % 251, (y * size + x) * 3, (y * size + x + 1) * 3);
            }
        }
        return sharp(pixels, { raw: { width: size, height: size, channels: 3 } });
    };
    const still = async (seed: number) => fingerprint(await pattern(seed).png().toBuffer());
    const animation = async (seeds: readonly number[], delay: number, size = 64) => {
        const frames = await Promise.all(seeds.map((seed) => pattern(seed, size).png().toBuffer()));
        return fingerprint(
            await sharp(frames, { join: { animated: true } })
                .gif({ delay: seeds.map(() => delay) })
                .toBuffer(),
        );
    };
    const same = (a: string | undefined, b: string | undefined) => isSamePicture(a ?? "", b ?? "");

    it("knows a picture again after it's been resized and re-encoded", async () => {
        const original = await still(1);
        const copy = await fingerprint(await pattern(1, 64).resize(48).jpeg({ quality: 60 }).toBuffer());
        expect(original).toBeDefined();
        expect(same(original, copy)).toBe(true);
        expect(same(original, await still(2))).toBe(false);
    });

    it("knows an animation again with some of its frames dropped", async () => {
        const full = await animation([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6], 50);
        const thinned = await animation([1, 2, 3, 4, 5, 6], 100, 48);
        expect(same(full, thinned)).toBe(true);
    });

    it("tells apart stickers that start the same and then do different things", async () => {
        expect(same(await animation([1, 2, 3, 4, 5, 6], 100), await animation([1, 7, 8, 9, 10, 11], 100))).toBe(false);
    });

    it("has none for bytes that aren't a picture", async () => {
        await expect(fingerprint(Uint8Array.of(1, 2, 3))).resolves.toBeUndefined();
        expect(isSamePicture("", "")).toBe(false);
    });

    it("fingerprints pictures saved before fingerprints existed, once", async () => {
        const store = new MemoryStore(":memory:");
        const id = store.saveImage(draft({ bytes: await pattern(1).png().toBuffer() })) ?? 0;
        store.saveImage(draft({ sha256: "b", bytes: Uint8Array.of(1, 2, 3) }));
        store.saveImage(draft({ sha256: "c", bytes: new Uint8Array(), link: "https://tenor.com/view/cat-gif-1" }));
        expect(await fingerprintSavedImages(store)).toBe(2);
        expect(await fingerprintSavedImages(store)).toBe(0);
        expect(store.savedImageFingerprints().map((image) => image.id)).toEqual([id]);
    });

    it("keeps the copy she has sent most, then the larger, and never merges across groups", async () => {
        const print = (await still(1)) ?? "";
        const image = (id: number, overrides: Partial<PrintedImage> = {}): PrintedImage => ({
            id,
            scope: "qq:1",
            size: 100,
            timesSent: 0,
            fingerprint: print,
            ...overrides,
        });
        expect(findDuplicates([image(1), image(2, { size: 500 }), image(3, { scope: "qq:2" })])).toEqual([{ id: 1, sameAs: 2 }]);
        expect(findDuplicates([image(1), image(2, { size: 500 }), image(3, { timesSent: 1 })])).toEqual([
            { id: 2, sameAs: 3 },
            { id: 1, sameAs: 3 },
        ]);
        expect(findDuplicates([image(1), image(2, { fingerprint: (await still(2)) ?? "" })])).toEqual([]);
    });
});

describe("looking at pictures", () => {
    it("counts a child shown suggestively as explicit, so it's never shown, posted or kept", () => {
        const instructions = renderVisionInstructions(PERSONA);
        expect(instructions).toContain("or shows a child, or a character drawn as a child, in a sexualized or suggestive way");
        expect(instructions).toContain("lifting a skirt");
        expect(instructions).toContain("If it's explicit as described below, say only that it's an image you'd rather not describe.");
    });
});

describe("keeping pictures", () => {
    const look = { description: "猫猫", reactionImage: true, sensitive: false, explicit: false, appeal: 1, useFor: "开心的时候" };
    const message = {
        platform: "qq" as const,
        channelId: "g",
        messageId: "m",
        sender: { id: "1", displayName: "a", isBot: false },
        text: "[image]",
        sentAt: 0,
        mentionsSelf: false,
        repliesToSelf: false,
        isSelf: false,
        isBacklog: false,
    };
    it("never keeps the picture a shared card shows, however much she likes it", () => {
        expect(judgeImage(look, message, 0.5, { url: "https://gchat.qpic.cn/a.png" })).toBe("keep");
        expect(judgeImage(look, message, 0.5, { url: "https://p.qpic.cn/cover.jpg", preview: true })).toBe("not_theirs");
    });
});
