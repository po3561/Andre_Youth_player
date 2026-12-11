const LEASE_MS = 30_000;

function start(state, item, now, offset = 0) {
    state.serial += 1;
    state.current = item && { ...item, startedAt: now, offset, serial: state.serial };
    return state.current;
}

export function selectCatalog(videos, ids) {
    if (ids === null) return videos;
    const byId = new Map(videos.map(video => [video.id, video]));
    return ids.map(id => byId.get(id)).filter(Boolean);
}

export function advanceProgram(state, videos, now) {
    const wasGuest = state.current?.type === 'guest';
    if (wasGuest) {
        const previous = state.submissions.find(item => item.id === state.current.id);
        if (previous?.status === 'playing') previous.status = 'played';
    }

    const nextGuest = state.submissions.find(item => ['pending', 'approved'].includes(item.status));
    if (nextGuest?.status === 'approved' && (!wasGuest || !videos.length)) {
        nextGuest.status = 'playing';
        return start(state, {
            type: 'guest',
            id: nextGuest.id,
            title: '성탄 영상 편지',
            url: '/api/christmas/media/' + nextGuest.id,
        }, now);
    }

    const video = videos[state.nextVideo % (videos.length || 1)];
    if (video) state.nextVideo = (state.nextVideo + 1) % videos.length;
    if (!video && !state.current) return null;
    return start(state, video ? { ...video, type: 'recorded' } : null, now);
}

export function authorizeScreen(state, clientId, now) {
    if (state.screen && state.screen.clientId !== clientId && state.screen.until > now) return false;
    state.screen = { clientId, until: now + LEASE_MS };
    return true;
}

export function startLive(state, url, now) {
    if (state.current?.type !== 'live') {
        const current = state.current;
        state.interrupted = current && {
            ...current,
            offset: current.checkpointAt ? current.offset : current.offset + (now - current.startedAt) / 1000,
        };
    }
    return start(state, { type: 'live', id: 'live', title: '성탄 라이브', url }, now);
}

export function saveInterruptedPosition(state, serial, offset, now) {
    if (state.current?.type !== 'live' || state.interrupted?.serial !== serial ||
        !Number.isFinite(offset) || offset < 0) return false;
    state.interrupted.offset = offset;
    state.interrupted.checkpointAt = now;
    return true;
}

export function stopLive(state, videos, now) {
    if (state.current?.type !== 'live') return state.current;
    const item = state.interrupted;
    state.interrupted = null;
    return item
        ? start(state, item, now, item.offset)
        : advanceProgram(state, videos, now);
}

export function syncLiveInput(state, status, url, videos, now) {
    if (!status) return false;
    if (!status.live) {
        if (!state.autoLiveSession) return false;
        state.autoLiveSession = null;
        state.liveUrl = '';
        stopLive(state, videos, now);
        return true;
    }
    if (state.current?.type === 'live' && !state.autoLiveSession) return false;
    if (!status.playable || state.autoLiveSession === status.session ||
        state.suppressedLiveSession === status.session || now < (state.streamRetryAt || 0)) return false;
    state.autoLiveSession = status.session;
    state.liveUrl = url;
    startLive(state, url, now);
    return true;
}
