/**
 * Broker-Agnostic Trading Engine with Intelligent Multi-Broker Routing
 * Connects interactive on-chart trading with:
 *  1. Paper Trading (built-in simulation engine for all markets)
 *  2. MetaTrader 5 (Forex, Metals, Indices, Crypto)
 *  3. Fyers (NSE, BSE, MCX Indian equities & derivatives)
 */

(function(window) {
    'use strict';

    class TradingEngine {
        constructor() {
            this.adapters = {};
            const savedMode = localStorage.getItem('tv_trading_broker_mode') || 'auto';
            // Paper trading fallback is disabled for live MT5; coerce stale 'paper' preference back to 'auto'
            this.activeBrokerMode = (savedMode === 'paper') ? 'auto' : savedMode; // 'auto', 'mt5', 'fyers'
            this.positionListeners = new Set();
            this.initAdapters();
        }

        initAdapters() {
            // 1. Register Paper Trading Adapter (100% local simulation across any chart)
            this.registerBroker('paper', {
                name: 'Paper Trading',
                isReady: () => true,
                isConnected: () => true,
                getActiveAccount: () => window.PaperTrading ? window.PaperTrading.getAccountSummary() : null,
                getAccountSummary: () => window.PaperTrading ? window.PaperTrading.getAccountSummary() : {
                    connected: true,
                    brokerName: 'Paper Trading',
                    balance: 100000.00,
                    equity: 100000.00,
                    floatingPnl: 0.0,
                    usedMargin: 0.0,
                    freeMargin: 100000.00,
                    currency: 'USD'
                },
                getPositions: async () => window.PaperTrading ? window.PaperTrading.getPositions() : [],
                getOrders: async () => window.PaperTrading ? window.PaperTrading.getOrders() : [],
                cancelOrder: async (ticket) => window.PaperTrading ? window.PaperTrading.cancelOrder(ticket) : { success: false },
                getHistory: async () => window.PaperTrading ? window.PaperTrading.getHistory() : [],
                placeOrder: async (params) => {
                    if (!window.PaperTrading) return { success: false, error: 'Paper trading engine not loaded' };
                    return window.PaperTrading.placeOrder(params);
                },
                modifyPosition: async (params) => {
                    if (!window.PaperTrading) return { success: false };
                    return window.PaperTrading.modifyPosition(params);
                },
                modifyOrder: async (params) => {
                    if (!window.PaperTrading) return { success: false };
                    return window.PaperTrading.modifyOrder(params);
                },
                closePosition: async (params) => {
                    if (!window.PaperTrading) return { success: false };
                    return window.PaperTrading.closePosition(params.ticket, params.lots);
                },
                moveBreakEven: async (position) => {
                    if (!position || !position.ticket) return { success: false };
                    return window.PaperTrading.modifyPosition({ ticket: position.ticket, sl: position.open_price });
                },
                closePartial: async (position, percent = 50) => {
                    if (!position || !position.ticket) return { success: false };
                    const closeLots = Math.max(0.01, Math.round((position.lots * (percent / 100)) * 100) / 100);
                    return window.PaperTrading.closePosition(position.ticket, closeLots);
                },
                onPositionUpdate: (cb) => {
                    if (window.PaperTrading) {
                        window.PaperTrading.onUpdate(() => cb(window.PaperTrading.getPositions()));
                    }
                }
            });

            // 2. Register MetaTrader 5 (MT5) Adapter
            this.registerBroker('mt5', {
                name: 'MetaTrader 5',
                isReady: () => Boolean(window.MT5API && window.MT5API.isConnected),
                isConnected: () => Boolean(window.MT5API && window.MT5API.isConnected && window.MT5API.getActiveAccount()),
                getActiveAccount: () => window.MT5API ? window.MT5API.getActiveAccount() : null,
                getAccountSummary: () => {
                    if (!window.MT5API) return null;
                    const acc = window.MT5API.getActiveAccount();
                    if (!acc) return null;
                    return {
                        connected: true,
                        brokerName: 'MetaTrader 5',
                        accountLogin: acc.login || acc.id,
                        server: acc.server,
                        balance: acc.balance || 0.0,
                        equity: acc.equity || acc.balance || 0.0,
                        floatingPnl: (acc.equity && acc.balance) ? (acc.equity - acc.balance) : 0.0,
                        usedMargin: acc.margin || 0.0,
                        freeMargin: acc.margin_free || acc.balance || 0.0,
                        currency: acc.currency || 'USD'
                    };
                },
                getPositions: async () => window.MT5API ? await window.MT5API.fetchPositions() : [],
                getOrders: async () => window.MT5API ? await window.MT5API.fetchOrders() : [],
                modifyOrder: async (params) => window.MT5API ? await window.MT5API.modifyPendingOrder(params || {}) : { success: false, error: 'MT5 API not initialized' },
                cancelOrder: async (ticketOrParams, accountId = null) => {
                    if (!window.MT5API) return { success: false, error: 'MT5 API not initialized' };
                    const ticket = (ticketOrParams && typeof ticketOrParams === 'object') ? ticketOrParams.ticket : ticketOrParams;
                    const accId = (ticketOrParams && typeof ticketOrParams === 'object') ? (ticketOrParams.accountId || ticketOrParams.account_id || accountId) : accountId;
                    return await window.MT5API.cancelPendingOrder({ ticket, accountId: accId });
                },
                getHistory: async () => window.MT5API ? await window.MT5API.fetchOrderHistory() : [],
                getSymbolSpec: (symbol, accountId = null) => window.MT5API ? window.MT5API.getSymbolSpec(symbol, accountId) : null,
                ensureSymbolSpec: async (symbol, accountId = null) => window.MT5API ? await window.MT5API.ensureSymbolSpec(symbol, accountId) : null,
                placeOrder: async (params) => {
                    if (!window.MT5API) return { success: false, error: 'MT5 API not initialized' };
                    const multiAccounts = Array.from(window.MT5API.multiAccountSelection || []);
                    if (multiAccounts.length > 1 || (params.broadcast && multiAccounts.length > 0)) {
                        return await window.MT5API.broadcastOrder({
                            accountIds: multiAccounts,
                            symbol: params.symbol,
                            type: params.type,
                            orderType: params.orderType,
                            price: params.price,
                            baseLots: params.lots,
                            sl: params.sl,
                            tp: params.tp,
                            entryTimeframe: params.entryTimeframe || window.MT5API.activeResolution || null
                        });
                    }
                    return await window.MT5API.placeOrder(params);
                },
                modifyPosition: async (params) => {
                    if (!window.MT5API) return { success: false };
                    return await window.MT5API.modifyPosition(params);
                },
                setDynamicSlRule: async (params) => {
                    if (!window.MT5API) return { success: false };
                    return await window.MT5API.setDynamicSlRule(params);
                },
                deleteDynamicSlRule: async (ticket, accountId = null) => {
                    if (!window.MT5API) return { success: false };
                    return await window.MT5API.deleteDynamicSlRule(ticket, accountId);
                },
                getDynamicSlRule: (ticket, accountId = null) => {
                    return window.MT5API ? window.MT5API.getDynamicSlRule(ticket, accountId) : null;
                },
                getTradeEntryTimeframe: (ticket, accountId = null) => {
                    return window.MT5API ? window.MT5API.getTradeEntryTimeframe(ticket, accountId) : null;
                },
                isGlobalStealthEnabled: () => window.MT5API ? window.MT5API.isGlobalStealthEnabled() : false,
                setGlobalStealthEnabled: (enabled) => window.MT5API ? window.MT5API.setGlobalStealthEnabled(Boolean(enabled)) : false,
                getStealthTarget: (ticket, accountId = null) => window.MT5API ? window.MT5API.getStealthTarget(ticket, accountId) : null,
                getAllStealthTargets: () => window.MT5API ? window.MT5API.getAllStealthTargets() : [],
                setStealthTarget: async (params) => window.MT5API ? await window.MT5API.setStealthTarget(params) : { success: false },
                deleteStealthTarget: async (ticket, accountId = null, restoreToBroker = false) => window.MT5API ? await window.MT5API.deleteStealthTarget(ticket, accountId, restoreToBroker) : { success: false },
                closePosition: async (params) => {
                    if (!window.MT5API) return { success: false };
                    return await window.MT5API.closePosition(params);
                },
                moveBreakEven: async (position) => {
                    if (!position || !position.ticket) return { success: false };
                    const buffer = (position.type === 'BUY' ? 0.10 : -0.10) * (position.symbol.includes('JPY') ? 0.01 : 0.0001);
                    const bePrice = roundPrice(position.open_price + buffer, position.symbol);
                    return await window.MT5API.modifyPosition({
                        ticket: position.ticket,
                        sl: bePrice,
                        tp: position.tp || 0.0,
                        accountId: position.account_id
                    });
                },
                closePartial: async (position, percent = 50) => {
                    if (!position || !position.ticket) return { success: false };
                    const closeLots = Math.max(0.01, Math.round((position.lots * (percent / 100)) * 100) / 100);
                    return await window.MT5API.closePosition({
                        ticket: position.ticket,
                        lots: closeLots,
                        accountId: position.account_id
                    });
                },
                subscribeQuotes: (symbol, cb) => {
                    if (window.MT5API) window.MT5API.subscribeQuotes(symbol, cb);
                },
                onPositionUpdate: (cb) => {
                    if (window.MT5API) window.MT5API.onPositionUpdate(cb);
                },
                onOrderUpdate: (cb) => {
                    if (window.MT5API && typeof window.MT5API.onOrderUpdate === 'function') window.MT5API.onOrderUpdate(cb);
                }
            });

            // 3. Register Fyers Adapter (Indian Markets)
            this.registerBroker('fyers', {
                name: 'Fyers',
                isReady: () => Boolean(window.FyersAPI && window.FyersAPI.getActiveAccount()),
                isConnected: () => {
                    if (!window.FyersAPI) return false;
                    const acc = window.FyersAPI.getActiveAccount();
                    return Boolean(acc && !window.FyersAPI.isAccountExpired(acc));
                },
                getActiveAccount: () => window.FyersAPI ? window.FyersAPI.getActiveAccount() : null,
                getAccountSummary: () => {
                    if (!window.FyersAPI) return null;
                    const acc = window.FyersAPI.getActiveAccount();
                    if (!acc) return null;
                    return {
                        connected: true,
                        brokerName: 'Fyers',
                        accountLogin: acc.fy_id,
                        appId: acc.app_id,
                        balance: 0.0,
                        equity: 0.0,
                        floatingPnl: 0.0,
                        usedMargin: 0.0,
                        freeMargin: 0.0,
                        currency: 'INR'
                    };
                },
                getPositions: async () => [],
                getOrders: async () => [],
                cancelOrder: async () => ({ success: false }),
                getHistory: async () => [],
                placeOrder: async () => ({ success: false, error: 'Fyers order placement integration active' }),
                modifyPosition: async () => ({ success: false }),
                closePosition: async () => ({ success: false }),
                moveBreakEven: async () => ({ success: false }),
                closePartial: async () => ({ success: false }),
                subscribeQuotes: () => {},
                onPositionUpdate: () => {}
            });

            // Bind update listeners
            if (window.MT5API) {
                window.MT5API.onPositionUpdate((pos) => {
                    if (this.getActiveBrokerKey() === 'mt5') {
                        this.notifyPositionListeners(pos);
                    }
                });
            }
            if (window.PaperTrading) {
                window.PaperTrading.onUpdate(() => {
                    if (this.getActiveBrokerKey() === 'paper') {
                        this.notifyPositionListeners(window.PaperTrading.getPositions());
                    }
                });
            }
        }

        registerBroker(name, adapter) {
            this.adapters[name.toLowerCase()] = adapter;
        }

        setBrokerMode(mode) {
            if (mode === 'paper') {
                // Paper trading is deferred until explicitly enabled; keep live routing active
                return;
            }
            this.activeBrokerMode = mode;
            try {
                localStorage.setItem('tv_trading_broker_mode', mode);
            } catch (_) {}
            this.notifyPositionListeners();
            if (window.TradeUI) {
                window.TradeUI.renderOnChartWidget();
                if (window.TradeUI.isPanelOpen) window.TradeUI.renderSidePanel();
            }
        }

        getMarketType(symbol = '') {
            let liveSym = symbol;
            if (!liveSym) {
                try {
                    if (window.tvWidget && typeof window.tvWidget.activeChart === 'function') {
                        liveSym = window.tvWidget.activeChart().symbol();
                    }
                } catch (_) {}
            }
            if (!liveSym && window.TradeUI && window.TradeUI.currentSymbol) {
                liveSym = window.TradeUI.currentSymbol;
            }
            if (!liveSym && typeof window !== 'undefined' && window.location && window.location.search) {
                try { liveSym = new URLSearchParams(window.location.search).get('symbol') || ''; } catch (_) {}
            }
            const sym = String(liveSym || '').toUpperCase();
            if (sym.includes('NSE:') || sym.includes('BSE:') || sym.includes('MCX:') || 
                sym.includes('NIFTY') || sym.includes('BANKNIFTY') || sym.includes('FINNIFTY') || 
                sym.includes('SENSEX') || sym.includes('RELIANCE') || sym.includes('TCS') || sym.includes('INFY')) {
                return 'indian';
            }
            return 'forex';
        }

        getActiveBrokerKey(symbol = null) {
            if (this.activeBrokerMode === 'mt5') return 'mt5';
            if (this.activeBrokerMode === 'fyers') return 'fyers';

            // 'auto' mode: strictly route to real live broker for chart market (Paper disabled for MT5 live)
            const market = this.getMarketType(symbol);
            if (market === 'indian') {
                return 'fyers';
            } else {
                return 'mt5';
            }
        }

        getActiveAdapter(symbol = null) {
            const key = this.getActiveBrokerKey(symbol);
            return this.adapters[key] || this.adapters['mt5'];
        }

        isBrokerConnected(symbol = null) {
            const adapter = this.getActiveAdapter(symbol);
            if (!adapter) return false;
            return typeof adapter.isConnected === 'function' ? adapter.isConnected() : Boolean(adapter.isReady && adapter.isReady());
        }

        _getMt5AccountsNeedingAlgo(params = {}) {
            const api = window.MT5API;
            if (!api || !Array.isArray(api.accounts)) return [];
            const multiAccounts = Array.from(api.multiAccountSelection || []);
            const targetIds = (multiAccounts.length > 1 || (params.broadcast && multiAccounts.length > 0))
                ? multiAccounts
                : [params.accountId || api.activeAccountId].filter(Boolean);
            return targetIds
                .map(id => api.accounts.find(a => String(a.id) === String(id) || String(a.login) === String(id)))
                .filter(acc => acc && acc.connected !== false && acc.is_connected !== false && acc.trade_allowed === false);
        }

        _promptEnableAlgoConfirmation(offAccounts = [], params = {}) {
            return new Promise((resolve) => {
                if (typeof document === 'undefined') {
                    resolve({ confirmed: false });
                    return;
                }
                if (this._pendingAlgoPromptDismiss) {
                    try { this._pendingAlgoPromptDismiss({ confirmed: false }); } catch (_) {}
                }
                const existing = document.getElementById('tv-algo-enable-confirm');
                if (existing) existing.remove();

                const isDark = Boolean(
                    document.body?.classList.contains('theme-dark') ||
                    document.documentElement?.getAttribute('data-theme') === 'dark' ||
                    (window.TradeUI && window.TradeUI.getTheme && window.TradeUI.getTheme().isDark)
                );
                const bg = isDark ? 'rgba(30,34,45,0.98)' : 'rgba(255,255,255,0.98)';
                const fg = isDark ? '#e5e7eb' : '#131722';
                const muted = isDark ? '#9ca3af' : '#6b7280';
                const bdr = isDark ? 'rgba(245,158,11,0.55)' : 'rgba(217,119,6,0.45)';
                const subBg = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(19,23,34,0.04)';

                const sym = String(params.symbol || 'MT5').split(':').pop();
                const side = String(params.type || params.side || 'BUY').toUpperCase();
                const ordKind = String(params.orderType || 'market').toUpperCase().replace('_', ' ');
                const pxVal = Number(params.price || 0);
                const ordLine = `${side} ${params.lots || ''} ${sym} · ${ordKind}${pxVal > 0 && ordKind !== 'MARKET' ? ` @ ${pxVal}` : ''}`.trim();
                const accNames = offAccounts.map(a => `${a.nickname || a.broker || 'MT5'} (#${a.login || a.id})`).join(', ');

                const card = document.createElement('div');
                card.id = 'tv-algo-enable-confirm';
                card.style.cssText = `
                    position: fixed; top: 64px; left: 50%; transform: translateX(-50%); z-index: 10095;
                    min-width: 320px; max-width: min(460px, calc(100vw - 24px));
                    background: ${bg}; color: ${fg}; border: 1px solid ${bdr}; border-radius: 10px;
                    box-shadow: 0 14px 36px rgba(0,0,0,0.34); backdrop-filter: blur(10px);
                    padding: 12px 14px; font-family: -apple-system, BlinkMacSystemFont, 'Trebuchet MS', Roboto, sans-serif;
                    font-size: 12px; display: flex; flex-direction: column; gap: 8px;
                `;
                const esc = (s) => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
                card.innerHTML = `
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
                        <div style="display:flex;align-items:center;gap:7px;font-weight:800;font-size:12.5px;color:#f59e0b;">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                            <span>Algo Trading is OFF on MT5</span>
                        </div>
                        <button type="button" id="tv-algo-confirm-close" title="Cancel (Esc)" style="border:none;background:transparent;color:${muted};cursor:pointer;font-size:14px;line-height:1;padding:2px 4px;">&#10005;</button>
                    </div>
                    <div style="padding:7px 9px;border-radius:7px;background:${subBg};display:flex;flex-direction:column;gap:3px;">
                        <div style="font-weight:700;font-size:11.5px;color:${fg};">${esc(ordLine)}</div>
                        ${accNames ? `<div style="font-size:10.5px;color:${muted};">Account: ${esc(accNames)}</div>` : ''}
                    </div>
                    <div id="tv-algo-confirm-err" style="display:none;color:#f23645;font-size:11px;font-weight:700;"></div>
                    <div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:2px;">
                        <button type="button" id="tv-algo-confirm-cancel" style="height:28px;padding:0 12px;border-radius:6px;border:1px solid ${isDark ? 'rgba(255,255,255,0.14)' : 'rgba(19,23,34,0.14)'};background:transparent;color:${muted};font-size:11.5px;font-weight:700;cursor:pointer;">Cancel</button>
                        <button type="button" id="tv-algo-confirm-enable" style="height:28px;padding:0 14px;border-radius:6px;border:none;background:#089981;color:#ffffff;font-size:11.5px;font-weight:800;cursor:pointer;display:inline-flex;align-items:center;gap:5px;">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                            <span>Turn On Algo &amp; Place Order</span>
                        </button>
                    </div>
                `;
                document.body.appendChild(card);

                const btnEnable = card.querySelector('#tv-algo-confirm-enable');
                const btnCancel = card.querySelector('#tv-algo-confirm-cancel');
                const btnClose = card.querySelector('#tv-algo-confirm-close');
                const errEl = card.querySelector('#tv-algo-confirm-err');
                let settled = false;

                const onKey = (ev) => {
                    if (ev.key === 'Escape') {
                        ev.preventDefault();
                        ev.stopPropagation();
                        finish({ confirmed: false });
                    }
                };
                const finish = (outcome) => {
                    if (settled) return;
                    settled = true;
                    document.removeEventListener('keydown', onKey, true);
                    if (this._pendingAlgoPromptDismiss === finish) this._pendingAlgoPromptDismiss = null;
                    card.remove();
                    resolve(outcome);
                };
                this._pendingAlgoPromptDismiss = finish;
                document.addEventListener('keydown', onKey, true);

                if (btnCancel) btnCancel.onclick = () => finish({ confirmed: false });
                if (btnClose) btnClose.onclick = () => finish({ confirmed: false });
                if (btnEnable) {
                    btnEnable.onclick = async () => {
                        if (!window.MT5API) return finish({ confirmed: false });
                        btnEnable.disabled = true;
                        btnEnable.style.opacity = '0.75';
                        btnEnable.textContent = 'Turning On…';
                        if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
                        try {
                            const targetIds = offAccounts.length > 0
                                ? offAccounts.map(a => a.id)
                                : [params.accountId || window.MT5API.activeAccountId].filter(Boolean);
                            for (const aid of targetIds) {
                                const enRes = await window.MT5API.ensureAutoTradingEnabled(aid);
                                if (!enRes || (enRes.success === false && enRes.trade_allowed === false)) {
                                    throw new Error((enRes && enRes.error) || 'Could not enable Algo Trading on MT5');
                                }
                            }
                            if (window.FyersAPI && typeof window.FyersAPI.showToast === 'function') {
                                window.FyersAPI.showToast('MT5 Algo Trading turned ON — placing order…', 'success');
                            }
                            finish({ confirmed: true });
                        } catch (err) {
                            if (errEl) {
                                errEl.textContent = String((err && err.message) || err || 'Enable failed');
                                errEl.style.display = 'block';
                            }
                            btnEnable.disabled = false;
                            btnEnable.style.opacity = '1';
                            btnEnable.textContent = 'Retry Turn On & Place';
                        }
                    };
                    setTimeout(() => { try { btnEnable.focus(); } catch (_) {} }, 0);
                }
            });
        }

        async placeOrder(params) {
            const brokerKey = this.getActiveBrokerKey(params && params.symbol);
            const adapter = this.getActiveAdapter(params && params.symbol);
            if (!adapter) return { success: false, error: 'No active broker adapter.' };
            const enriched = (params && !params.entryTimeframe && window.MT5API && window.MT5API.activeResolution)
                ? { ...params, entryTimeframe: window.MT5API.activeResolution }
                : params;

            if (brokerKey === 'mt5' && !(params && params._skipAlgoPrompt)) {
                const offAccounts = this._getMt5AccountsNeedingAlgo(enriched);
                if (offAccounts.length > 0) {
                    const pRes = await this._promptEnableAlgoConfirmation(offAccounts, enriched);
                    if (!pRes || !pRes.confirmed) {
                        return { success: false, cancelled: true, algoConfirmDismissed: true, error: 'Algo Trading is OFF (cancelled)' };
                    }
                }
            }

            const res = await adapter.placeOrder(enriched);
            const isAlgoErr = Boolean(
                brokerKey === 'mt5' &&
                res &&
                res.success === false &&
                !(params && params._skipAlgoPrompt) &&
                (res.code === 'ALGO_TRADING_DISABLED' ||
                 String(res.error || '').includes('Algo Trading is OFF') ||
                 String(res.error || '').includes('AutoTrading disabled by client'))
            );
            if (isAlgoErr) {
                let offNow = this._getMt5AccountsNeedingAlgo(enriched);
                if (offNow.length === 0 && window.MT5API) {
                    const fallbackAcc = window.MT5API.getActiveAccount && window.MT5API.getActiveAccount();
                    if (fallbackAcc) offNow = [fallbackAcc];
                }
                const pRes2 = await this._promptEnableAlgoConfirmation(offNow, enriched);
                if (!pRes2 || !pRes2.confirmed) {
                    return { success: false, cancelled: true, algoConfirmDismissed: true, error: 'Algo Trading is OFF (cancelled)' };
                }
                return await adapter.placeOrder({ ...enriched, _skipAlgoPrompt: true });
            }
            return res;
        }

        async modifyPosition(params) {
            const adapter = this.getActiveAdapter();
            if (!adapter) return { success: false, error: 'No active broker adapter.' };
            return await adapter.modifyPosition(params);
        }

        async setDynamicSlRule(params) {
            const adapter = this.getActiveAdapter(params ? params.symbol : null);
            if (!adapter || typeof adapter.setDynamicSlRule !== 'function') {
                return window.MT5API ? await window.MT5API.setDynamicSlRule(params) : { success: false, error: 'Dynamic SL not supported' };
            }
            return await adapter.setDynamicSlRule(params);
        }

        async deleteDynamicSlRule(ticket, accountId = null, symbol = null) {
            const adapter = this.getActiveAdapter(symbol);
            if (!adapter || typeof adapter.deleteDynamicSlRule !== 'function') {
                return window.MT5API ? await window.MT5API.deleteDynamicSlRule(ticket, accountId) : { success: false, error: 'Dynamic SL not supported' };
            }
            return await adapter.deleteDynamicSlRule(ticket, accountId);
        }

        getDynamicSlRule(ticket, accountId = null) {
            return window.MT5API && typeof window.MT5API.getDynamicSlRule === 'function'
                ? window.MT5API.getDynamicSlRule(ticket, accountId)
                : null;
        }

        getTradeEntryTimeframe(ticket, accountId = null) {
            return window.MT5API && typeof window.MT5API.getTradeEntryTimeframe === 'function'
                ? window.MT5API.getTradeEntryTimeframe(ticket, accountId)
                : null;
        }

        isGlobalStealthEnabled() {
            return window.MT5API && typeof window.MT5API.isGlobalStealthEnabled === 'function'
                ? window.MT5API.isGlobalStealthEnabled()
                : false;
        }

        setGlobalStealthEnabled(enabled) {
            return window.MT5API && typeof window.MT5API.setGlobalStealthEnabled === 'function'
                ? window.MT5API.setGlobalStealthEnabled(Boolean(enabled))
                : false;
        }

        getStealthTarget(ticket, accountId = null) {
            return window.MT5API && typeof window.MT5API.getStealthTarget === 'function'
                ? window.MT5API.getStealthTarget(ticket, accountId)
                : null;
        }

        getAllStealthTargets() {
            return window.MT5API && typeof window.MT5API.getAllStealthTargets === 'function'
                ? window.MT5API.getAllStealthTargets()
                : [];
        }

        async setStealthTarget(params) {
            const adapter = this.getActiveAdapter(params ? params.symbol : null);
            if (!adapter || typeof adapter.setStealthTarget !== 'function') {
                return window.MT5API ? await window.MT5API.setStealthTarget(params) : { success: false, error: 'Stealth not supported' };
            }
            return await adapter.setStealthTarget(params);
        }

        async deleteStealthTarget(ticket, accountId = null, restoreToBroker = false, symbol = null) {
            const adapter = this.getActiveAdapter(symbol);
            if (!adapter || typeof adapter.deleteStealthTarget !== 'function') {
                return window.MT5API ? await window.MT5API.deleteStealthTarget(ticket, accountId, restoreToBroker) : { success: false, error: 'Stealth not supported' };
            }
            return await adapter.deleteStealthTarget(ticket, accountId, restoreToBroker);
        }

        async modifyOrder(params, brokerKey = null) {
            const adapter = brokerKey ? this.adapters[brokerKey] : this.getActiveAdapter();
            if (!adapter || typeof adapter.modifyOrder !== 'function') return { success: false, error: 'Modify order not supported' };
            return await adapter.modifyOrder(params);
        }

        async closePosition(params) {
            const adapter = this.getActiveAdapter();
            if (!adapter) return { success: false, error: 'No active broker adapter.' };
            return await adapter.closePosition(params);
        }

        async moveBreakEven(position) {
            const adapter = this.getActiveAdapter(position ? position.symbol : null);
            if (!adapter || !adapter.moveBreakEven) return { success: false };
            return await adapter.moveBreakEven(position);
        }

        async closePartial(position, percent = 50) {
            const adapter = this.getActiveAdapter(position ? position.symbol : null);
            if (!adapter || !adapter.closePartial) return { success: false };
            return await adapter.closePartial(position, percent);
        }

        async flatten(symbol = null) {
            const targetSymbol = symbol || (window.TradeUI ? window.TradeUI.currentSymbol : null);
            const adapter = this.getActiveAdapter(targetSymbol);
            if (!adapter || typeof adapter.getPositions !== 'function') return { success: false };
            const positions = await adapter.getPositions();
            const cleanSym = targetSymbol ? targetSymbol.split(':').pop().toUpperCase() : null;
            const targetPos = cleanSym ? positions.filter(p => p.symbol.split(':').pop().toUpperCase() === cleanSym) : positions;
            let count = 0;
            for (const pos of targetPos) {
                await this.closePosition({ ticket: pos.ticket, symbol: pos.symbol, lots: pos.lots });
                count++;
            }
            this.notifyPositionListeners();
            return { success: true, count };
        }

        async cancelAllOrders(symbol = null) {
            const targetSymbol = symbol || (window.TradeUI ? window.TradeUI.currentSymbol : null);
            const adapter = this.getActiveAdapter(targetSymbol);
            if (!adapter || typeof adapter.getOrders !== 'function') return { success: false };
            const orders = await adapter.getOrders();
            const cleanSym = targetSymbol ? targetSymbol.split(':').pop().toUpperCase() : null;
            const targetOrders = cleanSym ? orders.filter(o => o.symbol.split(':').pop().toUpperCase() === cleanSym) : orders;
            let count = 0;
            for (const o of targetOrders) {
                await this.cancelOrder(o.ticket || o.id);
                count++;
            }
            return { success: true, count };
        }

        async reverse(symbol = null) {
            const targetSymbol = symbol || (window.TradeUI ? window.TradeUI.currentSymbol : null);
            const adapter = this.getActiveAdapter(targetSymbol);
            if (!adapter || typeof adapter.getPositions !== 'function') return { success: false };
            const positions = await adapter.getPositions();
            const cleanSym = targetSymbol ? targetSymbol.split(':').pop().toUpperCase() : null;
            const targetPos = cleanSym ? positions.filter(p => p.symbol.split(':').pop().toUpperCase() === cleanSym) : positions;
            if (!targetPos || targetPos.length === 0) return { success: false, error: 'No position to reverse' };

            for (const pos of targetPos) {
                await this.closePosition({ ticket: pos.ticket, symbol: pos.symbol, lots: pos.lots });
                const oppositeSide = (pos.type === 'BUY' || pos.side === 'BUY') ? 'SELL' : 'BUY';
                await this.placeOrder({
                    symbol: pos.symbol,
                    side: oppositeSide,
                    orderType: 'market',
                    lots: pos.lots,
                    comment: 'DOM Reverse'
                });
            }
            this.notifyPositionListeners();
            return { success: true };
        }

        async getPositions(brokerKey = null) {
            const adapter = brokerKey ? this.adapters[brokerKey] : this.getActiveAdapter();
            if (!adapter || typeof adapter.getPositions !== 'function') return [];
            return await adapter.getPositions();
        }

        async getOrders(brokerKey = null) {
            const adapter = brokerKey ? this.adapters[brokerKey] : this.getActiveAdapter();
            if (!adapter || typeof adapter.getOrders !== 'function') return [];
            return await adapter.getOrders();
        }

        async cancelOrder(ticketOrParams, brokerKey = null, accountId = null) {
            const adapter = brokerKey ? this.adapters[brokerKey] : this.getActiveAdapter();
            if (!adapter || typeof adapter.cancelOrder !== 'function') return { success: false, error: 'Cancel order not supported' };
            return await adapter.cancelOrder(ticketOrParams, accountId);
        }

        async getHistory(brokerKey = null) {
            const adapter = brokerKey ? this.adapters[brokerKey] : this.getActiveAdapter();
            if (!adapter || typeof adapter.getHistory !== 'function') return [];
            return await adapter.getHistory();
        }

        getAccountSummary(brokerKey = null) {
            const adapter = brokerKey ? this.adapters[brokerKey] : this.getActiveAdapter();
            if (!adapter || typeof adapter.getAccountSummary !== 'function') return null;
            return adapter.getAccountSummary();
        }

        onPositionUpdate(cb) {
            this.positionListeners.add(cb);
            const adapter = this.getActiveAdapter();
            if (adapter && typeof adapter.getPositions === 'function') {
                adapter.getPositions().then(pos => cb(pos));
            }
        }

        notifyPositionListeners(positions = null) {
            if (positions === null) {
                const adapter = this.getActiveAdapter();
                if (adapter && typeof adapter.getPositions === 'function') {
                    adapter.getPositions().then(pos => {
                        this.positionListeners.forEach(cb => { try { cb(pos); } catch (_) {} });
                    });
                    return;
                }
            }
            this.positionListeners.forEach(cb => {
                try { cb(positions || []); } catch (_) {}
            });
        }
    }

    function roundPrice(price, symbol) {
        if (!price) return 0.0;
        if (symbol.includes('JPY') || symbol.includes('US30') || symbol.includes('NAS')) {
            return Math.round(price * 100) / 100;
        }
        return Math.round(price * 100000) / 100000;
    }

    window.TradingEngine = new TradingEngine();

})(window);
