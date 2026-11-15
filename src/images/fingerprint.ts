import sharp from "sharp";
import type { MemoryStore } from "../memory/store.ts";
import { frameDelays } from "./frames.ts";

/**
 * QQ re-encodes a sticker each time it's posted, with new bytes, a new size and sometimes fewer frames, so the same picture comes back
 * with a different SHA-256. What it looks like is compared instead: a difference hash at points spread over the time it plays, which also
 * keeps apart the stickers of one pack that start on the same frame and then do different things.
 */
const POINTS = 6;
const HASH_HEX = 16;
const BRIGHTER_BY = 4;
/**
 * Bits out of 64 that may differ at any point for it still to be the same picture. In the stickers she had kept, QQ's re-encodes of
 * one were at most 6 apart, and the closest two different ones, the same girl with another face, were 9.
 */
export const SAME_PICTURE_BITS = 7;

/** Undefined for anything that can't be decoded. */
export async function fingerprint(bytes: Uint8Array): Promise<string | undefined> {
    try {
        const { pages = 1, delay } = await sharp(bytes).metadata();
        const delays = frameDelays(pages, delay);
        const starts: number[] = [];
        let total = 0;
        for (const ms of delays) {
            starts.push(total);
            total += ms;
        }
        const picked = Array.from({ length: POINTS }, (_, point) => {
            const time = (total * (point + 0.5)) / POINTS;
            return starts.findLastIndex((start) => start <= time);
        });
        const hashes = new Map<number, string>();
        for (const page of new Set(picked)) hashes.set(page, await differenceHash(bytes, page));
        return picked.map((page) => hashes.get(page)).join("");
    } catch {
        return undefined;
    }
}

/**
 * Whether each pixel of a 9 by 8 greyscale thumbnail is clearly brighter than the one to its right. Transparency counts as white.
 * Without the margin, JPEG noise on a flat background would decide half the bits.
 */
async function differenceHash(bytes: Uint8Array, page: number): Promise<string> {
    const pixels = await sharp(bytes, { page }).flatten({ background: "#ffffff" }).grayscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
    let hash = 0n;
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            const brighter = (pixels[y * 9 + x] ?? 0) - (pixels[y * 9 + x + 1] ?? 0) > BRIGHTER_BY;
            hash = (hash << 1n) | (brighter ? 1n : 0n);
        }
    }
    return hash.toString(16).padStart(HASH_HEX, "0");
}

/** The most bits that differ at any one point. Infinite if either can't be compared. */
export function fingerprintDistance(a: string, b: string): number {
    if (a.length !== POINTS * HASH_HEX || b.length !== a.length) return Number.POSITIVE_INFINITY;
    let most = 0;
    for (let offset = 0; offset < a.length; offset += HASH_HEX) {
        const differing = BigInt(`0x${a.slice(offset, offset + HASH_HEX)}`) ^ BigInt(`0x${b.slice(offset, offset + HASH_HEX)}`);
        most = Math.max(most, differing.toString(2).replaceAll("0", "").length);
    }
    return most;
}

export function isSamePicture(a: string, b: string): boolean {
    return fingerprintDistance(a, b) <= SAME_PICTURE_BITS;
}

/**
 * Fingerprints the pictures saved before fingerprints existed. One that can't be decoded gets an empty one, so it isn't tried again.
 * Returns how many it did.
 */
export async function fingerprintSavedImages(store: MemoryStore): Promise<number> {
    let done = 0;
    for (const id of store.unfingerprintedImages()) {
        const content = store.savedImageContent(id);
        // Forgotten while the one before was being read.
        if (!content) continue;
        store.setImageFingerprint(id, (await fingerprint(content.bytes)) ?? "");
        done++;
    }
    return done;
}

export type PrintedImage = { id: number; scope: string; size: number; timesSent: number; fingerprint: string };
export type Duplicate = { id: number; sameAs: number };

/**
 * The copies to let go of. Only within a group, since a wall would otherwise leave a group without a picture it had. The copy she has sent
 * most stays, then the larger file, which for a sticker QQ has thinned out is the one with more of its frames, then the one she had first.
 */
export function findDuplicates(images: readonly PrintedImage[]): Duplicate[] {
    const order = [...images].sort((a, b) => b.timesSent - a.timesSent || b.size - a.size || a.id - b.id);
    const kept: PrintedImage[] = [];
    const duplicates: Duplicate[] = [];
    for (const image of order) {
        const original = image.fingerprint
            ? kept.find((other) => other.scope === image.scope && isSamePicture(other.fingerprint, image.fingerprint))
            : undefined;
        if (original) duplicates.push({ id: image.id, sameAs: original.id });
        else kept.push(image);
    }
    return duplicates;
}
