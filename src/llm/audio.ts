/** What a recording actually holds, read from its first bytes, since a vendor may not send the container it was asked for. */
export function audioMime(bytes: Uint8Array): string {
    const starts = (...magic: number[]) => magic.every((byte, index) => bytes[index] === byte);
    if (starts(0x4f, 0x67, 0x67, 0x53)) return "audio/ogg";
    if (starts(0x1a, 0x45, 0xdf, 0xa3)) return "audio/webm";
    if (starts(0x52, 0x49, 0x46, 0x46)) return "audio/wav";
    // An ID3 tag, or the sync bits that start every MP3 frame.
    if (starts(0x49, 0x44, 0x33) || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return "audio/mpeg";
    return "application/octet-stream";
}
