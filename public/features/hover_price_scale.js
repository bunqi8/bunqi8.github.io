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

    function hasActiveInteractionLock(ui) {
        if (!ui) return false;
        return Boolean(
            ui._isDraggingTargetLine
            || ui._mouseIsDownInChart
            || (ui._posDragSession && ui._posDragSession.activated)
            || ui._pendingTargetConfirm
        );
    }

    function isInOrderCorridor(ui, ticket, localX, localY) {
        if (!ui || ticket == null || typeof ui._getAllChartGroupEntries !== 'function' || typeof ui._getLineCanvasHitMetrics !== 'function') {
            return false;
        }
        const found = ui._getAllChartGroupEntries().find(([t]) => String(t) === String(ticket));
        const data = found && found[1];
        if (!data || data.destroyed) return false;
        const isLeft = Boolean(data.isPendingOrderData);
        const adapters = [data.posLine, data.line, data.tpLine, data.slLine, data.dynSlLine, data.projTpLine, data.tpArmLine, data.slArmLine];
        let minTop = Infinity;
        let maxBottom = -Infinity;
        let minLeft = Infinity;
        let maxRight = -Infinity;
        let paneW = 0;
        let count = 0;

        for (const a of adapters) {
            if (!a) continue;
            const m = ui._getLineCanvasHitMetrics(a);
            const c = m && m.cache;
            if (!c || !Number.isFinite(c.top) || !Number.isFinite(c.bottom) || !Number.isFinite(c.left) || !Number.isFinite(c.right)) continue;
            count++;
            if (c.top < minTop) minTop = c.top;
            if (c.bottom > maxBottom) maxBottom = c.bottom;
            if (c.left < minLeft) minLeft = c.left;
            if (c.right > maxRight) maxRight = c.right;
            if (m.pane && typeof m.pane.width === 'function' && Number.isFinite(m.pane.width())) {
                paneW = Math.max(paneW, Number(m.pane.width()));
            }
        }
        if (count === 0) return false;
        if (!(paneW > 0)) paneW = Math.max(820, maxRight + 32);

        const isExpanded = Boolean(ui._hoverScaleState && ui._hoverScaleState.isExpanded);
        const padX = isExpanded ? 240 : 64;
        const padY = isExpanded ? 48 : 36;
        const corrLeft = isLeft ? 0 : Math.max(0, minLeft - padX);
        const corrRight = isLeft ? Math.min(paneW, maxRight + padX) : paneW;
        return localX >= corrLeft && localX <= corrRight && localY >= (minTop - padY) && localY <= (maxBottom + padY);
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
            if (hasActiveInteractionLock(ui)) return;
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

        if (ui._isDraggingTargetLine || (ui._posDragSession && ui._posDragSession.activated)) return;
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

    function setCardSqueezeTier(ui, adapter, tier) {
        if (!adapter) return false;
        const nextTier = Math.max(0, Math.min(2, Number(tier) || 0));
        const curTier = Number(adapter._tvSqueezeTier || 0);
        if (!adapter._tvCompactTarget && adapter._tvOrigBodyFont === undefined) {
            try {
                adapter._tvOrigBodyFont = typeof adapter.getBodyFont === 'function' ? (adapter.getBodyFont() || 'bold 11px Verdana') : 'bold 11px Verdana';
                adapter._tvOrigQtyFont = typeof adapter.getQuantityFont === 'function' ? (adapter.getQuantityFont() || 'bold 11px Verdana') : 'bold 11px Verdana';
            } catch (_) {
                adapter._tvOrigBodyFont = 'bold 11px Verdana';
                adapter._tvOrigQtyFont = 'bold 11px Verdana';
            }
        }
        if (curTier === nextTier) return false;
        adapter._tvSqueezeTier = nextTier;
        const isCmp = Boolean(adapter._tvCompactTarget);
        // Never shrink font below crisp 9px Verdana; compacting height & padding reduces card box size while preserving readability
        const font = isCmp
            ? 'bold 9px Verdana'
            : (nextTier >= 1 ? 'bold 9px Verdana' : (adapter._tvOrigBodyFont || 'bold 11px Verdana'));
        const qFont = isCmp ? 'bold 9px Verdana' : (nextTier >= 1 ? 'bold 9px Verdana' : (adapter._tvOrigQtyFont || font));
        try {
            if (typeof adapter.setBodyFont === 'function') adapter.setBodyFont(font);
            if (typeof adapter.setQuantityFont === 'function') adapter.setQuantityFont(qFont);
        } catch (_) {}
        if (ui && typeof ui._forceLineRedraw === 'function') ui._forceLineRedraw(adapter);
        return true;
    }

    function layoutOverlappingChartLines(ui) {
        if (!ui || typeof ui._getAllChartGroupEntries !== 'function') return;
        const allEntries = ui._getAllChartGroupEntries();
        if (allEntries.length === 0) return;
        if (ui._mouseIsDownInChart || ui._isDraggingTargetLine || (ui._posDragSession && ui._posDragSession.activated) || ui._pendingTargetConfirm) return;
        try {
            const restoreAdapterLayout = (adapter, data) => {
                if (!adapter || !adapter._tvStaggerApplied || !adapter._tvBaseLineLoc || typeof adapter.setLineLength !== 'function') return false;
                if (data && adapter === data.projTpLine && data.lastProjTpSameAsTrig) return false;
                adapter.setLineLength(adapter._tvBaseLineLoc.len, adapter._tvBaseLineLoc.unit);
                adapter._tvStaggerApplied = false;
                ui._forceLineRedraw(adapter);
                return true;
            };

            const isolateTarget = ui._getIsolateOrderTicket();
            const visibleEntries = isolateTarget != null
                ? allEntries.filter(([t, d]) => String(t) === String(isolateTarget) || ui._isDraftGroupEntry(d))
                : allEntries;

            let layoutChanged = false;
            const ensureBaseLoc = (adapter, isLeftSide) => {
                if (!adapter || adapter._tvBaseLineLoc) return;
                adapter._tvBaseLineLoc = isLeftSide
                    ? { len: -16, unit: 'pixel', leftDist: 16, isLeft: true }
                    : { len: 16, unit: 'pixel', rightDist: 16, isLeft: false };
            };

            const roleRank = { pos: 0, tp: 1, sl: 2, dyn: 3, proj_tp: 4 };
            const isSingleOrderHover = isolateTarget != null;
            const layoutSide = (sideItems, isLeftSide) => {
                if (sideItems.length === 0) return;
                if (isSingleOrderHover) {
                    // Single hovered/focused order hides all other orders — show its cards at full normal size
                    for (const it of sideItems) {
                        const prevTier = Number(it.adapter._tvSqueezeTier || 0);
                        if (setCardSqueezeTier(ui, it.adapter, 0)) layoutChanged = true;
                        const isCmp = Boolean(it.adapter._tvCompactTarget);
                        it.h = isCmp ? 16 : 22;
                        if (prevTier !== 0) {
                            it.width = Math.max(50, Math.round(it.width * 1.18));
                        }
                    }
                } else {
                    const byY = [...sideItems].sort((a, b) => a.y - b.y);
                    for (let i = 0; i < byY.length; i++) {
                        const it = byY[i];
                        let minDy = Infinity;
                        let clusterCnt = 0;
                        for (let j = 0; j < byY.length; j++) {
                            if (i === j) continue;
                            const dy = Math.abs(byY[j].y - it.y);
                            if (dy < minDy) minDy = dy;
                            if (dy <= 22) clusterCnt++;
                        }
                        const tier = (minDy < 15 || clusterCnt >= 3) ? 2 : ((minDy <= 23 || clusterCnt >= 1) ? 1 : 0);
                        const prevTier = Number(it.adapter._tvSqueezeTier || 0);
                        if (setCardSqueezeTier(ui, it.adapter, tier)) layoutChanged = true;
                        const isCmp = Boolean(it.adapter._tvCompactTarget);
                        it.h = tier >= 2 ? 14 : (tier === 1 ? 15 : (isCmp ? 16 : 22));
                        if (prevTier !== tier) {
                            const scale = tier >= 2 ? (prevTier === 0 ? 0.78 : 0.92) : (tier === 1 ? (prevTier === 0 ? 0.84 : 1.08) : 1.18);
                            it.width = Math.max(44, Math.round(it.width * scale));
                        }
                    }
                }

                if (sideItems.length <= 1) {
                    for (const it of sideItems) {
                        if (restoreAdapterLayout(it.adapter, it.data)) layoutChanged = true;
                    }
                    return;
                }

                // Order-focused layout: Entry cards (pos on right, pending Entry on left) ALWAYS claim edge lane first;
                // TP / SL / Dyn SL fit in any open edge slot or step inward cleanly around Entries without cascading into Lane 3.
                sideItems.sort((a, b) => {
                    const ra = roleRank[a.role] ?? 9;
                    const rb = roleRank[b.role] ?? 9;
                    if ((ra === 0) !== (rb === 0)) return ra === 0 ? -1 : 1;
                    if (Math.abs(a.y - b.y) > 2) return a.y - b.y;
                    const otA = Number((a.pos && a.pos.open_time) || 0);
                    const otB = Number((b.pos && b.pos.open_time) || 0);
                    if (otA !== otB) return otB - otA;
                    if (String(a.ticket) !== String(b.ticket)) return Number(b.ticket) - Number(a.ticket);
                    return ra - rb;
                });

                const placed = [];
                const vertOverlap = (a, b) => Math.abs(a.y - b.y) < ((a.h + b.h) * 0.5 + 2);
                for (const it of sideItems) {
                    const isEntry = (roleRank[it.role] ?? 9) === 0;
                    const gap = (it.adapter._tvSqueezeTier || 0) >= 1 ? 5 : 7;
                    const peers = placed.filter(p => vertOverlap(p, it));

                    if (isLeftSide) {
                        const maxLeftDist = Math.max(16, it.paneW - it.width - 16);
                        const overlapsLeft = (candLeft) => {
                            const clampedLeft = Math.min(Math.max(12, candLeft), Math.max(12, it.paneW - it.width - 12));
                            const candRight = clampedLeft + it.width;
                            return peers.some(p => !(candRight <= p.left - gap || clampedLeft >= p.right + gap));
                        };
                        if (peers.length === 0 || !overlapsLeft(it.natDist)) {
                            if (restoreAdapterLayout(it.adapter, it.data)) layoutChanged = true;
                            placed.push({ y: it.y, h: it.h, isEntry, left: it.natDist, right: it.natDist + it.width });
                            continue;
                        }
                        const cands = [it.natDist, ...peers.map(p => p.right + gap)]
                            .filter(c => c >= it.natDist - 0.5)
                            .sort((a, b) => a - b);
                        let chosenLeft = null;
                        for (const cLeft of cands) {
                            const clamped = Math.round(Math.max(16, Math.min(maxLeftDist, cLeft)));
                            if (!overlapsLeft(clamped)) { chosenLeft = clamped; break; }
                        }
                        if (chosenLeft === null) chosenLeft = Math.round(Math.max(16, Math.min(maxLeftDist, cands[0] || it.natDist)));
                        const targetLen = -chosenLeft;
                        const curLen = typeof it.adapter.getLineLength === 'function' ? it.adapter.getLineLength() : null;
                        const curUnit = typeof it.adapter.getLineLengthUnit === 'function' ? it.adapter.getLineLengthUnit() : null;
                        if (curUnit !== 'pixel' || Math.abs(Number(curLen) - targetLen) > 2) {
                            it.adapter.setLineLength(targetLen, 'pixel');
                            it.adapter._tvStaggerApplied = true;
                            ui._forceLineRedraw(it.adapter);
                            layoutChanged = true;
                        }
                        placed.push({ y: it.y, h: it.h, isEntry, left: chosenLeft, right: chosenLeft + it.width });
                        continue;
                    }

                    const maxRightDist = Math.max(16, it.paneW - it.width - 16);
                    const overlapsRight = (candDist) => {
                        const candRight = it.paneW - Math.min(it.paneW - it.width, candDist);
                        const candLeft = candRight - it.width;
                        return peers.some(p => !(candRight <= p.left - gap || candLeft >= p.right + gap));
                    };
                    if (peers.length === 0 || !overlapsRight(it.natDist)) {
                        if (restoreAdapterLayout(it.adapter, it.data)) layoutChanged = true;
                        const natRight = it.paneW - Math.min(it.paneW - it.width, it.natDist);
                        placed.push({ y: it.y, h: it.h, isEntry, left: natRight - it.width, right: natRight });
                        continue;
                    }
                    const cands = [it.natDist, ...peers.map(p => (it.paneW - p.left) + gap)]
                        .filter(c => c >= it.natDist - 0.5)
                        .sort((a, b) => a - b);
                    let chosenDist = null;
                    for (const cDist of cands) {
                        const clamped = Math.round(Math.max(16, Math.min(maxRightDist, cDist)));
                        if (!overlapsRight(clamped)) { chosenDist = clamped; break; }
                    }
                    if (chosenDist === null) chosenDist = Math.round(Math.max(16, Math.min(maxRightDist, cands[0] || it.natDist)));
                    const curLen = typeof it.adapter.getLineLength === 'function' ? it.adapter.getLineLength() : null;
                    const curUnit = typeof it.adapter.getLineLengthUnit === 'function' ? it.adapter.getLineLengthUnit() : null;
                    if (curUnit !== 'pixel' || Math.abs(Number(curLen) - chosenDist) > 2) {
                        it.adapter.setLineLength(chosenDist, 'pixel');
                        it.adapter._tvStaggerApplied = true;
                        ui._forceLineRedraw(it.adapter);
                        layoutChanged = true;
                    }
                    const finalRight = it.paneW - Math.min(it.paneW - it.width, chosenDist);
                    placed.push({ y: it.y, h: it.h, isEntry, left: finalRight - it.width, right: finalRight });
                }
            };

            const rightItems = [];
            const leftItems = [];
            let tierChanged = false;
            const layoutSideTracked = (items, isLeft) => {
                const prevMap = new Map(items.map(it => [it.adapter, Number(it.adapter._tvSqueezeTier || 0)]));
                layoutSide(items, isLeft);
                for (const it of items) {
                    if (Number(it.adapter._tvSqueezeTier || 0) !== prevMap.get(it.adapter)) tierChanged = true;
                }
            };
            for (const [ticket, data] of visibleEntries) {
                if (!data || data.destroyed) continue;
                const isLeftSide = Boolean(data.isPendingOrderData);
                const entryAdapter = data.posLine || data.line;
                const entryPos = data.pos || (data.ord ? ui._asPositionLikeForOrd(data.ord) : null);
                // Note: tpArmLine / slArmLine keep their dedicated 36% offset and must NEVER displace tpLine/slLine on hover
                for (const [role, adapter] of [['pos', entryAdapter], ['tp', data.tpLine], ['sl', data.slLine], ['dyn', data.dynSlLine], ['proj_tp', data.projTpLine]]) {
                    if (!adapter || typeof adapter.setLineLength !== 'function') continue;
                    if (!adapter._tvOrderRendererPatched) {
                        ui._patchLineOrderIdCanvasRenderer(adapter, ticket);
                    }
                    ensureBaseLoc(adapter, isLeftSide);
                    const m = ui._getLineCanvasHitMetrics(adapter);
                    if (!m || !Number.isFinite(m.y)) continue;
                    const c = m.cache;
                    if (!c || !Number.isFinite(c.left) || !Number.isFinite(c.right)) continue;
                    const width = Math.max(44, Math.round(c.right - c.left));
                    const paneW = (m.pane && typeof m.pane.width === 'function' && Number.isFinite(m.pane.width()))
                        ? Number(m.pane.width())
                        : Math.max(820, Math.round(c.right * 1.9));
                    const natDist = isLeftSide ? (adapter._tvBaseLineLoc.leftDist || 16) : (adapter._tvBaseLineLoc.rightDist || 16);
                    const item = { ticket, pos: entryPos, data, role, adapter, y: m.y, width, paneW, natDist };
                    if (isLeftSide) leftItems.push(item);
                    else rightItems.push(item);
                }
            }
            layoutSideTracked(rightItems, false);
            layoutSideTracked(leftItems, true);
            if (layoutChanged) {
                requestAnimationFrame(() => ui._refreshOrderGroupHighlight());
                if (tierChanged && !ui._tvTierRelayoutQueued) {
                    ui._tvTierRelayoutQueued = true;
                    setTimeout(() => {
                        ui._tvTierRelayoutQueued = false;
                        layoutOverlappingChartLines(ui);
                    }, 40);
                }
            }
        } catch (_) {}
    }

    window.TVHoverPriceScale = {
        sync,
        cancel,
        markUserOverride,
        onDrawFrame,
        isInOrderCorridor,
        hasActiveInteractionLock,
        setCardSqueezeTier,
        layoutOverlappingChartLines,
        computeExpandedPriceRange,
    };
})();
