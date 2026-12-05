// Smooth vertical-only price-scale auto-fit on order/position hover.
// Expands only the main right price scale via official IPriceScaleApi when an hovered order's TP/SL/DynSL
// lies outside the visible price range, and smoothly restores the user's prior scale on unhover.
(function () {
    'use strict';

    function getMainPriceScaleApi() {
        try {
            if (!window.tvWidget) return null;
            const chart = window.tvWidget.activeChart ? window.tvWidget.activeChart() : window.tvWidget.chart();
            if (!chart || typeof chart.getPanes !== 'function') return null;
            const pane = (chart.getPanes() || [])[0];
            if (!pane) return null;
            const psApi = (typeof pane.getMainSourcePriceScale === 'function' && pane.getMainSourcePriceScale())
                || (typeof pane.getRightPriceScales === 'function' && pane.getRightPriceScales()[0])
                || null;
            if (!psApi || typeof psApi.getVisiblePriceRange !== 'function' || typeof psApi.setVisiblePriceRange !== 'function') {
                return null;
            }
            if (typeof psApi.isLocked === 'function' && psApi.isLocked()) return null;
            const mode = typeof psApi.getMode === 'function' ? psApi.getMode() : 0;
            // Mode 2 = Percentage, Mode 3 = IndexedTo100 (TradingView ignores setVisiblePriceRange on both)
            if (mode === 2 || mode === 3) return null;
            const mainPw = chart._chartWidget && Array.isArray(chart._chartWidget._paneWidgets)
                ? chart._chartWidget._paneWidgets[0]
                : null;
            const canvas = mainPw && (typeof mainPw.canvas === 'function' ? mainPw.canvas() : mainPw._canvas);
            const h = (canvas && canvas.clientHeight > 0)
                ? canvas.clientHeight
                : ((pane._pane && pane._pane._size && Number(pane._pane._size.height)) || 480);
            return { psApi, paneHeight: h, isLog: mode === 1 };
        } catch (_) {
            return null;
        }
    }

    function collectOrderScalePrices(ui, ticket) {
        const prices = [];
        if (!ui || ticket == null || typeof ui._getAllChartGroupEntries !== 'function') return prices;
        const found = ui._getAllChartGroupEntries().find(([t]) => String(t) === String(ticket));
        const entry = found && found[1];
        if (!entry || entry.destroyed) return prices;

        const pushPx = (v) => {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) prices.push(n);
        };
        const posLike = entry.pos || (entry.ord && typeof ui._asPositionLikeForOrd === 'function' ? ui._asPositionLikeForOrd(entry.ord) : null);

        if (entry.posLine && typeof entry.posLine.getPrice === 'function') pushPx(entry.posLine.getPrice());
        if (entry.line && typeof entry.line.getPrice === 'function') pushPx(entry.line.getPrice());
        if (posLike) {
            pushPx(posLike.open_price);
            if (!entry.pendingTpCancel) pushPx(posLike.tp);
            if (!entry.pendingSlCancel) pushPx(posLike.sl);
        }
        if (entry.ord) pushPx(entry.ord.price);
        pushPx(entry.lastPrice);
        pushPx(entry.pendingTpPrice);
        pushPx(entry.pendingSlPrice);
        pushPx(entry.pendingDynSlPrice);

        if (entry.tpLine && typeof entry.tpLine.getPrice === 'function') pushPx(entry.tpLine.getPrice());
        if (entry.slLine && typeof entry.slLine.getPrice === 'function') pushPx(entry.slLine.getPrice());
        if (entry.dynSlLine && typeof entry.dynSlLine.getPrice === 'function') pushPx(entry.dynSlLine.getPrice());
        if (entry.projTpLine && typeof entry.projTpLine.getPrice === 'function') pushPx(entry.projTpLine.getPrice());
        if (entry.tpArmLine && typeof entry.tpArmLine.getPrice === 'function') pushPx(entry.tpArmLine.getPrice());
        if (entry.slArmLine && typeof entry.slArmLine.getPrice === 'function') pushPx(entry.slArmLine.getPrice());

        if (posLike && !posLike.isDraft) {
            if (!entry.pendingDynSlCancel && typeof ui._getDynamicSlRuleForPos === 'function') {
                const dynRule = ui._getDynamicSlRuleForPos(posLike);
                if (dynRule) pushPx(dynRule.trigger_price);
            }
            if (typeof ui._resolveStealthTriggerLineInfo === 'function') {
                const stTp = !entry.pendingTpCancel ? ui._resolveStealthTriggerLineInfo(posLike, 'tp') : null;
                if (stTp) pushPx(stTp.price);
                const stSl = !entry.pendingSlCancel ? ui._resolveStealthTriggerLineInfo(posLike, 'sl') : null;
                if (stSl) pushPx(stSl.price);
            }
        }
        return prices;
    }

    function computeExpandedPriceRange(baseRange, orderPrices, paneHeight, isLog) {
        if (!baseRange || !Number.isFinite(baseRange.from) || !Number.isFinite(baseRange.to) || !orderPrices || orderPrices.length === 0) {
            return null;
        }
        const inverted = baseRange.to < baseRange.from;
        const lo = Math.min(baseRange.from, baseRange.to);
        const hi = Math.max(baseRange.from, baseRange.to);
        if (!(hi > lo) || (isLog && lo <= 0)) return null;

        const toS = (v) => (isLog ? Math.log(v) : v);
        const fromS = (u) => (isLog ? Math.exp(u) : u);
        const uLo = toS(lo);
        const uHi = toS(hi);
        const uSpan = uHi - uLo;
        if (!(uSpan > 0)) return null;

        // Reserve ~30px top/bottom margin so 22px target pills + axis badges never clip at pane edges
        const padFrac = Math.min(0.11, Math.max(0.065, 30 / Math.max(240, paneHeight || 500)));
        const uPrices = orderPrices.map(toS).filter(Number.isFinite);
        if (uPrices.length === 0) return null;

        const uOrdMin = Math.min(...uPrices);
        const uOrdMax = Math.max(...uPrices);
        if (uOrdMin >= uLo + padFrac * uSpan && uOrdMax <= uHi - padFrac * uSpan) {
            return null;
        }

        // Fixed-point expansion: never crop existing visible candles, while ensuring both min & max keep padFrac headroom
        let a = uLo;
        let b = uHi;
        for (let i = 0; i < 10; i++) {
            const span = b - a;
            if (uOrdMin < a + padFrac * span) a = Math.min(a, uOrdMin - padFrac * span);
            if (uOrdMax > b - padFrac * span) b = Math.max(b, uOrdMax + padFrac * span);
        }
        const outLo = fromS(a);
        const outHi = fromS(b);
        if (!Number.isFinite(outLo) || !Number.isFinite(outHi) || !(outHi > outLo)) return null;
        return inverted ? { from: outHi, to: outLo } : { from: outLo, to: outHi };
    }

    function cancel(ui) {
        if (!ui || !ui._hoverScaleState) return;
        ui._hoverScaleState.animToken = (ui._hoverScaleState.animToken || 0) + 1;
        if (ui._hoverScaleState.animRaf != null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(ui._hoverScaleState.animRaf);
        }
        ui._hoverScaleState.animRaf = null;
    }

    function runAnim(ui, psApi, targetRange, isLog, opts) {
        const state = ui && ui._hoverScaleState;
        if (!state || !psApi || !targetRange) return;
        const cur = psApi.getVisiblePriceRange();
        if (!cur || !Number.isFinite(cur.from) || !Number.isFinite(cur.to)) return;

        cancel(ui);
        const token = ++state.animToken;
        const startFrom = cur.from;
        const startTo = cur.to;
        const toS = (v) => (isLog ? Math.log(v) : v);
        const fromS = (u) => (isLog ? Math.exp(u) : u);
        const uStartF = toS(startFrom);
        const uStartT = toS(startTo);
        const uEndF = toS(targetRange.from);
        const uEndT = toS(targetRange.to);
        if (!Number.isFinite(uStartF) || !Number.isFinite(uStartT) || !Number.isFinite(uEndF) || !Number.isFinite(uEndT)) return;

        const spanDiff = Math.max(Math.abs(uEndF - uStartF), Math.abs(uEndT - uStartT));
        const curSpan = Math.abs(uStartT - uStartF) || 1;
        if (spanDiff / curSpan < 0.002) {
            psApi.setVisiblePriceRange({ from: targetRange.from, to: targetRange.to });
            if (opts && opts.restoreAutoScale && typeof psApi.setAutoScale === 'function') psApi.setAutoScale(true);
            if (opts && typeof opts.onDone === 'function') opts.onDone();
            if (typeof ui._layoutOverlappingChartLines === 'function') ui._layoutOverlappingChartLines();
            return;
        }

        const durationMs = (opts && opts.durationMs) || 240;
        const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

        const step = () => {
            if (!ui._hoverScaleState || ui._hoverScaleState.animToken !== token || ui._hoverScaleState.userModifiedScale) return;
            const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            const rawT = Math.min(1, Math.max(0, (now - t0) / durationMs));
            const ease = 1 - Math.pow(1 - rawT, 3);
            const f = rawT >= 1 ? targetRange.from : fromS(uStartF + (uEndF - uStartF) * ease);
            const t = rawT >= 1 ? targetRange.to : fromS(uStartT + (uEndT - uStartT) * ease);
            if (Number.isFinite(f) && Number.isFinite(t)) {
                psApi.setVisiblePriceRange({ from: f, to: t });
            }
            if (rawT < 1) {
                ui._hoverScaleState.animRaf = requestAnimationFrame(step);
            } else {
                ui._hoverScaleState.animRaf = null;
                if (opts && opts.restoreAutoScale && typeof psApi.setAutoScale === 'function') {
                    psApi.setAutoScale(true);
                }
                if (opts && typeof opts.onDone === 'function') opts.onDone();
                requestAnimationFrame(() => {
                    if (ui._hoveredOrderTicket != null && typeof ui._renderOrderGroupBracket === 'function') {
                        ui._renderOrderGroupBracket(null, ui._hoveredOrderTicket);
                    }
                    if (typeof ui._layoutOverlappingChartLines === 'function') {
                        ui._layoutOverlappingChartLines();
                    }
                });
            }
        };

        state.animRaf = requestAnimationFrame(step);
    }

    function sync(ui, ticketOrNull, hoverOrigRect) {
        if (!ui) return;
        const st = ui._hoverScaleState;
        if (st && st.symbol !== ui.currentSymbol) {
            cancel(ui);
            ui._hoverScaleState = null;
        }
        const psCtx = getMainPriceScaleApi();
        if (!psCtx) return;

        if (ticketOrNull == null) {
            if (!ui._hoverScaleState || !ui._hoverScaleState.isExpanded || ui._hoverScaleState.userModifiedScale) {
                cancel(ui);
                ui._hoverScaleState = null;
                return;
            }
            const restoreState = ui._hoverScaleState;
            restoreState.hoverOrigRect = null;
            runAnim(ui, psCtx.psApi, { from: restoreState.baselineFrom, to: restoreState.baselineTo }, psCtx.isLog, {
                durationMs: 220,
                restoreAutoScale: Boolean(restoreState.baselineAutoScale),
                onDone: () => {
                    if (ui._hoverScaleState === restoreState) ui._hoverScaleState = null;
                },
            });
            return;
        }

        if (ui._hoverScaleState && ui._hoverScaleState.userModifiedScale) return;
        if (!ui._hoverScaleState) {
            const cur = psCtx.psApi.getVisiblePriceRange();
            if (!cur || !Number.isFinite(cur.from) || !Number.isFinite(cur.to)) return;
            const autoScale = typeof psCtx.psApi.isAutoScale === 'function' ? Boolean(psCtx.psApi.isAutoScale()) : true;
            ui._hoverScaleState = {
                symbol: ui.currentSymbol,
                ticket: String(ticketOrNull),
                baselineFrom: cur.from,
                baselineTo: cur.to,
                baselineAutoScale: autoScale,
                isExpanded: false,
                animRaf: null,
                animToken: 0,
                userModifiedScale: false,
                hoverOrigRect: null,
            };
        }

        const curState = ui._hoverScaleState;
        curState.ticket = String(ticketOrNull);
        if (hoverOrigRect && (!curState.hoverOrigRect || !curState.isExpanded)) {
            curState.hoverOrigRect = hoverOrigRect;
        }

        const prices = collectOrderScalePrices(ui, ticketOrNull);
        const target = computeExpandedPriceRange(
            { from: curState.baselineFrom, to: curState.baselineTo },
            prices,
            psCtx.paneHeight,
            psCtx.isLog
        );

        if (!target) {
            if (curState.isExpanded) {
                curState.hoverOrigRect = null;
                runAnim(ui, psCtx.psApi, { from: curState.baselineFrom, to: curState.baselineTo }, psCtx.isLog, {
                    durationMs: 220,
                    restoreAutoScale: Boolean(curState.baselineAutoScale),
                    onDone: () => {
                        if (ui._hoverScaleState === curState) ui._hoverScaleState = null;
                    },
                });
            } else {
                ui._hoverScaleState = null;
            }
            return;
        }

        curState.isExpanded = true;
        runAnim(ui, psCtx.psApi, target, psCtx.isLog, {
            durationMs: 240,
            restoreAutoScale: false,
        });
    }

    function markUserOverride(ui) {
        if (!ui || !ui._hoverScaleState) return;
        ui._hoverScaleState.userModifiedScale = true;
        cancel(ui);
    }

    function onDrawFrame(ui, lineAdapter) {
        if (!ui || !lineAdapter || !ui._hoverScaleState || ui._hoverScaleState.animRaf == null || ui._bracketMicrotaskPending) return;
        const hoverT = typeof ui._getIsolateOrderTicket === 'function' ? ui._getIsolateOrderTicket() : ui._hoveredOrderTicket;
        if (hoverT != null && String(lineAdapter._tvGroupTicket) === String(hoverT)) {
            ui._bracketMicrotaskPending = true;
            queueMicrotask(() => {
                ui._bracketMicrotaskPending = false;
                if (typeof ui._renderOrderGroupBracket === 'function') {
                    ui._renderOrderGroupBracket(null, hoverT);
                }
            });
        }
    }

    window.TVHoverPriceScale = {
        sync,
        cancel,
        markUserOverride,
        onDrawFrame,
        computeExpandedPriceRange,
    };
})();
