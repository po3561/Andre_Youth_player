import test from 'node:test';
import assert from 'node:assert/strict';
import {
    advanceProgram, authorizeScreen, saveInterruptedPosition, selectCatalog, startLive, stopLive, syncLiveInput,
} from '../src/christmas-state.js';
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

test('a live input interrupts the program only when playable and returns to the same video and checkpoint', () => {
    const state = { serial: 0, nextVideo: 0, submissions: [] };
    const url = 'https://customer-example.cloudflarestream.com/live-id/manifest/video.m3u8';
    const recorded = advanceProgram(state, videos, 1000);
    recorded.offset = 17;
    recorded.checkpointAt = 19000;
    assert.equal(syncLiveInput(state, { live: true, session: 'first', playable: false }, url, videos, 20000), false);
    assert.equal(state.current.type, 'recorded');
    assert.equal(syncLiveInput(state, { live: true, session: 'first', playable: true }, url, videos, 25000), true);
    assert.equal(state.current.type, 'live');
    assert.equal(syncLiveInput(state, null, url, videos, 30000), false);
    assert.equal(state.current.type, 'live');
    assert.equal(syncLiveInput(state, { live: false }, url, videos, 35000), true);
    assert.equal(state.current.id, recorded.id);
    assert.equal(state.current.offset, 17);
});

test('auto detection respects manual broadcasts and a stopped live session', () => {
    const state = { serial: 0, nextVideo: 0, submissions: [] };
    const url = 'https://customer-example.cloudflarestream.com/live-id/manifest/video.m3u8';
    const first = { live: true, session: 'first', playable: true };
    advanceProgram(state, videos, 1000);
    startLive(state, url, 2000);
    assert.equal(syncLiveInput(state, { live: false }, url, videos, 3000), false);
    stopLive(state, videos, 4000);
    state.suppressedLiveSession = 'first';
    assert.equal(syncLiveInput(state, first, url, videos, 5000), false);
    assert.equal(syncLiveInput(state, { ...first, session: 'second' }, url, videos, 7000), true);
});

test('the TV replaces the previous checkpoint with its exact position at the LIVE cut', () => {
    const state = { serial: 0, nextVideo: 0, submissions: [] };
    const url = 'https://customer-example.cloudflarestream.com/live-id/manifest/video.m3u8';
    const recorded = advanceProgram(state, videos, 1000);
    recorded.offset = 17;
    recorded.checkpointAt = 19000;
    startLive(state, url, 22000);
    assert.equal(saveInterruptedPosition(state, recorded.serial + 1, 22, 22050), false);
    assert.equal(saveInterruptedPosition(state, recorded.serial, 20.75, 22100), true);
    assert.equal(stopLive(state, videos, 35000).offset, 20.75);
});

test('video parser rejects arbitrary data and truncation', async () => {
    const content = new Uint8Array(20);
    const read = async (start, length) => content.slice(start, start + length);
    assert.equal(await inspectMovie(read, content.length), null);
});
