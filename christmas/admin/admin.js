const api = '/api/christmas';
const tokenKey = 'andre_youth_admin_token';
const dateFormat = new Intl.DateTimeFormat('ko-KR', {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const statusNames = {pending: '검수 대기', approved: '승인', rejected: '숨김', playing: '송출 중', played: '송출 완료'};

const workspace = document.querySelector('#workspace');
const signIn = document.querySelector('#sign-in');
const notice = document.querySelector('#notice');
const refresh = document.querySelector('#refresh');
const skip = document.querySelector('#skip');
const liveForm = document.querySelector('#live-form');
const liveInput = document.querySelector('#live-url');
const liveStart = document.querySelector('#live-start');
const liveStop = document.querySelector('#live-stop');
const localLiveStart = document.querySelector('#local-live-start');
const localLiveStop = document.querySelector('#local-live-stop');
const localLiveState = document.querySelector('#local-live-state');
const localLivePreview = document.querySelector('#local-live-preview');
const localLiveAudio = document.querySelector('#local-live-audio');
const programForm = document.querySelector('#program-form');
const customProgram = document.querySelector('#custom-program');
const catalogStatus = document.querySelector('#catalog-status');
const programList = document.querySelector('#program-list');
const availableShorts = document.querySelector('#available-shorts');
const addShort = document.querySelector('#add-short');
const saveProgram = document.querySelector('#save-program');

let state;
let catalog;
let programMode = 'all';
let draftIds = [];
let programDirty = false;
let liveDirty = false;
let busy = false;
let openPreview = null;
let localLive = null;
let localLiveStarting = false;
let localLiveStopping = false;

function showNotice(text, error = false) {
    notice.textContent = text;
    notice.dataset.error = String(error);
}

function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
}

function button(text, appearance, handler) {
    const control = node('button', `button ${appearance}`, text);
    control.type = 'button';
    control.addEventListener('click', handler);
    return control;
}

function request(path, payload, {signal, keepalive} = {}) {
    const headers = {};
    if (path === 'admin' || (path === 'local-live' && payload?.action === 'start')) {
        headers.Authorization = `Bearer ${localStorage.getItem(tokenKey)}`;
    }
    const method = payload ? 'POST' : 'GET';
    if (payload) headers['Content-Type'] = 'application/json';
    return fetch(`${api}/${path}`, {headers, method, body: payload ? JSON.stringify(payload) : undefined, signal, keepalive})
        .then(async (response) => {
            const data = await response.json().catch(() => null);
            if (response.ok && data) return data;
            const error = new Error(data?.error || '로비 상태를 불러오지 못했어요. 다시 시도해 주세요.');
            error.status = response.status;
            throw error;
        });
}

function showSignIn(expired = false) {
    if (localLive) stopLocalLive('송출 대기 중');
    signIn.hidden = false;
    workspace.hidden = true;
    refresh.hidden = true;
    if (expired) {
        document.querySelector('#sign-in-note').textContent =
            '관리자 권한을 확인할 수 없어요. 플레이리스트의 자물쇠 버튼으로 다시 로그인해 주세요.';
    }
    showNotice('');
}

function handleError(error) {
    if (error.status === 401 || error.status === 403) {
        showSignIn(true);
        return;
    }
    showNotice(error instanceof TypeError ? '연결 상태를 확인하고 다시 시도해 주세요.' : error.message, true);
}

function setBusy(value) {
    busy = value;
    workspace.setAttribute('aria-busy', String(value));
    refresh.disabled = value;
    updateBroadcastControls();
    saveProgram.disabled = value || (programMode === 'custom' && !catalog);
    for (const control of document.querySelectorAll('[data-moderate]')) control.disabled = value;
}

function updateBroadcastControls() {
    const otherLocalLive = Boolean(state?.settings.localLive);
    const anyLocalLive = Boolean(localLive) || otherLocalLive;
    const hlsLive = Boolean(state?.settings.configuredLiveUrl && state.settings.liveUrl);
    skip.disabled = busy || !state?.current || hlsLive || anyLocalLive;
    liveStart.disabled = busy || anyLocalLive;
    liveStop.disabled = busy;
    liveInput.readOnly = busy || anyLocalLive;
    localLiveStart.disabled = busy || anyLocalLive || localLiveStarting || localLiveStopping || hlsLive;
    localLiveStop.hidden = !localLive;
}

function showLocalLiveState(text, error = false) {
    localLiveState.textContent = text;
    localLiveState.dataset.error = String(error);
}

function stopLocalLiveRequest(session, leaving = false) {
    const payload = {action: 'stop', ...session.credentials};
    if (leaving && navigator.sendBeacon?.(`${api}/local-live`, new Blob([JSON.stringify(payload)], {type: 'application/json'}))) {
        return Promise.resolve();
    }
    return request('local-live', payload, {keepalive: true, signal: AbortSignal.timeout(5000)}).catch(() => {});
}

function stopLocalLive(message, error = false, leaving = false) {
    const session = localLive;
    if (!session) return;

    localLive = null;
    session.controller.abort();
    clearTimeout(session.startupTimer);
    clearTimeout(session.pollTimer);
    session.peer?.close();
    session.stream?.getTracks().forEach(track => track.stop());
    localLivePreview.srcObject = null;
    localLivePreview.hidden = true;
    localLiveAudio.hidden = true;
    showLocalLiveState(message, error);

    if (state?.settings.localLive) state.settings.localLive = '';
    if (session.credentials) {
        localLiveStopping = true;
        stopLocalLiveRequest(session, leaving).finally(() => {
            localLiveStopping = false;
            updateBroadcastControls();
        });
    }
    updateBroadcastControls();
}

function waitForLocalIce(peer, signal) {
    if (peer.iceGatheringState === 'complete' || signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
        const timer = setTimeout(finish, 3000);

        function finish() {
            clearTimeout(timer);
            peer.removeEventListener('icegatheringstatechange', onIceChange);
            signal.removeEventListener('abort', finish);
            resolve();
        }

        function onIceChange() {
            if (peer.iceGatheringState === 'complete') finish();
        }

        peer.addEventListener('icegatheringstatechange', onIceChange);
        signal.addEventListener('abort', finish, {once: true});
    });
}

function updateLocalLiveConnection(session) {
    if (localLive !== session) return;
    if (session.peer.connectionState === 'failed' || session.peer.connectionState === 'closed') {
        stopLocalLive('로비 TV와 연결이 끊겼어요. 같은 네트워크에 연결한 뒤 다시 시작해 주세요.', true);
        return;
    }
    if (session.active && session.peer.connectionState === 'connected') {
        session.wasLive = true;
        clearTimeout(session.startupTimer);
        showLocalLiveState('로비 TV로 송출 중이에요.');
    } else if (session.wasLive) {
        showLocalLiveState('로비 TV에 다시 연결하고 있어요.');
    }
}

async function pollLocalLive(session) {
    const {controller, credentials, peer} = session;
    let result;
    try {
        result = await request('local-live', {action: 'poll', ...credentials}, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
    } catch (error) {
        if (localLive !== session) return;
        if (error.status === 410 || error.status === 404) {
            stopLocalLive('송출이 종료됐어요. 로비 TV를 확인한 뒤 다시 시작해 주세요.', true);
            return;
        }
        showLocalLiveState('송출 상태를 다시 확인하고 있어요.');
    }
    if (localLive !== session) return;

    if (result) {
        if (session.wasLive && !result.active) {
            stopLocalLive('로비 TV가 송출 연결을 종료했어요.', true);
            return;
        }
        session.active = Boolean(result.active);
        if (result.answer && !peer.remoteDescription) {
            try {
                await peer.setRemoteDescription(result.answer);
            } catch {
                if (localLive === session) stopLocalLive('로비 TV와 연결할 수 없어요. 다시 시작해 주세요.', true);
                return;
            }
            if (localLive !== session) return;
        }
        updateLocalLiveConnection(session);
    }
    if (localLive === session) {
        session.pollTimer = setTimeout(() => pollLocalLive(session), session.wasLive ? 9000 : 1400);
    }
}

async function startLocalLive() {
    if (localLiveStart.disabled) return;
    if (!navigator.mediaDevices?.getDisplayMedia || typeof RTCPeerConnection !== 'function') {
        showLocalLiveState('Windows의 Chrome 또는 Edge에서 관리자 페이지를 열어 주세요.', true);
        return;
    }

    const session = {controller: new AbortController()};
    localLive = session;
    localLiveStarting = true;
    updateBroadcastControls();
    showLocalLiveState('공유할 화면을 선택해 주세요.');

    try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
            video: {width: {ideal: 1920}, height: {ideal: 1080}, frameRate: {ideal: 30}},
            audio: true,
            systemAudio: 'include',
            windowAudio: 'window',
            selfBrowserSurface: 'exclude',
        });
        if (localLive !== session) {
            stream.getTracks().forEach(track => track.stop());
            return;
        }
        session.stream = stream;
        for (const track of stream.getTracks()) {
            track.addEventListener('ended', () => {
                if (localLive === session) stopLocalLive('브라우저에서 화면 공유를 종료했어요.');
            }, {once: true});
        }
        if (stream.getVideoTracks()[0]?.readyState !== 'live') {
            stopLocalLive('공유 화면을 열 수 없어요. 화면을 다시 선택해 주세요.', true);
            return;
        }
        session.startupDeadline = Date.now() + 30000;
        session.startupTimer = setTimeout(() => {
            if (localLive === session) {
                stopLocalLive('30초 안에 송출을 시작하지 못했어요. 로비 TV와 네트워크를 확인한 뒤 다시 시도해 주세요.', true);
            }
        }, 30000);
        localLivePreview.muted = true;
        localLivePreview.srcObject = stream;
        localLivePreview.hidden = false;
        localLivePreview.play().catch(() => {});
        localLiveAudio.textContent = stream.getAudioTracks().length
            ? '오디오가 포함돼요. 미리 보기에서는 음소거됩니다.'
            : '공유한 화면에 오디오가 없어요. 소리가 필요하면 오디오 공유 옵션을 켜고 다시 시작하세요.';
        localLiveAudio.hidden = false;
        showLocalLiveState('로비 TV 연결을 기다리고 있어요.');

        const peer = new RTCPeerConnection({iceServers: []});
        session.peer = peer;
        peer.addEventListener('connectionstatechange', () => updateLocalLiveConnection(session));
        for (const track of stream.getTracks()) peer.addTrack(track, stream);
        await peer.setLocalDescription(await peer.createOffer());
        await waitForLocalIce(peer, session.controller.signal);
        if (localLive !== session) return;

        const {type, sdp} = peer.localDescription;
        // Keep the start response alive long enough to stop a session created during cancellation.
        const {id, secret} = await request('local-live', {action: 'start', offer: {type, sdp}}, {
            signal: AbortSignal.timeout(Math.max(0, session.startupDeadline - Date.now()) + 5000),
        });
        if (!id || !secret) throw new Error('Incomplete local broadcast session');
        session.credentials = {id, secret};
        if (localLive !== session) {
            await stopLocalLiveRequest(session);
            return;
        }
        void pollLocalLive(session);
    } catch (error) {
        if (localLive !== session) return;
        if (error.status === 401 || error.status === 403) {
            stopLocalLive('');
            showSignIn(true);
        } else if (error.name === 'NotAllowedError') {
            stopLocalLive('화면 공유가 취소됐어요. 다시 시작해 화면을 선택해 주세요.');
        } else if (error.status === 409) {
            stopLocalLive(error.message, true);
        } else {
            stopLocalLive('화면 송출을 시작하지 못했어요. 공유 창과 네트워크를 확인해 주세요.', true);
        }
    } finally {
        localLiveStarting = false;
        updateBroadcastControls();
    }
}

function showReview(items, type) {
    const isVideo = type === 'submission';
    const list = document.querySelector(isVideo ? '#submissions' : '#messages');
    const count = document.querySelector(isVideo ? '#video-count' : '#chat-count');
    count.textContent = `대기 ${items.filter(item => item.status === 'pending').length}건`;
    if (!items.length) {
        list.replaceChildren(node('li', 'empty', isVideo ? '아직 도착한 영상이 없어요.' : '아직 도착한 메시지가 없어요.'));
        return;
    }

    const order = isVideo
        ? [...items].sort((a, b) => a.sequence - b.sequence)
        : [...items].sort((a, b) => a.createdAt - b.createdAt);
    list.replaceChildren(...order.map(item => reviewCard(item, type)));
}

function reviewCard(item, type) {
    const isVideo = type === 'submission';
    const row = node('li', 'review-row');
    const meta = node('div', 'row-meta');
    meta.append(node('strong', '', isVideo ? `영상 ${item.sequence}번` : item.name));
    meta.append(node('span', `state ${item.status}`, statusNames[item.status] || '확인 필요'));
    const date = new Date(item.createdAt);
    if (Number.isFinite(date.getTime())) {
        const time = node('time', '', dateFormat.format(date));
        time.dateTime = date.toISOString();
        meta.append(time);
    }
    row.append(meta);
    if (!isVideo) row.append(node('p', 'message-text', item.text));

    const actions = node('div', 'actions');
    if (isVideo && item.previewUrl) {
        const previewButton = button('미리 보기', 'secondary', () => {
            if (openPreview?.control === previewButton) {
                closePreview();
                return;
            }
            closePreview();
            const player = node('video');
            player.controls = true;
            player.playsInline = true;
            player.preload = 'metadata';
            player.setAttribute('aria-label', `영상 ${item.sequence}번 미리 보기`);
            player.addEventListener('error', () => {
                showNotice('미리 보기를 열 수 없어요. 새로고침 후 다시 시도해 주세요.', true);
            }, {once: true});
            player.src = item.previewUrl;
            row.append(player);
            previewButton.textContent = '미리 보기 닫기';
            previewButton.setAttribute('aria-expanded', 'true');
            openPreview = {control: previewButton, player};
            player.play().catch(() => {});
        });
        previewButton.setAttribute('aria-expanded', 'false');
        actions.append(previewButton);
    }

    if (item.status !== 'playing' && item.status !== 'played') {
        const noun = isVideo ? '영상' : '채팅';
        if (item.status !== 'approved') {
            const approve = button(`${noun} 승인`, 'primary', () =>
                perform({action: type, id: item.id, status: 'approved'}, `${noun}을 승인했어요.`));
            approve.dataset.moderate = '';
            actions.append(approve);
        }
        if (item.status !== 'rejected') {
            const hide = button(`${noun} 숨기기`, 'danger', () =>
                perform({action: type, id: item.id, status: 'rejected'}, `${noun}을 숨겼어요.`));
            hide.dataset.moderate = '';
            actions.append(hide);
        }
    }

    if (actions.children.length) row.append(actions);
    return row;
}

function closePreview() {
    if (!openPreview) return;
    const {control, player} = openPreview;
    player.pause();
    player.remove();
    control.textContent = '미리 보기';
    control.setAttribute('aria-expanded', 'false');
    openPreview = null;
}

function renderProgram() {
    customProgram.hidden = programMode !== 'custom';
    programForm.elements['program-mode'].value = programMode;
    catalogStatus.textContent = catalog
        ? (programMode === 'all' ? `쇼츠 ${catalog.length}편을 기존 순서로 재생해요.` : '')
        : '쇼츠 목록을 불러오지 못했어요. 새로고침해 주세요.';
    saveProgram.disabled = busy || (programMode === 'custom' && !catalog);
    if (customProgram.hidden) return;

    const titles = new Map((catalog || []).map(item => [item.id, item.title]));
    const selected = draftIds.map((id, index) => {
        const title = titles.get(id) || '목록에서 삭제된 쇼츠';
        const row = node('li', 'program-row');
        const actions = node('div', 'actions');
        for (const [offset, icon, direction] of [[-1, '↑', '위로'], [1, '↓', '아래로']]) {
            const target = index + offset;
            const move = button(icon, 'secondary', () => {
                [draftIds[index], draftIds[target]] = [draftIds[target], draftIds[index]];
                programDirty = true;
                renderProgram();
                const moved = programList.children[target];
                const next = [...moved.querySelectorAll('button')].find(control =>
                    control.getAttribute('aria-label') === `${title} ${direction}` && !control.disabled);
                (next || moved.querySelector('button:not(:disabled)'))?.focus();
            });
            move.disabled = target < 0 || target >= draftIds.length;
            move.setAttribute('aria-label', `${title} ${direction}`);
            actions.append(move);
        }

        const remove = button('삭제', 'danger', () => {
            draftIds.splice(index, 1);
            programDirty = true;
            renderProgram();
            (programList.children[index]?.querySelector('.danger') || availableShorts).focus();
        });
        remove.setAttribute('aria-label', `${title} 목록에서 삭제`);
        actions.append(remove);
        row.append(node('span', '', `${index + 1}. ${title}`), actions);
        return row;
    });
    programList.replaceChildren(...(selected.length ? selected : [node('li', 'empty', '선택한 쇼츠가 없어요.')]));

    const selectedIds = new Set(draftIds);
    const available = (catalog || []).filter(item => !selectedIds.has(item.id));
    availableShorts.replaceChildren(...available.map(item => new Option(item.title, item.id)));
    availableShorts.disabled = !available.length;
    addShort.disabled = !available.length;
    if (!available.length) availableShorts.add(new Option('추가할 쇼츠가 없어요.', ''));
}

function renderState() {
    closePreview();
    showReview(state.submissions, 'submission');
    showReview(state.messages, 'chat');

    const {current, settings} = state;
    document.querySelector('#current-title').textContent = current?.title || '대기 중';
    liveForm.hidden = !settings.configuredLiveUrl;
    liveStop.hidden = !settings.liveUrl;
    liveStart.textContent = settings.liveUrl ? '생방송 주소 변경' : '생방송 시작';
    document.querySelector('#live-state').textContent = settings.liveUrl
        ? '라이브 입력 설정됨 · 로비 TV에서 재생 상태를 확인하세요.'
        : '성탄절 Stream 입력이 연결되어 있어요. 방송이 시작되면 로비 TV가 자동으로 전환돼요.';
    if (!liveDirty) liveInput.value = settings.liveUrl || settings.configuredLiveUrl || '';
    if (!localLive) {
        if (settings.localLive === 'active') {
            showLocalLiveState('다른 관리자 화면에서 로비 TV로 송출 중이에요.');
        } else if (settings.localLive === 'negotiating') {
            showLocalLiveState('다른 관리자 화면에서 로비 TV 연결을 기다리고 있어요.');
        } else {
            showLocalLiveState('송출 대기 중');
        }
    }
    updateBroadcastControls();
    if (!programDirty) {
        programMode = Array.isArray(settings.videoIds) ? 'custom' : 'all';
        draftIds = settings.videoIds === null ? (catalog || []).map(item => item.id) : [...settings.videoIds];
    }
    renderProgram();
    workspace.hidden = false;
    signIn.hidden = true;
}

async function loadState(includeCatalog) {
    const stateRequest = request('admin');
    if (includeCatalog) {
        const [adminResult, catalogResult] = await Promise.allSettled([stateRequest, request('catalog')]);
        if (adminResult.status === 'rejected') throw adminResult.reason;
        state = adminResult.value;
        if (catalogResult.status === 'fulfilled') catalog = catalogResult.value.videos;
    } else {
        state = await stateRequest;
    }
    renderState();
}

async function reload() {
    if (busy) return;
    setBusy(true);
    showNotice('로비 상태를 불러오고 있어요.');
    try {
        await loadState(true);
        showNotice('로비 상태를 새로 불러왔어요.');
    } catch (error) {
        handleError(error);
    } finally {
        setBusy(false);
    }
}

async function perform(payload, message) {
    if (busy) return;
    setBusy(true);
    showNotice('변경 사항을 반영하고 있어요.');
    let saved = false;
    try {
        await request('admin', payload);
        saved = true;
        if (payload.action === 'program') programDirty = false;
        if (payload.action === 'live') liveDirty = false;
        await loadState(false);
        showNotice(message);
    } catch (error) {
        if (saved && error.status !== 401 && error.status !== 403) {
            showNotice(`${message} 화면을 새로고침해 최신 상태를 확인해 주세요.`, true);
        } else {
            handleError(error);
        }
    } finally {
        setBusy(false);
    }
}

refresh.addEventListener('click', reload);
skip.addEventListener('click', () => perform({action: 'skip'}, '다음 영상으로 넘겼어요.'));
liveInput.addEventListener('input', () => { liveDirty = true; });
liveForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const url = URL.parse(liveInput.value.trim());
    if (url?.protocol !== 'https:' || !url.pathname.endsWith('.m3u8')) {
        showNotice('HTTPS로 시작하는 HLS 재생 주소(.m3u8)를 입력해 주세요.', true);
        liveInput.focus();
        return;
    }
    perform({action: 'live', url: url.href}, '라이브 전환을 요청했어요.');
});
liveStop.addEventListener('click', () => perform({action: 'live', url: ''}, '생방송을 종료했어요.'));
localLiveStart.addEventListener('click', startLocalLive);
localLiveStop.addEventListener('click', () => stopLocalLive('화면 송출을 종료했어요.'));
window.addEventListener('pagehide', () => stopLocalLive('화면 송출을 종료했어요.', false, true));

programForm.addEventListener('change', (event) => {
    if (event.target.name !== 'program-mode') return;
    programMode = event.target.value;
    programDirty = true;
    renderProgram();
});
addShort.addEventListener('click', () => {
    if (!availableShorts.value) return;
    draftIds.push(availableShorts.value);
    programDirty = true;
    renderProgram();
});
programForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const videoIds = programMode === 'all' ? null : draftIds;
    perform({action: 'program', videoIds}, '쇼츠 재생 목록을 저장했어요.');
});

if (localStorage.getItem(tokenKey)) {
    refresh.hidden = false;
    reload();
} else {
    showSignIn();
}
