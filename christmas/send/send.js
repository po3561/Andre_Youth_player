const api = '/api/christmas';
const maxSize = 32 * 1024 * 1024;
const maxDuration = 45;

const videoForm = document.querySelector('#video-form');
const videoInputs = videoForm.querySelectorAll('input[type="file"]');
const preview = document.querySelector('#preview');
const video = document.querySelector('#video-preview');
const fileDetails = document.querySelector('#file-details');
const consent = document.querySelector('#consent');
const sendButton = document.querySelector('#send-button');
const uploadStatus = document.querySelector('#upload-status');
const progress = document.querySelector('#upload-progress');
const progressBar = document.querySelector('#progress-bar');
const progressValue = document.querySelector('#progress-value');
const success = document.querySelector('#success');

let selection;
let uploading = false;

function showStatus(element, message, error = false) {
    element.textContent = message;
    element.dataset.error = String(error);
}

function syncSendButton() {
    sendButton.disabled = !selection?.verified || !consent.checked || uploading;
}

function clearSelection() {
    const previous = selection;
    selection = null;
    video.removeAttribute('src');
    video.load();
    if (previous) URL.revokeObjectURL(previous.previewUrl);

    preview.hidden = true;
    fileDetails.textContent = '';
    consent.checked = false;
    sendButton.textContent = '영상 보내기';
    showStatus(uploadStatus, '');
    syncSendButton();
}

function rejectSelection(message) {
    clearSelection();
    showStatus(uploadStatus, message, true);
}

for (const input of videoInputs) {
    input.addEventListener('change', () => {
        const file = input.files[0];
        input.value = '';
        if (!file || uploading) return;

        clearSelection();
        if (!file.size) {
            rejectSelection('내용이 있는 영상 파일을 골라 주세요.');
            return;
        }
        if (file.size > maxSize) {
            rejectSelection('32 MB 이하의 영상을 골라 주세요.');
            return;
        }

        let type = file.type;
        if (type !== 'video/mp4' && type !== 'video/quicktime') {
            if (/\.mp4$/i.test(file.name)) type = 'video/mp4';
            else if (/\.mov$/i.test(file.name)) type = 'video/quicktime';
            else {
                rejectSelection('MP4 또는 MOV (H.264) 영상을 골라 주세요.');
                return;
            }
        }

        selection = {file, type, previewUrl: URL.createObjectURL(file), id: null, verified: false};
        showStatus(uploadStatus, '영상 길이를 확인하고 있어요.');
        preview.hidden = false;
        video.src = selection.previewUrl;
        fileDetails.textContent = file.name;
    });
}

video.addEventListener('loadedmetadata', () => {
    if (video.currentSrc !== selection?.previewUrl) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
        rejectSelection('길이를 확인할 수 있는 영상을 골라 주세요.');
        return;
    }
    if (video.duration > maxDuration) {
        rejectSelection('45초 이내로 자른 영상을 골라 주세요.');
        return;
    }

    selection.verified = true;
    fileDetails.textContent = [selection.file.name, `${Math.ceil(video.duration)}초`].join(' · ');
    showStatus(uploadStatus, '');
    syncSendButton();
});

video.addEventListener('error', () => {
    if (!uploading && selection && video.currentSrc === selection.previewUrl) {
        rejectSelection('이 영상을 열 수 없어요. MP4 또는 MOV (H.264) 영상을 골라 주세요.');
    }
});

consent.addEventListener('change', syncSendButton);

function sendVideo({id, type, file}) {
    return new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('PUT', `${api}/uploads/${id}`);
        request.setRequestHeader('Content-Type', type);
        request.responseType = 'json';
        request.timeout = 180000;
        request.upload.addEventListener('progress', (event) => {
            if (!event.lengthComputable) return;
            const percent = Math.floor(event.loaded * 100 / event.total);
            progressBar.value = percent;
            progressValue.textContent = `${percent}%`;
        });
        request.upload.addEventListener('load', () => {
            showStatus(uploadStatus, '영상 저장을 확인하고 있어요.');
        });
        request.addEventListener('load', () => {
            const data = request.response;
            if (request.status >= 200 && request.status < 300 && data?.id === id) {
                resolve(data);
                return;
            }
            reject(new Error(data?.error || '영상을 보내지 못했어요. 다시 시도해 주세요.'));
        });
        const interrupted = () => reject(new Error('연결이 끊겼어요. 연결 상태를 확인하고 다시 보내 주세요.'));
        request.addEventListener('error', interrupted);
        request.addEventListener('abort', interrupted);
        request.addEventListener('timeout', interrupted);
        request.send(file);
    });
}

videoForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selection?.verified || !consent.checked || uploading) return;

    uploading = true;
    for (const input of videoInputs) input.disabled = true;
    consent.disabled = true;
    syncSendButton();
    showStatus(uploadStatus, '');
    sendButton.textContent = '보내는 중…';
    progressBar.removeAttribute('value');
    progressValue.textContent = '';
    progress.hidden = false;

    try {
        selection.id ??= crypto.randomUUID();
        await sendVideo(selection);
        clearSelection();
        videoForm.hidden = true;
        success.hidden = false;
        document.querySelector('#success-title').focus();
    } catch (error) {
        showStatus(uploadStatus, error.message, true);
        sendButton.textContent = '다시 보내기';
    } finally {
        uploading = false;
        progress.hidden = true;
        for (const input of videoInputs) input.disabled = false;
        consent.disabled = false;
        syncSendButton();
    }
});

document.querySelector('#send-another').addEventListener('click', () => {
    success.hidden = true;
    videoForm.hidden = false;
    videoInputs[0].focus();
});

const chatForm = document.querySelector('#chat-form');
const chatName = document.querySelector('#chat-name');
const chatText = document.querySelector('#chat-text');
const chatStatus = document.querySelector('#chat-status');
const chatButton = chatForm.querySelector('button[type="submit"]');

chatForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (chatButton.disabled) return;
    const name = chatName.value.trim();
    const text = chatText.value.trim();
    if (!text) {
        showStatus(chatStatus, '메시지를 입력해 주세요.', true);
        chatText.focus();
        return;
    }

    chatButton.disabled = true;
    chatName.readOnly = true;
    chatText.readOnly = true;
    showStatus(chatStatus, '메시지를 보내고 있어요.');
    try {
        const response = await fetch(`${api}/chat`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({name, text}),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.status !== 'pending') {
            throw new Error(data?.error || '메시지를 보내지 못했어요. 다시 시도해 주세요.');
        }
        chatText.value = '';
        showStatus(chatStatus, '메시지를 보냈어요. 진행자가 확인한 뒤 로비 화면에 표시돼요.');
    } catch (error) {
        showStatus(chatStatus, error instanceof TypeError ? '연결 상태를 확인하고 다시 보내 주세요.' : error.message, true);
    } finally {
        chatButton.disabled = false;
        chatName.readOnly = false;
        chatText.readOnly = false;
    }
});
