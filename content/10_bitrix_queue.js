// =====================================================================================
// МОДУЛЬ 10_bitrix_queue.js
// BITRIX: ОЧЕРЕДЬ ЗАЯВОК (открыть заявку -> чат или СМС «Сообщение» -> модалка ожидания -> отправка)
// =====================================================================================

const LEFT_CONFIRM_MODAL_ID = 'elki-touch1-left-confirm-modal';
const NEW_SKIP_TOAST_ID = 'elki-new-skip-banner';
const HANDLED_CARDS_STORAGE_KEY = 'handledCardIds';

let runGeneration = 0;

const RUN_HOTKEYS = {
    start: {
        codes: new Set(['Equal', 'NumpadAdd', 'Plus']),
        keys: new Set(['=', '+'])
    },
    stop: {
        codes: new Set(['Minus', 'NumpadSubtract']),
        keys: new Set(['-', '–', '—'])
    }
};

function clearBusyFlags() {
    bitrixChatSending = false;
    try {
        if (typeof customFlowBusy !== 'undefined') {
            customFlowBusy = false;
        }
    } catch (e) {}
    try {
        window.customFlowBusy = false;
    } catch (e) {}
}

function isRunActive(gen = runGeneration) {
    const genOk = gen === runGeneration;
    const runningOk = Boolean(isScriptRunning);
    const pausedOk = !BOT_CONFIG.isPaused;
    const stale = (typeof isStaleInstance === 'function') ? Boolean(isStaleInstance()) : false;
    const active = genOk && runningOk && pausedOk && !stale;
    if (!active && genOk && runningOk) {
        console.warn(`[DBG Queue] isRunActive=false | gen=${gen}/${runGeneration}, isScriptRunning=${runningOk}, isPaused=${BOT_CONFIG.isPaused}, isStaleInstance=${stale}`);
    }
    return active;
}

function ensureQueueActive(gen) {
    if (!isRunActive(gen)) {
        throw new Error('BOT_ABORTED');
    }
}

async function queueSleep(ms, gen) {
    const step = 100;
    let left = Math.max(0, Number(ms) || 0);
    while (left > 0) {
        ensureQueueActive(gen);
        const chunk = Math.min(step, left);
        await sleep(chunk);
        left -= chunk;
    }
}

function getCardId(card) {
    const direct = card.getAttribute('data-id');
    if (direct) return direct;
    const link = card.querySelector('.crm-kanban-item-title');
    const fromLink = link && ((link.getAttribute('href') || link.innerText || '').trim());
    return fromLink || (card.innerText || '').trim().slice(0, 80) || 'unknown';
}

async function getHandledCardIds() {
    const st = await chrome.storage.local.get([HANDLED_CARDS_STORAGE_KEY]);
    return Array.isArray(st[HANDLED_CARDS_STORAGE_KEY]) ? st[HANDLED_CARDS_STORAGE_KEY] : [];
}

async function addHandledCardId(id) {
    if (!id) return;
    const list = await getHandledCardIds();
    if (!list.includes(id)) {
        list.push(id);
        await chrome.storage.local.set({ [HANDLED_CARDS_STORAGE_KEY]: list });
    }
}

async function resetQueue() {
    currentCardId = null;
    cardAttempts = {};
    columnPreloaded = false;
    clearBusyFlags();
    await chrome.storage.local.set({ [HANDLED_CARDS_STORAGE_KEY]: [] });
    try {
        if (typeof GM_setValue === 'function') {
            GM_setValue(HANDLED_CARDS_STORAGE_KEY, []);
        }
    } catch (e) {}
    console.log('[Бот Bitrix] Очередь заявок сброшена (handledCardIds и cardAttempts очищены).');
    if (typeof showBotToast === 'function') {
        showBotToast('Очередь заявок сброшена 🔄');
    }
}
window.resetQueue = resetQueue;

async function getCurrentCardId() {
    return currentCardId;
}

function removeLeftConfirmModal() {
    const existing = document.getElementById(LEFT_CONFIRM_MODAL_ID);
    if (existing) existing.remove();
}

function removeNewSkipBanner() {
    const existing = document.getElementById(NEW_SKIP_TOAST_ID);
    if (existing) existing.remove();
}

function resetBotRuntimeState() {
    runGeneration += 1;
    clearTimeout(idleTimer);
    idleTimer = null;
    isScriptRunning = false;
    BOT_CONFIG.isPaused = true;
    currentCardId = null;
    cardAttempts = {};
    columnPreloaded = false;
    clearBusyFlags();
    removeLeftConfirmModal();
    removeNewSkipBanner();
}

function getRunModeLabel(mode) {
    if (mode === 'new') return 'Новые';
    if (mode === 'touch2') return '2 касание';
    if (mode === 'touch3') return '3 касание';
    return '1 касание';
}

function startAutomation() {
    resetBotRuntimeState();
    runGeneration += 1;
    const gen = runGeneration;
    isScriptRunning = true;
    BOT_CONFIG.isPaused = false;
    const modeTitle = getRunModeLabel(BOT_CONFIG.runMode);
    console.log(`[Бот Bitrix] Старт рассылки. Режим: ${BOT_CONFIG.runMode}`);
    if (typeof showBotToast === 'function') {
        showBotToast(`Рассылка запущена (${modeTitle}) ▶`);
    }
    processNextCard(gen);
}

function forceStopAutomation(reason = 'горячая клавиша остановки') {
    resetBotRuntimeState();
    console.log(`[Бот Bitrix] Жёсткая остановка рассылки: ${reason}`);
    if (typeof stopBot === 'function') {
        try {
            stopBot(reason);
        } catch (e) {
            console.warn('[Бот Bitrix] Ошибка при вызове stopBot:', e);
        }
    }
    if (typeof showBotToast === 'function') {
        showBotToast('Рассылка остановлена ⏹', true);
    }
}

function matchesRunHotkey(event, cfg) {
    if (!cfg) return false;
    if (!event.ctrlKey || !event.shiftKey || event.metaKey) return false;
    return cfg.codes.has(event.code) || cfg.keys.has(event.key);
}

function onRunControlHotkey(e) {
    if (!location.hostname.includes('bitrix24')) return;

    if (matchesRunHotkey(e, RUN_HOTKEYS.start)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) return;
        startAutomation();
        return;
    }

    if (matchesRunHotkey(e, RUN_HOTKEYS.stop)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) return;
        forceStopAutomation('горячая клавиша остановки');
    }
}

function attachRunControlHotkeys(doc) {
    if (!doc || doc.__elkiRunControlHotkey) return;
    doc.__elkiRunControlHotkey = true;
    doc.addEventListener('keydown', onRunControlHotkey, true);
}

attachRunControlHotkeys(document);
window.addEventListener('keydown', onRunControlHotkey, true);
try {
    if (typeof getAllDocuments === 'function') {
        getAllDocuments().forEach(attachRunControlHotkeys);
    }
} catch (e) {}

setInterval(() => {
    try {
        if (typeof getAllDocuments === 'function') {
            getAllDocuments().forEach(attachRunControlHotkeys);
        }
    } catch (e) {}
}, 3000);

async function waitForBitrixChatHistoryLoaded(cardId, gen, maxWaitMs = 6000) {
    const start = Date.now();
    let lastSig = '';
    let stableSince = 0;

    while (Date.now() - start < maxWaitMs) {
        ensureQueueActive(gen);
        const msgs = findAllInAnyDocument('[data-testid="im-message-base-root"], .bx-im-message-base__wrap')
            .filter(isVisible);
        const loading = findAllInAnyDocument('.bx-im-dialog-chat__loader, .bx-im-message-list__loader, [class*="--loading"]')
            .filter(isVisible);

        const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
        const lastId = lastMsg ? (lastMsg.getAttribute('data-id') || '') : '';
        const sig = `${msgs.length}:${lastId}:${loading.length}`;

        if (msgs.length > 0 && loading.length === 0) {
            if (sig === lastSig) {
                if (!stableSince) stableSince = Date.now();
                if (Date.now() - stableSince >= 450) {
                    console.log(`[Бот Bitrix] [Заявка ${cardId}] История чата загружена (${msgs.length} сообщений).`);
                    return true;
                }
            } else {
                lastSig = sig;
                stableSince = Date.now();
            }
        } else {
            lastSig = sig;
            stableSince = 0;
        }

        await queueSleep(250, gen);
    }

    const finalCount = findAllInAnyDocument('[data-testid="im-message-base-root"], .bx-im-message-base__wrap')
        .filter(isVisible).length;
    console.log(`[Бот Bitrix] [Заявка ${cardId}] Ожидание истории завершено (сообщений: ${finalCount}).`);
    return finalCount > 0;
}

function hasSelfMessagesInBitrixChat() {
    const selfMsgs = findAllInAnyDocument(
        '.bx-im-message-base__wrap.--self, .bx-im-message-list-author-group__container.--self, [data-testid="im-message-base-root"].--self'
    ).filter(isVisible);

    const hasValidSelf = selfMsgs.some(msg => {
        if (msg.querySelector('.bx-im-message-status__icon.--lock, [class*="--lock"]')) {
            return false;
        }
        const txt = (msg.innerText || msg.textContent || '').trim();
        if (!txt) return false;
        if (/^(переданы дополнительные данные|начат новый диалог|создана новая сделка|контактная информация сохранена|обращение направлено на)/i.test(txt)) {
            return false;
        }
        return true;
    });
    if (hasValidSelf) return true;

    const allMsgs = findAllInAnyDocument('[data-testid="im-message-base-root"], .bx-im-message-base__wrap')
        .filter(isVisible);
    return allMsgs.some(msg => {
        const txt = (msg.innerText || msg.textContent || '').trim();
        if (!txt) return false;
        if (/===\s*Исходящее сообщение/i.test(txt)) return true;
        if (/Суфиярова Алина/i.test(txt) && !/переадресовал диалог на\s*Алина Суфиярова/i.test(txt)) return true;
        return false;
    });
}

function hasOutgoingBitrixSmsInChat() {
    const msgs = findAllInAnyDocument(
        '.bx-im-message-base__wrap.--opponent, [data-testid="im-message-base-root"].--opponent, [data-testid="im-message-base-root"], .bx-im-message-base__wrap'
    ).filter(isVisible);

    return msgs.some(msg => {
        const txt = (msg.innerText || msg.textContent || '');
        return /===\s*Исходящее сообщение,\s*автор:\s*Битрикс24/i.test(txt);
    });
}

async function clickReplyIfPresentInOpenChat(cardId, gen) {
    ensureQueueActive(gen);

    const findReplyBtn = () => {
        const bySelector = findAllInAnyDocument(SELECTORS.bitrix.messengerJoinBtns)
            .filter(b => isVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true')
            .find(b => /^ответить$/i.test((b.innerText || b.textContent || '').trim()));
        if (bySelector) return bySelector;

        const containers = findAllInAnyDocument('.bx-im-messenger, .bx-im-content-chat, .bx-im-textarea').filter(isVisible);
        for (const box of containers) {
            const btn = Array.from(box.querySelectorAll('button, [role="button"]'))
                .find(b => isVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && /^ответить$/i.test((b.innerText || b.textContent || '').trim()));
            if (btn) return btn;
        }
        return null;
    };

    const getActiveTextarea = () => {
        const ta = findAllInAnyDocument(SELECTORS.bitrix.messengerTextarea).find(isVisible);
        return (ta && !ta.disabled) ? ta : null;
    };

    const deadline = Date.now() + 12000;
    let lastClickAt = 0;
    while (Date.now() < deadline) {
        ensureQueueActive(gen);
        if (getActiveTextarea()) return true;

        const replyBtn = findReplyBtn();
        if (replyBtn && Date.now() - lastClickAt > 3000) {
            console.log(`[Бот Bitrix] [Заявка ${cardId}] Нажимаем «Ответить» в чате...`);
            clickLikeUser(replyBtn);
            lastClickAt = Date.now();
        }
        await queueSleep(250, gen);
    }
    return Boolean(getActiveTextarea());
}

function hasSentSmsInDealTimeline() {
    const titles = findAllInAnyDocument('.crm-timeline__card-title, .crm-timeline__card-wrapper');
    return titles.some(el => /отправлено\s+смс-сообщение/i.test((el.innerText || el.textContent || '').trim()));
}

function dealHasClientPhoneNumber() {
    const phoneEls = findAllInAnyDocument(
        `${SELECTORS.bitrix.phoneWidget}, a[href^="tel:"], [data-cid="PHONE"] .crm-entity-widget-content-block-inner`
    );

    for (const el of phoneEls) {
        const href = (el.getAttribute && el.getAttribute('href')) || '';
        const raw = href.startsWith('tel:') ? href.slice(4) : (el.innerText || el.textContent || '');
        const digits = String(raw).replace(/\D/g, '');
        if (digits.length >= 7) {
            return true;
        }
    }

    const clientBlocks = findAllInAnyDocument('.crm-entity-widget-client-block, .crm-entity-widget-content-block-inner-phone');
    for (const block of clientBlocks) {
        const txt = (block.innerText || block.textContent || '');
        const phoneMatch = txt.match(/(?:\+?\d[\d\s\-()]{6,}\d)/);
        if (phoneMatch) {
            const digits = phoneMatch[0].replace(/\D/g, '');
            if (digits.length >= 7) return true;
        }
    }

    return false;
}

async function insertSingleTextIntoSmsEditor(editor, text, gen = runGeneration) {
    ensureQueueActive(gen);
    const clean = String(text || '').trim();
    if (!editor || !clean) return false;

    const norm = (s) => (s || '').replace(/\u200B/g, '').replace(/\s+/g, ' ').trim();
    const read = () => norm(editor.innerText || editor.textContent);
    const want = norm(clean);

    if (read() === want) return true;

    editor.focus();
    ensureQueueActive(gen);
    editor.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: 'insertText',
        data: clean
    }));

    for (let i = 0; i < 20; i++) {
        ensureQueueActive(gen);
        await sleep(50);
        if (read() === want) return true;
    }

    console.warn('SMS editor: текст не совпал после beforeinput', read());
    return false;
}

async function sendFirstGreetingViaDealSmsTab(cardId, gen) {
    ensureQueueActive(gen);

    const msgTabBtn =
        findAllInAnyDocument('#crm_scope_timeline_c_deal_13_message button.main-buttons-item-link, #crm_scope_timeline_c_deal_13_message, [data-top-menu-id="crm_scope_timeline_c_deal_13"][data-id="message"] button, [data-top-menu-id="crm_scope_timeline_c_deal_13"][data-id="message"]')
            .find(isVisible) ||
        findAllInAnyDocument('.main-buttons-item[data-id="message"] button, .main-buttons-item[data-id="message"]')
            .find(isVisible);

    if (!msgTabBtn) {
        console.warn(`[Бот Bitrix] [Заявка ${cardId}] Кнопка вкладки «Сообщение» в деталях сделки не найдена.`);
        return false;
    }

    await loadCustomFlowState();
    ensureQueueActive(gen);

    const items = (customFlowState.flows.firstTouch && Array.isArray(customFlowState.flows.firstTouch.items))
        ? customFlowState.flows.firstTouch.items
        : [];
    const firstTextItem = items.find(it => it && it.type === 'text' && String(it.text || '').trim());
    const greetingText = firstTextItem
        ? String(firstTextItem.text).trim()
        : String(MESSAGE_VARIANTS.msg1[0] || '').trim();

    if (!greetingText) {
        console.warn(`[Бот Bitrix] [Заявка ${cardId}] Нет первого текстового сообщения в сценарии.`);
        return false;
    }

    console.log(`[Бот Bitrix] [Заявка ${cardId}] Нажимаем вкладку «Сообщение» в деталях сделки...`);
    clickLikeUser(msgTabBtn);

    let editor = null;
    for (let i = 0; i < 24; i++) {
        ensureQueueActive(gen);
        editor = findAllInAnyDocument(
            '[data-test-role="messageservice-message-editor"] .ui-text-editor-editable[data-lexical-editor="true"], .messageservice-message-editor__content [contenteditable="true"]'
        ).find(isVisible);
        if (editor) break;
        await queueSleep(250, gen);
    }

    if (!editor) {
        console.warn(`[Бот Bitrix] [Заявка ${cardId}] Поле ввода в редакторе «Сообщение» не появилось.`);
        return false;
    }

    await queueSleep(200, gen);
    const okInsert = await insertSingleTextIntoSmsEditor(editor, greetingText, gen);
    const currentVal = (editor.innerText || editor.textContent || '').replace(/\u200B/g, '').trim();
    console.log(`[Бот Bitrix] [Заявка ${cardId}] Текст в «Сообщение» (ok=${okInsert}):`, JSON.stringify(currentVal));

    if (!okInsert || !currentVal) {
        console.warn(`[Бот Bitrix] [Заявка ${cardId}] Не удалось вставить текст в поле «Сообщение».`);
        return false;
    }

    await queueSleep(300, gen);

    const doc = editor.ownerDocument || document;
    const findSmsSendBtn = () => {
        const root = editor.closest('[data-test-role="messageservice-message-editor"], .messageservice-message-editor') || doc;
        const btns = Array.from(root.querySelectorAll('.messageservice-message-editor__footer__buttons button, button'));
        return btns.find(b => {
            if (!isVisible(b)) return false;
            if (b.disabled || b.getAttribute('aria-disabled') === 'true' || b.classList.contains('ui-btn-disabled')) {
                return false;
            }
            return /^отправить$/i.test((b.innerText || b.textContent || '').trim());
        }) || null;
    };

    let sendBtn = null;
    for (let i = 0; i < 15; i++) {
        ensureQueueActive(gen);
        sendBtn = findSmsSendBtn();
        if (sendBtn) break;
        await queueSleep(200, gen);
    }

    if (!sendBtn) {
        console.warn(`[Бот Bitrix] [Заявка ${cardId}] Кнопка «Отправить» в редакторе «Сообщение» не найдена или неактивна.`);
        return false;
    }

    ensureQueueActive(gen);
    console.log(`[Бот Bitrix] [Заявка ${cardId}] Нажимаем «Отправить» в редакторе «Сообщение»...`);
    clickLikeUser(sendBtn);

    for (let i = 0; i < 16; i++) {
        ensureQueueActive(gen);
        await queueSleep(250, gen);
        const stillEditor = findAllInAnyDocument('.messageservice-message-editor__content [contenteditable="true"]').find(isVisible);
        const txtNow = stillEditor ? (stillEditor.innerText || stillEditor.textContent || '').trim() : '';
        if (!stillEditor || !txtNow) {
            break;
        }
    }

    return true;
}

async function exitChatToDetailsThenList(gen) {
    ensureQueueActive(gen);
    pressEscapeEverywhere();
    await queueSleep(600, gen);
    pressEscapeEverywhere();
    await queueSleep(600, gen);
}

function askNewSendConfirmation(cardId, titleText, smsAlreadySentInChat, gen) {
    return new Promise((resolve) => {
        removeLeftConfirmModal();
        removeNewSkipBanner();

        if (!isRunActive(gen)) {
            resolve(null);
            return;
        }

        const box = document.createElement('div');
        box.id = LEFT_CONFIRM_MODAL_ID;
        box.style.cssText = [
            'position:fixed',
            'left:20px',
            'top:25%',
            'width:335px',
            'z-index:2147483647',
            'background:#1c2129',
            'color:#fff',
            'border:1px solid #384152',
            'border-radius:10px',
            'padding:14px',
            'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
            'font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif'
        ].join(';');

        const smsNote = smsAlreadySentInChat
            ? '<div style="font-size:11px;color:#fbbf24;margin-bottom:6px;">Найдено исходящее СМС — 1-е приветствие будет пропущено</div>'
            : '';

        box.innerHTML = `
            <div style="font-weight:700;font-size:14px;margin-bottom:6px;">Новые — ожидание действия</div>
            <div style="font-size:12px;color:#cbd5e1;margin-bottom:6px;word-break:break-word;">${(titleText || cardId || '').replace(/</g, '&lt;')}</div>
            ${smsNote}
            <div style="display:flex;gap:8px;margin-bottom:8px;">
                <button id="elki-new-send" type="button" style="flex:1;padding:8px;border:none;border-radius:6px;background:#25D366;color:#fff;font-weight:700;cursor:pointer;">Отправить (Enter)</button>
                <button id="elki-new-skip" type="button" style="flex:1;padding:8px;border:none;border-radius:6px;background:#475569;color:#fff;font-weight:700;cursor:pointer;">Пропустить (Esc)</button>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
                <button id="elki-new-stage-1" type="button" style="padding:6px 8px;border:1px solid #334155;border-radius:6px;background:#0f172a;color:#e2e8f0;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → 1 кас. (Ctrl+1)</button>
                <button id="elki-new-stage-2" type="button" style="padding:6px 8px;border:1px solid #334155;border-radius:6px;background:#0f172a;color:#e2e8f0;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → 2 кас. (Ctrl+2)</button>
                <button id="elki-new-stage-3" type="button" style="padding:6px 8px;border:1px solid #334155;border-radius:6px;background:#0f172a;color:#e2e8f0;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → 3 кас. (Ctrl+3)</button>
                <button id="elki-new-stage-4" type="button" style="padding:6px 8px;border:1px solid #7f1d1d;border-radius:6px;background:#450a0a;color:#fecaca;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → Закрыто (Ctrl+4)</button>
            </div>
            <div style="font-size:11px;color:#94a3b8;">Enter — отправить · Esc — пропустить · Ctrl+1..4 — без ответа в стадию</div>
        `;

        (document.body || document.documentElement).appendChild(box);

        let settled = false;
        let pollId = null;

        const cleanupDocs = () => {
            window.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            try {
                if (typeof getAllDocuments === 'function') {
                    getAllDocuments().forEach(d => d.removeEventListener('keydown', onKeyDown, true));
                }
            } catch (e) {}
        };

        const finish = (answer) => {
            if (settled) return;
            settled = true;
            clearInterval(pollId);
            cleanupDocs();
            removeLeftConfirmModal();
            resolve(answer);
        };

        const onKeyDown = (e) => {
            if (!isRunActive(gen)) {
                finish(null);
                return;
            }
            if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
                if (e.code === 'Digit1' || e.code === 'Numpad1' || e.key === '1') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'touch1' });
                    return;
                }
                if (e.code === 'Digit2' || e.code === 'Numpad2' || e.key === '2') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'touch2' });
                    return;
                }
                if (e.code === 'Digit3' || e.code === 'Numpad3' || e.key === '3') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'touch3' });
                    return;
                }
                if (e.code === 'Digit4' || e.code === 'Numpad4' || e.key === '4') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'close' });
                    return;
                }
            }
            if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish({ action: 'send' });
            } else if (e.key === 'Escape' || e.code === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish({ action: 'skip' });
            }
        };

        window.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        try {
            if (typeof getAllDocuments === 'function') {
                getAllDocuments().forEach(d => d.addEventListener('keydown', onKeyDown, true));
            }
        } catch (e) {}

        pollId = setInterval(() => {
            if (!isRunActive(gen)) {
                finish(null);
            }
        }, 150);

        const sendBtn = box.querySelector('#elki-new-send');
        const skipBtn = box.querySelector('#elki-new-skip');
        const b1 = box.querySelector('#elki-new-stage-1');
        const b2 = box.querySelector('#elki-new-stage-2');
        const b3 = box.querySelector('#elki-new-stage-3');
        const b4 = box.querySelector('#elki-new-stage-4');

        if (sendBtn) sendBtn.addEventListener('click', () => finish({ action: 'send' }));
        if (skipBtn) skipBtn.addEventListener('click', () => finish({ action: 'skip' }));
        if (b1) b1.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'touch1' }));
        if (b2) b2.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'touch2' }));
        if (b3) b3.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'touch3' }));
        if (b4) b4.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'close' }));
    });
}

function askTouch1SendConfirmation(cardId, titleText, gen) {
    return new Promise((resolve) => {
        removeLeftConfirmModal();

        if (!isRunActive(gen)) {
            resolve(null);
            return;
        }

        const box = document.createElement('div');
        box.id = LEFT_CONFIRM_MODAL_ID;
        box.style.cssText = [
            'position:fixed',
            'left:20px',
            'top:25%',
            'width:330px',
            'z-index:2147483647',
            'background:#1c2129',
            'color:#fff',
            'border:1px solid #384152',
            'border-radius:10px',
            'padding:14px',
            'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
            'font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif'
        ].join(';');

        const targetLabels = { touch2: '2 касание', touch3: '3 касание', close: 'Закрыть' };
        const currentTarget = (typeof getTouch1TargetStage === 'function') ? getTouch1TargetStage() : 'touch3';
        const targetText = targetLabels[currentTarget] || '3 касание';

        box.innerHTML = `
            <div style="font-weight:700;font-size:14px;margin-bottom:6px;">1 касание — ожидание действия</div>
            <div style="font-size:12px;color:#cbd5e1;margin-bottom:8px;word-break:break-word;">${(titleText || cardId || '').replace(/</g, '&lt;')}</div>
            <div style="font-size:11px;color:#93c5fd;margin-bottom:10px;">Enter → отправить и перевести в <b>${targetText}</b></div>
            <div style="display:flex;gap:8px;margin-bottom:8px;">
                <button id="elki-confirm-yes" type="button" style="flex:1;padding:8px;border:none;border-radius:6px;background:#25D366;color:#fff;font-weight:700;cursor:pointer;">Отправить (Enter)</button>
                <button id="elki-confirm-no" type="button" style="flex:1;padding:8px;border:none;border-radius:6px;background:#475569;color:#fff;font-weight:700;cursor:pointer;">Пропустить (Esc)</button>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
                <button id="elki-t1-stage-1" type="button" style="padding:6px 8px;border:1px solid #334155;border-radius:6px;background:#0f172a;color:#e2e8f0;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → 1 кас. (Ctrl+1)</button>
                <button id="elki-t1-stage-2" type="button" style="padding:6px 8px;border:1px solid #334155;border-radius:6px;background:#0f172a;color:#e2e8f0;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → 2 кас. (Ctrl+2)</button>
                <button id="elki-t1-stage-3" type="button" style="padding:6px 8px;border:1px solid #334155;border-radius:6px;background:#0f172a;color:#e2e8f0;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → 3 кас. (Ctrl+3)</button>
                <button id="elki-t1-stage-4" type="button" style="padding:6px 8px;border:1px solid #7f1d1d;border-radius:6px;background:#450a0a;color:#fecaca;font-weight:600;font-size:11px;cursor:pointer;">Без ответа → Закрыто (Ctrl+4)</button>
            </div>
            <div style="font-size:11px;color:#94a3b8;">Enter — отправить · Esc — пропустить · Ctrl+1..4 — без ответа в стадию</div>
        `;

        (document.body || document.documentElement).appendChild(box);

        let settled = false;
        let pollId = null;

        const cleanupDocs = () => {
            window.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            try {
                if (typeof getAllDocuments === 'function') {
                    getAllDocuments().forEach(d => d.removeEventListener('keydown', onKeyDown, true));
                }
            } catch (e) {}
        };

        const finish = (answer) => {
            if (settled) return;
            settled = true;
            clearInterval(pollId);
            cleanupDocs();
            removeLeftConfirmModal();
            resolve(answer);
        };

        const onKeyDown = (e) => {
            if (!isRunActive(gen)) {
                finish(null);
                return;
            }
            if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
                if (e.code === 'Digit1' || e.code === 'Numpad1' || e.key === '1') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'touch1' });
                    return;
                }
                if (e.code === 'Digit2' || e.code === 'Numpad2' || e.key === '2') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'touch2' });
                    return;
                }
                if (e.code === 'Digit3' || e.code === 'Numpad3' || e.key === '3') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'touch3' });
                    return;
                }
                if (e.code === 'Digit4' || e.code === 'Numpad4' || e.key === '4') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish({ action: 'no_reply_stage', stage: 'close' });
                    return;
                }
            }
            if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish({ action: 'send' });
            } else if (e.key === 'Escape' || e.code === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish({ action: 'skip' });
            }
        };

        window.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        try {
            if (typeof getAllDocuments === 'function') {
                getAllDocuments().forEach(d => d.addEventListener('keydown', onKeyDown, true));
            }
        } catch (e) {}

        pollId = setInterval(() => {
            if (!isRunActive(gen)) {
                finish(null);
            }
        }, 150);

        const yesBtn = box.querySelector('#elki-confirm-yes');
        const noBtn = box.querySelector('#elki-confirm-no');
        const b1 = box.querySelector('#elki-t1-stage-1');
        const b2 = box.querySelector('#elki-t1-stage-2');
        const b3 = box.querySelector('#elki-t1-stage-3');
        const b4 = box.querySelector('#elki-t1-stage-4');

        if (yesBtn) yesBtn.addEventListener('click', () => finish({ action: 'send' }));
        if (noBtn) noBtn.addEventListener('click', () => finish({ action: 'skip' }));
        if (b1) b1.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'touch1' }));
        if (b2) b2.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'touch2' }));
        if (b3) b3.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'touch3' }));
        if (b4) b4.addEventListener('click', () => finish({ action: 'no_reply_stage', stage: 'close' }));
    });
}

function askTouch2SendConfirmation(cardId, titleText, gen) {
    return new Promise((resolve) => {
        removeLeftConfirmModal();

        if (!isRunActive(gen)) {
            resolve(null);
            return;
        }

        const box = document.createElement('div');
        box.id = LEFT_CONFIRM_MODAL_ID;
        box.style.cssText = [
            'position:fixed',
            'left:20px',
            'top:25%',
            'width:330px',
            'z-index:2147483647',
            'background:#1c2129',
            'color:#fff',
            'border:1px solid #384152',
            'border-radius:10px',
            'padding:14px',
            'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
            'font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif'
        ].join(';');

        box.innerHTML = `
            <div style="font-weight:700;font-size:14px;margin-bottom:6px;">2 касание — ожидание действия</div>
            <div style="font-size:12px;color:#cbd5e1;margin-bottom:8px;word-break:break-word;">${(titleText || cardId || '').replace(/</g, '&lt;')}</div>
            <div style="font-size:11px;color:#93c5fd;margin-bottom:10px;">Enter → <b>Отправить и закрыть</b> · Ctrl+3 → <b>3 касание</b> · Ctrl+4 → <b>Не отправлять и закрыть</b></div>
            <div style="display:flex;gap:8px;margin-bottom:8px;">
                <button id="elki-t2-send-close" type="button" style="flex:1;padding:8px;border:none;border-radius:6px;background:#25D366;color:#fff;font-weight:700;cursor:pointer;">Отправить и закрыть (Enter)</button>
                <button id="elki-t2-skip" type="button" style="padding:8px 10px;border:none;border-radius:6px;background:#475569;color:#fff;font-weight:700;cursor:pointer;">Пропустить (Esc)</button>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
                <button id="elki-t2-send-touch3" type="button" style="padding:7px 8px;border:1px solid #2563eb;border-radius:6px;background:#172554;color:#bfdbfe;font-weight:700;font-size:11px;cursor:pointer;">→ 3 касание (Ctrl+3)</button>
                <button id="elki-t2-close-only" type="button" style="padding:7px 8px;border:1px solid #7f1d1d;border-radius:6px;background:#450a0a;color:#fecaca;font-weight:700;font-size:11px;cursor:pointer;">Не отправлять и закрыть (Ctrl+4)</button>
            </div>
            <div style="font-size:11px;color:#94a3b8;">Enter — отправить и закрыть · Esc — пропустить · Ctrl+3 — в 3 касание · Ctrl+4 — не отправлять и закрыть</div>
        `;

        (document.body || document.documentElement).appendChild(box);

        let settled = false;
        let pollId = null;

        const cleanupDocs = () => {
            window.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            try {
                if (typeof getAllDocuments === 'function') {
                    getAllDocuments().forEach(d => d.removeEventListener('keydown', onKeyDown, true));
                }
            } catch (e) {}
        };

        const finish = (answer) => {
            if (settled) return;
            settled = true;
            clearInterval(pollId);
            cleanupDocs();
            removeLeftConfirmModal();
            resolve(answer);
        };

        const onKeyDown = (e) => {
            if (!isRunActive(gen)) {
                finish(null);
                return;
            }
            if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
                if (e.code === 'Digit3' || e.code === 'Numpad3' || e.key === '3') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish('send_touch3');
                    return;
                }
                if (e.code === 'Digit4' || e.code === 'Numpad4' || e.key === '4') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish('close_deal');
                    return;
                }
            }
            if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish('send_close');
            } else if (e.key === 'Escape' || e.code === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish('skip');
            }
        };

        window.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        try {
            if (typeof getAllDocuments === 'function') {
                getAllDocuments().forEach(d => d.addEventListener('keydown', onKeyDown, true));
            }
        } catch (e) {}

        pollId = setInterval(() => {
            if (!isRunActive(gen)) {
                finish(null);
            }
        }, 150);

        const sendCloseBtn = box.querySelector('#elki-t2-send-close');
        const skipBtn = box.querySelector('#elki-t2-skip');
        const sendTouch3Btn = box.querySelector('#elki-t2-send-touch3');
        const closeOnlyBtn = box.querySelector('#elki-t2-close-only');
        if (sendCloseBtn) sendCloseBtn.addEventListener('click', () => finish('send_close'));
        if (skipBtn) skipBtn.addEventListener('click', () => finish('skip'));
        if (sendTouch3Btn) sendTouch3Btn.addEventListener('click', () => finish('send_touch3'));
        if (closeOnlyBtn) closeOnlyBtn.addEventListener('click', () => finish('close_deal'));
    });
}

function askTouch3SendConfirmation(cardId, titleText, gen) {
    return new Promise((resolve) => {
        removeLeftConfirmModal();

        if (!isRunActive(gen)) {
            resolve(null);
            return;
        }

        const box = document.createElement('div');
        box.id = LEFT_CONFIRM_MODAL_ID;
        box.style.cssText = [
            'position:fixed',
            'left:20px',
            'top:25%',
            'width:330px',
            'z-index:2147483647',
            'background:#1c2129',
            'color:#fff',
            'border:1px solid #384152',
            'border-radius:10px',
            'padding:14px',
            'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
            'font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif'
        ].join(';');

        box.innerHTML = `
            <div style="font-weight:700;font-size:14px;margin-bottom:6px;">3 касание — ожидание действия</div>
            <div style="font-size:12px;color:#cbd5e1;margin-bottom:8px;word-break:break-word;">${(titleText || cardId || '').replace(/</g, '&lt;')}</div>
            <div style="font-size:11px;color:#93c5fd;margin-bottom:10px;">Enter → <b>Отправить и закрыть</b> · Ctrl+4 → <b>Не отправлять и закрыть</b></div>
            <div style="display:flex;gap:8px;margin-bottom:8px;">
                <button id="elki-t3-send-close" type="button" style="flex:1;padding:8px;border:none;border-radius:6px;background:#25D366;color:#fff;font-weight:700;cursor:pointer;">Отправить и закрыть (Enter)</button>
                <button id="elki-t3-skip" type="button" style="padding:8px 10px;border:none;border-radius:6px;background:#475569;color:#fff;font-weight:700;cursor:pointer;">Пропустить (Esc)</button>
            </div>
            <button id="elki-t3-close-only" type="button" style="width:100%;padding:7px 8px;margin-bottom:8px;border:1px solid #7f1d1d;border-radius:6px;background:#450a0a;color:#fecaca;font-weight:700;font-size:12px;cursor:pointer;">Не отправлять и закрыть (Ctrl+4)</button>
            <div style="font-size:11px;color:#94a3b8;">Enter — отправить и закрыть · Esc — пропустить · Ctrl+4 — не отправлять и закрыть</div>
        `;

        (document.body || document.documentElement).appendChild(box);

        let settled = false;
        let pollId = null;

        const cleanupDocs = () => {
            window.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            try {
                if (typeof getAllDocuments === 'function') {
                    getAllDocuments().forEach(d => d.removeEventListener('keydown', onKeyDown, true));
                }
            } catch (e) {}
        };

        const finish = (answer) => {
            if (settled) return;
            settled = true;
            clearInterval(pollId);
            cleanupDocs();
            removeLeftConfirmModal();
            resolve(answer);
        };

        const onKeyDown = (e) => {
            if (!isRunActive(gen)) {
                finish(null);
                return;
            }
            if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
                if (e.code === 'Digit4' || e.code === 'Numpad4' || e.key === '4') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish('close_deal');
                    return;
                }
            }
            if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish('send_close');
            } else if (e.key === 'Escape' || e.code === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish('skip');
            }
        };

        window.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        try {
            if (typeof getAllDocuments === 'function') {
                getAllDocuments().forEach(d => d.addEventListener('keydown', onKeyDown, true));
            }
        } catch (e) {}

        pollId = setInterval(() => {
            if (!isRunActive(gen)) {
                finish(null);
            }
        }, 150);

        const sendCloseBtn = box.querySelector('#elki-t3-send-close');
        const skipBtn = box.querySelector('#elki-t3-skip');
        const closeOnlyBtn = box.querySelector('#elki-t3-close-only');
        if (sendCloseBtn) sendCloseBtn.addEventListener('click', () => finish('send_close'));
        if (skipBtn) skipBtn.addEventListener('click', () => finish('skip'));
        if (closeOnlyBtn) closeOnlyBtn.addEventListener('click', () => finish('close_deal'));
    });
}

function extractCardDateRaw(card) {
    const byLastActivityAgo = card.querySelector('.crm-kanban-item-last-activity-time-ago');
    const byLastActivityBox = card.querySelector('.crm-kanban-item-last-activity-time');
    const byConfig = (typeof SELECTORS !== 'undefined' && SELECTORS?.bitrix?.cardDate)
        ? card.querySelector(SELECTORS.bitrix.cardDate)
        : null;
    const byItemDate = card.querySelector('.crm-kanban-item-date');

    const el = byLastActivityAgo || byLastActivityBox || byConfig || byItemDate;
    const selectorUsed = byLastActivityAgo
        ? '.crm-kanban-item-last-activity-time-ago'
        : (byLastActivityBox
            ? '.crm-kanban-item-last-activity-time'
            : (byConfig ? SELECTORS.bitrix.cardDate : (byItemDate ? '.crm-kanban-item-date' : 'none')));

    const rawText = el ? (el.innerText || el.textContent || '') : '';
    return {
        elFound: Boolean(el),
        selectorUsed,
        rawText: rawText.trim(),
        normText: rawText.trim().toLowerCase()
    };
}

function isCardDateToday(card, cardId = '', debug = false) {
    const info = extractCardDateRaw(card);
    const t = info.normText;

    if (!t) {
        if (debug) console.log(`[DBG Дата] card=${cardId} | пусто -> TODAY`);
        return true;
    }

    if (t.includes('сегодня')) {
        if (debug) console.log(`[DBG Дата] card=${cardId} | raw="${info.rawText}" -> TODAY`);
        return true;
    }

    if (/^\d{1,2}:\d{2}$/.test(t)) {
        if (debug) console.log(`[DBG Дата] card=${cardId} | raw="${info.rawText}" -> TODAY (время)`);
        return true;
    }

    if (/назад/.test(t) && /(секунд|минут|час)/.test(t)) {
        if (debug) console.log(`[DBG Дата] card=${cardId} | raw="${info.rawText}" -> TODAY (часы/минуты назад)`);
        return true;
    }

    if (debug) console.log(`[DBG Дата] card=${cardId} | sel=${info.selectorUsed} | raw="${info.rawText}" -> NOT TODAY`);
    return false;
}

async function scrollToFirstNonTodayCard(column, handledSet, gen) {
    for (let step = 0; step < 80; step++) {
        ensureQueueActive(gen);

        const cards = Array.from(column.querySelectorAll(SELECTORS.bitrix.cards));
        const candidate = cards.find(c => {
            const id = getCardId(c);
            return !handledSet.has(id) && !isCardDateToday(c, id, true);
        });
        if (candidate) {
            candidate.scrollIntoView({ block: 'center' });
            await queueSleep(350, gen);
            return candidate;
        }

        const scrollers = getKanbanScrollers(column);
        for (const sc of scrollers) {
            sc.scrollTop = sc.scrollHeight;
            sc.dispatchEvent(new Event('scroll', { bubbles: true }));
        }
        if (cards.length) {
            cards[cards.length - 1].scrollIntoView({ block: 'end' });
        }
        await queueSleep(900, gen);
    }

    ensureQueueActive(gen);
    const fallbackCards = Array.from(column.querySelectorAll(SELECTORS.bitrix.cards));
    return fallbackCards.find(c => {
        const id = getCardId(c);
        return !handledSet.has(id) && !isCardDateToday(c, id, true);
    }) || null;
}

async function sendSavedFlowInBitrixChat(flowKey, gen, options = {}) {
    ensureQueueActive(gen);
    const runner = (typeof runBitrixFlow === 'function')
        ? runBitrixFlow
        : (typeof window.runBitrixFlow === 'function' ? window.runBitrixFlow : null);
    if (!runner) {
        throw new Error("Не найдена функция runBitrixFlow (проверьте загрузку 32_bitrix_custom_flow.js).");
    }
    const res = await runner(flowKey, gen, options);
    console.log(`[DBG Queue] sendSavedFlowInBitrixChat(${flowKey}) вернул:`, res);
    ensureQueueActive(gen);
    if (res !== true) {
        throw new Error("Сценарий не вернул true — остановка до смены стадии.");
    }
}

async function processNextCard(gen = runGeneration) {
    removeLeftConfirmModal();
    removeNewSkipBanner();

    if (isStaleInstance()) {
        console.warn('[DBG Queue] processNextCard прерван: isStaleInstance() === true');
        resetBotRuntimeState();
        return;
    }
    if (!isRunActive(gen)) {
        console.warn(`[DBG Queue] processNextCard прерван: isRunActive(${gen}) === false`);
        return;
    }

    try {
        ensureQueueActive(gen);

        const isNewMode = BOT_CONFIG.runMode === 'new';
        const isTouch2Mode = BOT_CONFIG.runMode === 'touch2';
        const isTouch3Mode = BOT_CONFIG.runMode === 'touch3';

        const columnSelector = isNewMode
            ? SELECTORS.bitrix.newColumn
            : (isTouch2Mode
                ? (SELECTORS.bitrix.touch2Column || '[data-testid="kanban-column-C13:UC_LOXVY8"]')
                : (isTouch3Mode
                    ? (SELECTORS.bitrix.touch3Column || '[data-testid="kanban-column-C13:UC_VA6RW8"]')
                    : SELECTORS.bitrix.touchColumn));

        const column = document.querySelector(columnSelector);

        if (!column) {
            showAlert(`Не найдена колонка для режима '${BOT_CONFIG.runMode}'. Откройте канбан с заявками.`);
            return;
        }

        const handled = await getHandledCardIds();
        ensureQueueActive(gen);
        const handledSet = new Set(handled);

        let card = null;
        if (isNewMode) {
            const allCards = Array.from(column.querySelectorAll(SELECTORS.bitrix.cards));
            card = allCards.find(c => !handledSet.has(getCardId(c))) || null;
            if (!card) {
                console.log(`[Бот Bitrix] Новых заявок пока нет. Проверка через ${IDLE_POLL_MS / 1000} сек...`);
                clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                    if (isRunActive(gen)) processNextCard(gen);
                }, IDLE_POLL_MS);
                return;
            }
        } else {
            card = await scrollToFirstNonTodayCard(column, handledSet, gen);
            if (!card) {
                const colLabel = getRunModeLabel(BOT_CONFIG.runMode);
                alert(`В колонке «${colLabel}» нет заявок с датой не «сегодня» для обработки.`);
                resetBotRuntimeState();
                return;
            }
        }

        const cardId = getCardId(card);
        currentCardId = cardId;

        cardAttempts[cardId] = (cardAttempts[cardId] || 0) + 1;
        if (cardAttempts[cardId] > 3) {
            console.warn(`[Бот Bitrix] [Заявка ${cardId}] Превышено число попыток — ставим на паузу.`);
            showAlert(`Заявка ${cardId} не обработана после 3 попыток. Нажмите «Сбросить очередь» или исправьте ошибку.`);
            return;
        }

        const cardTitleLink = card.querySelector('.crm-kanban-item-title');
        if (!cardTitleLink) {
            return;
        }

        const cardTitleText = (cardTitleLink.innerText || '').trim();
        console.log(`[Бот Bitrix] [Заявка ${cardId}] 1. Открываем заявку: ${cardTitleText}`);
        clickLikeUser(cardTitleLink);

        let cardReady = false;
        for (let i = 0; i < 40; i++) {
            ensureQueueActive(gen);
            const hasChatBtn = findAllInAnyDocument('a.crm-entity-widget-client-action-im').length > 0;
            const hasMsgTab = findAllInAnyDocument(
                '#crm_scope_timeline_c_deal_13_message, [data-top-menu-id="crm_scope_timeline_c_deal_13"][data-id="message"], .main-buttons-item[data-id="message"]'
            ).length > 0;
            const hasTimeline = findAllInAnyDocument('.crm-timeline__card-wrapper, .ui-entity-editor-section').length > 0;
            if (hasChatBtn || hasMsgTab || hasTimeline) {
                cardReady = true;
                break;
            }
            await queueSleep(250, gen);
        }

        if (!cardReady) {
            console.warn(`[Бот Bitrix] [Заявка ${cardId}] Детали заявки не прогрузились за 10 сек — закрываем без отметки «обработано».`);
            await returnToCRMAndEscape();
            processNextCard(gen);
            return;
        }

        await queueSleep(400, gen);

        console.log(`[Бот Bitrix] [Заявка ${cardId}] 2. Заходим в чат...`);
        const chatOpened = await openBitrixChatForCard(cardId, false);
        console.log(`[Бот Bitrix] [Заявка ${cardId}] Результат открытия чата: chatOpened=${chatOpened}`);
        ensureQueueActive(gen);

        if (!chatOpened) {
            if (isNewMode) {
                let hasMsgTabNow = false;
                for (let i = 0; i < 20; i++) {
                    ensureQueueActive(gen);
                    hasMsgTabNow = findAllInAnyDocument(
                        '#crm_scope_timeline_c_deal_13_message button.main-buttons-item-link, #crm_scope_timeline_c_deal_13_message, [data-top-menu-id="crm_scope_timeline_c_deal_13"][data-id="message"] button, [data-top-menu-id="crm_scope_timeline_c_deal_13"][data-id="message"], .main-buttons-item[data-id="message"] button, .main-buttons-item[data-id="message"]'
                    ).some(isVisible);
                    if (hasMsgTabNow) break;
                    await queueSleep(250, gen);
                }

                if (hasSentSmsInDealTimeline()) {
                    console.log(`[Бот Bitrix] [Заявка ${cardId}] Чат неактивен, но «Отправлено СМС-сообщение» уже есть в истории — пропускаем.`);
                    await addHandledCardId(cardId);
                } else if (hasMsgTabNow) {
                    const smsSent = await sendFirstGreetingViaDealSmsTab(cardId, gen);
                    ensureQueueActive(gen);
                    if (smsSent) {
                        await addHandledCardId(cardId);
                    }
                } else {
                    console.warn(`[Бот Bitrix] [Заявка ${cardId}] Ни «Чат», ни вкладка «Сообщение» не появились — не помечаем обработанной.`);
                }

                pressEscapeEverywhere();
                await queueSleep(500, gen);
                await returnToCRMAndEscape();
                processNextCard(gen);
                return;
            }

            console.warn(`[Бот Bitrix] [Заявка ${cardId}] Чат не открылся — пропускаем заявку.`);
            await addHandledCardId(cardId);
            await closeChatAndCard();
            processNextCard(gen);
            return;
        }

        await waitForBitrixChatHistoryLoaded(cardId, gen, 6000);
        ensureQueueActive(gen);

        if (isNewMode) {
            if (hasSelfMessagesInBitrixChat()) {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] В чате уже есть наши сообщения — пропускаем.`);
                await addHandledCardId(cardId);
                await closeChatAndCard();
                processNextCard(gen);
                return;
            }

            const smsAlreadySentInChat = hasOutgoingBitrixSmsInChat();
            if (smsAlreadySentInChat) {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] В чате найдено исходящее СМС из Битрикс24 — отправим сценарий без 1-го приветственного сообщения.`);
            }

            console.log(`[Бот Bitrix] [Заявка ${cardId}] 3. Ожидание действия пользователя (Enter / Esc / Ctrl+1..4)...`);
            const answerNew = await askNewSendConfirmation(cardId, cardTitleText, smsAlreadySentInChat, gen);
            if (answerNew === null) {
                removeLeftConfirmModal();
                return;
            }
            ensureQueueActive(gen);

            if (answerNew.action === 'skip') {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] [Новые] Пропущена по Esc.`);
                await addHandledCardId(cardId);
                await exitChatToDetailsThenList(gen);
                processNextCard(gen);
                return;
            }

            if (answerNew.action === 'no_reply_stage') {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] [Новые] Без ответа → стадия '${answerNew.stage}'.`);
                pressEscapeEverywhere();
                await queueSleep(500, gen);
                ensureQueueActive(gen);

                const movedStage = await moveCardToStage(answerNew.stage, gen);
                if (!movedStage) return;
                ensureQueueActive(gen);

                await addHandledCardId(cardId);
                await returnToCRMAndEscape();
                processNextCard(gen);
                return;
            }

            console.log(`[Бот Bitrix] [Заявка ${cardId}] 4. Проверяем кнопку «Ответить» / поле ввода...`);
            const inputReady = await clickReplyIfPresentInOpenChat(cardId, gen);
            console.log(`[Бот Bitrix] [Заявка ${cardId}] Результат проверки поля ввода: inputReady=${inputReady}`);
            ensureQueueActive(gen);
            if (!inputReady) throw new Error(`В чате заявки ${cardId} не появилось поле ввода после «Ответить»`);

            console.log(`[Бот Bitrix] [Заявка ${cardId}] 5. Отправляем сценарий firstTouch...`);
            await sendSavedFlowInBitrixChat('firstTouch', gen, { skipFirstText: smsAlreadySentInChat });
            await queueSleep(600, gen);

            pressEscapeEverywhere();
            await queueSleep(500, gen);

            const hasPhone = dealHasClientPhoneNumber();
            const targetStageForNew = hasPhone ? 'touch1' : 'close';
            if (!hasPhone) {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] Номер телефона в деталях не найден (Instagram/соцсеть без номера) — закрываем сделку.`);
            }

            const moved = await moveCardToStage(targetStageForNew, gen);
            if (!moved) return;
            ensureQueueActive(gen);

            await addHandledCardId(cardId);
            await returnToCRMAndEscape();
            processNextCard(gen);
            return;
        }

        if (isTouch2Mode) {
            const answer2 = await askTouch2SendConfirmation(cardId, cardTitleText, gen);
            if (answer2 === null) {
                removeLeftConfirmModal();
                return;
            }
            ensureQueueActive(gen);

            if (answer2 === 'skip') {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] [2 касание] Пропущено (Esc) — закрываем и идём дальше.`);
                await addHandledCardId(cardId);
                await closeChatAndCard();
                processNextCard(gen);
                return;
            }

            if (answer2 === 'close_deal') {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] [2 касание] Выбрано «Не отправлять и закрыть» (Ctrl+4) — закрываем сделку.`);
                pressEscapeEverywhere();
                await queueSleep(500, gen);
                ensureQueueActive(gen);

                const closed2 = await moveCardToStage('close', gen);
                if (!closed2) return;
                ensureQueueActive(gen);

                await addHandledCardId(cardId);
                await returnToCRMAndEscape();
                processNextCard(gen);
                return;
            }

            const inputReady2 = await clickReplyIfPresentInOpenChat(cardId, gen);
            ensureQueueActive(gen);
            if (!inputReady2) throw new Error(`В чате заявки ${cardId} не появилось поле ввода после «Ответить»`);

            await sendSavedFlowInBitrixChat('touch2', gen);
            await queueSleep(600, gen);

            pressEscapeEverywhere();
            await queueSleep(500, gen);

            const stageAfterTouch2 = (answer2 === 'send_touch3') ? 'touch3' : 'close';
            const moved2 = await moveCardToStage(stageAfterTouch2, gen);
            if (!moved2) return;
            ensureQueueActive(gen);

            await addHandledCardId(cardId);
            await returnToCRMAndEscape();
            processNextCard(gen);
            return;
        }

        if (isTouch3Mode) {
            const answer3 = await askTouch3SendConfirmation(cardId, cardTitleText, gen);
            if (answer3 === null) {
                removeLeftConfirmModal();
                return;
            }
            ensureQueueActive(gen);

            if (answer3 === 'skip') {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] [3 касание] Пропущено (Esc) — закрываем и идём дальше.`);
                await addHandledCardId(cardId);
                await closeChatAndCard();
                processNextCard(gen);
                return;
            }

            if (answer3 === 'close_deal') {
                console.log(`[Бот Bitrix] [Заявка ${cardId}] [3 касание] Выбрано «Не отправлять и закрыть» (Ctrl+4) — закрываем сделку.`);
                pressEscapeEverywhere();
                await queueSleep(500, gen);
                ensureQueueActive(gen);

                const closed3 = await moveCardToStage('close', gen);
                if (!closed3) return;
                ensureQueueActive(gen);

                await addHandledCardId(cardId);
                await returnToCRMAndEscape();
                processNextCard(gen);
                return;
            }

            const inputReady3 = await clickReplyIfPresentInOpenChat(cardId, gen);
            ensureQueueActive(gen);
            if (!inputReady3) throw new Error(`В чате заявки ${cardId} не появилось поле ввода после «Ответить»`);

            await sendSavedFlowInBitrixChat('touch3', gen);
            await queueSleep(600, gen);

            pressEscapeEverywhere();
            await queueSleep(500, gen);

            const moved3 = await moveCardToStage('close', gen);
            if (!moved3) return;
            ensureQueueActive(gen);

            await addHandledCardId(cardId);
            await returnToCRMAndEscape();
            processNextCard(gen);
            return;
        }

        const answer = await askTouch1SendConfirmation(cardId, cardTitleText, gen);
        if (answer === null) {
            removeLeftConfirmModal();
            return;
        }
        ensureQueueActive(gen);

        if (answer.action === 'skip') {
            console.log(`[Бот Bitrix] [Заявка ${cardId}] [1 касание] Пропущено (Esc) — закрываем и идём дальше.`);
            await addHandledCardId(cardId);
            await closeChatAndCard();
            processNextCard(gen);
            return;
        }

        if (answer.action === 'no_reply_stage') {
            console.log(`[Бот Bitrix] [Заявка ${cardId}] [1 касание] Без ответа → стадия '${answer.stage}'.`);
            pressEscapeEverywhere();
            await queueSleep(500, gen);
            ensureQueueActive(gen);

            const movedStage = await moveCardToStage(answer.stage, gen);
            if (!movedStage) return;
            ensureQueueActive(gen);

            await addHandledCardId(cardId);
            await returnToCRMAndEscape();
            processNextCard(gen);
            return;
        }

        const inputReady = await clickReplyIfPresentInOpenChat(cardId, gen);
        ensureQueueActive(gen);
        if (!inputReady) throw new Error(`В чате заявки ${cardId} не появилось поле ввода после «Ответить»`);

        await sendSavedFlowInBitrixChat('touch1', gen);
        await queueSleep(600, gen);

        pressEscapeEverywhere();
        await queueSleep(500, gen);

        const moved = await moveCardToStage('touch1_target', gen);
        if (!moved) return;
        ensureQueueActive(gen);

        await addHandledCardId(cardId);
        await returnToCRMAndEscape();
        processNextCard(gen);
    } catch (e) {
        clearBusyFlags();
        if (e && e.message === 'BOT_ABORTED') {
            console.warn(`[DBG Queue] [Заявка ${currentCardId || '?'}] Выход по BOT_ABORTED.`);
            return;
        }
        if (!isRunActive(gen)) return;
        console.error(`[Бот CRM] [Заявка ${currentCardId || '?'}] Ошибка обработки заявки:`, e);
        showAlert("Ошибка при обработке заявки (стадия НЕ изменена): " + (e && e.message ? e.message : e));
    }
}

function proceedToNextCardFromStorage() {
    processNextCard(runGeneration);
}

function isScrollableEl(el) {
    if (!el || el.scrollHeight <= el.clientHeight + 5) return false;
    const oy = getComputedStyle(el).overflowY;
    return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
}

function getKanbanScrollers(column) {
    const found = new Set();
    const add = el => { if (isScrollableEl(el)) found.add(el); };
    add(column);
    column.querySelectorAll('*').forEach(add);
    let n = column.parentElement;
    while (n && n !== document.documentElement) { add(n); n = n.parentElement; }
    return Array.from(found);
}