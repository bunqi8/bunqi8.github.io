/**
 * Unified Resizable & Pluggable Bottom Dock (Lazy-Loaded Post-Chart-Ready)
 *
 * Unifies Trading Panel, Strategy Tester, future pluggable module tabs,
 * live account / Exit All quick controls, and status pills into a single
 * TradingView-style bottom strip + draggable/collapsible/detachable drawer.
 */
(function (window) {
    'use strict';

    if (window.TVBottomDock) return;

    const STORAGE_KEY = 'tv_bottom_dock_state_v1';
    const STRIP_HEIGHT = 34;
    const MIN_HEIGHT = 170;

    function escHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    class BottomDockManager {
        constructor() {
            this.tabs = new Map();
            this.tabOrder = [];
            this.activeTabId = 'trading';
            this.isOpen = false;
            this.isFullscreen = false;
            this.height = 300;
            this.root = null;
            this.bodyEl = null;
            this.tabsEl = null;
            this.slots = new Map();
            this._statusObserver = null;
            this._syncTimer = null;
            this._lastSyncSig = '';

            this.loadState();
            this.injectStyles();
            this.buildDOM();
            this.bindResizer();
            this.registerBuiltInTabs();
            this.adoptStatusDock();
            this.bindGlobalSyncEvents();

            window.__tvBottomDockActive = true;
            this.applyInitialExistingPanels();
            this.renderTabs();
            this.syncTradingControls();
            this.syncLayout();
        }

        loadState() {
            try {
                const raw = localStorage.getItem(STORAGE_KEY);
                if (!raw) return;
                const parsed = JSON.parse(raw);
                if (typeof parsed.activeTabId === 'string' && parsed.activeTabId) {
                    this.activeTabId = parsed.activeTabId;
                }
                if (typeof parsed.isOpen === 'boolean') {
                    this.isOpen = parsed.isOpen;
                }
                if (Number.isFinite(Number(parsed.height)) && Number(parsed.height) >= MIN_HEIGHT) {
                    this.height = Number(parsed.height);
                }
            } catch (_) {}
        }

        saveState() {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify({
                    activeTabId: this.activeTabId,
                    isOpen: this.isOpen,
                    height: Math.round(this.height || 300)
                }));
            } catch (_) {}
        }

        getTheme() {
            const tradeUI = window.TradeUIInstance;
            if (tradeUI && typeof tradeUI.getTheme === 'function') {
                try {
                    const t = tradeUI.getTheme();
                    return {
                        isDark: Boolean(t.isDark),
                        stripBg: t.isDark ? '#181c27' : '#f4f6fa',
                        panelBg: t.panelBg || (t.isDark ? '#131722' : '#ffffff'),
                        text: t.text || (t.isDark ? '#d1d4dc' : '#131722'),
                        textMuted: t.textMuted || (t.isDark ? '#868993' : '#64748b'),
                        border: t.border || (t.isDark ? '#2a2e39' : '#e0e3eb'),
                        hoverBg: t.isDark ? 'rgba(255,255,255,0.06)' : 'rgba(19,23,34,0.05)',
                        accent: '#2962ff'
                    };
                } catch (_) {}
            }
            const isDark = Boolean(
                (window.tvWidget && typeof window.tvWidget.getTheme === 'function' && String(window.tvWidget.getTheme()).toLowerCase() === 'dark') ||
                document.documentElement.classList.contains('theme-dark')
            );
            return {
                isDark,
                stripBg: isDark ? '#181c27' : '#f4f6fa',
                panelBg: isDark ? '#131722' : '#ffffff',
                text: isDark ? '#d1d4dc' : '#131722',
                textMuted: isDark ? '#868993' : '#64748b',
                border: isDark ? '#2a2e39' : '#e0e3eb',
                hoverBg: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(19,23,34,0.05)',
                accent: '#2962ff'
            };
        }

        injectStyles() {
            if (document.getElementById('tv-bottom-dock-styles')) return;
            const style = document.createElement('style');
            style.id = 'tv-bottom-dock-styles';
            style.textContent = `
                #tv-bottom-dock {
                    position: fixed;
                    bottom: 0;
                    left: 0;
                    right: 0;
                    z-index: 9998;
                    display: flex;
                    flex-direction: column;
                    box-sizing: border-box;
                    font-family: -apple-system, BlinkMacSystemFont, 'Trebuchet MS', Roboto, Ubuntu, sans-serif;
                    box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.06);
                    transition: height 0.16s cubic-bezier(0.4, 0, 0.2, 1);
                }
                body.st-resizing #tv-bottom-dock {
                    transition: none !important;
                }
                #tv-bottom-dock.dock-fullscreen {
                    top: 0 !important;
                    left: 0 !important;
                    right: 0 !important;
                    bottom: 0 !important;
                    width: 100vw !important;
                    height: 100vh !important;
                    z-index: 10005 !important;
                }
                #tv-dock-resizer {
                    position: absolute;
                    top: -3px;
                    left: 0;
                    right: 0;
                    height: 7px;
                    cursor: ns-resize;
                    z-index: 30;
                    display: none;
                }
                #tv-bottom-dock.dock-open:not(.dock-fullscreen) #tv-dock-resizer {
                    display: block;
                }
                #tv-dock-resizer:hover,
                #tv-dock-resizer.active {
                    background: linear-gradient(to bottom, transparent 2px, #2962ff 3px, #2962ff 5px, transparent 5px);
                }
                #tv-dock-strip {
                    height: ${STRIP_HEIGHT}px;
                    min-height: ${STRIP_HEIGHT}px;
                    display: flex;
                    align-items: stretch;
                    justify-content: space-between;
                    gap: 8px;
                    padding: 0 8px 0 6px;
                    box-sizing: border-box;
                    user-select: none;
                    position: relative;
                    z-index: 15;
                }
                #tv-dock-tabs {
                    display: flex;
                    align-items: flex-end;
                    gap: 2px;
                    overflow-x: auto;
                    scrollbar-width: none;
                    flex: 1 1 auto;
                    min-width: 0;
                    padding-top: 3px;
                }
                #tv-dock-tabs::-webkit-scrollbar { display: none; }
                .tv-dock-tab-btn {
                    display: inline-flex;
                    align-items: center;
                    gap: 6px;
                    height: 30px;
                    padding: 0 12px;
                    border: 1px solid transparent;
                    border-bottom: none;
                    border-radius: 6px 6px 0 0;
                    background: transparent;
                    font-size: 12px;
                    font-weight: 600;
                    cursor: pointer;
                    white-space: nowrap;
                    flex-shrink: 0;
                    transition: background 0.12s, color 0.12s;
                    position: relative;
                }
                .tv-dock-tab-btn.active.dock-is-open {
                    margin-bottom: -1px;
                    height: 31px;
                }
                .tv-dock-tab-badge {
                    font-size: 10px;
                    font-weight: 700;
                    padding: 1px 6px;
                    border-radius: 10px;
                    line-height: 1.3;
                }
                .tv-dock-tab-sub {
                    font-size: 9.5px;
                    font-weight: 700;
                    padding: 1px 5px;
                    border-radius: 4px;
                    background: rgba(41, 98, 255, 0.12);
                    color: #2962ff;
                }
                #tv-dock-right {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                    flex-shrink: 0;
                }
                .tv-dock-chip-btn {
                    display: inline-flex;
                    align-items: center;
                    gap: 5px;
                    height: 24px;
                    padding: 0 8px;
                    border-radius: 4px;
                    font-size: 11px;
                    font-weight: 600;
                    cursor: pointer;
                    white-space: nowrap;
                }
                #tv-dock-status-slot {
                    display: inline-flex;
                    align-items: center;
                    gap: 5px;
                }
                #tv-dock-status-slot > * {
                    position: relative !important;
                    bottom: auto !important;
                    left: auto !important;
                    transform: none !important;
                }
                .tv-dock-win-btn {
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    width: 24px;
                    height: 24px;
                    border-radius: 4px;
                    border: none;
                    background: transparent;
                    cursor: pointer;
                    padding: 0;
                }
                #tv-dock-body {
                    flex: 1 1 auto;
                    min-height: 0;
                    position: relative;
                    overflow: hidden;
                    display: none;
                }
                #tv-bottom-dock.dock-open #tv-dock-body {
                    display: flex;
                    flex-direction: column;
                }
                .tv-dock-slot {
                    width: 100%;
                    height: 100%;
                    display: none;
                    flex-direction: column;
                    min-height: 0;
                    overflow: hidden;
                }
                .tv-dock-slot.active {
                    display: flex;
                }
                /* Hosted child overrides so native panels fit seamlessly inside the dock */
                #tv-dock-body #tv-trade-bottom-panel {
                    position: relative !important;
                    left: auto !important;
                    right: auto !important;
                    bottom: auto !important;
                    width: 100% !important;
                    height: 100% !important;
                    flex: 1 1 auto !important;
                    border-top: none !important;
                    box-shadow: none !important;
                    z-index: 1 !important;
                }
                #tv-dock-body #tv-bottom-drag-handle,
                #tv-dock-body #tv-bottom-btn-min,
                #tv-dock-body #tv-bottom-btn-max,
                #tv-dock-body #tv-bottom-btn-close {
                    display: none !important;
                }
                #tv-dock-body #strategy-tester-panel:not(.detached) {
                    position: relative !important;
                    left: auto !important;
                    right: auto !important;
                    bottom: auto !important;
                    top: auto !important;
                    width: 100% !important;
                    height: 100% !important;
                    flex: 1 1 auto !important;
                    border-top: none !important;
                    box-shadow: none !important;
                    z-index: 1 !important;
                }
                #tv-dock-body #strategy-tester-panel:not(.detached) #st-drag-resizer,
                #tv-dock-body #strategy-tester-panel:not(.detached) #st-btn-collapse,
                #tv-dock-body #strategy-tester-panel:not(.detached) #st-btn-maximize,
                #tv-dock-body #strategy-tester-panel:not(.detached) #st-btn-detach,
                #tv-dock-body #strategy-tester-panel:not(.detached) #st-btn-close {
                    display: none !important;
                }
                #tv-trade-bottom-launcher,
                #st-launcher-pill {
                    display: none !important;
                }
                @media (max-width: 780px) {
                    #tv-dock-status-slot { display: none !important; }
                    #tv-dock-acc-bal { display: none !important; }
                }
            `;
            document.head.appendChild(style);
        }

        buildDOM() {
            const existing = document.getElementById('tv-bottom-dock');
            if (existing) existing.remove();

            const root = document.createElement('div');
            root.id = 'tv-bottom-dock';
            root.innerHTML = `
                <div id="tv-dock-resizer" title="Drag to resize bottom panel (Double-click to toggle)"></div>
                <div id="tv-dock-strip">
                    <div id="tv-dock-tabs"></div>
                    <div id="tv-dock-right">
                        <button id="tv-dock-acc-chip" type="button" class="tv-dock-chip-btn" style="display:none;">
                            <span id="tv-dock-acc-dot" style="width:6.5px;height:6.5px;border-radius:50%;flex-shrink:0;"></span>
                            <span id="tv-dock-acc-name">Account</span>
                            <span id="tv-dock-acc-bal" style="padding-left:6px;font-weight:700;font-variant-numeric:tabular-nums;"></span>
                        </button>
                        <button id="tv-dock-exit-all" type="button" class="tv-dock-chip-btn" style="display:none;">✕ Exit All</button>
                        <div id="tv-dock-status-slot"></div>
                        <button id="tv-dock-btn-detach" type="button" class="tv-dock-win-btn" title="Pop out active tab to floating window" style="display:none;">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>
                        </button>
                        <button id="tv-dock-btn-maximize" type="button" class="tv-dock-win-btn" title="Maximize panel"></button>
                        <button id="tv-dock-btn-collapse" type="button" class="tv-dock-win-btn" title="Expand / Collapse panel"></button>
                    </div>
                </div>
                <div id="tv-dock-body"></div>
            `;
            document.body.appendChild(root);

            this.root = root;
            this.tabsEl = root.querySelector('#tv-dock-tabs');
            this.bodyEl = root.querySelector('#tv-dock-body');

            root.querySelector('#tv-dock-btn-collapse').onclick = () => this.toggleOpen();
            root.querySelector('#tv-dock-btn-maximize').onclick = () => this.toggleFullscreen();
            root.querySelector('#tv-dock-btn-detach').onclick = () => this.detachActiveTab();
            root.querySelector('#tv-dock-acc-chip').onclick = () => {
                if (window.TradeUIInstance) {
                    window.TradeUIInstance.bottomActiveTab = 'balance';
                }
                this.openTab('trading');
            };
            root.querySelector('#tv-dock-exit-all').onclick = (e) => {
                if (window.TradeUIInstance && typeof window.TradeUIInstance.openExitAllConfirmModal === 'function') {
                    window.TradeUIInstance.openExitAllConfirmModal({ includePending: Boolean(e && e.shiftKey) });
                }
            };

            this.applyTheme();
        }

        applyTheme() {
            if (!this.root) return;
            const theme = this.getTheme();
            const strip = this.root.querySelector('#tv-dock-strip');
            this.root.style.background = theme.panelBg;
            this.root.style.borderTop = `1px solid ${theme.border}`;
            this.root.style.color = theme.text;
            if (strip) {
                strip.style.background = theme.stripBg;
                strip.style.borderBottom = this.isOpen ? `1px solid ${theme.border}` : 'none';
            }
            this.root.querySelectorAll('.tv-dock-win-btn').forEach((btn) => {
                btn.style.color = theme.textMuted;
            });
            this.updateWindowButtons();
        }

        registerTab(def) {
            if (!def || !def.id) return;
            const existing = this.tabs.get(def.id);
            const merged = Object.assign({
                order: 50,
                visible: true,
                badge: '',
                subBadge: '',
                canDetach: false
            }, existing || {}, def);

            this.tabs.set(def.id, merged);
            if (!this.tabOrder.includes(def.id)) {
                this.tabOrder.push(def.id);
            }
            this.tabOrder.sort((a, b) => (this.tabs.get(a)?.order || 50) - (this.tabs.get(b)?.order || 50));

            if (!this.slots.has(def.id) && this.bodyEl) {
                const slot = document.createElement('div');
                slot.className = 'tv-dock-slot';
                slot.id = `tv-dock-slot-${def.id}`;
                this.bodyEl.appendChild(slot);
                this.slots.set(def.id, slot);
            }
            this.renderTabs();
            if (this.isOpen && this.activeTabId === def.id) {
                this.mountTab(def.id);
            }
        }

        updateTab(id, patch) {
            const tab = this.tabs.get(id);
            if (!tab) return;
            Object.assign(tab, patch || {});
            this.renderTabs();
            this.updateWindowButtons();
        }

        registerBuiltInTabs() {
            this.registerTab({
                id: 'trading',
                title: 'Trading Panel',
                order: 10,
                visible: true,
                canDetach: false,
                icon: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>`,
                mount: (slot) => {
                    const ui = window.TradeUIInstance;
                    if (!ui) return;
                    ui.isBottomPanelOpen = true;
                    ui.renderBottomTradingPanel();
                    const panel = document.getElementById(ui.bottomPanelId);
                    if (panel && panel.parentElement !== slot) {
                        slot.appendChild(panel);
                    }
                    if (panel) panel.style.display = 'flex';
                },
                unmount: () => {
                    const ui = window.TradeUIInstance;
                    if (!ui) return;
                    ui.isBottomPanelOpen = false;
                    const panel = document.getElementById(ui.bottomPanelId);
                    if (panel) panel.style.display = 'none';
                }
            });

            this.registerTab({
                id: 'strategy',
                title: 'Strategy Tester',
                order: 20,
                visible: this.hasActiveStrategy(),
                canDetach: true,
                icon: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>`,
                mount: (slot) => {
                    const st = window.StrategyTesterUI;
                    if (!st || !st.container) return;
                    if (st.isDetached) {
                        // Re-dock smoothly when user opens the Strategy tab inside the dock
                        st.isDetached = false;
                        st.isCollapsed = false;
                        st.isFullscreen = false;
                        st.container.classList.remove('detached', 'collapsed', 'fullscreen');
                    }
                    if (st.container.parentElement !== slot) {
                        slot.appendChild(st.container);
                    }
                    st.container.style.display = 'flex';
                    st.updateHeaderActionButtons();
                    if (st.currentData) st.renderActiveTab();
                    this.updateTab('strategy', { subBadge: '' });
                },
                unmount: () => {
                    const st = window.StrategyTesterUI;
                    if (!st || !st.container || st.isDetached) return;
                    st.container.style.display = 'none';
                },
                detach: () => {
                    const st = window.StrategyTesterUI;
                    if (!st || !st.container) return;
                    if (!st.isDetached) {
                        if (st.container.parentElement !== document.body) {
                            document.body.appendChild(st.container);
                        }
                        st.toggleDetach();
                        st.container.style.display = 'flex';
                        this.updateTab('strategy', { subBadge: 'Floating' });
                        const fallback = this.getVisibleTabs().find((t) => t.id !== 'strategy');
                        if (fallback) {
                            this.openTab(fallback.id);
                        } else {
                            this.collapse();
                        }
                    }
                }
            });
        }

        hasActiveStrategy() {
            const st = window.StrategyTesterUI;
            if (!st) return false;
            if (st.currentData) return true;
            if (window.StrategyEngine && window.StrategyEngine.instances && window.StrategyEngine.instances.size > 0) return true;
            return Boolean(st.container && st.container.style.display !== 'none');
        }

        applyInitialExistingPanels() {
            const st = window.StrategyTesterUI;
            if (st && st.container && this.hasActiveStrategy()) {
                this.syncStrategyTab({ name: st.currentData && st.currentData.strategyName });
                if (st.isDetached) {
                    this.updateTab('strategy', { subBadge: 'Floating' });
                } else if (st.container.style.display !== 'none' && !st.isCollapsed) {
                    this.activeTabId = 'strategy';
                    this.isOpen = true;
                }
            }
            const ui = window.TradeUIInstance;
            if (ui && ui.isBottomPanelOpen) {
                if (!this.isOpen) {
                    this.activeTabId = 'trading';
                    this.isOpen = true;
                }
            }
            if (this.isOpen) {
                this.mountTab(this.activeTabId);
            }
        }

        getVisibleTabs() {
            return this.tabOrder
                .map((id) => this.tabs.get(id))
                .filter((t) => t && t.visible);
        }

        renderTabs() {
            if (!this.tabsEl) return;
            const theme = this.getTheme();
            const visible = this.getVisibleTabs();
            if (!visible.some((t) => t.id === this.activeTabId) && visible.length) {
                this.activeTabId = visible[0].id;
            }

            this.tabsEl.innerHTML = '';
            for (const tab of visible) {
                const isActive = tab.id === this.activeTabId;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `tv-dock-tab-btn${isActive ? ' active' : ''}${this.isOpen ? ' dock-is-open' : ''}`;
                btn.dataset.dockTab = tab.id;

                if (isActive && this.isOpen) {
                    btn.style.background = theme.panelBg;
                    btn.style.color = theme.accent;
                    btn.style.borderColor = theme.border;
                    btn.style.borderTop = `2px solid ${theme.accent}`;
                } else if (isActive) {
                    btn.style.background = 'transparent';
                    btn.style.color = theme.text;
                    btn.style.borderBottom = `2px solid ${theme.accent}`;
                } else {
                    btn.style.background = 'transparent';
                    btn.style.color = theme.textMuted;
                }

                const badgeHtml = tab.badge
                    ? `<span class="tv-dock-tab-badge" style="background:${isActive ? theme.accent : (theme.isDark ? '#2a2e39' : '#131722')};color:#ffffff;">${escHtml(tab.badge)}</span>`
                    : '';
                const subHtml = tab.subBadge
                    ? `<span class="tv-dock-tab-sub">${escHtml(tab.subBadge)}</span>`
                    : '';

                btn.innerHTML = `${tab.icon || ''}<span>${escHtml(tab.title)}</span>${badgeHtml}${subHtml}`;
                btn.onmouseenter = () => {
                    if (!(isActive && this.isOpen)) btn.style.background = theme.hoverBg;
                };
                btn.onmouseleave = () => {
                    if (!(isActive && this.isOpen)) btn.style.background = 'transparent';
                };
                btn.onclick = () => {
                    if (isActive && this.isOpen && !(tab.id === 'strategy' && window.StrategyTesterUI && window.StrategyTesterUI.isDetached)) {
                        this.collapse();
                    } else {
                        this.openTab(tab.id);
                    }
                };
                this.tabsEl.appendChild(btn);
            }
        }

        mountTab(id) {
            const target = this.tabs.get(id);
            if (!target) return;
            for (const [tid, slot] of this.slots.entries()) {
                const t = this.tabs.get(tid);
                if (tid === id) {
                    slot.classList.add('active');
                    if (t && typeof t.mount === 'function') {
                        try { t.mount(slot, this); } catch (err) { console.error(`[TVBottomDock] mount ${tid}:`, err); }
                    }
                } else {
                    slot.classList.remove('active');
                    if (t && typeof t.unmount === 'function') {
                        try { t.unmount(slot, this); } catch (_) {}
                    }
                }
            }
        }

        openTab(id) {
            const tab = this.tabs.get(id);
            if (!tab) return;
            if (!tab.visible) tab.visible = true;
            this.activeTabId = id;
            this.isOpen = true;
            this.applyTheme();
            this.renderTabs();
            this.mountTab(id);
            this.updateWindowButtons();
            this.syncLayout();
            this.saveState();
        }

        collapse() {
            this.isOpen = false;
            this.isFullscreen = false;
            if (this.root) this.root.classList.remove('dock-fullscreen');
            for (const [tid, slot] of this.slots.entries()) {
                slot.classList.remove('active');
                const t = this.tabs.get(tid);
                if (t && typeof t.unmount === 'function') {
                    try { t.unmount(slot, this); } catch (_) {}
                }
            }
            this.applyTheme();
            this.renderTabs();
            this.updateWindowButtons();
            this.syncLayout();
            this.saveState();
        }

        toggleOpen() {
            if (this.isOpen) {
                this.collapse();
            } else {
                this.openTab(this.activeTabId);
            }
        }

        toggleFullscreen() {
            if (!this.isOpen) this.isOpen = true;
            this.isFullscreen = !this.isFullscreen;
            if (this.root) {
                this.root.classList.toggle('dock-fullscreen', this.isFullscreen);
            }
            this.mountTab(this.activeTabId);
            this.updateWindowButtons();
            this.syncLayout();
        }

        detachActiveTab() {
            const tab = this.tabs.get(this.activeTabId);
            if (tab && tab.canDetach && typeof tab.detach === 'function') {
                tab.detach(this);
            }
        }

        updateWindowButtons() {
            if (!this.root) return;
            this.root.classList.toggle('dock-open', this.isOpen);

            const tab = this.tabs.get(this.activeTabId);
            const detachBtn = this.root.querySelector('#tv-dock-btn-detach');
            const maxBtn = this.root.querySelector('#tv-dock-btn-maximize');
            const colBtn = this.root.querySelector('#tv-dock-btn-collapse');

            if (detachBtn) {
                const canDetach = Boolean(this.isOpen && !this.isFullscreen && tab && tab.canDetach);
                detachBtn.style.display = canDetach ? 'inline-flex' : 'none';
            }
            if (maxBtn) {
                maxBtn.style.display = this.isOpen ? 'inline-flex' : 'none';
                maxBtn.innerHTML = this.isFullscreen
                    ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`
                    : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/></svg>`;
                maxBtn.title = this.isFullscreen ? 'Restore size' : 'Maximize panel';
            }
            if (colBtn) {
                colBtn.style.display = this.isFullscreen ? 'none' : 'inline-flex';
                colBtn.innerHTML = this.isOpen
                    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`
                    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>`;
                colBtn.title = this.isOpen ? 'Collapse to bottom bar' : 'Expand panel';
            }
        }

        bindResizer() {
            const handle = this.root.querySelector('#tv-dock-resizer');
            if (!handle) return;
            let dragging = false;
            let startY = 0;
            let startH = 0;

            handle.addEventListener('pointerdown', (e) => {
                if (!this.isOpen || this.isFullscreen) return;
                dragging = true;
                startY = e.clientY;
                startH = this.height || 300;
                handle.classList.add('active');
                document.body.classList.add('st-resizing', 'st-resizing-ns');
                document.querySelectorAll('iframe').forEach((f) => { f.style.pointerEvents = 'none'; });
                try { handle.setPointerCapture(e.pointerId); } catch (_) {}
                e.preventDefault();
            });

            const onMove = (e) => {
                if (!dragging) return;
                const maxH = Math.floor(window.innerHeight * 0.85);
                this.height = Math.max(MIN_HEIGHT, Math.min(maxH, startH + (startY - e.clientY)));
                this.syncLayout();
            };

            const onUp = (e) => {
                if (!dragging) return;
                dragging = false;
                handle.classList.remove('active');
                document.body.classList.remove('st-resizing', 'st-resizing-ns');
                document.querySelectorAll('iframe').forEach((f) => { f.style.pointerEvents = ''; });
                try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
                this.saveState();
                window.dispatchEvent(new Event('resize'));
            };

            handle.addEventListener('pointermove', onMove);
            handle.addEventListener('pointerup', onUp);
            handle.addEventListener('pointercancel', onUp);
            window.addEventListener('pointerup', onUp);
            handle.addEventListener('dblclick', () => this.toggleOpen());
        }

        syncLayout() {
            if (!this.root) return;
            const ui = window.TradeUIInstance;
            const isSideDocked = Boolean(ui && ui.isOrderTicketOpen && ui.dockMode === 'docked');
            const sideWidth = isSideDocked ? 315 : 0;
            const dockHeight = this.isFullscreen ? window.innerHeight : (this.isOpen ? Math.round(this.height || 300) : STRIP_HEIGHT);

            if (!this.isFullscreen) {
                this.root.style.height = `${dockHeight}px`;
                if (isSideDocked && ui.dockSide === 'right') {
                    this.root.style.left = '0';
                    this.root.style.right = `${sideWidth}px`;
                    this.root.style.width = `calc(100% - ${sideWidth}px)`;
                } else if (isSideDocked && ui.dockSide === 'left') {
                    this.root.style.left = `${sideWidth}px`;
                    this.root.style.right = '0';
                    this.root.style.width = `calc(100% - ${sideWidth}px)`;
                } else {
                    this.root.style.left = '0';
                    this.root.style.right = '0';
                    this.root.style.width = '100%';
                }
            }

            const chartCont = document.getElementById('tv_chart_container');
            if (chartCont) {
                if (this.isFullscreen) {
                    chartCont.style.display = 'none';
                } else {
                    chartCont.style.display = 'block';
                    if (isSideDocked && ui.dockSide === 'right') {
                        chartCont.style.width = `calc(100% - ${sideWidth}px)`;
                        chartCont.style.left = '0';
                        chartCont.style.right = `${sideWidth}px`;
                    } else if (isSideDocked && ui.dockSide === 'left') {
                        chartCont.style.width = `calc(100% - ${sideWidth}px)`;
                        chartCont.style.left = `${sideWidth}px`;
                        chartCont.style.right = '0';
                    } else {
                        chartCont.style.width = '100%';
                        chartCont.style.left = '0';
                        chartCont.style.right = '0';
                    }
                    chartCont.style.bottom = `${dockHeight}px`;
                    chartCont.style.height = `calc(100% - ${dockHeight}px)`;
                }
            }
            const layoutSig = `${this.isFullscreen}|${dockHeight}|${isSideDocked ? ui.dockSide : 'none'}`;
            if (layoutSig !== this._lastLayoutSig) {
                this._lastLayoutSig = layoutSig;
                window.dispatchEvent(new Event('resize'));
            }
        }

        syncTradingControls() {
            if (!this.root) return;
            const ui = window.TradeUIInstance;
            const accChip = this.root.querySelector('#tv-dock-acc-chip');
            const exitBtn = this.root.querySelector('#tv-dock-exit-all');
            if (!ui || typeof ui._getLiveAccountStatusDisplay !== 'function') return;

            const theme = this.getTheme();
            const accDisp = ui._getLiveAccountStatusDisplay();
            const curPositions = (window.PaperTrading && (!window.TradingEngine || window.TradingEngine.getActiveBrokerKey(ui.currentSymbol) === 'paper'))
                ? window.PaperTrading.getPositions()
                : (ui.positions || []);
            const posCount = curPositions.length;

            const tradingTab = this.tabs.get('trading');
            const nextBadge = posCount > 0 ? String(posCount) : '';
            if (tradingTab && tradingTab.badge !== nextBadge) {
                this.updateTab('trading', { badge: nextBadge });
            }

            const sig = `${accDisp.accBadgeLabel}|${accDisp.balanceText}|${accDisp.pnlBadgeText}|${accDisp.openPosCount}|${accDisp.pendingOrderCount}|${accDisp.isBrokerConnected}|${theme.isDark}`;
            if (sig === this._lastSyncSig) return;
            this._lastSyncSig = sig;

            if (accChip) {
                accChip.style.display = 'inline-flex';
                accChip.title = accDisp.liveTitle || '';
                accChip.style.background = theme.isDark ? '#1e222d' : '#ffffff';
                accChip.style.color = theme.text;
                accChip.style.border = `1px solid ${theme.border}`;
                const dot = this.root.querySelector('#tv-dock-acc-dot');
                const nameEl = this.root.querySelector('#tv-dock-acc-name');
                const balEl = this.root.querySelector('#tv-dock-acc-bal');
                if (dot) dot.style.background = accDisp.isBrokerConnected ? '#089981' : '#f23645';
                if (nameEl) nameEl.textContent = accDisp.accBadgeLabel || 'Account';
                const balText = accDisp.balanceText ? `${accDisp.balanceText}${accDisp.pnlBadgeText ? ` (${accDisp.pnlBadgeText})` : ''}` : '';
                if (balEl) {
                    balEl.textContent = balText;
                    balEl.style.display = balText ? 'inline' : 'none';
                    balEl.style.borderLeft = `1px solid ${theme.border}`;
                    balEl.style.color = accDisp.pnlSign === 'neg'
                        ? (theme.isDark ? '#f87171' : '#f23645')
                        : (theme.isDark ? '#34d399' : '#089981');
                }
            }

            if (exitBtn) {
                const hasOrders = accDisp.openPosCount > 0 || accDisp.pendingOrderCount > 0;
                exitBtn.style.display = 'inline-flex';
                exitBtn.disabled = !hasOrders;
                exitBtn.title = accDisp.exitAllTitle || '';
                exitBtn.style.background = hasOrders ? 'rgba(242, 54, 69, 0.14)' : (theme.isDark ? '#1e222d' : '#ffffff');
                exitBtn.style.color = hasOrders ? '#f23645' : theme.textMuted;
                exitBtn.style.border = `1px solid ${hasOrders ? 'rgba(242, 54, 69, 0.50)' : theme.border}`;
                exitBtn.style.cursor = hasOrders ? 'pointer' : 'not-allowed';
                exitBtn.style.opacity = hasOrders ? '1' : '0.48';
                exitBtn.textContent = accDisp.openPosCount > 0
                    ? `✕ Exit All (${accDisp.openPosCount})`
                    : (accDisp.pendingOrderCount > 0 ? `✕ Cancel Pending (${accDisp.pendingOrderCount})` : '✕ Exit All');
            }
        }

        syncStrategyTab({ visible, name, activate = false, detached } = {}) {
            const st = window.StrategyTesterUI;
            const isVis = typeof visible === 'boolean' ? visible : this.hasActiveStrategy();
            const title = (name && String(name).trim()) || (st && st.currentData && st.currentData.strategyName) || 'Strategy Tester';
            const isDet = typeof detached === 'boolean' ? detached : Boolean(st && st.isDetached);

            this.updateTab('strategy', {
                visible: isVis,
                title: title.length > 26 ? title.slice(0, 25) + '…' : title,
                subBadge: isVis && isDet ? 'Floating' : ''
            });

            if (isVis && activate && !isDet) {
                this.openTab('strategy');
            } else if (!isVis && this.activeTabId === 'strategy') {
                const fallback = this.getVisibleTabs()[0];
                if (fallback) {
                    this.activeTabId = fallback.id;
                    if (this.isOpen) this.mountTab(fallback.id);
                    else this.collapse();
                } else {
                    this.collapse();
                }
            }
        }

        adoptStatusDock() {
            const slot = this.root && this.root.querySelector('#tv-dock-status-slot');
            if (!slot) return;

            const movePills = () => {
                const oldDock = document.getElementById('tv-bottom-status-dock');
                if (!oldDock || oldDock === slot) return;
                while (oldDock.firstChild) {
                    slot.appendChild(oldDock.firstChild);
                }
                oldDock.style.display = 'none';
            };
            movePills();

            try {
                this._statusObserver = new MutationObserver(() => movePills());
                this._statusObserver.observe(document.body, { childList: true, subtree: false });
                const oldDock = document.getElementById('tv-bottom-status-dock');
                if (oldDock) {
                    this._statusObserver.observe(oldDock, { childList: true });
                }
            } catch (_) {}
        }

        bindGlobalSyncEvents() {
            window.addEventListener('strategy_performance_updated', (e) => {
                const d = e && e.detail;
                this.syncStrategyTab({
                    visible: true,
                    name: d && d.strategyName,
                    activate: false
                });
            });
            window.addEventListener('strategy_list_updated', (e) => {
                const d = e && e.detail;
                const list = d && Array.isArray(d.strategies) ? d.strategies : [];
                this.syncStrategyTab({
                    visible: list.length > 0 || this.hasActiveStrategy(),
                    name: (d && d.activeStrategy) || list[0]
                });
            });
            window.addEventListener('resize', () => {
                if (this.isFullscreen && this.root) {
                    this.root.style.height = `${window.innerHeight}px`;
                }
            });
            this._syncTimer = setInterval(() => this.syncTradingControls(), 1200);
        }
    }

    window.TVBottomDock = new BottomDockManager();
})(window);
