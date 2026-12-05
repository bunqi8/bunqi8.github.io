/**
 * Multi-Broker Separated Accounts & Zero-Lag Real-Time Orders Panel
 *
 * Key optimizations:
 *  - Structural render runs ONLY when tab/account/subtab/filter or row-ticket list changes
 *    (zero innerHTML thrashing on ticks -> instant tab clicks & smooth scrolling)
 *  - In-place DOM cell patching driven directly by TradeUI._syncLiveAccountBalanceElements
 *    at 60fps chart tick speed (no dead window events or polling lag)
 *  - Live balance & floating PnL of the active MT5 account stream straight onto the MT5 tab button
 */
(function (window) {
    'use strict';

    if (window.TVBrokerPanel) return;

    function escHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function fmtNum(v, dec = 2) {
        const n = Number(v);
        if (!Number.isFinite(n)) return '—';
        return n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
    }

    function fmtSignedMoney(v, sym = '$') {
        const n = Number(v || 0);
        const sign = n > 0.004 ? '+' : (n < -0.004 ? '−' : '');
        return `${sign}${sym}${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }

    function fmtTimeCell(raw) {
        if (raw == null || raw === '') return '—';
        const num = Number(raw);
        if (Number.isFinite(num) && num > 1e9) {
            const ms = num < 1e12 ? num * 1000 : num;
            const d = new Date(ms);
            if (!isNaN(d.getTime())) {
                return d.toLocaleString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit'
                });
            }
        }
        return String(raw);
    }

    function cleanSymName(raw) {
        return String(raw || '').split(':').pop().trim().toUpperCase();
    }

    class MultiBrokerPanel {
        constructor() {
            this.slots = new Map();
            this.structSigByBroker = new Map();
            this.activeBroker = 'mt5';
            this.subTabs = {
                mt5: 'positions',
                fyers: 'positions',
                paper: 'positions'
            };
            this.inspectedMt5AccountId = null;
            this.symbolFilter = '';
            this.historyCache = new Map();
            this._pendingRefreshRaf = null;

            this.injectStyles();
            this.bindLiveListeners();
        }

        getTheme() {
            const tradeUI = window.TradeUIInstance;
            if (tradeUI && typeof tradeUI.getTheme === 'function') {
                try {
                    const t = tradeUI.getTheme();
                    return {
                        isDark: Boolean(t.isDark),
                        bg: t.panelBg || (t.isDark ? '#131722' : '#ffffff'),
                        subBg: t.isDark ? '#181c27' : '#f8fafc',
                        pillBg: t.isDark ? '#242936' : '#f1f5f9',
                        text: t.text || (t.isDark ? '#d1d4dc' : '#131722'),
                        muted: t.textMuted || (t.isDark ? '#868993' : '#64748b'),
                        border: t.border || (t.isDark ? '#2a2e39' : '#e2e8f0'),
                        accent: '#2962ff'
                    };
                } catch (_) {}
            }
            const isDark = document.documentElement.classList.contains('theme-dark');
            return {
                isDark,
                bg: isDark ? '#131722' : '#ffffff',
                subBg: isDark ? '#181c27' : '#f8fafc',
                pillBg: isDark ? '#242936' : '#f1f5f9',
                text: isDark ? '#d1d4dc' : '#131722',
                muted: isDark ? '#868993' : '#64748b',
                border: isDark ? '#2a2e39' : '#e2e8f0',
                accent: '#2962ff'
            };
        }

        injectStyles() {
            if (document.getElementById('tv-broker-panel-styles')) return;
            const style = document.createElement('style');
            style.id = 'tv-broker-panel-styles';
            style.textContent = `
                .tv-bp-wrap {
                    display: flex;
                    flex-direction: column;
                    width: 100%;
                    height: 100%;
                    min-height: 0;
                    min-width: 0;
                    box-sizing: border-box;
                    font-family: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', Roboto, sans-serif;
                    font-size: 12px;
                }
                .tv-bp-header {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    gap: 10px;
                    padding: 7px 14px;
                    flex-wrap: wrap;
                    flex-shrink: 0;
                    box-sizing: border-box;
                }
                .tv-bp-acc-group {
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    flex-wrap: wrap;
                }
                .tv-bp-select-wrap {
                    display: inline-flex;
                    align-items: center;
                    gap: 6px;
                    height: 28px;
                    padding: 0 8px;
                    border-radius: 6px;
                    border: 1px solid #cbd5e1;
                    font-weight: 600;
                }
                .tv-bp-select {
                    border: none;
                    outline: none;
                    background: transparent;
                    font-size: 12px;
                    font-weight: 700;
                    cursor: pointer;
                    max-width: 240px;
                }
                .tv-bp-btn {
                    display: inline-flex;
                    align-items: center;
                    gap: 4px;
                    height: 26px;
                    padding: 0 9px;
                    border-radius: 5px;
                    font-size: 11px;
                    font-weight: 600;
                    cursor: pointer;
                    border: 1px solid transparent;
                    white-space: nowrap;
                }
                .tv-bp-kpis {
                    display: flex;
                    align-items: center;
                    gap: 16px;
                    flex-wrap: wrap;
                }
                .tv-bp-kpi {
                    display: flex;
                    flex-direction: column;
                    gap: 1px;
                }
                .tv-bp-kpi-lbl {
                    font-size: 10px;
                    font-weight: 500;
                    line-height: 1.1;
                }
                .tv-bp-kpi-val {
                    font-size: 12px;
                    font-weight: 700;
                    font-variant-numeric: tabular-nums;
                    line-height: 1.2;
                }
                .tv-bp-subbar {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    gap: 10px;
                    padding: 5px 14px;
                    flex-shrink: 0;
                    overflow-x: auto;
                    scrollbar-width: none;
                }
                .tv-bp-subbar::-webkit-scrollbar { display: none; }
                .tv-bp-subtabs {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                }
                .tv-bp-subtab {
                    padding: 4px 10px;
                    border-radius: 14px;
                    border: none;
                    font-size: 11px;
                    font-weight: 600;
                    cursor: pointer;
                    white-space: nowrap;
                }
                .tv-bp-body {
                    flex: 1 1 0%;
                    min-height: 0;
                    min-width: 0;
                    overflow: auto;
                    overscroll-behavior: contain;
                }
                .tv-bp-table {
                    width: 100%;
                    border-collapse: collapse;
                    text-align: left;
                    font-size: 12px;
                    white-space: nowrap;
                }
                .tv-bp-table th {
                    position: sticky;
                    top: 0;
                    z-index: 2;
                    padding: 7px 12px;
                    font-size: 11px;
                    font-weight: 600;
                }
                .tv-bp-table td {
                    padding: 6px 12px;
                    font-variant-numeric: tabular-nums;
                }
                .tv-bp-table tbody tr:hover {
                    background: rgba(100, 116, 139, 0.06);
                }
                .tv-bp-pill {
                    display: inline-flex;
                    align-items: center;
                    padding: 2px 7px;
                    border-radius: 4px;
                    font-size: 10.5px;
                    font-weight: 700;
                }
                .tv-bp-icon-btn {
                    background: transparent;
                    border: 1px solid transparent;
                    border-radius: 4px;
                    padding: 3px 6px;
                    cursor: pointer;
                    font-size: 11.5px;
                    font-weight: 600;
                }
                .tv-bp-icon-btn:hover {
                    background: rgba(100, 116, 139, 0.14);
                }
            `;
            document.head.appendChild(style);
        }

        mount(brokerKey, slotEl) {
            if (!slotEl) return;
            this.activeBroker = brokerKey;
            this.slots.set(brokerKey, slotEl);
            this.renderOrPatch(brokerKey, true);
            this.syncBadgesToDock();
        }

        unmount(brokerKey) {
            if (this.activeBroker === brokerKey) {
                this.activeBroker = null;
            }
        }

        getMt5Accounts() {
            const api = window.MT5API;
            return (api && Array.isArray(api.accounts)) ? api.accounts : [];
        }

        getTargetMt5Account() {
            const api = window.MT5API;
            const accs = this.getMt5Accounts();
            if (!accs.length) return null;
            const activeId = api && api.activeAccountId ? String(api.activeAccountId) : '';
            if (this.inspectedMt5AccountId) {
                const found = accs.find((a) => String(a.id) === String(this.inspectedMt5AccountId));
                if (found) return found;
            }
            return accs.find((a) => String(a.id) === activeId) || (api && api.getActiveAccount && api.getActiveAccount()) || accs[0];
        }

        estimateMt5PosLivePnl(pos) {
            const carry = Number(pos.swap || 0) + Number(pos.commission || 0);
            const ui = window.TradeUIInstance;
            if (ui && typeof ui._estimatePositionPnlAtPrice === 'function') {
                const chartSym = cleanSymName(ui.currentSymbol);
                const pSym = cleanSymName(pos.symbol);
                if (chartSym && pSym === chartSym) {
                    const isBuy = String(pos.type || 'BUY').toUpperCase() === 'BUY';
                    const livePx = (isBuy ? Number(ui.currentBid || 0) : Number(ui.currentAsk || 0)) || Number(ui.currentLivePrice || 0);
                    if (livePx > 0) {
                        return {
                            pnl: ui._estimatePositionPnlAtPrice(pos, livePx) + carry,
                            livePx
                        };
                    }
                }
            }
            return {
                pnl: Number(pos.profit || 0) + carry,
                livePx: Number(pos.current_price || pos.price_current || pos.open_price || 0)
            };
        }

        getMt5AccountMetrics(acc) {
            if (!acc) {
                return {
                    positions: [], orders: [], history: [],
                    balance: 0, equity: 0, unrealizedPnl: 0,
                    margin: 0, freeMargin: 0, marginPct: 100, currencySym: '$'
                };
            }
            const positions = Array.isArray(acc.positions) ? acc.positions : [];
            const orders = Array.isArray(acc.orders)
                ? acc.orders
                : ((window.MT5API && String(window.MT5API.activeAccountId) === String(acc.id) && Array.isArray(window.MT5API.orders))
                    ? window.MT5API.orders
                    : []);
            const history = this.historyCache.get(String(acc.id)) || (Array.isArray(acc.history) ? acc.history : []);

            let unrealizedPnl = 0;
            for (let i = 0; i < positions.length; i++) {
                unrealizedPnl += this.estimateMt5PosLivePnl(positions[i]).pnl;
            }

            const balance = Number(acc.balance || 0);
            const serverEq = acc.equity != null ? Number(acc.equity) : balance;
            const equity = positions.length > 0 ? (balance + unrealizedPnl) : serverEq;
            const margin = Number(acc.margin || 0);
            const freeMargin = acc.margin_free != null ? Number(acc.margin_free) : Math.max(0, equity - margin);
            const marginPct = margin > 0 ? (equity / margin) * 100 : (equity > 0 ? 100 : 0);
            const currencySym = String(acc.currency || 'USD').toUpperCase() === 'INR' ? '₹' : '$';

            return { positions, orders, history, balance, equity, unrealizedPnl, margin, freeMargin, marginPct, currencySym };
        }

        getBrokerSnapshot(brokerKey) {
            if (brokerKey === 'mt5') {
                const api = window.MT5API;
                const accs = this.getMt5Accounts();
                const target = this.getTargetMt5Account();
                const activeId = api && api.activeAccountId ? String(api.activeAccountId) : (target ? String(target.id) : '');
                const m = this.getMt5AccountMetrics(target);
                return {
                    brokerKey: 'mt5',
                    connected: Boolean(api && api.isConnected && accs.length > 0),
                    accounts: accs,
                    targetAccount: target,
                    activeAccountId: activeId,
                    isInspectingOther: Boolean(target && activeId && String(target.id) !== activeId),
                    ...m
                };
            }

            if (brokerKey === 'fyers') {
                const fApi = window.FyersAPI;
                const accs = (fApi && typeof fApi.getAccounts === 'function') ? fApi.getAccounts() : [];
                const active = (fApi && typeof fApi.getActiveAccount === 'function') ? fApi.getActiveAccount() : null;
                const expired = Boolean(!active || (fApi && typeof fApi.isAccountExpired === 'function' && fApi.isAccountExpired(active)));
                return {
                    brokerKey: 'fyers',
                    connected: Boolean(active && !expired),
                    accounts: accs,
                    targetAccount: active,
                    activeAccountId: active ? String(active.id || active.fy_id) : '',
                    isInspectingOther: false,
                    positions: [], orders: [], history: [],
                    balance: 0, equity: 0, unrealizedPnl: 0, margin: 0, freeMargin: 0, marginPct: 100, currencySym: '₹'
                };
            }

            const pt = window.PaperTrading;
            const summary = (pt && typeof pt.getAccountSummary === 'function') ? pt.getAccountSummary() : {
                balance: 100000, equity: 100000, floatingPnl: 0, usedMargin: 0, freeMargin: 100000, currency: 'USD'
            };
            const positions = (pt && typeof pt.getPositions === 'function') ? pt.getPositions() : [];
            const orders = (pt && typeof pt.getOrders === 'function') ? pt.getOrders() : [];
            const history = (pt && typeof pt.getHistory === 'function') ? pt.getHistory() : [];
            const unrealizedPnl = positions.reduce((s, p) => s + Number(p.profit || 0), 0);
            const balance = Number(summary.balance || 0);
            const equity = positions.length > 0 ? (balance + unrealizedPnl) : Number(summary.equity || balance);
            const margin = Number(summary.usedMargin || 0);
            const freeMargin = Number(summary.freeMargin != null ? summary.freeMargin : Math.max(0, equity - margin));
            return {
                brokerKey: 'paper',
                connected: true,
                accounts: [{ id: 'paper_default', nickname: 'Paper Simulator', balance, equity, currency: summary.currency || 'USD', connected: true }],
                targetAccount: { id: 'paper_default', nickname: 'Paper Simulator', currency: summary.currency || 'USD' },
                activeAccountId: 'paper_default',
                isInspectingOther: false,
                positions, orders, history,
                balance, equity, unrealizedPnl, margin, freeMargin,
                marginPct: margin > 0 ? (equity / margin) * 100 : 100,
                currencySym: summary.currency === 'INR' ? '₹' : '$'
            };
        }

        /**
         * Updates the live account balance/PnL right on the MT5 bottom tab + any visible cells in-place.
         * Invoked synchronously on every chart RAF tick from TradeUI._syncLiveAccountBalanceElements!
         */
        onLiveTickOrAccountSync(accDisp = null) {
            this.syncBadgesToDock(accDisp);
            if (this.activeBroker && this.slots.has(this.activeBroker)) {
                this.renderOrPatch(this.activeBroker, false);
            }
        }

        syncBadgesToDock(accDisp = null) {
            const dock = window.TVBottomDock;
            if (!dock || typeof dock.updateTabLiveText !== 'function') return;

            const theme = this.getTheme();
            const mt5Api = window.MT5API;
            const activeAcc = (mt5Api && typeof mt5Api.getActiveAccount === 'function')
                ? mt5Api.getActiveAccount()
                : (this.getMt5Accounts()[0] || null);

            if (activeAcc) {
                const m = this.getMt5AccountMetrics(activeAcc);
                const useDisp = accDisp && accDisp.activeBrokerKey === 'mt5' && accDisp.balanceText;
                const eqText = useDisp ? accDisp.balanceText : `${m.currencySym}${fmtNum(m.equity)}`;
                const pnlVal = useDisp ? accDisp.openPnl : m.unrealizedPnl;
                const pnlText = (Math.abs(pnlVal) >= 0.005) ? ` (${fmtSignedMoney(pnlVal, m.currencySym)})` : '';
                const accName = (useDisp && accDisp.accBadgeLabel) ? accDisp.accBadgeLabel : (activeAcc.nickname || `MT5 #${activeAcc.login || activeAcc.id}`).slice(0, 16);
                const liveCol = Math.abs(pnlVal) >= 0.005
                    ? (pnlVal >= 0 ? '#089981' : '#f23645')
                    : theme.text;
                const cnt = m.positions.length + m.orders.length;
                const inspTag = (this.inspectedMt5AccountId && String(this.inspectedMt5AccountId) !== String(activeAcc.id)) ? 'Inspecting' : '';

                dock.updateTabLiveText('mt5', {
                    liveText: `${accName} · ${eqText}${pnlText}`,
                    liveColor: liveCol,
                    liveTitle: `Active MT5 Account: ${accName} · Equity ${eqText}${pnlText}`,
                    badge: cnt > 0 ? String(cnt) : '',
                    subBadge: inspTag
                });
            } else {
                dock.updateTabLiveText('mt5', {
                    liveText: 'Offline',
                    liveColor: '#f23645',
                    liveTitle: 'MT5 Offline',
                    badge: '',
                    subBadge: ''
                });
            }

            const pt = window.PaperTrading;
            const paperPos = (pt && typeof pt.getPositions === 'function') ? pt.getPositions().length : 0;
            dock.updateTabLiveText('paper', {
                badge: paperPos > 0 ? String(paperPos) : ''
            });
        }

        computeStructureSignature(brokerKey, snap, activeSub) {
            const targetId = snap.targetAccount ? String(snap.targetAccount.id || snap.targetAccount.fy_id || '') : '';
            const symQ = this.symbolFilter.trim().toUpperCase();
            const posSig = snap.positions.map((p) => `${p.ticket}:${p.tp || ''}:${p.sl || ''}:${p.lots || ''}`).join(',');
            const ordSig = snap.orders.map((o) => `${o.ticket || o.id}:${o.price || ''}:${o.tp || ''}:${o.sl || ''}`).join(',');
            const accSig = snap.accounts.map((a) => `${a.id || a.fy_id}:${a.connected !== false}`).join(',');
            const histSig = activeSub === 'history' ? String(snap.history.length) : '';
            const actLen = (activeSub === 'activity' && window.TradeUIInstance) ? String(window.TradeUIInstance.activityLogs.length) : '';
            return [
                brokerKey,
                targetId,
                snap.activeAccountId,
                snap.isInspectingOther,
                activeSub,
                symQ,
                accSig,
                posSig,
                ordSig,
                histSig,
                actLen,
                this.getTheme().isDark
            ].join('|');
        }

        renderOrPatch(brokerKey, forceRebuild = false) {
            const slot = this.slots.get(brokerKey);
            if (!slot) return;
            const snap = this.getBrokerSnapshot(brokerKey);
            const activeSub = this.subTabs[brokerKey] || 'positions';
            const nextSig = this.computeStructureSignature(brokerKey, snap, activeSub);

            if (!forceRebuild && this.structSigByBroker.get(brokerKey) === nextSig && slot.firstElementChild) {
                this.patchLiveNumbers(brokerKey, slot, snap, activeSub);
                return;
            }

            // Never clobber an open <select> menu
            const activeEl = document.activeElement;
            if (!forceRebuild && activeEl && slot.contains(activeEl) && activeEl.tagName === 'SELECT') {
                this.patchLiveNumbers(brokerKey, slot, snap, activeSub);
                return;
            }

            this.structSigByBroker.set(brokerKey, nextSig);
            const theme = this.getTheme();
            const bodyEl = slot.querySelector('.tv-bp-body');
            const prevScrollTop = bodyEl ? bodyEl.scrollTop : 0;

            const symQ = this.symbolFilter.trim().toUpperCase();
            const filteredPos = symQ ? snap.positions.filter((p) => cleanSymName(p.symbol).includes(symQ)) : snap.positions;
            const filteredOrd = symQ ? snap.orders.filter((o) => cleanSymName(o.symbol).includes(symQ)) : snap.orders;

            slot.innerHTML = `
                <div class="tv-bp-wrap" style="background:${theme.bg};color:${theme.text};">
                    ${this.renderHeaderHtml(brokerKey, snap, theme)}
                    ${this.renderSubBarHtml(brokerKey, snap, activeSub, theme)}
                    <div class="tv-bp-body" style="background:${theme.bg};">
                        ${this.renderBodyHtml(brokerKey, snap, activeSub, filteredPos, filteredOrd, theme)}
                    </div>
                </div>
            `;

            const newBody = slot.querySelector('.tv-bp-body');
            if (newBody && prevScrollTop > 0) newBody.scrollTop = prevScrollTop;

            this.bindSlotEvents(brokerKey, slot, snap);
        }

        patchLiveNumbers(brokerKey, slot, snap, activeSub) {
            const theme = this.getTheme();
            const setText = (selector, text, color = null) => {
                const el = slot.querySelector(selector);
                if (!el) return;
                if (el.textContent !== text) el.textContent = text;
                if (color) el.style.color = color;
            };

            const pnlColor = snap.unrealizedPnl > 0.004 ? '#089981' : (snap.unrealizedPnl < -0.004 ? '#f23645' : theme.text);
            setText('[data-live="balance"]', `${snap.currencySym}${fmtNum(snap.balance)}`);
            setText('[data-live="equity"]', `${snap.currencySym}${fmtNum(snap.equity)}`);
            setText('[data-live="upnl"]', fmtSignedMoney(snap.unrealizedPnl, snap.currencySym), pnlColor);
            setText('[data-live="margin"]', `${snap.currencySym}${fmtNum(snap.margin)}`);
            setText('[data-live="freemargin"]', `${snap.currencySym}${fmtNum(snap.freeMargin)}`);
            setText('[data-live="marginpct"]', snap.margin > 0 ? `${fmtNum(snap.marginPct, 1)}%` : '∞');

            if (activeSub === 'positions') {
                for (let i = 0; i < snap.positions.length; i++) {
                    const p = snap.positions[i];
                    const est = brokerKey === 'mt5'
                        ? this.estimateMt5PosLivePnl(p)
                        : { pnl: Number(p.profit || 0), livePx: Number(p.current_price || p.open_price || 0) };
                    setText(`[data-live="pos-px-${p.ticket}"]`, est.livePx ? fmtNum(est.livePx, 3) : '—');
                    setText(`[data-live="pos-pnl-${p.ticket}"]`, fmtSignedMoney(est.pnl, snap.currencySym), est.pnl >= 0 ? '#089981' : '#f23645');
                }
            } else if (activeSub === 'all_accounts' && brokerKey === 'mt5') {
                for (let i = 0; i < snap.accounts.length; i++) {
                    const a = snap.accounts[i];
                    const m = this.getMt5AccountMetrics(a);
                    setText(`[data-live="acc-eq-${a.id}"]`, `${m.currencySym}${fmtNum(m.equity)}`);
                    setText(`[data-live="acc-pnl-${a.id}"]`, fmtSignedMoney(m.unrealizedPnl, m.currencySym), m.unrealizedPnl >= 0 ? '#089981' : '#f23645');
                }
            }
        }

        renderHeaderHtml(brokerKey, snap, theme) {
            const tAcc = snap.targetAccount;
            const accOptions = snap.accounts.map((a) => {
                const aid = String(a.id || a.fy_id || '');
                const isChartActive = aid === String(snap.activeAccountId);
                const label = a.nickname || a.broker || a.fy_id || `MT5 #${a.login || aid}`;
                const posCnt = Array.isArray(a.positions) ? a.positions.length : 0;
                const ordCnt = Array.isArray(a.orders) ? a.orders.length : 0;
                const eqStr = Number.isFinite(Number(a.equity != null ? a.equity : a.balance))
                    ? ` · ${snap.currencySym}${fmtNum(a.equity != null ? a.equity : a.balance)}`
                    : '';
                const tagStr = [isChartActive ? 'Active' : '', posCnt ? `${posCnt} pos` : '', ordCnt ? `${ordCnt} ord` : ''].filter(Boolean).join(', ');
                return `<option value="${escHtml(aid)}" ${tAcc && String(tAcc.id || tAcc.fy_id) === aid ? 'selected' : ''}>${escHtml(label)}${escHtml(eqStr)}${tagStr ? ` (${escHtml(tagStr)})` : ''}</option>`;
            }).join('');

            const isOnline = brokerKey === 'mt5'
                ? Boolean(tAcc && tAcc.connected !== false && snap.connected)
                : snap.connected;
            const dotCol = isOnline ? '#089981' : '#f23645';

            let controlsRight = '';
            if (brokerKey === 'mt5') {
                const openCnt = snap.positions.length;
                const ordCnt = snap.orders.length;
                controlsRight = `
                    <button type="button" class="tv-bp-btn tv-bp-refresh" style="background:${theme.pillBg};color:${theme.text};border-color:${theme.border};" title="Refresh positions & orders">↻ Sync</button>
                    <button type="button" class="tv-bp-btn tv-bp-exit-acc" ${(openCnt > 0 || ordCnt > 0) ? '' : 'disabled'} style="background:${(openCnt > 0 || ordCnt > 0) ? 'rgba(242,54,69,0.12)' : theme.pillBg};color:${(openCnt > 0 || ordCnt > 0) ? '#f23645' : theme.muted};border-color:${(openCnt > 0 || ordCnt > 0) ? 'rgba(242,54,69,0.45)' : theme.border};opacity:${(openCnt > 0 || ordCnt > 0) ? '1' : '0.5'};cursor:${(openCnt > 0 || ordCnt > 0) ? 'pointer' : 'not-allowed'};">
                        ✕ ${openCnt > 0 ? `Exit All (${openCnt})` : (ordCnt > 0 ? `Cancel Orders (${ordCnt})` : 'Exit All')}
                    </button>
                `;
            } else if (brokerKey === 'paper') {
                const openCnt = snap.positions.length;
                const ordCnt = snap.orders.length;
                controlsRight = `
                    <input class="tv-bp-paper-dep-in" type="number" min="1" placeholder="+Deposit $" style="width:86px;height:24px;padding:0 6px;border-radius:4px;border:1px solid ${theme.border};background:${theme.bg};color:${theme.text};font-size:11px;">
                    <button type="button" class="tv-bp-btn tv-bp-paper-dep" style="background:${theme.accent};color:#fff;">Deposit</button>
                    <button type="button" class="tv-bp-btn tv-bp-paper-reset" style="background:${theme.pillBg};color:${theme.text};border-color:${theme.border};">Reset</button>
                    <button type="button" class="tv-bp-btn tv-bp-exit-acc" ${(openCnt > 0 || ordCnt > 0) ? '' : 'disabled'} style="background:${(openCnt > 0 || ordCnt > 0) ? 'rgba(242,54,69,0.12)' : theme.pillBg};color:${(openCnt > 0 || ordCnt > 0) ? '#f23645' : theme.muted};border-color:${(openCnt > 0 || ordCnt > 0) ? 'rgba(242,54,69,0.45)' : theme.border};opacity:${(openCnt > 0 || ordCnt > 0) ? '1' : '0.5'};">✕ Exit All${openCnt ? ` (${openCnt})` : ''}</button>
                `;
            } else if (brokerKey === 'fyers') {
                controlsRight = `<button type="button" class="tv-bp-btn tv-bp-open-fyers" style="background:${theme.accent};color:#fff;">Manage Fyers Session</button>`;
            }

            const pnlColor = snap.unrealizedPnl > 0.004 ? '#089981' : (snap.unrealizedPnl < -0.004 ? '#f23645' : theme.text);

            return `
                <div class="tv-bp-header" style="background:${theme.bg};border-bottom:1px solid ${theme.border};">
                    <div class="tv-bp-acc-group">
                        <div class="tv-bp-select-wrap" style="background:${theme.subBg};border-color:${snap.isInspectingOther ? theme.accent : theme.border};">
                            <span style="width:7px;height:7px;border-radius:50%;background:${dotCol};flex-shrink:0;"></span>
                            ${snap.accounts.length > 0
                                ? `<select class="tv-bp-select" style="color:${theme.text};">${accOptions}</select>`
                                : `<span style="font-size:11.5px;color:${theme.muted};">No ${escHtml(brokerKey.toUpperCase())} account connected</span>`}
                        </div>
                        ${snap.isInspectingOther ? `
                            <span class="tv-bp-pill" style="background:rgba(41,98,255,0.12);color:${theme.accent};">Inspecting</span>
                            <button type="button" class="tv-bp-btn tv-bp-back-active" style="background:${theme.pillBg};color:${theme.text};border-color:${theme.border};">↩ Back to Active</button>
                            <button type="button" class="tv-bp-btn tv-bp-set-active" style="background:${theme.accent};color:#fff;">★ Set Chart Active</button>
                        ` : (tAcc && brokerKey === 'mt5' ? `<span class="tv-bp-pill" style="background:rgba(8,153,129,0.12);color:#089981;">Active Chart Account</span>` : '')}
                    </div>

                    ${brokerKey !== 'fyers' ? `
                        <div class="tv-bp-kpis">
                            <div class="tv-bp-kpi"><span class="tv-bp-kpi-lbl" style="color:${theme.muted};">Balance</span><span class="tv-bp-kpi-val" data-live="balance">${snap.currencySym}${fmtNum(snap.balance)}</span></div>
                            <div class="tv-bp-kpi"><span class="tv-bp-kpi-lbl" style="color:${theme.muted};">Equity</span><span class="tv-bp-kpi-val" data-live="equity">${snap.currencySym}${fmtNum(snap.equity)}</span></div>
                            <div class="tv-bp-kpi"><span class="tv-bp-kpi-lbl" style="color:${theme.muted};">Unrealized PnL</span><span class="tv-bp-kpi-val" data-live="upnl" style="color:${pnlColor};">${fmtSignedMoney(snap.unrealizedPnl, snap.currencySym)}</span></div>
                            <div class="tv-bp-kpi"><span class="tv-bp-kpi-lbl" style="color:${theme.muted};">Margin</span><span class="tv-bp-kpi-val" data-live="margin">${snap.currencySym}${fmtNum(snap.margin)}</span></div>
                            <div class="tv-bp-kpi"><span class="tv-bp-kpi-lbl" style="color:${theme.muted};">Free Margin</span><span class="tv-bp-kpi-val" data-live="freemargin">${snap.currencySym}${fmtNum(snap.freeMargin)}</span></div>
                            <div class="tv-bp-kpi"><span class="tv-bp-kpi-lbl" style="color:${theme.muted};">Margin Lvl</span><span class="tv-bp-kpi-val" data-live="marginpct">${snap.margin > 0 ? `${fmtNum(snap.marginPct, 1)}%` : '∞'}</span></div>
                        </div>
                    ` : ''}

                    <div class="tv-bp-acc-group">${controlsRight}</div>
                </div>
            `;
        }

        renderSubBarHtml(brokerKey, snap, activeSub, theme) {
            const tabs = brokerKey === 'mt5'
                ? [
                    { id: 'positions', label: `Positions${snap.positions.length ? ` (${snap.positions.length})` : ''}` },
                    { id: 'orders', label: `Orders${snap.orders.length ? ` (${snap.orders.length})` : ''}` },
                    { id: 'all_accounts', label: `All Accounts (${snap.accounts.length})` },
                    { id: 'history', label: `History${snap.history.length ? ` (${snap.history.length})` : ''}` },
                    { id: 'activity', label: 'Activity' }
                ]
                : (brokerKey === 'paper'
                    ? [
                        { id: 'positions', label: `Positions${snap.positions.length ? ` (${snap.positions.length})` : ''}` },
                        { id: 'orders', label: `Orders${snap.orders.length ? ` (${snap.orders.length})` : ''}` },
                        { id: 'history', label: `History${snap.history.length ? ` (${snap.history.length})` : ''}` },
                        { id: 'activity', label: 'Activity' }
                    ]
                    : [{ id: 'positions', label: 'Session & Accounts' }]);

            const tabsHtml = tabs.map((t) => {
                const isAct = t.id === activeSub;
                return `<button type="button" class="tv-bp-subtab" data-subtab="${t.id}" style="background:${isAct ? (theme.isDark ? theme.accent : '#131722') : theme.pillBg};color:${isAct ? '#ffffff' : theme.text};">${escHtml(t.label)}</button>`;
            }).join('');

            return `
                <div class="tv-bp-subbar" style="background:${theme.subBg};border-bottom:1px solid ${theme.border};">
                    <div class="tv-bp-subtabs">${tabsHtml}</div>
                    ${brokerKey !== 'fyers' ? `
                        <div style="display:flex;align-items:center;gap:6px;">
                            <input class="tv-bp-filter-sym" type="text" value="${escHtml(this.symbolFilter)}" placeholder="Filter symbol..." style="height:24px;width:130px;padding:0 8px;border-radius:4px;border:1px solid ${theme.border};background:${theme.bg};color:${theme.text};font-size:11px;outline:none;">
                            <button type="button" class="tv-bp-btn tv-bp-export-csv" style="background:${theme.bg};color:${theme.muted};border-color:${theme.border};">CSV</button>
                        </div>
                    ` : ''}
                </div>
            `;
        }

        renderBodyHtml(brokerKey, snap, activeSub, positions, orders, theme) {
            if (brokerKey === 'fyers') {
                const accs = snap.accounts;
                if (!accs.length) {
                    return `<div style="padding:28px;text-align:center;color:${theme.muted};">No Fyers accounts linked yet. Click <strong>Manage Fyers Session</strong> above to log in.</div>`;
                }
                return `
                    <table class="tv-bp-table">
                        <thead><tr style="background:${theme.subBg};color:${theme.muted};border-bottom:1px solid ${theme.border};">
                            <th>Account / ID</th><th>App ID</th><th>Session Status</th><th style="text-align:right;">Actions</th>
                        </tr></thead>
                        <tbody>
                            ${accs.map((a) => {
                                const expired = window.FyersAPI && typeof window.FyersAPI.isAccountExpired === 'function' ? window.FyersAPI.isAccountExpired(a) : false;
                                const isAct = snap.targetAccount && String(snap.targetAccount.id || snap.targetAccount.fy_id) === String(a.id || a.fy_id);
                                return `
                                    <tr style="border-bottom:1px solid ${theme.border};">
                                        <td><strong>${escHtml(a.name || a.fy_id || 'Fyers')}</strong> <span style="color:${theme.muted};font-size:11px;">(${escHtml(a.fy_id || '')})</span></td>
                                        <td>${escHtml(a.app_id || '—')}</td>
                                        <td><span class="tv-bp-pill" style="background:${expired ? 'rgba(242,54,69,0.12)' : 'rgba(8,153,129,0.12)'};color:${expired ? '#f23645' : '#089981'};">${expired ? 'Expired' : (isAct ? 'Active' : 'Ready')}</span></td>
                                        <td style="text-align:right;"><button type="button" class="tv-bp-btn tv-bp-open-fyers" style="background:${theme.pillBg};color:${theme.text};border-color:${theme.border};">Open Fyers</button></td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                `;
            }

            if (activeSub === 'positions') {
                if (!positions.length) {
                    return `
                        <div style="padding:32px 16px;display:flex;flex-direction:column;align-items:center;gap:10px;color:${theme.muted};">
                            <span>No open positions on <strong>${escHtml((snap.targetAccount && (snap.targetAccount.nickname || snap.targetAccount.id)) || brokerKey.toUpperCase())}</strong></span>
                            <button type="button" class="tv-bp-btn tv-bp-new-order" style="background:${theme.accent};color:#fff;height:28px;padding:0 14px;">+ New Order</button>
                        </div>
                    `;
                }
                const targetId = snap.targetAccount ? String(snap.targetAccount.id || '') : '';
                return `
                    <table class="tv-bp-table">
                        <thead><tr style="background:${theme.subBg};color:${theme.muted};border-bottom:1px solid ${theme.border};">
                            <th>Symbol / Ticket</th><th>Side</th><th>Lots</th><th>Entry</th><th>TP</th><th>SL</th><th>Live Price</th><th>Unrealized PnL</th><th style="text-align:center;">Actions</th>
                        </tr></thead>
                        <tbody>
                            ${positions.map((p) => {
                                const isBuy = String(p.type || 'BUY').toUpperCase() === 'BUY';
                                const est = brokerKey === 'mt5' ? this.estimateMt5PosLivePnl(p) : { pnl: Number(p.profit || 0), livePx: Number(p.current_price || p.open_price || 0) };
                                const pnlCol = est.pnl >= 0 ? '#089981' : '#f23645';
                                const accId = p.account_id ? String(p.account_id) : targetId;
                                const tpVal = p.tp || p.virtual_tp || p.hidden_tp;
                                const slVal = p.sl || p.virtual_sl || p.hidden_sl;
                                return `
                                    <tr class="tv-bp-pos-row" data-ticket="${escHtml(p.ticket)}" style="border-bottom:1px solid ${theme.border};cursor:pointer;">
                                        <td><strong>${escHtml(p.symbol)}</strong> <span style="color:${theme.muted};font-size:11px;">#${escHtml(p.ticket)}</span></td>
                                        <td><span class="tv-bp-pill" style="background:${isBuy ? 'rgba(8,153,129,0.12)' : 'rgba(242,54,69,0.12)'};color:${isBuy ? '#089981' : '#f23645'};">${isBuy ? 'Long' : 'Short'}</span></td>
                                        <td>${escHtml(p.lots != null ? p.lots : (p.qty || 0))}</td>
                                        <td>${fmtNum(p.open_price, 3)}</td>
                                        <td>${tpVal ? fmtNum(tpVal, 3) : '—'}</td>
                                        <td>${slVal ? fmtNum(slVal, 3) : '—'}</td>
                                        <td data-live="pos-px-${escHtml(p.ticket)}">${est.livePx ? fmtNum(est.livePx, 3) : '—'}</td>
                                        <td data-live="pos-pnl-${escHtml(p.ticket)}" style="font-weight:700;color:${pnlCol};">${fmtSignedMoney(est.pnl, snap.currencySym)}</td>
                                        <td style="text-align:center;">
                                            <button type="button" class="tv-bp-icon-btn tv-bp-pos-edit" data-ticket="${escHtml(p.ticket)}" data-account="${escHtml(accId)}" title="Edit SL/TP" style="color:${theme.text};">✎</button>
                                            <button type="button" class="tv-bp-icon-btn tv-bp-pos-close" data-ticket="${escHtml(p.ticket)}" data-lots="${escHtml(p.lots || '')}" data-account="${escHtml(accId)}" title="Close Position" style="color:#f23645;">✕</button>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                `;
            }

            if (activeSub === 'orders') {
                if (!orders.length) {
                    return `<div style="padding:32px;text-align:center;color:${theme.muted};">No working or pending orders on this account.</div>`;
                }
                const targetId = snap.targetAccount ? String(snap.targetAccount.id || '') : '';
                return `
                    <table class="tv-bp-table">
                        <thead><tr style="background:${theme.subBg};color:${theme.muted};border-bottom:1px solid ${theme.border};">
                            <th>Symbol / Ticket</th><th>Type</th><th>Lots</th><th>Price</th><th>TP</th><th>SL</th><th>Status</th><th style="text-align:center;">Actions</th>
                        </tr></thead>
                        <tbody>
                            ${orders.map((o) => {
                                const ordType = String(o.type || o.orderType || 'PENDING').toUpperCase();
                                const isBuy = ordType.includes('BUY');
                                const accId = o.account_id ? String(o.account_id) : targetId;
                                return `
                                    <tr style="border-bottom:1px solid ${theme.border};">
                                        <td><strong>${escHtml(o.symbol)}</strong> <span style="color:${theme.muted};font-size:11px;">#${escHtml(o.ticket || o.id)}</span></td>
                                        <td><span class="tv-bp-pill" style="background:${isBuy ? 'rgba(8,153,129,0.12)' : 'rgba(242,54,69,0.12)'};color:${isBuy ? '#089981' : '#f23645'};">${escHtml(ordType)}</span></td>
                                        <td>${escHtml(o.lots != null ? o.lots : (o.qty || 0))}</td>
                                        <td>${fmtNum(o.price || o.open_price, 3)}</td>
                                        <td>${o.tp ? fmtNum(o.tp, 3) : '—'}</td>
                                        <td>${o.sl ? fmtNum(o.sl, 3) : '—'}</td>
                                        <td><span class="tv-bp-pill" style="background:rgba(41,98,255,0.1);color:${theme.accent};">${escHtml(o.status || 'Working')}</span></td>
                                        <td style="text-align:center;">
                                            <button type="button" class="tv-bp-icon-btn tv-bp-ord-edit" data-ticket="${escHtml(o.ticket || o.id)}" data-account="${escHtml(accId)}" title="Edit Order" style="color:${theme.text};">✎</button>
                                            <button type="button" class="tv-bp-icon-btn tv-bp-ord-cancel" data-ticket="${escHtml(o.ticket || o.id)}" data-account="${escHtml(accId)}" title="Cancel Order" style="color:#f23645;">✕</button>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                `;
            }

            if (activeSub === 'all_accounts' && brokerKey === 'mt5') {
                return `
                    <table class="tv-bp-table">
                        <thead><tr style="background:${theme.subBg};color:${theme.muted};border-bottom:1px solid ${theme.border};">
                            <th>Account</th><th>Server / Login</th><th>Status</th><th>Balance</th><th>Equity</th><th>Floating PnL</th><th>Open / Ord</th><th style="text-align:right;">Manage</th>
                        </tr></thead>
                        <tbody>
                            ${snap.accounts.map((a) => {
                                const m = this.getMt5AccountMetrics(a);
                                const isAct = String(a.id) === String(snap.activeAccountId);
                                const isInsp = snap.targetAccount && String(a.id) === String(snap.targetAccount.id);
                                const pnlCol = m.unrealizedPnl >= 0 ? '#089981' : '#f23645';
                                const online = a.connected !== false;
                                return `
                                    <tr style="border-bottom:1px solid ${theme.border};background:${isInsp ? (theme.isDark ? 'rgba(41,98,255,0.08)' : 'rgba(41,98,255,0.04)') : 'transparent'};">
                                        <td><strong>${escHtml(a.nickname || a.broker || `Account ${a.id}`)}</strong> ${isAct ? `<span class="tv-bp-pill" style="background:rgba(8,153,129,0.12);color:#089981;">Active</span>` : ''}</td>
                                        <td style="color:${theme.muted};">${escHtml(a.server || '—')} · #${escHtml(a.login || a.id)}</td>
                                        <td><span style="color:${online ? '#089981' : '#f23645'};font-weight:700;">● ${online ? 'Live' : 'Offline'}</span></td>
                                        <td>${m.currencySym}${fmtNum(m.balance)}</td>
                                        <td data-live="acc-eq-${escHtml(a.id)}"><strong>${m.currencySym}${fmtNum(m.equity)}</strong></td>
                                        <td data-live="acc-pnl-${escHtml(a.id)}" style="font-weight:700;color:${pnlCol};">${fmtSignedMoney(m.unrealizedPnl, m.currencySym)}</td>
                                        <td>${m.positions.length} pos / ${m.orders.length} ord</td>
                                        <td style="text-align:right;">
                                            <button type="button" class="tv-bp-btn tv-bp-inspect-acc" data-account="${escHtml(a.id)}" style="background:${theme.pillBg};color:${theme.text};border-color:${theme.border};">Inspect</button>
                                            ${!isAct ? `<button type="button" class="tv-bp-btn tv-bp-activate-acc" data-account="${escHtml(a.id)}" style="background:${theme.accent};color:#fff;">Set Active</button>` : ''}
                                            ${(m.positions.length > 0 || m.orders.length > 0) ? `<button type="button" class="tv-bp-btn tv-bp-exit-one-acc" data-account="${escHtml(a.id)}" style="background:rgba(242,54,69,0.12);color:#f23645;border-color:rgba(242,54,69,0.4);">Exit All</button>` : ''}
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                `;
            }

            if (activeSub === 'history') {
                if (!snap.history.length) {
                    return `
                        <div style="padding:28px;text-align:center;color:${theme.muted};display:flex;flex-direction:column;align-items:center;gap:8px;">
                            <span>No cached trade history loaded for this account yet.</span>
                            ${brokerKey === 'mt5' ? `<button type="button" class="tv-bp-btn tv-bp-load-history" style="background:${theme.accent};color:#fff;">Load Account History</button>` : ''}
                        </div>
                    `;
                }
                return `
                    <table class="tv-bp-table">
                        <thead><tr style="background:${theme.subBg};color:${theme.muted};border-bottom:1px solid ${theme.border};">
                            <th>Symbol / Ticket</th><th>Side</th><th>Lots</th><th>Open</th><th>Close</th><th>Profit</th><th>Time</th>
                        </tr></thead>
                        <tbody>
                            ${snap.history.slice(0, 150).map((h) => {
                                const prof = Number(h.profit || 0);
                                return `
                                    <tr style="border-bottom:1px solid ${theme.border};">
                                        <td><strong>${escHtml(h.symbol || '—')}</strong> <span style="color:${theme.muted};font-size:11px;">#${escHtml(h.ticket || h.deal || '')}</span></td>
                                        <td>${escHtml(h.type || 'TRADE')}</td>
                                        <td>${escHtml(h.lots || h.volume || '—')}</td>
                                        <td>${h.open_price ? fmtNum(h.open_price, 3) : '—'}</td>
                                        <td>${h.close_price || h.price ? fmtNum(h.close_price || h.price, 3) : '—'}</td>
                                        <td style="font-weight:700;color:${prof >= 0 ? '#089981' : '#f23645'};">${fmtSignedMoney(prof, snap.currencySym)}</td>
                                        <td style="color:${theme.muted};">${escHtml(fmtTimeCell(h.closeTime || h.time))}</td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                `;
            }

            const logs = (window.TradeUIInstance && Array.isArray(window.TradeUIInstance.activityLogs))
                ? window.TradeUIInstance.activityLogs
                : [];
            if (!logs.length) {
                return `<div style="padding:28px;text-align:center;color:${theme.muted};">No recent order/position activity logged in this session.</div>`;
            }
            return `
                <table class="tv-bp-table">
                    <thead><tr style="background:${theme.subBg};color:${theme.muted};border-bottom:1px solid ${theme.border};">
                        <th>Time</th><th>Event</th><th>Broker</th><th>Details</th>
                    </tr></thead>
                    <tbody>
                        ${logs.slice(0, 100).map((l) => `
                            <tr style="border-bottom:1px solid ${theme.border};">
                                <td style="color:${theme.muted};">${escHtml(l.time)}</td>
                                <td><strong>${escHtml(l.event)}</strong></td>
                                <td>${escHtml(l.broker || brokerKey.toUpperCase())}</td>
                                <td>${escHtml(l.details)}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            `;
        }

        bindSlotEvents(brokerKey, slot, snap) {
            const ui = window.TradeUIInstance;

            const sel = slot.querySelector('.tv-bp-select');
            if (sel) {
                sel.onchange = async (e) => {
                    const id = String(e.target.value);
                    if (brokerKey === 'mt5') {
                        this.inspectedMt5AccountId = id;
                        this.renderOrPatch('mt5', true);
                        this.syncBadgesToDock();
                        if (window.MT5API) {
                            Promise.allSettled([
                                window.MT5API.fetchPositions(id),
                                window.MT5API.fetchOrders(id)
                            ]).then(() => this.scheduleRefresh('mt5'));
                        }
                    } else if (brokerKey === 'fyers' && window.FyersAPI && typeof window.FyersAPI.setActiveAccount === 'function') {
                        await window.FyersAPI.setActiveAccount(id);
                        this.renderOrPatch('fyers', true);
                    }
                };
            }

            const backBtn = slot.querySelector('.tv-bp-back-active');
            if (backBtn) {
                backBtn.onclick = () => {
                    this.inspectedMt5AccountId = null;
                    this.renderOrPatch('mt5', true);
                    this.syncBadgesToDock();
                };
            }

            const setActBtn = slot.querySelector('.tv-bp-set-active');
            if (setActBtn && snap.targetAccount && window.MT5API) {
                setActBtn.onclick = async () => {
                    const id = String(snap.targetAccount.id);
                    await window.MT5API.setActiveAccount(id, null, false);
                    this.inspectedMt5AccountId = null;
                    this.renderOrPatch('mt5', true);
                    this.syncBadgesToDock();
                };
            }

            const refreshBtn = slot.querySelector('.tv-bp-refresh');
            if (refreshBtn && window.MT5API && snap.targetAccount) {
                refreshBtn.onclick = async () => {
                    const id = String(snap.targetAccount.id);
                    refreshBtn.textContent = 'Syncing...';
                    await Promise.allSettled([
                        window.MT5API.fetchPositions(id),
                        window.MT5API.fetchOrders(id)
                    ]);
                    this.renderOrPatch('mt5', true);
                    this.syncBadgesToDock();
                };
            }

            const exitAccBtn = slot.querySelector('.tv-bp-exit-acc');
            if (exitAccBtn) {
                exitAccBtn.onclick = () => this.exitAccountTrades(brokerKey, snap.targetAccount ? String(snap.targetAccount.id) : null);
            }

            slot.querySelectorAll('.tv-bp-subtab').forEach((btn) => {
                btn.onclick = () => {
                    const nextSub = btn.getAttribute('data-subtab');
                    this.subTabs[brokerKey] = nextSub;
                    if (nextSub === 'history' && brokerKey === 'mt5' && snap.targetAccount && !snap.history.length) {
                        this.loadMt5History(String(snap.targetAccount.id));
                    }
                    this.renderOrPatch(brokerKey, true);
                };
            });

            const symIn = slot.querySelector('.tv-bp-filter-sym');
            if (symIn) {
                symIn.oninput = (e) => {
                    this.symbolFilter = e.target.value || '';
                    this.renderOrPatch(brokerKey, true);
                    const restored = slot.querySelector('.tv-bp-filter-sym');
                    if (restored) {
                        restored.focus();
                        restored.setSelectionRange(restored.value.length, restored.value.length);
                    }
                };
            }

            const exportBtn = slot.querySelector('.tv-bp-export-csv');
            if (exportBtn) exportBtn.onclick = () => this.exportCsv(brokerKey, snap);

            const newOrdBtn = slot.querySelector('.tv-bp-new-order');
            if (newOrdBtn && ui && typeof ui.openOrderTicket === 'function') {
                newOrdBtn.onclick = () => ui.openOrderTicket('BUY');
            }

            slot.querySelectorAll('.tv-bp-open-fyers').forEach((b) => {
                b.onclick = () => {
                    if (window.FyersUI && typeof window.FyersUI.openModal === 'function') {
                        window.FyersUI.openModal();
                    }
                };
            });

            const depBtn = slot.querySelector('.tv-bp-paper-dep');
            const depIn = slot.querySelector('.tv-bp-paper-dep-in');
            if (depBtn && depIn && window.PaperTrading) {
                depBtn.onclick = () => {
                    const amt = parseFloat(depIn.value);
                    if (amt > 0) {
                        window.PaperTrading.setBalance((window.PaperTrading.state.balance || 100000) + amt);
                        if (ui) ui.logActivity('Paper Deposit', `Deposited $${amt.toFixed(2)}`);
                        this.renderOrPatch('paper', true);
                    }
                };
            }

            const resetBtn = slot.querySelector('.tv-bp-paper-reset');
            if (resetBtn && window.PaperTrading) {
                resetBtn.onclick = () => {
                    if (window.confirm('Reset Paper Trading account to $100,000.00?')) {
                        window.PaperTrading.reset();
                        this.renderOrPatch('paper', true);
                        this.syncBadgesToDock();
                    }
                };
            }

            slot.querySelectorAll('.tv-bp-pos-row').forEach((row) => {
                row.onclick = (e) => {
                    if (e.target && e.target.closest('button')) return;
                    const tAttr = row.getAttribute('data-ticket');
                    if (tAttr && ui && typeof ui.setFocusedOrderTicket === 'function') {
                        const num = Number(tAttr);
                        ui.setFocusedOrderTicket(Number.isFinite(num) && String(num) === tAttr ? num : tAttr);
                    }
                };
            });

            slot.querySelectorAll('.tv-bp-pos-edit').forEach((btn) => {
                btn.onclick = () => {
                    const ticket = Number(btn.getAttribute('data-ticket'));
                    const accId = btn.getAttribute('data-account') || null;
                    const pos = snap.positions.find((p) => Number(p.ticket) === ticket);
                    if (pos && ui && typeof ui.openProtectionModal === 'function') {
                        ui.openProtectionModal(accId && !pos.account_id ? Object.assign({ account_id: accId }, pos) : pos);
                    }
                };
            });

            slot.querySelectorAll('.tv-bp-pos-close').forEach((btn) => {
                btn.onclick = async () => {
                    const ticket = Number(btn.getAttribute('data-ticket'));
                    const lots = Number(btn.getAttribute('data-lots')) || null;
                    const accountId = btn.getAttribute('data-account') || null;
                    btn.disabled = true;
                    btn.style.opacity = '0.4';
                    try {
                        if (brokerKey === 'mt5' && window.MT5API) {
                            await window.MT5API.closePosition({ ticket, lots, accountId });
                        } else if (brokerKey === 'paper' && window.PaperTrading) {
                            window.PaperTrading.closePosition(ticket, lots);
                        } else if (window.TradingEngine) {
                            await window.TradingEngine.closePosition({ ticket, lots, accountId });
                        }
                        if (ui) {
                            ui.logActivity('Position Closed', `Ticket #${ticket} closed`);
                            ui.syncNativeChartLines();
                        }
                    } finally {
                        this.scheduleRefresh(brokerKey);
                        this.syncBadgesToDock();
                    }
                };
            });

            slot.querySelectorAll('.tv-bp-ord-edit').forEach((btn) => {
                btn.onclick = () => {
                    const ticket = Number(btn.getAttribute('data-ticket'));
                    const ord = snap.orders.find((o) => Number(o.ticket || o.id) === ticket);
                    if (ord && ui && typeof ui.openPendingOrderInlineEditor === 'function') {
                        ui.openPendingOrderInlineEditor(ord);
                    }
                };
            });

            slot.querySelectorAll('.tv-bp-ord-cancel').forEach((btn) => {
                btn.onclick = async () => {
                    const ticket = Number(btn.getAttribute('data-ticket'));
                    const accountId = btn.getAttribute('data-account') || null;
                    btn.disabled = true;
                    try {
                        if (brokerKey === 'mt5' && window.MT5API) {
                            await window.MT5API.cancelPendingOrder({ ticket, accountId });
                        } else if (brokerKey === 'paper' && window.PaperTrading) {
                            window.PaperTrading.cancelOrder(ticket);
                        } else if (window.TradingEngine) {
                            await window.TradingEngine.cancelOrder({ ticket, accountId });
                        }
                        if (ui) {
                            ui.logActivity('Order Cancelled', `Order #${ticket} cancelled`);
                            ui.syncNativeChartLines();
                        }
                    } finally {
                        this.scheduleRefresh(brokerKey);
                        this.syncBadgesToDock();
                    }
                };
            });

            slot.querySelectorAll('.tv-bp-inspect-acc').forEach((btn) => {
                btn.onclick = () => {
                    this.inspectedMt5AccountId = btn.getAttribute('data-account');
                    this.subTabs.mt5 = 'positions';
                    this.renderOrPatch('mt5', true);
                    this.syncBadgesToDock();
                };
            });

            slot.querySelectorAll('.tv-bp-activate-acc').forEach((btn) => {
                btn.onclick = async () => {
                    const id = btn.getAttribute('data-account');
                    if (window.MT5API && id) {
                        await window.MT5API.setActiveAccount(id, null, false);
                        this.inspectedMt5AccountId = null;
                        this.renderOrPatch('mt5', true);
                        this.syncBadgesToDock();
                    }
                };
            });

            slot.querySelectorAll('.tv-bp-exit-one-acc').forEach((btn) => {
                btn.onclick = () => this.exitAccountTrades('mt5', btn.getAttribute('data-account'));
            });

            const loadHistBtn = slot.querySelector('.tv-bp-load-history');
            if (loadHistBtn && snap.targetAccount) {
                loadHistBtn.onclick = () => this.loadMt5History(String(snap.targetAccount.id));
            }
        }

        async loadMt5History(accountId) {
            if (!window.MT5API || !accountId) return;
            const deals = await window.MT5API.fetchOrderHistory(accountId);
            this.historyCache.set(accountId, Array.isArray(deals) ? deals : []);
            this.renderOrPatch('mt5', true);
        }

        async exitAccountTrades(brokerKey, accountId) {
            const ui = window.TradeUIInstance;
            if (brokerKey === 'paper' && window.PaperTrading) {
                const pos = window.PaperTrading.getPositions();
                const ords = window.PaperTrading.getOrders();
                if (!window.confirm(`Close ${pos.length} Paper position(s) and cancel ${ords.length} order(s)?`)) return;
                for (const p of pos) window.PaperTrading.closePosition(p.ticket);
                for (const o of ords) window.PaperTrading.cancelOrder(o.ticket || o.id);
                if (ui) ui.syncNativeChartLines();
                this.renderOrPatch('paper', true);
                this.syncBadgesToDock();
                return;
            }

            if (brokerKey !== 'mt5' || !window.MT5API) return;
            const acc = this.getMt5Accounts().find((a) => String(a.id) === String(accountId)) || this.getTargetMt5Account();
            if (!acc) return;

            const activeId = window.MT5API.activeAccountId ? String(window.MT5API.activeAccountId) : '';
            if (ui && activeId && String(acc.id) === activeId && typeof ui.openExitAllConfirmModal === 'function') {
                ui.openExitAllConfirmModal();
                return;
            }

            const pos = Array.isArray(acc.positions) ? acc.positions : [];
            const ords = Array.isArray(acc.orders) ? acc.orders : [];
            if (!pos.length && !ords.length) return;
            const label = acc.nickname || `MT5 #${acc.login || acc.id}`;
            if (!window.confirm(`Exit ${pos.length} open position(s)${ords.length ? ` and cancel ${ords.length} pending order(s)` : ''} on ${label}?`)) {
                return;
            }
            const tasks = [
                ...pos.map((p) => window.MT5API.closePosition({ ticket: p.ticket, lots: p.lots, accountId: String(acc.id) })),
                ...ords.map((o) => window.MT5API.cancelPendingOrder({ ticket: o.ticket || o.id, accountId: String(acc.id) }))
            ];
            await Promise.allSettled(tasks);
            await Promise.allSettled([
                window.MT5API.fetchPositions(String(acc.id)),
                window.MT5API.fetchOrders(String(acc.id))
            ]);
            if (ui) ui.syncNativeChartLines();
            this.renderOrPatch('mt5', true);
            this.syncBadgesToDock();
        }

        exportCsv(brokerKey, snap) {
            const rows = [];
            if (this.subTabs[brokerKey] === 'orders') {
                rows.push('Ticket,Symbol,Type,Lots,Price,TP,SL,Status');
                snap.orders.forEach((o) => rows.push(`${o.ticket || o.id},${o.symbol},${o.type},${o.lots},${o.price || o.open_price},${o.tp || ''},${o.sl || ''},${o.status || 'Working'}`));
            } else {
                rows.push('Ticket,Symbol,Side,Lots,OpenPrice,TP,SL,Profit');
                snap.positions.forEach((p) => rows.push(`${p.ticket},${p.symbol},${p.type},${p.lots},${p.open_price},${p.tp || ''},${p.sl || ''},${p.profit || 0}`));
            }
            const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${brokerKey}_${this.subTabs[brokerKey] || 'positions'}.csv`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        scheduleRefresh(brokerKey = null) {
            if (this._pendingRefreshRaf) return;
            this._pendingRefreshRaf = requestAnimationFrame(() => {
                this._pendingRefreshRaf = null;
                this.syncBadgesToDock();
                const target = brokerKey || this.activeBroker;
                if (target && this.slots.has(target)) {
                    this.renderOrPatch(target, false);
                }
            });
        }

        bindLiveListeners() {
            ['mt5_accounts_updated', 'mt5_positions_updated', 'mt5_orders_updated', 'fyers_accounts_updated'].forEach((evName) => {
                window.addEventListener(evName, () => this.scheduleRefresh(evName.startsWith('fyers') ? 'fyers' : 'mt5'));
            });
            if (window.MT5API && typeof window.MT5API.onPositionUpdate === 'function') {
                window.MT5API.onPositionUpdate(() => this.scheduleRefresh('mt5'));
            }
            if (window.MT5API && typeof window.MT5API.onOrderUpdate === 'function') {
                window.MT5API.onOrderUpdate(() => this.scheduleRefresh('mt5'));
            }
            if (window.PaperTrading && typeof window.PaperTrading.onUpdate === 'function') {
                window.PaperTrading.onUpdate(() => this.scheduleRefresh('paper'));
            }
        }
    }

    window.TVBrokerPanel = new MultiBrokerPanel();
})(window);
