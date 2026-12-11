import { startLive, stopLive } from './christmas-state.js';

const LEASE_MS = 30_000;

function validDescription(value, type) {
    return value?.type === type && typeof value.sdp === 'string' && value.sdp.length <= 12_000 &&
        value.sdp.startsWith('v=0') && /(?:^|\n)m=video /.test(value.sdp);
}

function failure(status, error) {
    return { status, value: { error } };
}

function end(state, videos, now) {
    state.lanPeer = null;
    if (state.current?.transport !== 'lan') return false;
    stopLive(state, videos, now);
    return true;
}

export function expireLanPeer(state, videos, now) {
    const peer = state.lanPeer;
    if (!peer || (peer.until > now && state.screen?.clientId === peer.screenId && state.screen.until > now)) return false;
    end(state, videos, now);
    return true;
}

export function lanOfferFor(state, clientId) {
    const peer = state.lanPeer;
    return peer && peer.screenId === clientId ? { id: peer.id, offer: peer.offer } : null;
}

export function updateLanSource(state, videos, input, now) {
    if (input.action === 'start') {
        if (!validDescription(input.offer, 'offer')) return failure(400, '송출 화면의 연결 정보를 확인해 주세요.');
        if (!state.screen || state.screen.until <= now) return failure(409, '먼저 로비 TV 화면을 열어 주세요.');
        if (state.lanPeer || state.current?.type === 'live') return failure(409, '이미 라이브 송출이 진행 중입니다.');
        const id = crypto.randomUUID();
        const secret = crypto.randomUUID();
        state.lanPeer = {
            id, secret, screenId: state.screen.clientId, until: now + LEASE_MS,
            offer: { type: 'offer', sdp: input.offer.sdp }, answer: null,
        };
        return { status: 201, value: { id, secret } };
    }
    const peer = state.lanPeer;
    if (!peer || peer.id !== input.id || peer.secret !== input.secret) return failure(410, '직접 송출 연결이 종료됐어요.');
    if (input.action === 'stop') return { value: { ok: true }, broadcast: end(state, videos, now) };
    if (input.action === 'poll') {
        peer.until = now + LEASE_MS;
        return { value: { answer: peer.answer, active: state.current?.peerId === peer.id } };
    }
    return failure(400, '송출 동작을 확인해 주세요.');
}

export function updateLanScreen(state, videos, input, now) {
    const peer = state.lanPeer;
    if (!peer || peer.id !== input.id || peer.screenId !== input.clientId ||
        state.screen?.clientId !== input.clientId || state.screen.until <= now) {
        return failure(410, '로비 TV 직접 연결이 종료됐어요.');
    }
    if (input.action === 'answer') {
        if (!validDescription(input.answer, 'answer')) return failure(400, '로비 TV의 연결 정보를 확인해 주세요.');
        if (!peer.answer) peer.answer = { type: 'answer', sdp: input.answer.sdp };
        return { status: 200, value: { ok: true } };
    }
    if (input.action === 'ended') return { value: { ok: true }, broadcast: end(state, videos, now) };
    if (input.action !== 'connected') return failure(400, '로비 TV 연결 상태를 확인해 주세요.');
    if (!peer.answer) return failure(409, '로비 TV에 직접 연결하는 중입니다.');
    if (state.current?.peerId === peer.id) return { value: { ok: true } };
    if (state.current?.type === 'live') return failure(409, '이미 라이브 송출이 진행 중입니다.');
    const current = startLive(state, '', now);
    current.transport = 'lan';
    current.peerId = peer.id;
    return { value: { ok: true }, broadcast: true };
}
