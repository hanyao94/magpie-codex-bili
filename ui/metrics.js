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

    function showApiEstimate(estimate, measuredCount) {
        const value = estimate?.usd;
        const available = Number.isFinite(value);
        const label = value < 0 ? '按 API 单价估算多花' : '按 API 单价估算少花';
        byId('stats-usd-label').textContent = available ? label : '按 API 单价折算';
        byId('stats-usd').textContent = available ? '约 ' + dollars.format(Math.abs(value)) : '—';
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

    function showCurrentSession(session) {
        byId('current-session-note').textContent = session
            ? `按代理最近收到请求的 Codex Desktop 会话显示。最后请求：${date.format(session.lastSeen)}。`
            : '代理尚无可定位的 Codex Desktop 会话。';
        const folds = session?.folds;
        byId('current-folds-label').textContent = folds?.retainedOnly ? '当前保留的折叠块' : '折叠次数';
        byId('current-folds').textContent = Number.isSafeInteger(folds?.count) ? number.format(folds.count) : '—';
        showTokenEstimate('current-context', session?.tokensSaved);
        if (Number.isFinite(session?.tokensSaved)) {
            byId('current-context').textContent += ' tokens';
        }

        const net = session?.netSaved;
        byId('current-net').textContent = Number.isFinite(net)
            ? `${net < 0 ? '多用' : '少用'} ${readableTokens(net)} tokens`
            : '—';
        const usd = session?.savedUsd;
        byId('current-usd').textContent = Number.isFinite(usd)
            ? `${usd < 0 ? '多花' : '少花'}约 ${dollars.format(Math.abs(usd))} 美元`
            : '—';
        byId('current-estimate-note').textContent = session
            ? (Number.isFinite(net) ? '仅估算这条会话的多轮请求。订阅账单另算。' : '这条会话暂无完整节省估算。')
            : '';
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
        showCurrentSession(stats?.current);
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
        byId('stats-coverage-note').textContent = stats?.unresolvedDesktopCount > 0
            ? `按原始聊天 ID 去重。另有 ${number.format(stats.unresolvedDesktopCount)} 条记录无法核实归属，未计入。`
            : '按转发日志中的原始聊天 ID 去重。';

        if (!stats) {
            statsStatus.textContent = '代理统计暂不可用。';
            return;
        }

        if (!stats.measuredCount) {
            statsStatus.textContent = '代理尚未提供可计算净节省的 Codex Desktop 会话。';
            return;
        }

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
