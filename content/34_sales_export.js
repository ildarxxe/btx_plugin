// =====================================================================================
// МОДУЛЬ 34_sales_export.js
// ЭКСПОРТ ПРОДАЖ В EXCEL (.xlsx)
//
// Что делает:
//   1. Берёт карточки из колонок канбана, перечисленных в SALES_EXPORT.columns
//      (подгружает колонки скроллом, пока не загрузятся все карточки).
//   2. Для каждой карточки: номер заявки, имя клиента, сумма — прямо из карточки.
//   3. Открывает детали сделки и берёт оттуда «Дату продажи» (поле UF_CRM_1781552596727).
//   4. Собирает .xlsx (без внешних библиотек) и сразу скачивает файл в браузере.
//
// Запуск: кнопка «📊 Экспорт продаж» в боковой панели (см. 33_bitrix_sidebar_panel.js)
// или из консоли: startSalesExport()
// Остановка: кнопка «Стоп» в панели или stopSalesExport()
//
// Модуль самодостаточный: использует только общие функции sleep, findInAnyDocument,
// pressEscapeEverywhere, showBotToast, isVisible из 01_utils.js и isScriptRunning из 00_config.js.
// =====================================================================================

(function () {
    if (window.__elkiSalesExportLoaded) return;
    window.__elkiSalesExportLoaded = true;

    // -------------------------------------------------------------------------
    // НАСТРОЙКИ (если что-то поменяется в Bitrix — правим здесь)
    // -------------------------------------------------------------------------
    const SALES_EXPORT = {
        // Колонки, из которых берём карточки (data-testid="kanban-column-<ID>").
        // Хотите убрать «Закрыто и не реализовано» — удалите строку 'C13:LOSE'.
        columns: [
            'C13:PREPAYMENT_INVOIC', // Отправка на склад
            'C13:LOSE',              // Закрыто и не реализовано
            'C13:WON'                // Успешно реализовано
        ],
        // Поле «Дата продажи» в деталях сделки
        saleDateFieldCid: 'UF_CRM_1781552596727',
        // Селекторы
        cardSel: '.main-kanban-item',
        titleLinkSel: '.crm-kanban-item-title',
        priceSel: '.crm-kanban-item-total-price',
        contactSel: '.crm-kanban-item-contact a',
        columnTitleSel: '.main-kanban-column-title-text-inner',
        columnTotalSel: '.main-kanban-column-total-item',
        sidePanelIframeSel: 'iframe[data-testid="main-sidepanel-iframe"], iframe.side-panel-iframe',
        // Тайминги, мс
        detailsWaitMs: 20000,      // сколько максимум ждём загрузки деталей
        fieldGraceMs: 2500,        // если редактор загрузился, а поля даты нет — ждём ещё столько и считаем, что поля нет
        closeWaitMs: 7000,         // сколько ждём закрытия панели деталей
        pauseAfterCloseMs: 350,    // пауза между карточками
        scrollPauseMs: 900,        // пауза после прокрутки колонки
        maxScrollSteps: 120
    };

    const state = { running: false, stopRequested: false };

    const sxSleep = (ms) => new Promise(r => setTimeout(r, ms));

    class SalesExportStopped extends Error {}
    function checkStop() {
        if (state.stopRequested) throw new SalesExportStopped('stopped');
    }
    async function stoppableSleep(ms) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            checkStop();
            await sxSleep(Math.min(150, Math.max(0, end - Date.now())));
        }
    }

    // -------------------------------------------------------------------------
    // ДОКУМЕНТЫ / IFRAME
    // -------------------------------------------------------------------------
    function allDocs(root = document, depth = 0) {
        const docs = [root];
        if (depth > 3) return docs;
        root.querySelectorAll('iframe').forEach(f => {
            try {
                const d = f.contentDocument;
                if (d) docs.push(...allDocs(d, depth + 1));
            } catch (e) {}
        });
        return docs;
    }

    function visibleSidePanels() {
        return Array.from(document.querySelectorAll(SALES_EXPORT.sidePanelIframeSel))
            .filter(el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length));
    }

    function pressEscape() {
        if (typeof pressEscapeEverywhere === 'function') {
            pressEscapeEverywhere();
            return;
        }
        const mk = (t) => new KeyboardEvent(t, { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true });
        for (const d of allDocs()) {
            [d, d.body, d.activeElement].filter(Boolean).forEach(t => {
                t.dispatchEvent(mk('keydown'));
                t.dispatchEvent(mk('keyup'));
            });
        }
    }

    async function closeDetailsPanel() {
        const start = Date.now();
        let escPressed = 0;
        while (Date.now() - start < SALES_EXPORT.closeWaitMs) {
            if (!visibleSidePanels().length) return true;
            // Escape нажимаем сразу и повторяем раз в ~1.2 с, пока панель не закроется
            if (Date.now() - start >= escPressed * 1200) {
                pressEscape();
                escPressed++;
            }
            await sxSleep(200);
        }
        return !visibleSidePanels().length;
    }

    // -------------------------------------------------------------------------
    // ПАРСИНГ КАРТОЧЕК КАНБАНА
    // -------------------------------------------------------------------------
    function cleanText(s) {
        return String(s == null ? '' : s).replace(/[\u00a0\u202f\s]+/g, ' ').trim();
    }

    // "125 990 тенге" / "1 234,50 ₸" -> число
    function parseMoney(raw) {
        let s = String(raw == null ? '' : raw).replace(/[\u00a0\u202f\s]/g, '');
        s = s.replace(/[^\d,.\-]/g, '');
        if (!s) return null;
        if (s.includes(',') && s.includes('.')) {
            // последний из разделителей — десятичный
            if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
            else s = s.replace(/,/g, '');
        } else if (s.includes(',')) {
            s = s.replace(',', '.');
        }
        const n = parseFloat(s);
        return Number.isFinite(n) ? n : null;
    }

    function getCardIdFromEl(card) {
        const direct = card.getAttribute('data-id');
        if (direct) return String(direct).trim();
        const link = card.querySelector(SALES_EXPORT.titleLinkSel);
        const m = link && /\/details\/(\d+)\//.exec(link.getAttribute('href') || '');
        return m ? m[1] : '';
    }

    function parseCard(card, stageName) {
        const id = getCardIdFromEl(card);
        const link = card.querySelector(SALES_EXPORT.titleLinkSel);
        const dealTitle = cleanText(link ? link.textContent : '');

        let client = '';
        const contactEl = card.querySelector(SALES_EXPORT.contactSel);
        if (contactEl) client = cleanText(contactEl.getAttribute('title') || contactEl.textContent);
        if (!client) {
            const companyEl = card.querySelector('.crm-kanban-item-company a, .crm-kanban-item-company');
            if (companyEl) client = cleanText(companyEl.textContent);
        }
        if (!client && dealTitle) client = cleanText(dealTitle.split(' - ')[0]); // «Наталья - ЕЛКИ ...»

        const priceEl = card.querySelector(SALES_EXPORT.priceSel);
        const priceRaw = priceEl ? cleanText(priceEl.textContent) : '';

        return { id, client, dealTitle, priceRaw, amount: parseMoney(priceRaw), stage: stageName, saleDate: '', note: '' };
    }

    function getColumnEl(columnId) {
        return document.querySelector(`[data-testid="kanban-column-${columnId}"]`);
    }

    function getColumnName(columnEl, fallback) {
        const t = columnEl && columnEl.querySelector(SALES_EXPORT.columnTitleSel);
        return cleanText(t ? t.textContent : '') || fallback;
    }

    function getColumnTotal(columnEl) {
        const t = columnEl && columnEl.querySelector(SALES_EXPORT.columnTotalSel);
        const n = t ? parseInt(cleanText(t.textContent).replace(/\D/g, ''), 10) : NaN;
        return Number.isFinite(n) ? n : null;
    }

    function isScrollable(el) {
        if (!el || el.scrollHeight <= el.clientHeight + 5) return false;
        const oy = getComputedStyle(el).overflowY;
        return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
    }

    function getScrollers(column) {
        const found = new Set();
        const add = el => { if (isScrollable(el)) found.add(el); };
        add(column);
        column.querySelectorAll('*').forEach(add);
        let n = column.parentElement;
        while (n && n !== document.documentElement) { add(n); n = n.parentElement; }
        return Array.from(found);
    }

    // Прокручиваем колонку вниз, пока не загрузятся все карточки
    async function loadWholeColumn(columnEl, onStatus) {
        const total = getColumnTotal(columnEl);
        let lastCount = -1;
        let stable = 0;

        for (let step = 0; step < SALES_EXPORT.maxScrollSteps; step++) {
            checkStop();
            const cards = columnEl.querySelectorAll(SALES_EXPORT.cardSel);
            const count = cards.length;
            if (onStatus) onStatus(count, total);

            if (total !== null && count >= total) return count;

            if (count === lastCount) stable++; else { stable = 0; lastCount = count; }
            if (stable >= 4) return count; // 4 прокрутки подряд без новых карточек

            for (const sc of getScrollers(columnEl)) {
                sc.scrollTop = sc.scrollHeight;
                sc.dispatchEvent(new Event('scroll', { bubbles: true }));
            }
            if (cards.length) cards[cards.length - 1].scrollIntoView({ block: 'end' });
            await stoppableSleep(SALES_EXPORT.scrollPauseMs);
        }
        return columnEl.querySelectorAll(SALES_EXPORT.cardSel).length;
    }

    // -------------------------------------------------------------------------
    // ДЕТАЛИ СДЕЛКИ: ДАТА ПРОДАЖИ
    // -------------------------------------------------------------------------
    function panelDocFor(dealId) {
        const frames = visibleSidePanels();
        const matched = [];
        for (const f of frames) {
            const attrUrl = f.getAttribute('src') || '';
            let realUrl = '';
            try { realUrl = f.contentWindow.location.href || ''; } catch (e) {}
            const needle = `/details/${dealId}/`;
            if (attrUrl.includes(needle) || realUrl.includes(needle)) matched.push(f);
        }
        const list = matched.length ? matched : (frames.length === 1 ? frames : []);
        for (const f of list) {
            try {
                const d = f.contentDocument;
                if (d && d.body) return d;
            } catch (e) {}
        }
        return null;
    }

    function readSaleDateFromBlock(block) {
        // 1) обычное отображение: <span class="fields date field-item">14.12.2026</span>
        const item = block.querySelector('.fields.date.field-item, .field-item');
        let val = cleanText(item ? item.textContent : '');
        // 2) aria-label «Изменить: Дата продажи, 14.12.2026»
        if (!val) {
            const al = block.querySelector('[aria-label]');
            const m = al && /(\d{1,2}\.\d{1,2}\.\d{4})/.exec(al.getAttribute('aria-label') || '');
            if (m) val = m[1];
        }
        // 3) режим редактирования: <input value="14.12.2026">
        if (!val) {
            const inp = block.querySelector('input[type="text"], input:not([type="hidden"])');
            if (inp && inp.value) val = cleanText(inp.value);
        }
        // 4) любая дата в тексте блока
        if (!val) {
            const m = /(\d{1,2}\.\d{1,2}\.\d{4})/.exec(block.textContent || '');
            if (m) val = m[1];
        }
        return val;
    }

    // Возвращает { found: bool, value: string }
    async function waitForSaleDate(dealId) {
        const start = Date.now();
        let editorSeenAt = 0;

        while (Date.now() - start < SALES_EXPORT.detailsWaitMs) {
            checkStop();
            const doc = panelDocFor(dealId);
            if (doc) {
                const block = doc.querySelector(`[data-cid="${SALES_EXPORT.saleDateFieldCid}"]`);
                if (block) {
                    // блок есть; даём редактору дорисовать значение
                    const val = readSaleDateFromBlock(block);
                    if (val) return { found: true, value: val };
                    if (!editorSeenAt) editorSeenAt = Date.now();
                    if (Date.now() - editorSeenAt > SALES_EXPORT.fieldGraceMs) return { found: true, value: '' };
                } else {
                    const editorReady = doc.querySelector('.ui-entity-editor-content-block[data-cid], .ui-entity-editor-section');
                    if (editorReady) {
                        if (!editorSeenAt) editorSeenAt = Date.now();
                        if (Date.now() - editorSeenAt > SALES_EXPORT.fieldGraceMs) return { found: false, value: '' };
                    }
                }
            }
            await sxSleep(250);
        }
        return { found: false, value: '', timeout: true };
    }

    async function openCardAndReadDate(card, dealId) {
        const link = card.querySelector(SALES_EXPORT.titleLinkSel);
        if (!link) return { found: false, value: '', noLink: true };

        // на случай, если от прошлой карточки что-то осталось открытым
        if (visibleSidePanels().length) await closeDetailsPanel();

        try { card.scrollIntoView({ block: 'center' }); } catch (e) {}
        await stoppableSleep(150);
        link.click();

        const res = await waitForSaleDate(dealId);
        await closeDetailsPanel();
        await stoppableSleep(SALES_EXPORT.pauseAfterCloseMs);
        return res;
    }

    function findCardById(columnId, dealId) {
        const col = getColumnEl(columnId);
        if (!col) return null;
        return Array.from(col.querySelectorAll(SALES_EXPORT.cardSel)).find(c => getCardIdFromEl(c) === dealId) || null;
    }

    // -------------------------------------------------------------------------
    // XLSX (минимальный writer без зависимостей: ZIP без сжатия + SpreadsheetML)
    // -------------------------------------------------------------------------
    const CRC_TABLE = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            t[n] = c >>> 0;
        }
        return t;
    })();

    function crc32(bytes) {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }

    function buildZip(files) {
        const enc = new TextEncoder();
        const now = new Date();
        const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
        const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

        const chunks = [];
        const central = [];
        let offset = 0;

        for (const f of files) {
            const nameBytes = enc.encode(f.name);
            const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
            const crc = crc32(data);

            const lh = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true);
            lh.setUint16(4, 20, true);
            lh.setUint16(6, 0x0800, true);      // UTF-8 имена
            lh.setUint16(8, 0, true);           // без сжатия
            lh.setUint16(10, dosTime, true);
            lh.setUint16(12, dosDate, true);
            lh.setUint32(14, crc, true);
            lh.setUint32(18, data.length, true);
            lh.setUint32(22, data.length, true);
            lh.setUint16(26, nameBytes.length, true);
            lh.setUint16(28, 0, true);
            chunks.push(new Uint8Array(lh.buffer), nameBytes, data);

            const ch = new DataView(new ArrayBuffer(46));
            ch.setUint32(0, 0x02014b50, true);
            ch.setUint16(4, 20, true);
            ch.setUint16(6, 20, true);
            ch.setUint16(8, 0x0800, true);
            ch.setUint16(10, 0, true);
            ch.setUint16(12, dosTime, true);
            ch.setUint16(14, dosDate, true);
            ch.setUint32(16, crc, true);
            ch.setUint32(20, data.length, true);
            ch.setUint32(24, data.length, true);
            ch.setUint16(28, nameBytes.length, true);
            ch.setUint16(30, 0, true);
            ch.setUint16(32, 0, true);
            ch.setUint16(34, 0, true);
            ch.setUint16(36, 0, true);
            ch.setUint32(38, 0, true);
            ch.setUint32(42, offset, true);
            central.push(new Uint8Array(ch.buffer), nameBytes);

            offset += 30 + nameBytes.length + data.length;
        }

        let centralSize = 0;
        central.forEach(c => { centralSize += c.length; });

        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, files.length, true);
        end.setUint16(10, files.length, true);
        end.setUint32(12, centralSize, true);
        end.setUint32(16, offset, true);

        return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        });
    }

    function xmlEscape(s) {
        return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
            // убираем символы, недопустимые в XML 1.0
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
    }

    function colLetter(i) { // 0 -> A
        let s = '';
        for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
        return s;
    }

    // "14.12.2026" -> серийный номер даты Excel (или null)
    function dateToExcelSerial(str) {
        const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(str || '').trim());
        if (!m) return null;
        const d = +m[1], mo = +m[2], y = +m[3];
        const ms = Date.UTC(y, mo - 1, d);
        const chk = new Date(ms);
        if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return null;
        return Math.round(ms / 86400000) + 25569;
    }

    // Стили: 0 обычный, 1 шапка, 2 дата dd.mm.yyyy, 3 сумма #,##0, 4 сумма #,##0.00
    const STYLE = { normal: 0, header: 1, date: 2, sumInt: 3, sumDec: 4 };

    function buildSheetXml(rows) {
        const headers = ['Дата продажи', '№ заявки', 'Клиент', 'Сумма сделки', 'Стадия', 'Примечание'];
        const widths = [15, 12, 32, 16, 28, 38];
        const lastCol = colLetter(headers.length - 1);
        const lastRow = rows.length + 1;

        const str = (ref, text, style) =>
            `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`;
        const num = (ref, n, style) => `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${n}</v></c>`;

        let xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
            '<sheetFormatPr defaultRowHeight="15"/>' +
            '<cols>' + widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>' +
            '<sheetData>';

        xml += '<row r="1">' + headers.map((h, i) => str(`${colLetter(i)}1`, h, STYLE.header)).join('') + '</row>';

        rows.forEach((r, idx) => {
            const n = idx + 2;
            let cells = '';

            const serial = dateToExcelSerial(r.saleDate);
            if (serial !== null) cells += num(`A${n}`, serial, STYLE.date);
            else if (r.saleDate) cells += str(`A${n}`, r.saleDate);

            const idNum = /^\d+$/.test(r.id) ? Number(r.id) : null;
            if (idNum !== null) cells += num(`B${n}`, idNum);
            else if (r.id) cells += str(`B${n}`, r.id);

            if (r.client) cells += str(`C${n}`, r.client);

            if (r.amount !== null && r.amount !== undefined) {
                cells += num(`D${n}`, r.amount, Number.isInteger(r.amount) ? STYLE.sumInt : STYLE.sumDec);
            } else if (r.priceRaw) {
                cells += str(`D${n}`, r.priceRaw);
            }

            if (r.stage) cells += str(`E${n}`, r.stage);
            if (r.note) cells += str(`F${n}`, r.note);

            xml += `<row r="${n}">${cells}</row>`;
        });

        xml += '</sheetData>' +
            `<autoFilter ref="A1:${lastCol}${lastRow}"/>` +
            '</worksheet>';
        return xml;
    }

    function buildXlsxBlob(rows) {
        const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
            '<Default Extension="xml" ContentType="application/xml"/>' +
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
            '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
            '</Types>';

        const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
            '</Relationships>';

        const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
            '<sheets><sheet name="Продажи" sheetId="1" r:id="rId1"/></sheets>' +
            '</workbook>';

        const workbookRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
            '</Relationships>';

        const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd\\.mm\\.yyyy"/></numFmts>' +
            '<fonts count="2">' +
            '<font><sz val="11"/><name val="Calibri"/></font>' +
            '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
            '</fonts>' +
            '<fills count="3">' +
            '<fill><patternFill patternType="none"/></fill>' +
            '<fill><patternFill patternType="gray125"/></fill>' +
            '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF7"/><bgColor indexed="64"/></patternFill></fill>' +
            '</fills>' +
            '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
            '<cellXfs count="5">' +
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
            '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
            '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center"/></xf>' +
            '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
            '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
            '</cellXfs>' +
            '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
            '</styleSheet>';

        return buildZip([
            { name: '[Content_Types].xml', data: contentTypes },
            { name: '_rels/.rels', data: rootRels },
            { name: 'xl/workbook.xml', data: workbook },
            { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
            { name: 'xl/styles.xml', data: styles },
            { name: 'xl/worksheets/sheet1.xml', data: buildSheetXml(rows) }
        ]);
    }

    function downloadBlob(blob, fileName) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            a.remove();
            URL.revokeObjectURL(url);
        }, 15000);
    }

    function makeFileName() {
        const d = new Date();
        const p = (n) => String(n).padStart(2, '0');
        return `Продажи_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}.xlsx`;
    }

    // -------------------------------------------------------------------------
    // ГЛАВНЫЙ СЦЕНАРИЙ
    // -------------------------------------------------------------------------
    function toast(text, isError) {
        try {
            if (typeof showBotToast === 'function') showBotToast(text, isError);
        } catch (e) {}
        console.log('[Экспорт продаж]', text);
    }

    async function startSalesExport(options = {}) {
        const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
        const onFinish = typeof options.onFinish === 'function' ? options.onFinish : () => {};

        if (state.running) {
            toast('Экспорт уже выполняется', true);
            return;
        }
        if (typeof isScriptRunning !== 'undefined' && isScriptRunning) {
            toast('Сначала остановите рассылку (кнопка «Стоп»), потом запускайте экспорт.', true);
            return;
        }
        if (!location.hostname.includes('bitrix24')) {
            toast('Экспорт работает только на странице Bitrix24 с канбаном сделок.', true);
            return;
        }

        state.running = true;
        state.stopRequested = false;
        const rows = [];
        let finishedOk = false;

        try {
            // --- ШАГ 1: собираем карточки из колонок ---
            const queue = []; // { columnId, stageName, data }
            const seen = new Set();

            for (const columnId of SALES_EXPORT.columns) {
                checkStop();
                const columnEl = getColumnEl(columnId);
                if (!columnEl) {
                    console.warn(`[Экспорт продаж] Колонка ${columnId} не найдена на странице — пропускаем.`);
                    continue;
                }
                const stageName = getColumnName(columnEl, columnId);
                onProgress({ phase: 'load', text: `Загружаю колонку «${stageName}»…` });

                await loadWholeColumn(columnEl, (count, total) => {
                    onProgress({ phase: 'load', text: `«${stageName}»: ${count}${total ? ' из ' + total : ''}` });
                });

                const cards = Array.from(columnEl.querySelectorAll(SALES_EXPORT.cardSel));
                for (const card of cards) {
                    const data = parseCard(card, stageName);
                    if (!data.id || seen.has(data.id)) continue;
                    seen.add(data.id);
                    queue.push({ columnId, data });
                }
                const total = getColumnTotal(columnEl);
                if (total !== null && cards.length < total) {
                    console.warn(`[Экспорт продаж] «${stageName}»: загружено ${cards.length} из ${total}.`);
                }
            }

            if (!queue.length) {
                toast('Не нашёл ни одной карточки в нужных колонках. Откройте канбан сделок.', true);
                return;
            }

            // --- ШАГ 2: открываем детали каждой карточки и берём дату продажи ---
            let done = 0;
            for (const item of queue) {
                checkStop();
                done++;
                onProgress({ phase: 'details', done, total: queue.length, text: `Заявка ${item.data.id}: ${done} из ${queue.length}` });

                let res = { found: false, value: '' };
                for (let attempt = 1; attempt <= 2; attempt++) {
                    const card = findCardById(item.columnId, item.data.id);
                    if (!card) {
                        res = { found: false, value: '', noCard: true };
                        break;
                    }
                    res = await openCardAndReadDate(card, item.data.id);
                    if (res.found || attempt === 2) break;
                    await stoppableSleep(800); // повтор один раз
                }

                if (res.value) {
                    item.data.saleDate = res.value;
                } else if (res.noCard) {
                    item.data.note = 'Карточка пропала с канбана — дату не получили';
                } else if (res.noLink) {
                    item.data.note = 'Не нашли ссылку на сделку в карточке';
                } else if (res.timeout) {
                    item.data.note = 'Детали сделки не загрузились за отведённое время';
                } else if (!res.found) {
                    item.data.note = 'Поле «Дата продажи» в сделке не найдено';
                } else {
                    item.data.note = 'Дата продажи не заполнена';
                }
                rows.push(item.data);
            }

            finishedOk = true;
        } catch (e) {
            if (!(e instanceof SalesExportStopped)) {
                console.error('[Экспорт продаж] Ошибка:', e);
                toast('Ошибка экспорта: ' + (e && e.message ? e.message : e), true);
            }
        } finally {
            // что бы ни случилось — закрываем панель деталей и отдаём то, что успели собрать
            try { await closeDetailsPanel(); } catch (e) {}

            const stopped = state.stopRequested;
            state.running = false;
            state.stopRequested = false;

            if (rows.length) {
                try {
                    downloadBlob(buildXlsxBlob(rows), makeFileName());
                    const noDate = rows.filter(r => !r.saleDate).length;
                    let msg = `Готово: ${rows.length} заявок в Excel.`;
                    if (stopped) msg = `Остановлено. Сохранено ${rows.length} заявок.`;
                    if (noDate) msg += ` Без даты продажи: ${noDate} (см. столбец «Примечание»).`;
                    toast(msg, false);
                } catch (e) {
                    console.error('[Экспорт продаж] Не удалось сформировать файл:', e);
                    toast('Не удалось сформировать Excel: ' + e.message, true);
                }
            } else if (!finishedOk && stopped) {
                toast('Экспорт остановлен, данных для файла нет.', true);
            }
            onFinish({ rows: rows.length, stopped });
        }
    }

    function stopSalesExport() {
        if (state.running) state.stopRequested = true;
    }

    window.startSalesExport = startSalesExport;
    window.stopSalesExport = stopSalesExport;
    window.isSalesExportRunning = () => state.running;
    // для тестов
    window.__elkiSalesExportInternals = { parseCard, parseMoney, buildXlsxBlob, buildSheetXml, dateToExcelSerial, SALES_EXPORT };
})();
