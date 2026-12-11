export const VIDEO_LIMIT = 32 * 1024 * 1024;
export const DURATION_LIMIT = 45;
const MAX_MOVIE_BOX = 1024 * 1024;

function fourcc(bytes, offset) {
    return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

function box(bytes, offset, end) {
    if (offset + 8 > bytes.length) return null;
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let size = data.getUint32(offset);
    let header = 8;
    if (size === 1) {
        if (offset + 16 > bytes.length) return null;
        size = Number(data.getBigUint64(offset + 8));
        header = 16;
    }
    if (!size) size = end - offset;
    if (size < header || size > end - offset) return null;
    return { type: fourcc(bytes, offset + 4), start: offset + header, end: offset + size };
}

function boxes(bytes, start, end) {
    const list = [];
    while (start < end) {
        const item = box(bytes, start, end);
        if (!item) break;
        list.push(item);
        start = item.end;
    }
    return list;
}

function movieDuration(bytes, item) {
    if (!item) return 0;
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const cursor = item.start;
    const version = bytes[cursor];
    if (version === 1 && item.end - cursor >= 32) {
        return Number(data.getBigUint64(cursor + 24)) / data.getUint32(cursor + 20);
    }
    if (version === 0 && item.end - cursor >= 20) {
        return data.getUint32(cursor + 16) / data.getUint32(cursor + 12);
    }
    return 0;
}

function isAvcTrack(bytes, track) {
    let parent = track;
    for (const type of ['mdia', 'minf', 'stbl', 'stsd']) {
        parent = boxes(bytes, parent.start, parent.end).find(item => item.type === type);
        if (!parent) return false;
    }
    return boxes(bytes, parent.start + 8, parent.end).some(item => ['avc1', 'avc3'].includes(item.type));
}

export async function inspectMovie(read, size) {
    let position = 0;
    let movie;
    let hasData = false;
    for (let i = 0; i < 24 && position < size; i += 1) {
        const header = await read(position, Math.min(16, size - position));
        const top = box(header, 0, size - position);
        if (!top) return null;
        if (top.type === 'mdat' && top.end > top.start) hasData = true;
        if (top.type === 'moov' && top.end <= MAX_MOVIE_BOX) {
            movie = await read(position + top.start, top.end - top.start);
        }
        position += top.end;
        if (movie && hasData) break;
    }
    if (!movie || !hasData) return null;
    const entries = boxes(movie, 0, movie.length);
    const duration = movieDuration(movie, entries.find(item => item.type === 'mvhd'));
    const hasAvc = entries.some(item => item.type === 'trak' && isAvcTrack(movie, item));
    return hasAvc && Number.isFinite(duration) && duration > 0 ? { duration } : null;
}
