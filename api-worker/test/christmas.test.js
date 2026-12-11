import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceProgram, authorizeScreen, selectCatalog, startLive, stopLive } from '../src/christmas-state.js';
import { inspectMovie } from '../src/christmas-media.js';

const videos = [
    { id: 'a', title: '첫 영상', url: 'https://example.org/a.mp4' },
    { id: 'b', title: '둘째 영상', url: 'https://example.org/b.mp4' },
];

test('preserves reception order while a pending guest clip is under review', () => {
    const state = { serial: 0, nextVideo: 0, submissions: [
        { id: 'one', sequence: 1, status: 'pending' },
        { id: 'two', sequence: 2, status: 'approved' },
    ] };
    assert.equal(advanceProgram(state, videos, 0).id, 'a');
    assert.equal(advanceProgram(state, videos, 1000).id, 'b');
    state.submissions[0].status = 'approved';
    assert.equal(advanceProgram(state, videos, 2000).id, 'one');
    assert.equal(advanceProgram(state, videos, 3000).id, 'a');
    assert.equal(advanceProgram(state, videos, 4000).id, 'two');
    assert.equal(state.submissions[0].status, 'played');
});

test('only the leased display advances the program until its lease expires', () => {
    const state = {};
    assert.equal(authorizeScreen(state, 'primary', 100), true);
    assert.equal(authorizeScreen(state, 'other', 200), false);
    assert.equal(authorizeScreen(state, 'primary', 300), true);
    assert.equal(authorizeScreen(state, 'other', 31_000), true);
});

test('leaving LIVE restores the interrupted item at the last known position', () => {
    const state = { serial: 0, nextVideo: 0, submissions: [] };
    advanceProgram(state, videos, 1000).offset = 1;
    startLive(state, 'https://customer-example.cloudflarestream.com/id/manifest/video.m3u8', 6000);
    assert.equal(state.current.type, 'live');
    assert.equal(stopLive(state, videos, 9000).offset, 6);
    assert.equal(state.current.id, 'a');
    assert.equal(state.current.serial, 3);
});

test('playlist selection follows the chosen order and distinguishes empty from default', () => {
    assert.deepEqual(selectCatalog(videos, ['b', 'missing', 'a']).map(video => video.id), ['b', 'a']);
    assert.deepEqual(selectCatalog(videos, []), []);
    assert.equal(selectCatalog(videos, null), videos);
});

test('video parser rejects arbitrary data and truncation', async () => {
    const content = new Uint8Array(20);
    const read = async (start, length) => content.slice(start, start + length);
    assert.equal(await inspectMovie(read, content.length), null);
});
