import sharp from "sharp";

/** A picture's own bytes, base64 encoded, small enough to be cheap to show a model. */
export type InlineImage = { data: string; mediaType: string };

const WEBP_QUALITY = 80;

/** Goes by the file itself. False for anything that can't be read. */
export async function isAnimated(bytes: Uint8Array): Promise<boolean> {
    try {
        return ((await sharp(bytes).metadata()).pages ?? 1) > 1;
    } catch {
        return false;
    }
}

/**
 * A model charges for a picture by its area, and a phone screenshot is several times larger than it needs to be to read.
 * Never enlarges. An animation becomes its first frame. Returns undefined for anything that can't be decoded.
 */
export async function shrinkImage(bytes: Uint8Array, maxEdge: number): Promise<InlineImage | undefined> {
    try {
        const small = await sharp(bytes)
            .rotate()
            .resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true })
            .webp({ quality: WEBP_QUALITY })
            .toBuffer();
        return { data: small.toString("base64"), mediaType: "image/webp" };
    } catch {
        return undefined;
    }
}

/** The most she posts of a picture one of her programs brought back. */
const MAX_POSTED_PICTURE_BYTES = 4 * 1024 * 1024;

/**
 * A copy of a picture from one of her programs that's fit to post: a still one re-encoded, which drops everything in the file but
 * its pixels, and an animation as it came, once it decodes. Too big or unreadable, and there's nothing to post.
 */
export async function postableCopy(bytes: Uint8Array, animated: boolean): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
    try {
        if (animated) {
            const meta = await sharp(bytes, { animated: true }).metadata();
            return meta.format === "gif" && bytes.length <= MAX_POSTED_PICTURE_BYTES ? { bytes, mime: "image/gif" } : undefined;
        }
        const image = sharp(bytes).rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true });
        const { hasAlpha } = await image.metadata();
        const out = hasAlpha ? await image.png().toBuffer() : await image.jpeg({ quality: 90 }).toBuffer();
        return out.length <= MAX_POSTED_PICTURE_BYTES ? { bytes: out, mime: hasAlpha ? "image/png" : "image/jpeg" } : undefined;
    } catch {
        return undefined;
    }
}
