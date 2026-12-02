const metrics = (() => {
    const byId = (id) => document.getElementById(id);
    const number = new Intl.NumberFormat('zh-CN');
    const compactNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
    const dollars = new Intl.NumberFormat('zh-CN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
    const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
    const statsStatus = byId('stats-status');
    const chatList = byId('chat-list');
    const chatTemplate = byId('chat-row-template');
    const chatIndexNote = byId('chat-index-note');
    const chatCount = byId('chat-count');
    const chatTools = byId('chat-tools');
    const chatSearch = byId('chat-search');
    const chatPager = byId('chat-pager');
    const chatPrevious = byId('chat-previous');
    const chatNext = byId('chat-next');
    const chatPageLabel = byId('chat-page');
    const chatRows = new Map();
    const pageSize = 10;
    let chats = [];
    let chatIndexAvailable = true;
    let chatPage = 0;
    const thresholdInput = byId('growth-tokens');
    const thresholdSave = byId('threshold-save');
    const thresholdStatus = byId('threshold-status');
    const thresholdFeedback = byId('threshold-feedback');
    const statsFields = {
        grossSaved: 'stats-gross',
        repayCost: 'stats-repay',
        summaryCost: 'stats-summary',
    };
    let currentThreshold = null;
    let thresholdFresh = false;
    let statsLoaded = false;
    let saving = false;
    let refreshing = false;

    function readableTokens(value) {
        if (!Number.isFinite(value)) {
            return '—';
        }

        const amount = Math.abs(value);
        if (amount >= 1e8) {
            return '约 ' + compactNumber.format(amount / 1e8) + ' 亿';
        }

        if (amount >= 1e4) {
            return '约 ' + compactNumber.format(amount / 1e4) + ' 万';
        }

        return number.format(amount);
    }

    function showTokenEstimate(id, value) {
        const element = byId(id);
        element.textContent = readableTokens(value);
        element.title = Number.isFinite(value) ? number.format(value) + ' tokens' : '';
    }

    function readableDollars(value) {
        const amount = Math.abs(value);
        return amount > 0 && amount < 0.01 ? '不到 0.01' : '约 ' + dollars.format(amount);
    }

    function showApiEstimate(estimate, measuredCount) {
        const value = estimate?.usd;
        const available = Number.isFinite(value);
        const label = value < 0 ? '按 API 单价估算多花' : '按 API 单价估算少花';
        byId('stats-usd-label').textContent = available ? label : '按 API 单价折算';
        byId('stats-usd').textContent = available ? readableDollars(value) : '—';
        byId('stats-usd').dataset.state = value < 0 ? 'negative' : '';
        byId('stats-usd-unit').hidden = !available;
        byId('stats-usd-note').textContent = available && estimate.sessionCount < measuredCount
            ? `其中 ${estimate.sessionCount} / ${measuredCount} 条有价格估算。订阅账单另算。`
            : '订阅账单另算。';
    }

    function showBar(id, value, maximum) {
        const meter = byId(id);
        meter.max = Math.max(1, maximum);
        meter.value = Number.isFinite(value) ? Math.max(0, value) : 0;
    }

    function showFoldActivity(activity) {
        const description = byId('stats-folds');
        const note = byId('stats-folds-note');
        if (!activity) {
            description.textContent = '—';
            note.textContent = '正在等待代理统计。';
            return;
        }

        description.textContent = `${number.format(activity.sessionCount)} 条 Codex 记录有折叠账本，共记录 ${number.format(activity.foldCount)} 次`;
        note.textContent = '包含桌面端和 CLI。仅有保留折叠块的记录不计入，避免重复计入同一聊天继承的折叠。';
    }

    function shortChatId(id) {
        return id.slice(0, 8) + '…' + id.slice(-8);
    }

    function countChatsBy(items, keyOf) {
        const counts = new Map();
        for (const item of items) {
            const key = keyOf(item);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }

        return counts;
    }

    function setChats(items, indexAvailable) {
        const names = countChatsBy(items, ({ title }) => title);
        const shortIds = countChatsBy(items, ({ id }) => shortChatId(id));
        chats = items.map((chat) => {
            const shortId = shortChatId(chat.id);
            const shownId = shortIds.get(shortId) > 1 ? chat.id : shortId;
            let label = chat.title ?? '聊天 ' + shownId;
            if (chat.title && names.get(chat.title) > 1) {
                label += ' · ' + shownId;
            }

            return { ...chat, label };
        });
        chatIndexAvailable = indexAvailable;
        renderChatPage();
    }

    function showChat(row, chat) {
        const title = row.querySelector('.chat-title');
        if (title.textContent !== chat.label) {
            title.textContent = chat.label;
        }
        title.title = chat.id;

        const requestTime = row.querySelector('.chat-request time');
        if (Number.isFinite(chat.lastSeen)) {
            requestTime.dateTime = new Date(chat.lastSeen).toISOString();
            requestTime.textContent = date.format(chat.lastSeen);
        } else {
            requestTime.removeAttribute('datetime');
            requestTime.textContent = '—';
        }

        const { folds, tokensSaved, netSaved, savedUsd, ledgerSource } = chat;
        row.querySelector('.chat-folds-label').textContent = folds?.retainedOnly ? '当前保留的折叠块' : '折叠次数';
        row.querySelector('.chat-folds').textContent = Number.isSafeInteger(folds?.count)
            ? number.format(folds.count) : '—';
        const context = row.querySelector('.chat-context');
        context.textContent = Number.isFinite(tokensSaved)
            ? readableTokens(tokensSaved) + ' tokens' : '—';
        context.title = Number.isFinite(tokensSaved) ? number.format(tokensSaved) + ' tokens' : '';
        const net = row.querySelector('.chat-net');
        net.textContent = Number.isFinite(netSaved)
            ? (netSaved < 0 ? '多用 ' : '少用 ') + readableTokens(netSaved) + ' tokens' : '—';
        net.title = Number.isFinite(netSaved) ? number.format(netSaved) + ' tokens' : '';
        const usd = row.querySelector('.chat-usd');
        if (!Number.isFinite(savedUsd)) {
            usd.textContent = '—';
        } else {
            const direction = savedUsd < 0 ? '多花' : '少花';
            const formatted = readableDollars(savedUsd);
            usd.textContent = direction + formatted + ' 美元';
        }
        row.querySelector('.chat-ledger-note').textContent = ledgerSource === 'unverified_same_id'
            ? '同 ID 代理账本原值，归属待核实，未纳入总计。' : '';
    }

    function showChatRows(page) {
        const present = new Set(page.map(({ id }) => id));
        for (const [id, row] of chatRows) {
            if (!present.has(id)) {
                row.remove();
                chatRows.delete(id);
            }
        }

        for (const [index, chat] of page.entries()) {
            let row = chatRows.get(chat.id);
            if (!row) {
                row = chatTemplate.content.firstElementChild.cloneNode(true);
                chatRows.set(chat.id, row);
            }

            showChat(row, chat);
            const existing = chatList.children[index] ?? null;
            if (row !== existing) {
                chatList.insertBefore(row, existing);
            }
        }
    }

    function renderChatPage() {
        const query = chatSearch.value.trim().toLowerCase();
        const matches = query
            ? chats.filter(({ id, label }) => id.toLowerCase().includes(query) || label.toLowerCase().includes(query))
            : chats;
        const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
        chatPage = Math.max(0, Math.min(chatPage, pageCount - 1));
        const start = chatPage * pageSize;
        showChatRows(matches.slice(start, start + pageSize));

        chatCount.textContent = query
            ? `匹配 ${number.format(matches.length)} 条 · 共 ${number.format(chats.length)} 条`
            : `共 ${number.format(chats.length)} 条`;
        chatTools.hidden = chats.length <= pageSize && chatSearch.value === '';
        chatPager.hidden = pageCount <= 1;
        chatPageLabel.textContent = `第 ${number.format(chatPage + 1)} / ${number.format(pageCount)} 页`;
        chatPrevious.disabled = chatPage === 0;
        chatNext.disabled = chatPage + 1 === pageCount;
        if (query && matches.length === 0) {
            chatIndexNote.textContent = '没有匹配的聊天。';
        } else if (chats.length === 0) {
            chatIndexNote.textContent = chatIndexAvailable
                ? '暂无可与本机 Codex 索引核对的聊天。' : '暂无可核实归属的 Codex 聊天。';
        } else {
            chatIndexNote.textContent = chatIndexAvailable
                ? '' : '暂时无法读取本机 Codex 索引，显示已核实的聊天短 ID。';
        }
    }

    function describeCoverage(stats) {
        if (!stats) {
            return '—';
        }

        const total = number.format(stats.desktopCount);
        const measured = number.format(stats.measuredCount);
        if (stats.measuredCount === 0) {
            return `${total} 个聊天经过代理，暂无聊天纳入节省估算`;
        }

        const qualifier = stats.measuredCount < stats.desktopCount ? '只有 ' : '共 ';
        return `${total} 个聊天经过代理，${qualifier}${measured} 个纳入节省估算`;
    }

    function showStats(stats) {
        for (const [key, id] of Object.entries(statsFields)) {
            const value = stats?.totals?.[key];
            byId(id).textContent = Number.isFinite(value) ? number.format(value) : '—';
        }
        const totals = stats?.totals;
        setChats(stats.chats, stats.indexAvailable);
        showFoldActivity(stats?.foldActivity);
        showTokenEstimate('stats-net', totals?.netSaved);
        showApiEstimate(stats?.apiEstimate, stats?.measuredCount);
        byId('stats-estimate-label').textContent = totals?.netSaved < 0 ? '多轮请求估算多用' : '多轮请求估算少用';
        const maximum = Math.max(totals?.grossSaved ?? 0, totals?.repayCost ?? 0, totals?.summaryCost ?? 0);
        showBar('bar-gross', totals?.grossSaved, maximum);
        showBar('bar-repay', totals?.repayCost, maximum);
        showBar('bar-summary', totals?.summaryCost, maximum);
        showBar('bar-coverage', stats?.measuredCount, stats?.desktopCount ?? 0);
        byId('stats-net').dataset.state = totals?.netSaved < 0 ? 'negative' : '';
        byId('stats-coverage').textContent = describeCoverage(stats);
        const coverage = ['按转发日志中的原始聊天 ID 去重。'];
        if (stats.unlistedDesktopCount > 0) {
            coverage.push('有 ' + number.format(stats.unlistedDesktopCount) + ' 个聊天未匹配本机索引。');
        }

        if (stats.unresolvedDesktopCount > 0) {
            coverage.push('另有 ' + number.format(stats.unresolvedDesktopCount) + ' 条代理记录无法核实归属，未计入。');
        }

        byId('stats-coverage-note').textContent = coverage.join(' ');
        statsStatus.textContent = '';
    }

    function updateControls() {
        thresholdInput.disabled = saving || !thresholdFresh || currentThreshold?.editable !== true;
        thresholdSave.disabled = saving || refreshing || !panelAvailable()
            || !thresholdFresh || currentThreshold?.editable !== true
            || !thresholdInput.checkValidity() || thresholdInput.valueAsNumber === currentThreshold.growthTokens;
    }

    function showThreshold(threshold) {
        const previous = currentThreshold;
        currentThreshold = threshold;
        thresholdFresh = true;

        if (!previous || thresholdInput.valueAsNumber === previous.growthTokens || saving) {
            thresholdInput.value = threshold.growthTokens;
        }

        const source = threshold.source === 'default' ? '代理默认' : '代理已配置';
        const overrides = threshold.hasOverrides ? '当前已为第一层单独配置阈值。' : '';
        const disabled = threshold.passThrough ? '代理当前开启了直通模式。' : '';
        const unavailable = threshold.editable ? '' : '此值超出本页可编辑范围。';
        thresholdStatus.textContent = [
            `${source} ${number.format(threshold.growthTokens)} tokens。`,
            overrides,
            disabled,
            unavailable,
        ].filter(Boolean).join(' ');
        updateControls();
    }

    async function refreshMetrics() {
        if (refreshing || saving) {
            return;
        }

        refreshing = true;
        updateControls();
        try {
            const [statsRead, thresholdRead] = await Promise.all([
                requestLocal('/api/savings').then((stats) => {
                    showStats(stats);
                    statsLoaded = true;
                    return true;
                }, () => {
                    statsStatus.textContent = statsLoaded
                        ? '统计刷新失败，当前显示上次读取的数据。'
                        : '代理统计暂不可用，请刷新重试。';
                    return false;
                }),
                requestLocal('/api/threshold').then((threshold) => {
                    showThreshold(threshold);
                    return true;
                }, () => {
                    thresholdFresh = false;
                    thresholdStatus.textContent = currentThreshold
                        ? '阈值刷新失败，当前显示上次读取的值。'
                        : '无法读取代理配置，请刷新重试。';
                    return false;
                }),
            ]);
            return statsRead && thresholdRead;
        } finally {
            refreshing = false;
            updateControls();
        }
    }

    function showSaveFeedback(message, state) {
        thresholdFeedback.textContent = message;
        thresholdFeedback.dataset.state = state;
    }

    async function saveThreshold() {
        if (thresholdSave.disabled) {
            return;
        }

        const requested = thresholdInput.valueAsNumber;
        const expected = currentThreshold.growthTokens;
        saving = true;
        updateControls();
        showSaveFeedback('正在保存…', 'pending');
        try {
            const { changed, threshold } = await requestLocal('/api/threshold/change', 'POST', `${requested},${expected}`);
            showThreshold(threshold);
            showSaveFeedback(changed
                ? `已保存，代理当前使用 ${number.format(threshold.growthTokens)} tokens。`
                : '代理已使用该阈值。', 'success');
        } catch (error) {
            if (error.message === 'transport' || error.message === 'threshold_unverified'
                || error.message === 'bili_unavailable') {
                const readback = await requestLocal('/api/threshold').catch(() => null);
                if (readback?.growthTokens === requested) {
                    showThreshold(readback);
                    showSaveFeedback(`已核对，代理当前使用 ${number.format(requested)} tokens。`, 'success');
                    return;
                }
            }

            const messages = {
                threshold_conflict: '阈值已被其他操作修改，请刷新后再试。',
                threshold_invalid: '请输入 1 到 1,000,000 的整数。',
                threshold_config_unsupported: '当前代理配置格式不支持从此页保存。',
                threshold_unverified: '写入后无法确认，请刷新核对代理配置。',
                threshold_busy: '另一个保存操作正在执行，请刷新后再试。',
                page_expired: '页面已过期，请刷新后重新输入阈值。',
            };
            showSaveFeedback(messages[error.message] ?? '无法确认保存结果，请刷新检查。', 'error');
        } finally {
            saving = false;
            updateControls();
        }
    }

    chatSearch.addEventListener('input', () => {
        chatPage = 0;
        renderChatPage();
    });
    chatPrevious.addEventListener('click', () => {
        chatPage -= 1;
        renderChatPage();
    });
    chatNext.addEventListener('click', () => {
        chatPage += 1;
        renderChatPage();
    });
    thresholdSave.addEventListener('click', () => void saveThreshold());
    thresholdInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            void saveThreshold();
        }
    });
    thresholdInput.addEventListener('input', () => {
        if (!saving) {
            showSaveFeedback('', '');
        }
        updateControls();
    });
    return { refresh: refreshMetrics, isSaving: () => saving, updateControls };
})();
