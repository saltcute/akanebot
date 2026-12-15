/** What Discord needs to show a recording as a voice message: how long it plays, and the rough shape of how loud it is over time. */
export type VoiceShape = { seconds: number; waveform: string };

const OPUS_SAMPLE_RATE = 48_000;
const MAX_WAVEFORM_POINTS = 256;
const PAGE_HEADER_BYTES = 27;
const OPUS_HEAD = "OpusHead";

/**
 * Reads an Ogg Opus recording without decoding it. Its length is the last page's granule position less the pre-skip. Its shape
 * goes by the size of each audio packet, since Opus spends more bytes on loud, busy sound than on quiet, so it's only a sketch.
 * Undefined for anything that isn't Ogg Opus.
 */
export function oggOpusShape(bytes: Uint8Array): VoiceShape | undefined {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const packets: number[] = [];
    let partial = 0;
    let granule = 0n;
    let preSkip: number | undefined;
    let offset = 0;
    while (offset < bytes.length) {
        if (offset + PAGE_HEADER_BYTES > bytes.length || !isPageStart(bytes, offset)) return undefined;
        const segments = bytes[offset + 26] ?? 0;
        const data = offset + PAGE_HEADER_BYTES + segments;
        if (data > bytes.length) return undefined;
        if (offset === 0) {
            if (data + 12 > bytes.length || new TextDecoder().decode(bytes.subarray(data, data + OPUS_HEAD.length)) !== OPUS_HEAD) return undefined;
            preSkip = view.getUint16(data + 10, true);
        }
        let length = 0;
        for (const lacing of bytes.subarray(offset + PAGE_HEADER_BYTES, data)) {
            length += lacing;
            partial += lacing;
            // A packet ends on the first lacing value under 255, and otherwise carries on into the next one, even on the next page.
            if (lacing < 255) {
                packets.push(partial);
                partial = 0;
            }
        }
        // -1 marks a page on which no packet ends.
        const position = view.getBigInt64(offset + 6, true);
        if (position >= 0n) granule = position;
        offset = data + length;
    }
    // The first two packets are the Opus headers, not sound.
    const sound = packets.slice(2);
    const seconds = Number(granule - BigInt(preSkip ?? 0)) / OPUS_SAMPLE_RATE;
    if (preSkip === undefined || sound.length === 0 || !(seconds > 0)) return undefined;
    return { seconds, waveform: Buffer.from(waveform(sound)).toString("base64") };
}

function isPageStart(bytes: Uint8Array, offset: number): boolean {
    return bytes[offset] === 0x4f && bytes[offset + 1] === 0x67 && bytes[offset + 2] === 0x67 && bytes[offset + 3] === 0x53;
}

/** Up to 256 levels from 0 to 255, each the average packet size over an equal stretch, spread between the quietest and loudest. */
function waveform(sizes: readonly number[]): Uint8Array {
    const points = Math.min(MAX_WAVEFORM_POINTS, sizes.length);
    const levels = Array.from({ length: points }, (_, index) => {
        const stretch = sizes.slice(Math.floor((index * sizes.length) / points), Math.floor(((index + 1) * sizes.length) / points));
        return stretch.reduce((total, size) => total + size, 0) / stretch.length;
    });
    const low = Math.min(...levels);
    const range = Math.max(...levels) - low;
    return Uint8Array.from(levels, (level) => (range === 0 ? 128 : Math.round(((level - low) / range) * 255)));
}
