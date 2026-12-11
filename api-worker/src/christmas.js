import { DurableObject } from 'cloudflare:workers';
import {
    advanceProgram, authorizeScreen, saveInterruptedPosition, selectCatalog, startLive, stopLive, syncLiveInput,
} from './christmas-state.js';
import { DURATION_LIMIT, VIDEO_LIMIT, inspectMovie } from './christmas-media.js';
import { expireLanPeer, lanOfferFor, updateLanScreen, updateLanSource } from './christmas-peer.js';

const BASE = '/api/christmas';
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const UPSTREAM = 'https://andre-youth-api.ej210651392.workers.dev';
const QUIET_MS = 45_000;
const GREETINGS = [
    '예수님의 오심을 기뻐하며, 오늘 고마운 사람에게 따뜻한 인사를 전해요.',
    '평화의 주님, 외롭고 지친 이웃의 마음에 위로를 주세요.',
    '오늘 받은 사랑을 한 사람에게 더 나눌 수 있기를 소원해요.',
    '함께 찬양할 수 있는 이 시간에 감사해요.',
];

const json = (value, status = 200) => Response.json(value, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
const fail = (message, status = 400) => json({ error: message }, status);
const upstream = env => env.PLAYLIST_API || UPSTREAM;
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';

function httpsUrl(value) {
    if (typeof value !== 'string') return '';
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
    } catch {
        return '';
    }
}

async function checkLiveInput(url, currentSession) {
    try {
        const response = await fetch(url.replace('/manifest/video.m3u8', '/lifecycle'), {
            cache: 'no-store', signal: AbortSignal.timeout(2500),
        });
        if (!response.ok) return null;
        const status = await response.json();
        if (!status.isInput || typeof status.live !== 'boolean') return null;
        if (!status.live) return { live: false };
        if (typeof status.videoUID !== 'string' || !status.videoUID) return null;
        const session = status.videoUID;
        if (session === currentSession) return { live: true, session, playable: true };
        const manifest = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(2500) });
        const playable = manifest.status === 200;
        await manifest.body?.cancel();
        return { live: true, session, playable };
    } catch {
        return null;
    }
}

let cachedCatalog;
async function catalog(env) {
    const base = upstream(env);
    if (cachedCatalog?.base === base && cachedCatalog.expires > Date.now()) return cachedCatalog.data;
    const read = async name => {
        const response = await fetch(base + '/' + name, { signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error('Playlist read failed');
        const body = await response.json();
        if (!Array.isArray(body)) throw new Error('Invalid media catalog');
        return body;
    };
    const [playlist, shorts] = await Promise.allSettled([read('playlist'), read('shorts')]);
    const fallback = cachedCatalog?.base === base ? cachedCatalog.data : { tracks: [], videos: [] };
    const tracks = playlist.status === 'fulfilled' ? playlist.value.slice(0, 150).map(song => ({
        id: String(song.id), title: text(song.title, 120), artist: text(song.artist, 100),
        audio: httpsUrl(song.audio), cover: httpsUrl(song.cover),
    })) : fallback.tracks;
    const videos = shorts.status === 'fulfilled' ? shorts.value.slice(0, 150).map(video => ({
        id: String(video.id), title: text(video.title, 120) || '성탄 영상', url: httpsUrl(video.videoUrl),
    })).filter(video => video.url) : fallback.videos;
    const data = { tracks, videos };
    cachedCatalog = { base, expires: Date.now() + 30_000, data };
    return data;
}

async function readJson(request, limit = 8192) {
    const reader = request.body?.getReader();
    if (!reader) return {};
    const decoder = new TextDecoder();
    let body = '';
    let size = 0;
    while (true) {
        const { value, done } = await reader.read();
        if (done) return JSON.parse(body + decoder.decode());
        size += value.length;
        if (size > limit) {
            await reader.cancel();
            throw new RangeError('Request is too large');
        }
        body += decoder.decode(value, { stream: true });
    }
}

function room(env) {
    return env.CHRISTMAS_ROOM.get(env.CHRISTMAS_ROOM.idFromName(env.ROOM_NAME || 'christmas'));
}

function call(stub, action, value = {}) {
    return stub.fetch('https://event/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
    });
}

async function rateKey(request, action) {
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const data = new TextEncoder().encode(action + ':' + ip);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash).slice(0, 12), part => part.toString(16).padStart(2, '0')).join('');
}

async function isAdmin(request, env) {
    const token = request.headers.get('Authorization');
    if (!token?.startsWith('Bearer ')) return false;
    const response = await fetch(upstream(env) + '/users/refresh-token', {
        method: 'POST', headers: { Authorization: token }, signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    return response.ok;
}

async function upload(request, env, stub, id) {
    const contentType = request.headers.get('Content-Type')?.split(';')[0];
    const length = Number(request.headers.get('Content-Length'));
    if (!['video/mp4', 'video/quicktime'].includes(contentType)) {
        return fail('MP4 또는 MOV 형식의 동영상을 선택해 주세요.', 415);
    }
    if (!request.body || !Number.isSafeInteger(length) || length < 16 || length > VIDEO_LIMIT) {
        return fail('32MB 이하의 영상을 선택해 주세요.', 413);
    }
    const reserved = await call(stub, 'reserve', { id, rate: await rateKey(request, 'upload') });
    if (!reserved.ok) return reserved;
    const slot = await reserved.json();
    if (!slot.lease) return json(slot);
    const key = (env.ROOM_NAME || 'christmas') + '/' + id + '/' + slot.lease;
    let committed = false;
    try {
        await env.MEDIA.put(key, request.body, { httpMetadata: { contentType: 'video/mp4' } });
        const movie = await inspectMovie(async (offset, count) => {
            const part = await env.MEDIA.get(key, { range: { offset, length: count } });
            return new Uint8Array(await part.arrayBuffer());
        }, length);
        if (!movie || movie.duration > DURATION_LIMIT + 0.05) {
            return fail('45초 이하의 H.264 MP4 또는 MOV 영상만 보낼 수 있어요.', 422);
        }
        const response = await call(stub, 'complete', { id, key, lease: slot.lease });
        committed = response.ok;
        return response;
    } finally {
        if (!committed) {
            const status = await call(stub, 'release', { id, lease: slot.lease });
            if (status.status === 204) await env.MEDIA.delete(key);
        }
    }
}

function byteRange(value, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(value);
    if (!match || !(match[1] || match[2])) return null;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
    return { offset: start, length: end - start + 1 };
}

async function serveMedia(request, env, stub, id, url) {
    const allowed = await call(stub, 'media', { id, token: url.searchParams.get('preview') });
    if (!allowed.ok) return fail('영상을 찾을 수 없습니다.', 404);
    const { key } = await allowed.json();
    const rangeHeader = request.headers.get('Range');
    const metadata = rangeHeader || request.method === 'HEAD' ? await env.MEDIA.head(key) : null;
    if ((rangeHeader || request.method === 'HEAD') && !metadata) return fail('영상을 찾을 수 없습니다.', 404);
    const range = rangeHeader ? byteRange(rangeHeader, metadata.size) : null;
    if (rangeHeader && !range) return new Response(null, {
        status: 416, headers: { 'Content-Range': 'bytes */' + metadata.size },
    });
    const object = request.method === 'HEAD' ? metadata : await env.MEDIA.get(key, range ? { range } : {});
    if (!object) return fail('영상을 찾을 수 없습니다.', 404);
    const headers = {
        'Content-Type': 'video/mp4', 'Content-Length': String(range?.length ?? object.size),
        'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    };
    if (range) headers['Content-Range'] = 'bytes ' + range.offset + '-' +
        (range.offset + range.length - 1) + '/' + object.size;
    return new Response(request.method === 'HEAD' ? null : object.body, { status: range ? 206 : 200, headers });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (!url.pathname.startsWith(BASE + '/')) return env.ASSETS.fetch(request);
        const route = url.pathname.slice(BASE.length + 1);
        const method = request.method;
        const origin = request.headers.get('Origin');
        if (origin && origin !== url.origin && (method !== 'GET' || route === 'socket')) {
            return fail('행사 페이지에서 다시 시도해 주세요.', 403);
        }
        try {
            const stub = room(env);
            if (route === 'state' && method === 'GET') return await call(stub, 'state');
            if (route === 'catalog' && method === 'GET') return json(await catalog(env));
            if (route === 'socket' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
                return await stub.fetch('https://event/socket', request);
            }
            if (route === 'admin' && ['GET', 'POST'].includes(method)) {
                if (!await isAdmin(request, env)) return fail('관리자 페이지에서 로그인해 주세요.', 401);
                return method === 'GET' ? await call(stub, 'admin-state') : await call(stub, 'admin', await readJson(request));
            }
            if (method === 'POST' && ['local-live', 'local-screen'].includes(route)) {
                const input = await readJson(request, 20_000);
                if (!input || typeof input !== 'object') return fail('연결 요청을 확인해 주세요.');
                if (route === 'local-live' && input.action === 'start' && !await isAdmin(request, env)) {
                    return fail('관리자 페이지에서 로그인해 주세요.', 401);
                }
                return await call(stub, route, input);
            }
            const [name, id, extra] = route.split('/');
            if (id && UUID.test(id) && !extra) {
                if (name === 'uploads' && method === 'PUT') return await upload(request, env, stub, id);
                if (name === 'media' && ['GET', 'HEAD'].includes(method)) {
                    return await serveMedia(request, env, stub, id, url);
                }
            }
            if (method === 'POST' && ['screen', 'advance', 'chat'].includes(route)) {
                const input = await readJson(request);
                if (!input || typeof input !== 'object') return fail('요청 내용을 확인해 주세요.');
                if (route === 'chat') input.rate = await rateKey(request, 'chat');
                return await call(stub, route, input);
            }
            return fail('요청한 페이지를 찾을 수 없습니다.', 404);
        } catch (error) {
            if (error instanceof SyntaxError || error instanceof RangeError) return fail('요청 내용을 확인해 주세요.');
            console.error('Christmas request failed', route, error.name);
            return fail('잠시 후 다시 시도해 주세요.', 503);
        }
    },
};

function rateAllowed(state, key, now, limit) {
    state.rates = state.rates.filter(entry => entry.until > now);
    const entry = state.rates.find(item => item.key === key);
    if (entry) return ++entry.count <= limit;
    if (state.rates.length >= 1200) return false;
    state.rates.push({ key, count: 1, until: now + 60_000 });
    return true;
}

const receipt = ({ id, sequence, status }) => ({ id, sequence, status });
const published = ({ id, name, text: content, system }) => ({ id, name, text: content, system: Boolean(system) });

export class ChristmasRoom extends DurableObject {
    load(now) {
        return this.ctx.storage.kv.get('state') || {
            serial: 0, nextVideo: 0, sequence: 0, videoIds: null, liveUrl: '', current: null,
            submissions: [], chat: [], rates: [], leases: [], lastMessage: now, greeting: 0,
        };
    }

    save(state) {
        this.ctx.storage.kv.put('state', state);
    }

    snapshot(state, tracks) {
        return {
            current: state.current,
            chat: state.chat.filter(item => item.status === 'approved').sort((a, b) =>
                a.publishedAt - b.publishedAt).slice(-12).map(published),
            tracks,
        };
    }

    broadcast(state, tracks) {
        const message = JSON.stringify(this.snapshot(state, tracks));
        for (const socket of this.ctx.getWebSockets()) {
            if (socket.readyState === WebSocket.OPEN) socket.send(message);
        }
    }

    tick(state, now) {
        if (now - state.lastMessage < QUIET_MS) return false;
        state.chat = state.chat.filter(item => !item.system).concat(state.chat.filter(item => item.system).slice(-8));
        state.chat.push({
            id: crypto.randomUUID(), name: '찬양부 안내', text: GREETINGS[state.greeting],
            status: 'approved', system: true, createdAt: now, publishedAt: now,
        });
        state.greeting = (state.greeting + 1) % GREETINGS.length;
        state.lastMessage = now;
        this.save(state);
        return true;
    }

    async alarm() {
        if (!this.ctx.getWebSockets().length) return;
        const { tracks, videos } = await catalog(this.env);
        const now = Date.now();
        const state = this.load(now);
        const expired = expireLanPeer(state, selectCatalog(videos, state.videoIds), now);
        if (expired) this.save(state);
        if (this.tick(state, now) || expired) this.broadcast(state, tracks);
        await this.ctx.storage.setAlarm(state.lastMessage + QUIET_MS);
    }

    async fetch(request) {
        const route = new URL(request.url).pathname.slice(1);
        const input = route === 'socket' ? {} : await request.json();
        if (['reserve', 'complete', 'release', 'media', 'chat'].includes(route)) {
            return this.requests(route, input, Date.now());
        }
        const { tracks, videos } = await catalog(this.env);
        const now = Date.now();
        const state = this.load(now);
        const program = selectCatalog(videos, state.videoIds);
        if (expireLanPeer(state, program, now)) {
            this.save(state);
            this.broadcast(state, tracks);
        }

        if (route === 'local-live' || route === 'local-screen') {
            const result = route === 'local-live'
                ? updateLanSource(state, program, input, now)
                : updateLanScreen(state, program, input, now);
            if (!result.status || result.status < 400) {
                this.save(state);
                if (result.broadcast) this.broadcast(state, tracks);
            }
            return json(result.value, result.status);
        }

        if (route === 'state' || route === 'socket') {
            if (!state.current) advanceProgram(state, program, now);
            if (this.tick(state, now)) this.broadcast(state, tracks);
            this.save(state);
            if (route === 'state') return json(this.snapshot(state, tracks));
            const [client, server] = Object.values(new WebSocketPair());
            this.ctx.acceptWebSocket(server);
            server.send(JSON.stringify(this.snapshot(state, tracks)));
            await this.ctx.storage.setAlarm(state.lastMessage + QUIET_MS);
            return new Response(null, { status: 101, webSocket: client });
        }
        if (route === 'screen') {
            if (!input.clientId || !UUID.test(input.clientId)) return fail('화면 식별값이 올바르지 않습니다.');
            const primary = authorizeScreen(state, input.clientId, now);
            if (primary) {
                this.save(state);
                const url = this.env.CHRISTMAS_STREAM_HLS;
                if (url) {
                    const status = await checkLiveInput(url, state.autoLiveSession);
                    const latest = this.load(Date.now());
                    if (syncLiveInput(latest, status, url, selectCatalog(videos, latest.videoIds), Date.now())) {
                        this.save(latest);
                        this.broadcast(latest, tracks);
                    }
                }
            }
            return json({ primary, peer: primary ? lanOfferFor(state, input.clientId) : null });
        }
        if (route === 'advance') {
            if (state.screen?.clientId !== input.clientId || !state.screen || state.screen.until <= now) {
                return fail('기준 송출 화면에서만 재생 위치를 변경할 수 있습니다.', 409);
            }
            if (input.reason === 'interrupt') {
                if (saveInterruptedPosition(state, input.serial, input.offset, now)) this.save(state);
                return json({ ok: true });
            }
            if (!state.current || state.current.serial !== input.serial) return json(this.snapshot(state, tracks));
            if (input.reason === 'checkpoint') {
                if (state.current.type !== 'live' && Number.isFinite(input.offset) && input.offset >= 0) {
                    state.current.offset = input.offset;
                    state.current.checkpointAt = now;
                    this.save(state);
                }
                return json({ ok: true });
            }
            if (!['ended', 'error'].includes(input.reason)) return fail('재생 상태를 확인해 주세요.');
            if (input.reason === 'error' && now - (state.lastPlaybackError || 0) < 2000) {
                return fail('다음 영상을 준비하는 중입니다.', 429);
            }
            if (input.reason === 'error') state.lastPlaybackError = now;
            if (state.current.type === 'live') {
                if (state.current.transport === 'lan') state.lanPeer = null;
                if (state.autoLiveSession && input.reason === 'ended') state.suppressedLiveSession = state.autoLiveSession;
                if (state.autoLiveSession && input.reason === 'error') state.streamRetryAt = now + 12_000;
                state.autoLiveSession = null;
                state.liveUrl = '';
                stopLive(state, program, now);
            } else {
                advanceProgram(state, program, now);
            }
            this.save(state);
            this.broadcast(state, tracks);
            return json(this.snapshot(state, tracks));
        }
        if (route === 'admin-state') {
            const expires = now + 10 * 60_000;
            const token = crypto.randomUUID();
            state.previewTokens = (state.previewTokens || []).filter(entry => entry.expires > now).slice(-15);
            state.previewTokens.push({ token, expires });
            this.save(state);
            return json({
                submissions: state.submissions.map(item => ({
                    ...receipt(item), createdAt: item.createdAt,
                    previewUrl: BASE + '/media/' + item.id + '?preview=' + token,
                })),
                messages: state.chat.filter(item => !item.system),
                settings: {
                    videoIds: state.videoIds, liveUrl: state.liveUrl,
                    configuredLiveUrl: this.env.CHRISTMAS_STREAM_HLS || '',
                    localLive: state.current?.transport === 'lan' ? 'active' : state.lanPeer ? 'negotiating' : '',
                },
                current: state.current,
            });
        }
        if (route !== 'admin' || !input || typeof input !== 'object') return fail('요청을 확인해 주세요.', 404);
        const error = this.manage(state, input, program, videos, now);
        if (error) return fail(error);
        this.save(state);
        this.broadcast(state, tracks);
        return json({ ok: true });
    }

    requests(route, input, now) {
        const state = this.load(now);
        const submitted = state.submissions.find(item => item.id === input.id);
        if (route === 'media') {
            const preview = input.token && state.previewTokens?.some(entry => entry.token === input.token && entry.expires > now);
            return submitted && (preview || submitted.status === 'playing')
                ? json({ key: submitted.key }) : fail('영상을 찾을 수 없습니다.', 404);
        }
        if (route === 'chat') {
            const content = text(input.text, 120);
            if (!content) return fail('전할 인사를 써 주세요.');
            if (!rateAllowed(state, input.rate, now, 30)) return fail('잠시 후 다시 보내 주세요.', 429);
            if (state.chat.filter(item => item.status === 'pending').length >= 150) {
                return fail('인사 접수가 많아 잠시 후에 다시 보내 주세요.', 429);
            }
            state.chat = state.chat.filter(item => item.status === 'pending').concat(
                state.chat.filter(item => item.status !== 'pending').slice(-150),
            );
            state.chat.push({
                id: crypto.randomUUID(), name: text(input.name, 20) || '성탄 인사',
                text: content, status: 'pending', createdAt: now,
            });
            this.save(state);
            return json({ status: 'pending' }, 201);
        }
        const slot = state.leases.find(item => item.id === input.id && item.until > now);
        if (route === 'reserve') {
            if (submitted) return json(receipt(submitted));
            if (slot) return fail('영상이 전송 중이에요. 잠시 후 다시 확인해 주세요.', 409);
            if (!rateAllowed(state, input.rate, now, 20) || state.submissions.length >= 500) {
                return fail('영상 접수가 많아 잠시 후에 다시 시도해 주세요.', 429);
            }
            state.leases = state.leases.filter(item => item.until > now);
            if (state.leases.length >= 80) return fail('영상 전송이 집중되고 있어요. 잠시 후 다시 보내 주세요.', 429);
            const lease = crypto.randomUUID();
            state.leases.push({ id: input.id, lease, until: now + 15 * 60_000 });
            this.save(state);
            return json({ lease });
        }
        if (route === 'release') {
            if (submitted || !slot || slot.lease !== input.lease) return json({ ok: true });
            state.leases = state.leases.filter(item => item.id !== input.id);
            this.save(state);
            return new Response(null, { status: 204 });
        }
        if (submitted) return json(receipt(submitted));
        if (!slot || slot.lease !== input.lease) return fail('영상 접수가 만료되었습니다. 다시 보내 주세요.', 409);
        const item = { id: input.id, sequence: ++state.sequence, status: 'pending', key: input.key, createdAt: now };
        state.submissions.push(item);
        state.leases = state.leases.filter(entry => entry.id !== input.id);
        this.save(state);
        return json(receipt(item), 201);
    }

    manage(state, input, program, videos, now) {
        if (['chat', 'submission'].includes(input.action)) {
            const collection = input.action === 'chat' ? state.chat : state.submissions;
            const entry = collection.find(item => item.id === input.id);
            if (!entry || entry.system || !['approved', 'rejected'].includes(input.status)) return '대기 항목을 확인해 주세요.';
            if (input.action === 'submission' && ['playing', 'played'].includes(entry.status)) {
                return '이미 송출 중이거나 상영이 끝난 영상입니다.';
            }
            entry.status = input.status;
            if (input.action === 'chat' && entry.status === 'approved') {
                entry.publishedAt = now;
                state.lastMessage = now;
            }
            if (!state.current) advanceProgram(state, program, now);
            return;
        }
        if (input.action === 'program') {
            if (input.videoIds !== null && (!Array.isArray(input.videoIds) ||
                input.videoIds.length > 150 || input.videoIds.some(id => typeof id !== 'string'))) {
                return '편성 목록을 확인해 주세요.';
            }
            const ids = input.videoIds === null ? null : [...new Set(input.videoIds)];
            if (ids && selectCatalog(videos, ids).length !== ids.length) return '편성 영상을 다시 불러와 주세요.';
            state.videoIds = ids;
            state.nextVideo = 0;
            if (!state.current) advanceProgram(state, selectCatalog(videos, ids), now);
            return;
        }
        if (input.action === 'live') {
            if (input.url === '') {
                if (state.current?.transport === 'lan') {
                    state.lanPeer = null;
                }
                if (state.autoLiveSession) state.suppressedLiveSession = state.autoLiveSession;
                state.autoLiveSession = null;
                state.liveUrl = '';
                stopLive(state, program, now);
                return;
            }
            if (!this.env.CHRISTMAS_STREAM_HLS) return '이 로비는 현장 직접 송출을 사용합니다.';
            if (state.lanPeer) return '직접 송출을 종료한 뒤 Stream을 시작해 주세요.';
            const url = httpsUrl(input.url);
            if (!url) return '유효한 Cloudflare Stream 재생 주소를 입력해 주세요.';
            const live = new URL(url);
            if (!(live.hostname.endsWith('.cloudflarestream.com') || live.hostname === 'videodelivery.net') ||
                !live.pathname.endsWith('.m3u8')) return 'Cloudflare Stream HLS 주소(.m3u8)를 입력해 주세요.';
            state.liveUrl = url;
            state.autoLiveSession = null;
            startLive(state, url, now);
            return;
        }
        if (input.action === 'skip') {
            if (state.current?.type === 'live') return '라이브 종료 후 다음 영상으로 이동해 주세요.';
            advanceProgram(state, program, now);
            return;
        }
        return '작업을 확인해 주세요.';
    }
}
