/**
 * MT5 Fleet Mirror — Cross-Account Trade Discovery, Real-Time Ghost Plotting,
 * Clone-to-Draft, Auto-Match SL/TP/DynSL Paste, and Persistent Diff Warnings.
 */
(function () {
    'use strict';

    class TVFleetMirror {
        constructor() {
            this.isPopoverOpen = false;
            this.lotMode = (() => {
                try { return localStorage.getItem('tv_fleet_mirror_lot_mode') || 'same'; } catch (_) { return 'same'; }
            })(); // 'same' | 'half' | 'double' | 'scaled' | 'widget'
            this.filterAccounts = (() => {
                try {
                    const raw = localStorage.getItem('tv_fleet_mirror_filter_accounts_v1');
                    if (raw === null) return null; // null = All peer accounts selected
                    const parsed = JSON.parse(raw);
                    return Array.isArray(parsed) ? new Set(parsed.map(String)) : null;
                } catch (_) { return null; }
            })(); // null (All) or Set<string> (allows one, none, or many)
            this.filterTypes = (() => {
                try {
                    const raw = localStorage.getItem('tv_fleet_mirror_filter_types_v1');
                    if (raw) {
                        const p = JSON.parse(raw);
                        if (p && typeof p === 'object') {
                            return { pending: p.pending !== false, executed: p.executed !== false };
                        }
                    }
                } catch (_) {}
                return { pending: true, executed: true };
            })();
            this.filterSync = (() => {
                try {
                    const v = localStorage.getItem('tv_fleet_mirror_filter_sync_v1');
                    return (v === 'synced' || v === 'unsynced') ? v : 'all';
                } catch (_) { return 'all'; }
            })(); // 'all' | 'synced' | 'unsynced'
            this.qtyOverrides = new Map(); // key -> custom qty typed in popover
            this._anchorPos = null; // latched { top, left } so tick jitter never shakes popover
            this._lastPopHtmlKey = '';
            this.plottedGhosts = new Map(); // key: `${accId}:${ticket}` -> { accId, ticket }
            this.ghostChartLines = new Map(); // key: `${accId}:${ticket}` -> { entryLine, tpLine, slLine, dynLine, creating* }
            this._hoverPreviewGhostKeys = new Set(); // instant temp ghost preview while hovering a Ghost button
            this._hoverSuppressedKeys = new Set(); // prevent instant re-enable right after clicking Ghost OFF until leave
            this._autoPreviewGhostKeys = new Set(); // ghost keys opened automatically by Draft Sync / Paste
            this._lastObservedTradeSigs = new Map(); // key -> last full target sig seen on active account
            this._selfEditedSigs = new Map(); // key -> target sig initiated on active chart
            this._dismissedDiffSigs = new Set();
            this._lastDiscovery = null;
            this._ghostEpoch = 0;
            this._refreshTimer = null;
            this._init();
        }

        _init() {
            const wireApi = () => {
                const api = window.MT5API;
                if (!api) return false;
                if (this._apiWired) return true;
                this._apiWired = true;
                const onChange = () => this.refreshUI();
                if (typeof api.onAccountUpdate === 'function') api.onAccountUpdate(onChange);
                if (typeof api.onPositionUpdate === 'function') api.onPositionUpdate(onChange);
                if (typeof api.onOrderUpdate === 'function') api.onOrderUpdate(onChange);
                if (typeof api.onDynamicSlUpdate === 'function') api.onDynamicSlUpdate(onChange);
                if (typeof api.onStealthUpdate === 'function') api.onStealthUpdate(onChange);
                if (typeof api.onCopierLinksUpdate === 'function') api.onCopierLinksUpdate(onChange);
                if (typeof api.onFleetMirrorUpdate === 'function') api.onFleetMirrorUpdate(onChange);
                return true;
            };
            if (!wireApi()) {
                const bootInt = setInterval(() => {
                    if (wireApi()) clearInterval(bootInt);
                }, 250);
            }
            if (typeof document !== 'undefined') {
                document.addEventListener('click', (e) => {
                    const pop = document.getElementById('tv-fleet-mirror-popover');
                    if (this.isPopoverOpen && pop && !pop.contains(e.target)) {
                        this.isPopoverOpen = false;
                        pop.style.display = 'none';
                        this._clearHoverGhostPreview();
                    }
                });
            }
        }

        _esc(s) {
            return String(s || '').replace(/[&<>"']/g, (ch) => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
            }[ch]));
        }

        _getTradeUI() {
            return window.tvTradeUI || window.TradeUIInstance || null;
        }

        _canonSym(sym) {
            if (window.MT5API && typeof window.MT5API.canonicalizeSymbol === 'function') {
                return window.MT5API.canonicalizeSymbol(sym);
            }
            return String(sym || '').split(':').pop().toUpperCase().trim()
                .replace(/(\.(M|I|E|EC|PRO|RAW|STD|R|C|P|A|B|PLUS)|[_+]+)$/i, '');
        }

        _getAccLabel(acc) {
            if (!acc) return 'Account';
            return acc.nickname || acc.broker_name || acc.server || `#${acc.login || acc.id}`;
        }

        _getDedupedOtherAccounts(activeAccId) {
            const api = window.MT5API;
            if (!api || !Array.isArray(api.accounts)) return [];
            const activeAcc = api.getActiveAccount ? api.getActiveAccount() : api.accounts.find(a => String(a.id) === String(activeAccId));
            const activePhys = activeAcc && activeAcc.login
                ? `${String(activeAcc.login).trim()}::${String(activeAcc.server || '').trim().toLowerCase()}`
                : String(activeAccId || '');

            const byPhys = new Map();
            for (const a of api.accounts) {
                if (!a || !a.id) continue;
                if (String(a.id) === String(activeAccId)) continue;
                if (typeof api.isAccountPaused === 'function' && api.isAccountPaused(a.id)) continue;
                const phys = a.login
                    ? `${String(a.login).trim()}::${String(a.server || '').trim().toLowerCase()}`
                    : String(a.id);
                if (phys === activePhys) continue;
                const existing = byPhys.get(phys);
                if (!existing || (!existing.is_connected && a.is_connected)) {
                    byPhys.set(phys, a);
                }
            }
            return Array.from(byPhys.values());
        }

        _extractTradeTargets(accId, trade, isPending) {
            const api = window.MT5API;
            const tkt = trade && trade.ticket;
            const st = (api && typeof api.getStealthTarget === 'function' && tkt != null)
                ? api.getStealthTarget(tkt, accId)
                : null;
            const dyn = (api && typeof api.getDynamicSlRule === 'function' && tkt != null)
                ? api.getDynamicSlRule(tkt, accId)
                : null;
            const effSl = st && Number(st.sl) > 0 ? Number(st.sl) : Number((trade && trade.sl) || 0);
            const effTp = st && Number(st.tp) > 0 ? Number(st.tp) : Number((trade && trade.tp) || 0);
            const hideSl = Boolean((st && st.hide_sl) || (trade && trade.hide_sl));
            const hideTp = Boolean((st && st.hide_tp) || (trade && trade.hide_tp));
            const entry = Number((trade && (isPending ? trade.price : (trade.open_price || trade.price_open || trade.price))) || 0);
            const lots = Number((trade && (trade.lots || trade.volume)) || 0);
            const side = String((trade && trade.type) || 'BUY').toUpperCase().includes('SELL') ? 'SELL' : 'BUY';
            return {
                kind: isPending ? 'pending' : 'position',
                orderType: (trade && (trade.mt5_type || trade.orderType || trade.type)) || side,
                side,
                entry,
                lots,
                sl: effSl > 0 ? effSl : 0,
                tp: effTp > 0 ? effTp : 0,
                hideSl: effSl > 0 ? hideSl : false,
                hideTp: effTp > 0 ? hideTp : false,
                dynRule: dyn ? {
                    trigger_price: Number(dyn.trigger_price || 0),
                    timeframe: String(dyn.timeframe || '1'),
                    fallback_timeframe: String(dyn.fallback_timeframe || dyn.timeframe || '1'),
                    exit_mode: String(dyn.exit_mode || 'market'),
                    exit_preset: String(dyn.exit_preset || 'market'),
                    exit_price: Number(dyn.exit_price || 0),
                    hard_sl: Number(dyn.hard_sl || 0),
                    wick_trail: dyn.wick_trail !== false,
                    hard_sl_locked: Boolean(dyn.hard_sl_locked),
                    hide_sl: Boolean(dyn.hide_sl)
                } : null
            };
        }

        _formatTargetTags(t, dec = 2) {
            const parts = [];
            if (t.tp > 0) parts.push(`TP ${t.tp.toFixed(dec)}${t.hideTp ? ' 🥷' : ''}`);
            if (t.sl > 0) parts.push(`SL ${t.sl.toFixed(dec)}${t.hideSl ? ' 🥷' : ''}`);
            if (t.dynRule && t.dynRule.trigger_price > 0) parts.push(`Dyn ${t.dynRule.timeframe}m@${Number(t.dynRule.trigger_price).toFixed(dec)}`);
            return parts;
        }

        _dynRuleSig(r) {
            if (!r || !(Number(r.trigger_price) > 0)) return 'none';
            return [
                Number(r.trigger_price).toFixed(5),
                String(r.timeframe || ''),
                String(r.exit_mode || 'market'),
                String(r.exit_preset || 'market'),
                Number(r.exit_price || 0).toFixed(5),
                Number(r.hard_sl || 0).toFixed(5),
                r.wick_trail !== false ? '1' : '0',
                r.hide_sl ? '1' : '0'
            ].join('|');
        }

        _computeSnapshotDiff(srcTargets, tgtTargets, dec = 2) {
            const eps = Math.max(Math.pow(10, -dec) * 0.6, 1e-8);
            const diffs = [];
            if (srcTargets.kind === 'pending' && tgtTargets.kind === 'pending' && Math.abs(srcTargets.entry - tgtTargets.entry) > eps) {
                diffs.push(`Entry: ${tgtTargets.entry.toFixed(dec)} → ${srcTargets.entry.toFixed(dec)}`);
            }
            if (Math.abs(srcTargets.sl - tgtTargets.sl) > eps || (srcTargets.sl > 0 && srcTargets.hideSl !== tgtTargets.hideSl)) {
                const fromS = tgtTargets.sl > 0 ? `${tgtTargets.sl.toFixed(dec)}${tgtTargets.hideSl ? '🥷' : ''}` : 'None';
                const toS = srcTargets.sl > 0 ? `${srcTargets.sl.toFixed(dec)}${srcTargets.hideSl ? '🥷' : ''}` : 'None';
                diffs.push(`SL: ${fromS} → ${toS}`);
            }
            if (Math.abs(srcTargets.tp - tgtTargets.tp) > eps || (srcTargets.tp > 0 && srcTargets.hideTp !== tgtTargets.hideTp)) {
                const fromT = tgtTargets.tp > 0 ? `${tgtTargets.tp.toFixed(dec)}${tgtTargets.hideTp ? '🥷' : ''}` : 'None';
                const toT = srcTargets.tp > 0 ? `${srcTargets.tp.toFixed(dec)}${srcTargets.hideTp ? '🥷' : ''}` : 'None';
                diffs.push(`TP: ${fromT} → ${toT}`);
            }
            if (this._dynRuleSig(srcTargets.dynRule) !== this._dynRuleSig(tgtTargets.dynRule)) {
                if (!tgtTargets.dynRule && srcTargets.dynRule) {
                    diffs.push(`Dyn SL: +${srcTargets.dynRule.timeframe}m@${Number(srcTargets.dynRule.trigger_price).toFixed(dec)}`);
                } else if (tgtTargets.dynRule && !srcTargets.dynRule) {
                    diffs.push(`Dyn SL: Removed`);
                } else {
                    diffs.push(`Dyn SL: → ${srcTargets.dynRule.timeframe}m@${Number(srcTargets.dynRule.trigger_price).toFixed(dec)}`);
                }
            }
            return diffs;
        }

        _tradeFullSig(t, dec = 2) {
            if (!t) return '';
            return [
                t.kind || '',
                Number(t.entry || 0).toFixed(dec),
                Number(t.lots || 0).toFixed(4),
                Number(t.sl || 0).toFixed(dec),
                Number(t.tp || 0).toFixed(dec),
                t.hideSl ? '1' : '0',
                t.hideTp ? '1' : '0',
                this._dynRuleSig(t.dynRule)
            ].join('|');
        }

        _getGroupMembers(grp) {
            if (!grp || !grp.members) return [];
            return Array.isArray(grp.members) ? grp.members : Object.values(grp.members);
        }

        _annotateLinkedPeerStatus(item, syncMeta, activeTradeMap, activeAccId, dec) {
            if (!item || !syncMeta) return;
            const entry = activeTradeMap.get(String(syncMeta.targetTicket));
            if (!entry) return;
            const curTargets = this._extractTradeTargets(activeAccId, entry.trade, entry.isPending);
            const snapTargets = syncMeta.snapshot ? this._targetsFromSnapshot(syncMeta.snapshot, curTargets.side) : null;
            const pairDiffs = this._computeSnapshotDiff(item.targets, curTargets, dec);
            const curVsSnapDiffs = snapTargets ? this._computeSnapshotDiff(snapTargets, curTargets, dec) : [];
            const peerVsSnapDiffs = snapTargets ? this._computeSnapshotDiff(snapTargets, item.targets, dec) : [];
            const curMatchesLastState = snapTargets ? (curVsSnapDiffs.length === 0) : (pairDiffs.length === 0);
            const peerMatchesLastState = snapTargets ? (peerVsSnapDiffs.length === 0) : (pairDiffs.length === 0);
            const peerPendingPull = Boolean(snapTargets && curVsSnapDiffs.length === 0 && (peerVsSnapDiffs.length > 0 || pairDiffs.length > 0));
            const hasOutOfSync = snapTargets ? (curVsSnapDiffs.length > 0) : (pairDiffs.length > 0);
            const lastUpdatedByLabel = (syncMeta.snapshot && syncMeta.snapshot.updated_by_label) ? String(syncMeta.snapshot.updated_by_label) : '';

            let syncDiffs = [];
            let desiredTargets = item.targets;
            if (snapTargets) {
                desiredTargets = snapTargets;
                if (curVsSnapDiffs.length > 0) {
                    syncDiffs = curVsSnapDiffs;
                } else if (peerPendingPull) {
                    syncDiffs = peerVsSnapDiffs.length > 0 ? peerVsSnapDiffs : pairDiffs;
                }
            } else if (pairDiffs.length > 0) {
                syncDiffs = pairDiffs;
                desiredTargets = item.targets;
            }

            item.isSyncedToActive = true;
            item.syncedToTicket = syncMeta.targetTicket;
            item.syncLinkType = syncMeta.linkType || 'copied';
            item.hasOutOfSync = hasOutOfSync;
            item.peerPendingPull = peerPendingPull;
            item.curMatchesLastState = curMatchesLastState;
            item.peerMatchesLastState = peerMatchesLastState;
            item.lastUpdatedByLabel = lastUpdatedByLabel;
            item.syncDiffs = syncDiffs;
            item.lastStateTargets = desiredTargets;
            item.curIsPending = Boolean(entry.isPending);
            item.curTrade = entry.trade;
        }

        _targetsFromSnapshot(snap, sideFallback = 'BUY') {
            if (!snap || typeof snap !== 'object') return null;
            const entry = Number(snap.price || 0);
            const sl = Number(snap.sl || 0);
            const tp = Number(snap.tp || 0);
            const lots = Number(snap.lots || 0);
            if (!(entry > 0 || sl > 0 || tp > 0 || lots > 0)) return null;
            return {
                kind: String(snap.kind || 'position'),
                orderType: String(snap.order_type || sideFallback),
                side: String(sideFallback || 'BUY').toUpperCase().includes('SELL') ? 'SELL' : 'BUY',
                entry,
                lots,
                sl,
                tp,
                hideSl: Boolean(snap.hide_sl),
                hideTp: Boolean(snap.hide_tp),
                dynRule: snap.dyn_sl_rule || null
            };
        }

        markSelfEdited(accountId, ticket, explicitTargets = null, dec = 2) {
            const key = `${String(accountId || '')}:${String(ticket || '')}`;
            const cur = explicitTargets
                ? this._tradeFullSig(explicitTargets, dec)
                : this._lastObservedTradeSigs.get(key);
            if (cur) this._selfEditedSigs.set(key, cur);
            this._selfEditedSigs.set(`${key}::pending`, String(Date.now()));
        }

        _computeScaledLots(srcLots, targetAcc, sym, key = null) {
            const ui = this._getTradeUI();
            if (key && this.qtyOverrides && this.qtyOverrides.has(key)) {
                const ov = Number(this.qtyOverrides.get(key));
                if (ov > 0) return (ui && ui._snapLotsToSpec) ? ui._snapLotsToSpec(ov, sym) : Number(ov.toFixed(2));
            }
            const baseSrc = Math.max(0.01, Number(srcLots || 0.01));
            let raw = baseSrc;
            if (this.lotMode === 'widget' && ui && Number(ui.lots) > 0) {
                raw = Number(ui.lots);
            } else if (this.lotMode === 'half') {
                raw = Math.max(0.01, baseSrc * 0.5);
            } else if (this.lotMode === 'double') {
                raw = baseSrc * 2.0;
            } else if (this.lotMode === 'scaled') {
                const mult = (targetAcc && Number(targetAcc.lot_multiplier) > 0) ? Number(targetAcc.lot_multiplier) : 1.0;
                raw = Math.max(0.01, baseSrc * mult);
            } else {
                // Default ('same'): exact same quantity as the source/copier account!
                raw = baseSrc;
            }
            return (ui && ui._snapLotsToSpec) ? ui._snapLotsToSpec(raw, sym) : Number(raw.toFixed(2));
        }

        _findDockElements() {
            const iframes = Array.from(document.querySelectorAll('#tv_chart_container iframe, iframe'));
            for (const iframe of iframes) {
                try {
                    const doc = iframe.contentDocument || (iframe.contentWindow && iframe.contentWindow.document);
                    if (!doc) continue;
                    const widget = doc.getElementById('mt5-trade-widget');
                    if (widget) {
                        const pill = doc.getElementById('tv-fleet-mirror-pill');
                        return { iframe, iframeDoc: doc, widget, pill };
                    }
                } catch (_) {}
            }
            return { iframe: null, iframeDoc: null, widget: null, pill: null };
        }

        _saveFilters() {
            try {
                if (this.filterAccounts === null) localStorage.removeItem('tv_fleet_mirror_filter_accounts_v1');
                else localStorage.setItem('tv_fleet_mirror_filter_accounts_v1', JSON.stringify(Array.from(this.filterAccounts)));
                localStorage.setItem('tv_fleet_mirror_filter_types_v1', JSON.stringify(this.filterTypes));
                localStorage.setItem('tv_fleet_mirror_filter_sync_v1', this.filterSync);
            } catch (_) {}
        }

        _isAccountSelected(accountId) {
            if (this.filterAccounts === null) return true;
            return this.filterAccounts.has(String(accountId));
        }

        _doesItemPassFilter(it) {
            if (!it) return false;
            if (!this._isAccountSelected(it.accountId)) return false;
            if (it.itemType === 'pending' && !this.filterTypes.pending) return false;
            if (it.itemType !== 'pending' && !this.filterTypes.executed) return false;
            if (this.filterSync === 'synced' && !it.isSyncedToActive) return false;
            if (this.filterSync === 'unsynced' && it.isSyncedToActive) return false;
            return true;
        }

        getDiscoveryState() {
            const api = window.MT5API;
            const ui = this._getTradeUI();
            if (!api || !ui) {
                return {
                    pendingGroups: [], executedGroups: [], matchGroups: [], linkedDiffs: [], linkedGroups: [],
                    availableAccounts: [], allByKey: new Map(),
                    counts: { pending: 0, executed: 0, match: 0, diff: 0, synced: 0, totalPending: 0, totalExecuted: 0 },
                    symbol: ''
                };
            }
            const curSym = ui.currentSymbol || '';
            const curCanon = this._canonSym(curSym);
            const activeAcc = api.getActiveAccount ? api.getActiveAccount() : null;
            const activeAccId = activeAcc ? String(activeAcc.id) : String(api.activeAccountId || '');
            const activeAccLabel = activeAcc ? this._getAccLabel(activeAcc) : 'Current Account';
            const dec = ui._getSymbolDecimals ? ui._getSymbolDecimals(curSym) : 2;
            const spread = (Number(ui.currentAsk || 0) > 0 && Number(ui.currentBid || 0) > 0)
                ? Math.abs(Number(ui.currentAsk) - Number(ui.currentBid))
                : 0;

            const activePosList = (api.positions || []).filter(p => this._canonSym(p.symbol) === curCanon);
            const activeOrdList = (api.orders || []).filter(o => !o.isDraft && this._canonSym(o.symbol) === curCanon);
            const activeTradeMap = new Map();
            for (const p of activePosList) activeTradeMap.set(String(p.ticket), { trade: p, isPending: false });
            for (const o of activeOrdList) activeTradeMap.set(String(o.ticket), { trade: o, isPending: true });

            const otherAccs = this._getDedupedOtherAccounts(activeAccId);
            const allLinks = typeof api.getAllCopierLinks === 'function' ? api.getAllCopierLinks() : [];
            const allGroups = typeof api.getAllCopierGroups === 'function' ? api.getAllCopierGroups() : [];

            // Map peer `${peerAccId}:${peerTicket}` -> sync status + shared snapshot with an active trade on activeAccId
            const syncedPeerMap = new Map();
            const recordPeerSync = (peerAccId, peerTicket, activeTkt, linkType = 'copied', snapshot = null) => {
                const k = `${String(peerAccId)}:${String(peerTicket)}`;
                const prev = syncedPeerMap.get(k);
                if (!prev) {
                    syncedPeerMap.set(k, { targetTicket: activeTkt, linkType, snapshot });
                } else if (!prev.snapshot && snapshot) {
                    prev.snapshot = snapshot;
                }
            };
            for (const grp of allGroups) {
                const members = this._getGroupMembers(grp);
                if (members.length < 2) continue;
                const activeM = members.find(m => m && String(m.account_id) === activeAccId && activeTradeMap.has(String(m.ticket)));
                if (!activeM) continue;
                for (const m of members) {
                    if (!m || String(m.account_id) === activeAccId) continue;
                    recordPeerSync(m.account_id, m.ticket, activeM.ticket, 'copied', grp.shared_snapshot || null);
                }
            }
            for (const lk of allLinks) {
                if (!lk) continue;
                const tA = String(lk.target_account_id || '');
                const tT = String(lk.target_ticket || '');
                const sA = String(lk.source_account_id || '');
                const sT = String(lk.source_ticket || '');
                if (tA === activeAccId && activeTradeMap.has(tT) && sA && sA !== activeAccId) {
                    recordPeerSync(sA, sT, tT, lk.link_type || 'copied', lk.last_synced_snapshot || null);
                } else if (sA === activeAccId && activeTradeMap.has(sT) && tA && tA !== activeAccId) {
                    recordPeerSync(tA, tT, sT, lk.link_type || 'copied', lk.last_synced_snapshot || null);
                }
            }

            const allByKey = new Map(); // `${accId}:${ticket}` -> item (for real-time ghost plotting!)
            const pendingGroups = [];
            const executedGroups = [];
            const matchGroups = [];
            const availableAccounts = [];
            let pendingTotal = 0;
            let executedTotal = 0;
            let matchTotal = 0;
            let totalPendingAll = 0;
            let totalExecutedAll = 0;
            let totalSyncedAll = 0;

            for (const acc of otherAccs) {
                const aid = String(acc.id);
                const accLabel = this._getAccLabel(acc);
                const accSelected = this._isAccountSelected(aid);
                const rawOrders = (Array.isArray(acc.orders) ? acc.orders : []).filter(o => o && this._canonSym(o.symbol) === curCanon);
                const rawPositions = (Array.isArray(acc.positions) ? acc.positions : []).filter(p => p && this._canonSym(p.symbol) === curCanon);

                const accOrders = rawOrders.map(o => {
                    const key = `${aid}:${o.ticket}`;
                    const targets = this._extractTradeTargets(aid, o, true);
                    const syncMeta = syncedPeerMap.get(key) || null;
                    const item = {
                        itemType: 'pending',
                        key,
                        accountId: aid,
                        accountLabel: accLabel,
                        account: acc,
                        ticket: o.ticket,
                        rawTrade: o,
                        symbol: o.symbol,
                        canonSym: curCanon,
                        decimals: dec,
                        scaledLots: this._computeScaledLots(targets.lots, activeAcc, curSym, key),
                        isSyncedToActive: Boolean(syncMeta),
                        syncedToTicket: syncMeta ? syncMeta.targetTicket : null,
                        syncLinkType: syncMeta ? syncMeta.linkType : null,
                        hasOutOfSync: false,
                        curMatchesLastState: true,
                        peerMatchesLastState: true,
                        syncDiffs: [],
                        targets
                    };
                    if (syncMeta) this._annotateLinkedPeerStatus(item, syncMeta, activeTradeMap, activeAccId, dec);
                    allByKey.set(item.key, item);
                    totalPendingAll++;
                    if (item.isSyncedToActive) totalSyncedAll++;
                    return item;
                });
                const filtOrders = accOrders.filter(it => this._doesItemPassFilter(it));
                if (filtOrders.length > 0) {
                    pendingTotal += filtOrders.length;
                    pendingGroups.push({ accountId: aid, accountLabel: accLabel, items: filtOrders });
                }

                // Executed Open Positions: collect ALL (both matched and standalone) so Advanced Filter + Copy Draft works cleanly
                const matchedForAcc = [];
                const accExecuted = [];
                for (const srcPos of rawPositions) {
                    const key = `${aid}:${srcPos.ticket}`;
                    const srcTargets = this._extractTradeTargets(aid, srcPos, false);
                    const syncMeta = syncedPeerMap.get(key) || null;
                    const srcOpenMs = Number(srcPos.open_time || 0);
                    const entryTol = Math.max(spread * 1.5, srcTargets.entry * 0.001, 1e-8);

                    let bestTgt = null;
                    let bestDelta = Infinity;
                    for (const tgtPos of activePosList) {
                        if (api.getCopierLink(activeAccId, tgtPos.ticket)) continue; // Already linked
                        const tgtSide = String(tgtPos.type || 'BUY').toUpperCase().includes('SELL') ? 'SELL' : 'BUY';
                        if (tgtSide !== srcTargets.side) continue;
                        const tgtOpen = Number(tgtPos.open_price || tgtPos.price_open || tgtPos.price || 0);
                        const dEntry = Math.abs(srcTargets.entry - tgtOpen);
                        if (!(dEntry <= entryTol)) continue;
                        const tgtOpenMs = Number(tgtPos.open_time || 0);
                        if (srcOpenMs > 0 && tgtOpenMs > 0 && Math.abs(srcOpenMs - tgtOpenMs) > (3 * 60 * 1000)) continue;
                        if (dEntry < bestDelta) {
                            bestDelta = dEntry;
                            bestTgt = tgtPos;
                        }
                    }

                    const tgtTargets = bestTgt ? this._extractTradeTargets(activeAccId, bestTgt, false) : null;
                    const matchDiffs = (bestTgt && tgtTargets) ? this._computeSnapshotDiff(srcTargets, tgtTargets, dec) : [];
                    const fullItem = {
                        itemType: 'position',
                        key,
                        accountId: aid,
                        accountLabel: accLabel,
                        account: acc,
                        ticket: srcPos.ticket,
                        rawTrade: srcPos,
                        symbol: srcPos.symbol,
                        canonSym: curCanon,
                        decimals: dec,
                        scaledLots: this._computeScaledLots(srcTargets.lots, activeAcc, curSym, key),
                        isSyncedToActive: Boolean(syncMeta),
                        syncedToTicket: syncMeta ? syncMeta.targetTicket : null,
                        syncLinkType: syncMeta ? syncMeta.linkType : null,
                        hasOutOfSync: false,
                        curMatchesLastState: true,
                        peerMatchesLastState: true,
                        syncDiffs: [],
                        matchedTargetTicket: bestTgt ? bestTgt.ticket : null,
                        matchedTargetTrade: bestTgt || null,
                        matchedDiffs: matchDiffs,
                        targets: srcTargets
                    };
                    if (syncMeta) this._annotateLinkedPeerStatus(fullItem, syncMeta, activeTradeMap, activeAccId, dec);
                    allByKey.set(fullItem.key, fullItem);
                    totalExecutedAll++;
                    if (fullItem.isSyncedToActive) totalSyncedAll++;
                    accExecuted.push(fullItem);

                    if (bestTgt && this._doesItemPassFilter(fullItem)) {
                        matchedForAcc.push({
                            ...fullItem,
                            itemType: 'match',
                            targetAccountId: activeAccId,
                            targetTicket: bestTgt.ticket,
                            targetTrade: bestTgt,
                            targetTargets: tgtTargets,
                            entryDelta: bestDelta,
                            diffs: matchDiffs
                        });
                    }
                }
                const filtExecuted = accExecuted.filter(it => this._doesItemPassFilter(it));
                if (filtExecuted.length > 0) {
                    executedTotal += filtExecuted.length;
                    executedGroups.push({ accountId: aid, accountLabel: accLabel, items: filtExecuted });
                }
                if (matchedForAcc.length > 0) {
                    matchTotal += matchedForAcc.length;
                    matchGroups.push({ accountId: aid, accountLabel: accLabel, items: matchedForAcc });
                }
                const accSyncedCount = accOrders.filter(x => x.isSyncedToActive).length + accExecuted.filter(x => x.isSyncedToActive).length;
                availableAccounts.push({
                    accountId: aid,
                    accountLabel: accLabel,
                    server: acc.server || '',
                    isConnected: Boolean(acc.is_connected),
                    selected: accSelected,
                    pendingCount: accOrders.length,
                    executedCount: accExecuted.length,
                    syncedCount: accSyncedCount,
                    totalCount: accOrders.length + accExecuted.length
                });
            }

            // Linked Groups (N-account bi-directional) & Change Warnings for current active account + current symbol
            const linkedDiffs = [];
            const linkedGroups = [];

            // Record local changes observed on the active chart to avoid nagging the editor's own chart
            for (const [tkt, entry] of activeTradeMap.entries()) {
                const k = `${activeAccId}:${tkt}`;
                const tTargets = this._extractTradeTargets(activeAccId, entry.trade, entry.isPending);
                const fullSig = this._tradeFullSig(tTargets, dec);
                const prevSig = this._lastObservedTradeSigs.get(k);
                if (this._selfEditedSigs.has(`${k}::pending`)) {
                    this._selfEditedSigs.delete(`${k}::pending`);
                    this._selfEditedSigs.set(k, fullSig);
                } else if (prevSig && prevSig !== fullSig) {
                    this._selfEditedSigs.set(k, fullSig);
                }
                this._lastObservedTradeSigs.set(k, fullSig);
            }

            const seenDiffPairs = new Set();
            for (const grp of allGroups) {
                const members = this._getGroupMembers(grp);
                if (members.length < 2) continue;
                const curMember = members.find(m => m && String(m.account_id) === activeAccId && activeTradeMap.has(String(m.ticket)));
                if (!curMember) continue;

                const activeEntry = activeTradeMap.get(String(curMember.ticket));
                const curTrade = activeEntry.trade;
                const curIsPending = activeEntry.isPending;
                const curKey = `${activeAccId}:${curTrade.ticket}`;
                const curTargets = this._extractTradeTargets(activeAccId, curTrade, curIsPending);
                const curFullSig = this._tradeFullSig(curTargets, dec);
                const snapObj = grp.shared_snapshot || null;
                const snapTargets = this._targetsFromSnapshot(snapObj, curTargets.side);
                const curBaselineLots = Number(curMember.baseline_lots || curTargets.lots || 0);
                const curQtyChanged = curBaselineLots > 0 && Math.abs(curTargets.lots - curBaselineLots) > 1e-6;
                const curSnapDiffs = snapTargets ? this._computeSnapshotDiff(snapTargets, curTargets, dec) : [];
                const curChangedVsSnap = snapTargets
                    ? (curSnapDiffs.length > 0 || curQtyChanged)
                    : false;
                if (!curChangedVsSnap && this._selfEditedSigs.get(curKey) === curFullSig) {
                    this._selfEditedSigs.delete(curKey);
                }
                const pendingEditTs = Number(this._selfEditedSigs.get(`${curKey}::pending`) || 0);
                const hasRecentLocalEdit = pendingEditTs > 0 && (Date.now() - pendingEditTs) < 8000;
                const isSelfEdited = curChangedVsSnap && (this._selfEditedSigs.get(curKey) === curFullSig || hasRecentLocalEdit);
                const snapUpdatedByAccId = snapObj && snapObj.updated_by_account_id ? String(snapObj.updated_by_account_id) : '';
                const snapUpdatedByTicket = snapObj && snapObj.updated_by_ticket ? String(snapObj.updated_by_ticket) : '';
                const snapUpdatedByLabel = snapObj && snapObj.updated_by_label ? String(snapObj.updated_by_label) : '';
                const snapUpdatedByMe = Boolean(
                    snapUpdatedByAccId &&
                    snapUpdatedByAccId === activeAccId &&
                    (!snapUpdatedByTicket || snapUpdatedByTicket === String(curTrade.ticket))
                );
                const curNeedsSnapPull = Boolean(snapTargets && curSnapDiffs.length > 0 && !isSelfEdited && !snapUpdatedByMe);

                const groupPeerRows = [];
                const pendingSnapDiffCandidates = [];
                for (const peerMember of members) {
                    if (!peerMember) continue;
                    const peerAccId = String(peerMember.account_id || '');
                    const peerTicket = peerMember.ticket;
                    if (peerAccId === activeAccId && String(peerTicket) === String(curTrade.ticket)) continue;

                    const peerAcc = (api.accounts || []).find(a => String(a.id) === peerAccId);
                    if (!peerAcc) continue;
                    const peerLabel = this._getAccLabel(peerAcc);
                    const peerKey = `${peerAccId}:${peerTicket}`;
                    const pairDedupKey = `${curKey}->${peerKey}`;
                    if (seenDiffPairs.has(pairDedupKey)) continue;
                    seenDiffPairs.add(pairDedupKey);

                    const peerPos = (Array.isArray(peerAcc.positions) ? peerAcc.positions : []).find(p => String(p.ticket) === String(peerTicket));
                    const peerOrd = (Array.isArray(peerAcc.orders) ? peerAcc.orders : []).find(o => String(o.ticket) === String(peerTicket));
                    const peerTrade = peerPos || peerOrd;

                    if (!peerTrade) {
                        groupPeerRows.push({
                            peerKey,
                            accountId: peerAccId,
                            accountLabel: peerLabel,
                            ticket: peerTicket,
                            isClosed: Boolean(peerAcc.is_connected),
                            qtyText: peerAcc.is_connected ? 'Closed/Exited' : 'Offline',
                            diffs: peerAcc.is_connected ? [`${peerLabel} #${peerTicket} closed / exited`] : []
                        });
                        if (peerAcc.is_connected) {
                            const sig = `${activeAccId}:${curTrade.ticket}:closed:${peerKey}`;
                            linkedDiffs.push({
                                groupId: grp.group_id,
                                link: { target_account_id: activeAccId, target_ticket: curTrade.ticket, source_account_id: peerAccId, source_ticket: peerTicket, source_symbol: peerMember.symbol || curTrade.symbol, link_type: 'copied' },
                                sig,
                                isClosed: true,
                                sourceAccountId: peerAccId,
                                sourceAccountLabel: peerLabel,
                                sourceTicket: peerTicket,
                                targetAccountId: activeAccId,
                                targetTicket: curTrade.ticket,
                                targetIsPending: curIsPending,
                                targetTrade: curTrade,
                                targetTargets: curTargets,
                                decimals: dec,
                                diffs: [`${peerLabel} #${peerTicket} closed / exited`]
                            });
                        }
                        continue;
                    }

                    const peerIsPending = Boolean(peerOrd && !peerPos);
                    const peerTargets = this._extractTradeTargets(peerAccId, peerTrade, peerIsPending);
                    allByKey.set(peerKey, {
                        itemType: peerIsPending ? 'pending' : 'position',
                        key: peerKey,
                        accountId: peerAccId,
                        accountLabel: peerLabel,
                        account: peerAcc,
                        ticket: peerTrade.ticket,
                        rawTrade: peerTrade,
                        symbol: peerTrade.symbol,
                        canonSym: curCanon,
                        decimals: dec,
                        targets: peerTargets
                    });

                    const pairDiffs = this._computeSnapshotDiff(peerTargets, curTargets, dec);
                    const peerBaselineLots = Number(peerMember.baseline_lots || peerTargets.lots || 0);
                    const peerQtyChanged = peerBaselineLots > 0 && Math.abs(peerTargets.lots - peerBaselineLots) > 1e-6;
                    const peerChangedVsSnap = snapTargets
                        ? (this._computeSnapshotDiff(peerTargets, snapTargets, dec).length > 0 || peerQtyChanged)
                        : false;

                    let qtyNote = '';
                    let qtyStatus = 'same';
                    if (peerQtyChanged) {
                        qtyStatus = 'changed';
                        qtyNote = curIsPending
                            ? `⚠ Qty changed on ${peerLabel}: ${peerBaselineLots} → ${peerTargets.lots}`
                            : `⚠ ${peerLabel} Qty changed: ${peerBaselineLots} → ${peerTargets.lots}`;
                        pairDiffs.push(`⚠ Qty: ${peerBaselineLots} → ${peerTargets.lots}`);
                    } else if (Math.abs(peerTargets.lots - curTargets.lots) > 1e-6) {
                        qtyStatus = 'custom';
                        qtyNote = `ℹ Qty custom: My ${curTargets.lots} vs ${peerLabel} ${peerTargets.lots}`;
                    }

                    const curMatchesSnap = snapTargets ? (curSnapDiffs.length === 0 && !curQtyChanged) : (pairDiffs.length === 0);
                    const shouldWarn = snapTargets
                        ? (curNeedsSnapPull || (peerQtyChanged && !snapUpdatedByMe))
                        : (pairDiffs.length > 0 && !isSelfEdited);
                    const desiredSourceTargets = (snapTargets && curSnapDiffs.length > 0) ? snapTargets : (snapTargets || peerTargets);
                    const displayDiffs = curSnapDiffs.length > 0 ? curSnapDiffs : pairDiffs;
                    groupPeerRows.push({
                        peerKey,
                        accountId: peerAccId,
                        accountLabel: peerLabel,
                        ticket: peerTrade.ticket,
                        isClosed: false,
                        targets: peerTargets,
                        desiredTargets: desiredSourceTargets,
                        curMatchesLastState: curMatchesSnap,
                        peerMatchesLastState: !peerChangedVsSnap,
                        peerQtyChanged,
                        qtyStatus,
                        qtyNote,
                        diffs: displayDiffs
                    });

                    if (shouldWarn) {
                        const isUpdaterPeer = Boolean(snapUpdatedByAccId && peerAccId === snapUpdatedByAccId);
                        pendingSnapDiffCandidates.push({
                            isUpdaterPeer,
                            diffObj: {
                                groupId: grp.group_id,
                                link: {
                                    target_account_id: activeAccId,
                                    target_ticket: curTrade.ticket,
                                    source_account_id: isUpdaterPeer ? peerAccId : (snapUpdatedByAccId || peerAccId),
                                    source_ticket: isUpdaterPeer ? peerTrade.ticket : (Number(snapUpdatedByTicket) || peerTrade.ticket),
                                    source_symbol: peerTrade.symbol || curTrade.symbol,
                                    link_type: 'copied'
                                },
                                sig: `${grp.group_id}:${activeAccId}:${curTrade.ticket}:${snapUpdatedByAccId || peerAccId}:${displayDiffs.join(';')}:${qtyNote}`,
                                isClosed: false,
                                sourceAccountId: isUpdaterPeer ? peerAccId : (snapUpdatedByAccId || peerAccId),
                                sourceAccountLabel: snapUpdatedByLabel || peerLabel,
                                sourceTicket: isUpdaterPeer ? peerTrade.ticket : (Number(snapUpdatedByTicket) || peerTrade.ticket),
                                sourceTrade: peerTrade,
                                sourceTargets: desiredSourceTargets,
                                curMatchesLastState: curMatchesSnap,
                                peerQtyChanged,
                                qtyStatus,
                                qtyNote,
                                targetAccountId: activeAccId,
                                targetTicket: curTrade.ticket,
                                targetIsPending: curIsPending,
                                targetTrade: curTrade,
                                targetTargets: curTargets,
                                decimals: dec,
                                diffs: displayDiffs
                            }
                        });
                    }
                }

                if (pendingSnapDiffCandidates.length > 0) {
                    const chosen = pendingSnapDiffCandidates.find(c => c.isUpdaterPeer) || pendingSnapDiffCandidates[0];
                    linkedDiffs.push(chosen.diffObj);
                } else if (curNeedsSnapPull && snapTargets) {
                    linkedDiffs.push({
                        groupId: grp.group_id,
                        link: {
                            target_account_id: activeAccId,
                            target_ticket: curTrade.ticket,
                            source_account_id: snapUpdatedByAccId || activeAccId,
                            source_ticket: Number(snapUpdatedByTicket) || curTrade.ticket,
                            source_symbol: curTrade.symbol,
                            link_type: 'copied'
                        },
                        sig: `${grp.group_id}:${activeAccId}:${curTrade.ticket}:${snapUpdatedByAccId}:${curSnapDiffs.join(';')}`,
                        isClosed: false,
                        sourceAccountId: snapUpdatedByAccId || activeAccId,
                        sourceAccountLabel: snapUpdatedByLabel || 'Peer',
                        sourceTicket: Number(snapUpdatedByTicket) || curTrade.ticket,
                        sourceTrade: null,
                        sourceTargets: snapTargets,
                        curMatchesLastState: false,
                        peerQtyChanged: false,
                        qtyStatus: 'same',
                        qtyNote: '',
                        targetAccountId: activeAccId,
                        targetTicket: curTrade.ticket,
                        targetIsPending: curIsPending,
                        targetTrade: curTrade,
                        targetTargets: curTargets,
                        decimals: dec,
                        diffs: curSnapDiffs
                    });
                }

                if (groupPeerRows.length > 0) {
                    linkedGroups.push({
                        groupId: grp.group_id,
                        memberCount: members.length,
                        curTicket: curTrade.ticket,
                        curAccountId: activeAccId,
                        curIsPending,
                        curTrade,
                        curTargets,
                        curSelfEdited: isSelfEdited,
                        peers: groupPeerRows
                    });
                }
            }

            const state = {
                symbol: curSym,
                canonSym: curCanon,
                activeAccId,
                activeAccLabel,
                decimals: dec,
                availableAccounts,
                pendingGroups,
                executedGroups,
                matchGroups,
                linkedDiffs,
                linkedGroups,
                allByKey,
                counts: {
                    pending: pendingTotal,
                    executed: executedTotal,
                    match: matchTotal,
                    diff: linkedDiffs.length,
                    groups: linkedGroups.length,
                    synced: totalSyncedAll,
                    totalPending: totalPendingAll,
                    totalExecuted: totalExecutedAll
                }
            };
            this._lastDiscovery = state;
            return state;
        }

        // --- Pill inside Top-Left Dock ---
        renderPill(widget, iframeDoc) {
            if (!widget || !iframeDoc) return;
            const st = this.getDiscoveryState();
            const ui = this._getTradeUI();
            const isDark = Boolean(ui && ui.getTheme && ui.getTheme().isDark);

            let pill = widget.querySelector('#tv-fleet-mirror-pill');
            if (!pill) {
                pill = iframeDoc.createElement('button');
                pill.id = 'tv-fleet-mirror-pill';
                pill.type = 'button';
                pill.onpointerdown = (e) => e.stopPropagation();
                pill.onmousedown = (e) => e.stopPropagation();
                pill.onclick = (e) => {
                    e.stopPropagation();
                    this.togglePopover(pill, iframeDoc);
                };
                widget.appendChild(pill);
            }

            const c = st.counts;
            const hasAttention = c.diff > 0 || c.match > 0;
            const parts = [];
            if (c.diff > 0) parts.push(`⚠ ${c.diff} Diff`);
            if (c.match > 0) parts.push(`${c.match} Match`);
            if (c.pending > 0) parts.push(`${c.pending} Pend`);
            if (this.plottedGhosts.size > 0) parts.push(`👁 ${this.plottedGhosts.size}`);
            const label = parts.length > 0 ? `Fleet · ${parts.join(' · ')}` : 'Fleet';

            const bg = c.diff > 0
                ? (isDark ? 'rgba(180, 83, 9, 0.88)' : 'rgba(254, 243, 199, 0.94)')
                : (c.match > 0 || c.pending > 0
                    ? (isDark ? 'rgba(30, 34, 45, 0.85)' : 'rgba(255, 255, 255, 0.82)')
                    : (isDark ? 'rgba(30, 34, 45, 0.56)' : 'rgba(255, 255, 255, 0.58)'));
            const border = c.diff > 0
                ? '#f59e0b'
                : (c.match > 0
                    ? '#8b5cf6'
                    : (c.pending > 0 ? '#2962ff' : (isDark ? 'rgba(255,255,255,0.14)' : 'rgba(19,23,34,0.14)')));
            const fg = c.diff > 0
                ? (isDark ? '#fef3c7' : '#92400e')
                : (isDark ? '#e5e7eb' : '#131722');

            pill.style.cssText = [
                'margin-left: 6px',
                'height: 24px',
                'padding: 0 9px',
                'border-radius: 6px',
                `border: 1px solid ${border}`,
                `background: ${bg}`,
                `color: ${fg}`,
                'font-family: -apple-system, BlinkMacSystemFont, "Trebuchet MS", Roboto, sans-serif',
                'font-size: 11px',
                'font-weight: 700',
                'display: inline-flex',
                'align-items: center',
                'gap: 5px',
                'cursor: pointer',
                'backdrop-filter: blur(8px)',
                `opacity: ${hasAttention || c.pending > 0 || this.isPopoverOpen ? '0.96' : '0.78'}`,
                'white-space: nowrap',
                'box-shadow: 0 2px 8px rgba(0,0,0,0.10)',
                'transition: opacity 0.15s ease, border-color 0.15s ease'
            ].join(';');

            const nextHtml = `<span style="font-size:11px;">🌐</span><span>${this._esc(label)}</span>`;
            if (pill.innerHTML !== nextHtml) pill.innerHTML = nextHtml;
            pill.title = `Fleet Trade Discovery for ${st.canonSym || 'ticker'} (Pending orders, Matched executed trades, & Diff warnings)`;

            if (this.isPopoverOpen) this._renderPopover(pill, iframeDoc, st);
            this._renderDiffBanner(st);
        }

        refreshUI() {
            const ui = this._getTradeUI();
            if (!ui) return;
            const st = this.getDiscoveryState();
            const { widget, iframeDoc } = this._findDockElements();
            if (widget && iframeDoc) {
                this.renderPill(widget, iframeDoc);
            } else {
                this._renderDiffBanner(st);
                if (this.isPopoverOpen) this._renderPopover(null, null, st, false);
            }
            if (typeof ui.syncNativeChartLines === 'function') {
                this.syncGhostLines(ui);
            }
        }

        _extractStagedSyncTargets(p, ui, desiredTargets) {
            if (!p) return null;
            const curOrd = (p.data && p.data.ord) || p.ord || null;
            const curPos = (p.data && p.data.pos) || p.fallbackPos || null;
            const curDyn = (ui && typeof ui._getDynamicSlRuleForPos === 'function')
                ? (curOrd ? ui._getDynamicSlRuleForPos(ui._asPositionLikeForOrd(curOrd)) : (curPos ? ui._getDynamicSlRuleForPos(curPos) : null))
                : null;
            const normDyn = (r) => (r && Number(r.trigger_price) > 0) ? r : null;
            if (p.actionType === 'edit_pending_order') {
                const tp = Number(p.nextTp || 0);
                const sl = Number(p.nextSl || 0);
                return {
                    kind: 'pending',
                    entry: Number(p.nextPrice || 0),
                    lots: Number(p.nextLots || (curOrd && curOrd.lots) || 0),
                    tp: tp > 0 ? tp : 0,
                    sl: sl > 0 ? sl : 0,
                    hideTp: tp > 0 ? Boolean(p.hideTp) : false,
                    hideSl: sl > 0 ? Boolean(p.hideSl) : false,
                    dynRule: p.stagedDynRule !== undefined ? normDyn(p.stagedDynRule) : normDyn(curDyn)
                };
            }
            if (p.actionType === 'edit_both') {
                const tp = Number(p.nextTp || 0);
                const sl = Number(p.nextSl || 0);
                return {
                    kind: 'position',
                    entry: desiredTargets ? Number(desiredTargets.entry || 0) : Number((curPos && curPos.open_price) || 0),
                    lots: Number((curPos && curPos.lots) || (desiredTargets && desiredTargets.lots) || 0),
                    tp: tp > 0 ? tp : 0,
                    sl: sl > 0 ? sl : 0,
                    hideTp: tp > 0 ? Boolean(p.hideTp) : false,
                    hideSl: sl > 0 ? Boolean(p.hideSl) : false,
                    dynRule: p.stagedDynRule !== undefined ? normDyn(p.stagedDynRule) : normDyn(curDyn)
                };
            }
            return null;
        }

        getStagedSyncStatus(targetTicket, desiredTargets, decimals = 2, peerQtyChanged = false) {
            const ui = this._getTradeUI();
            const p = ui && ui._pendingTargetConfirm;
            if (!p || targetTicket == null || String(p.ticket) !== String(targetTicket)) return 'none';
            if (p.actionType !== 'edit_pending_order' && p.actionType !== 'edit_both') return 'none';
            if (p.status === 'sending') return 'sending';
            if (p.status === 'done') return 'done';
            if (p.status !== 'idle') return 'none';
            if (!desiredTargets) return 'none';

            const staged = this._extractStagedSyncTargets(p, ui, desiredTargets);
            if (!staged) return 'none';
            const diffs = this._computeSnapshotDiff(desiredTargets, staged, decimals);
            if (peerQtyChanged && desiredTargets.lots > 0 && Math.abs(staged.lots - Number(desiredTargets.lots)) > 1e-6) {
                diffs.push('lots');
            }
            return diffs.length === 0 ? 'ready' : 'modified';
        }

        confirmStagedSync() {
            const ui = this._getTradeUI();
            const p = ui && ui._pendingTargetConfirm;
            if (!ui || !p || p.status !== 'idle') return;
            this.isPopoverOpen = false;
            const pop = document.getElementById('tv-fleet-mirror-popover');
            if (pop) pop.style.display = 'none';
            if (p.actionType === 'edit_pending_order' && typeof ui._applyPendingOrderInlineConfirm === 'function') {
                ui._applyPendingOrderInlineConfirm();
            } else if (p.actionType === 'edit_both' && typeof ui._applyInlineBothConfirm === 'function') {
                ui._applyInlineBothConfirm();
            }
        }

        _getActiveDraftOrStagedKeys(ui) {
            const keys = new Set();
            if (!ui) return keys;
            const cf = ui._draftPendingOrder && ui._draftPendingOrder.copiedFrom;
            if (cf && cf.source_account_id && cf.source_ticket) {
                keys.add(`${cf.source_account_id}:${cf.source_ticket}`);
            }
            const sm = ui._pendingTargetConfirm && ui._pendingTargetConfirm.stagedLinkMeta;
            if (sm && sm.sourceAccountId && sm.sourceTicket) {
                keys.add(`${sm.sourceAccountId}:${sm.sourceTicket}`);
            }
            return keys;
        }

        _getBlockedGhostKeys(st, ui) {
            const blocked = this._getActiveDraftOrStagedKeys(ui);
            if (!st) return blocked;
            if (Array.isArray(st.linkedGroups)) {
                for (const g of st.linkedGroups) {
                    for (const p of (g.peers || [])) {
                        if (!p || !p.peerKey) continue;
                        if (!(p.diffs && p.diffs.length > 0)) blocked.add(p.peerKey);
                    }
                }
            }
            if (st.allByKey && typeof st.allByKey.values === 'function') {
                for (const it of st.allByKey.values()) {
                    if (!it || !it.key) continue;
                    if (it.isSyncedToActive && !it.hasOutOfSync) {
                        blocked.add(it.key);
                    } else if (it.itemType === 'position' && it.matchedTargetTicket && !(it.matchedDiffs && it.matchedDiffs.length > 0)) {
                        blocked.add(it.key);
                    }
                }
            }
            return blocked;
        }

        _clearHoverGhostPreview(syncNow = true) {
            const hadAny = (this._hoverPreviewGhostKeys && this._hoverPreviewGhostKeys.size > 0)
                || (this._hoverSuppressedKeys && this._hoverSuppressedKeys.size > 0);
            if (this._hoverPreviewGhostKeys) this._hoverPreviewGhostKeys.clear();
            if (this._hoverSuppressedKeys) this._hoverSuppressedKeys.clear();
            if (syncNow && hadAny) {
                this.syncGhostLines(this._getTradeUI());
            }
        }

        _bindGhostHoverPreview(btn, keys) {
            if (!btn || !Array.isArray(keys) || keys.length === 0) return;
            btn.onmouseenter = () => {
                const ui = this._getTradeUI();
                const st = this._lastDiscovery || this.getDiscoveryState();
                const blocked = this._getBlockedGhostKeys(st, ui);
                let changed = false;
                for (const k of keys) {
                    if (!k || blocked.has(k) || this.plottedGhosts.has(k) || this._hoverSuppressedKeys.has(k)) continue;
                    if (!this._hoverPreviewGhostKeys.has(k)) {
                        this._hoverPreviewGhostKeys.add(k);
                        changed = true;
                    }
                }
                if (changed) this.syncGhostLines(ui);
            };
            btn.onmouseleave = () => {
                let changed = false;
                for (const k of keys) {
                    this._hoverSuppressedKeys.delete(k);
                    if (this._hoverPreviewGhostKeys.delete(k)) changed = true;
                }
                if (changed) this.syncGhostLines(this._getTradeUI());
            };
        }

        togglePopover(pillEl, iframeDoc) {
            this.isPopoverOpen = !this.isPopoverOpen;
            if (this.isPopoverOpen) {
                if (typeof window.__tvCloseOtherFloatingPopups === 'function') {
                    window.__tvCloseOtherFloatingPopups('fleet');
                }
                if (typeof window.__tvEnsureIframePopupOutsideClose === 'function') {
                    window.__tvEnsureIframePopupOutsideClose();
                }
                this._lastPopHtmlKey = '';
                this._anchorPos = null; // Fresh anchor on explicit user open
                if (window.MT5API && typeof window.MT5API.fetchFleetMirrorSnapshot === 'function') {
                    window.MT5API.fetchFleetMirrorSnapshot().catch(() => {});
                }
            } else {
                this._clearHoverGhostPreview();
            }
            this._renderPopover(pillEl, iframeDoc, this.getDiscoveryState(), true);
        }

        _renderPopover(pillEl, iframeDoc, st, forceAnchor = false) {
            let pop = document.getElementById('tv-fleet-mirror-popover');
            if (!this.isPopoverOpen) {
                if (pop) pop.style.display = 'none';
                return;
            }
            if (!pop) {
                pop = document.createElement('div');
                pop.id = 'tv-fleet-mirror-popover';
                pop.onclick = (e) => e.stopPropagation();
                document.body.appendChild(pop);
            }

            const ui = this._getTradeUI();
            const isDark = Boolean(ui && ui.getTheme && ui.getTheme().isDark);
            const bg = isDark ? '#131722' : '#ffffff';
            const cardBg = isDark ? '#1a1e2b' : '#f8fafc';
            const border = isDark ? '#2a2e39' : '#d1d5db';
            const fg = isDark ? '#e5e7eb' : '#131722';
            const muted = isDark ? '#9ca3af' : '#64748b';

            // Keep position anchored cleanly; never jump to left=18 or jitter with tick digit width changes
            try {
                const dock = this._findDockElements();
                const effPill = pillEl || dock.pill;
                const effIframe = dock.iframe;
                if (effPill) {
                    const pr = effPill.getBoundingClientRect();
                    const ir = effIframe ? effIframe.getBoundingClientRect() : { top: 0, left: 0 };
                    const candTop = Math.max(44, Math.round(ir.top + pr.bottom + 6));
                    const candLeft = Math.max(12, Math.min(window.innerWidth - 656, Math.round(ir.left + pr.left)));
                    if (!this._anchorPos || forceAnchor || Math.abs(candLeft - this._anchorPos.left) > 32 || Math.abs(candTop - this._anchorPos.top) > 16) {
                        this._anchorPos = { top: candTop, left: candLeft };
                    }
                }
            } catch (_) {}
            const topPx = this._anchorPos ? this._anchorPos.top : 54;
            const leftPx = this._anchorPos ? this._anchorPos.left : Math.max(12, Math.min(280, window.innerWidth - 656));

            if (pop.style.display !== 'block') pop.style.display = 'block';
            pop.style.position = 'fixed';
            pop.style.top = `${topPx}px`;
            pop.style.left = `${leftPx}px`;
            pop.style.width = '640px';
            pop.style.maxWidth = 'calc(100vw - 24px)';
            pop.style.maxHeight = 'calc(100vh - 84px)';
            pop.style.overflowY = 'auto';
            pop.style.zIndex = '100040';
            pop.style.background = bg;
            pop.style.border = `1px solid ${border}`;
            pop.style.borderRadius = '12px';
            pop.style.padding = '14px 16px';
            pop.style.boxShadow = '0 18px 44px rgba(0,0,0,0.44)';
            pop.style.color = fg;
            pop.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Trebuchet MS", Roboto, sans-serif';
            pop.style.fontSize = '12px';

            // Avoid wiping focused Qty input while user is editing
            if (document.activeElement && pop.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') {
                return;
            }

            const dec = st.decimals || 2;
            const volSpec = (ui && typeof ui._getSymbolVolumeSpec === 'function')
                ? ui._getSymbolVolumeSpec(st.symbol || (ui && ui.currentSymbol))
                : { min_lot: 0.01, max_lot: 100, lot_step: 0.01 };
            const ghostStateStr = Array.from(this.plottedGhosts.keys()).sort().join(',');
            const blockedGhostSet = this._getBlockedGhostKeys(st, ui);
            const blockedGhostStr = Array.from(blockedGhostSet).sort().join(',');
            const ovStr = Array.from(this.qtyOverrides.entries()).map(([k, v]) => `${k}=${v}`).sort().join(',');
            const filtAccKey = this.filterAccounts === null ? 'ALL' : Array.from(this.filterAccounts).sort().join(',');
            const filtTypeKey = `${this.filterTypes.pending ? 1 : 0}:${this.filterTypes.executed ? 1 : 0}:${this.filterSync}`;
            const pConf = ui && ui._pendingTargetConfirm;
            const stagedSig = (pConf && (pConf.actionType === 'edit_pending_order' || pConf.actionType === 'edit_both'))
                ? `${pConf.ticket}:${pConf.status}:${Number(pConf.nextPrice || 0)}:${Number(pConf.nextLots || 0)}:${Number(pConf.nextTp || 0)}:${Number(pConf.nextSl || 0)}:${pConf.hideTp ? 1 : 0}:${pConf.hideSl ? 1 : 0}:${this._dynRuleSig(pConf.stagedDynRule)}`
                : '';
            const popKey = JSON.stringify({
                sym: st.canonSym,
                acc: st.activeAccId,
                mode: this.lotMode,
                fAcc: filtAccKey,
                fTyp: filtTypeKey,
                dark: isDark,
                ghost: ghostStateStr,
                blkG: blockedGhostStr,
                stg: stagedSig,
                ov: ovStr,
                avail: (st.availableAccounts || []).map(a => `${a.accountId}:${a.totalCount}:${a.isConnected ? 1 : 0}`),
                diffs: st.linkedDiffs.map(d => d.sig),
                groups: (st.linkedGroups || []).map(g => `${g.groupId}:${g.curTicket}:${g.peers.map(p => `${p.peerKey}:${p.diffs.join(',')}:${p.qtyStatus || ''}`).join(';')}`),
                matches: st.matchGroups.map(g => g.items.map(i => `${i.key}:${i.diffs.join(',')}`)),
                pend: st.pendingGroups.map(g => g.items.map(i => `${i.key}:${i.targets.entry}:${i.targets.lots}:${i.scaledLots}:${i.targets.sl}:${i.targets.tp}:${i.targets.hideSl}:${i.targets.hideTp}:${i.targets.dynRule ? i.targets.dynRule.trigger_price : 0}:${i.hasOutOfSync ? 1 : 0}:${(i.syncDiffs || []).join(',')}`)),
                exec: (st.executedGroups || []).map(g => g.items.map(i => `${i.key}:${i.targets.entry}:${i.targets.lots}:${i.scaledLots}:${i.targets.sl}:${i.targets.tp}:${i.isSyncedToActive ? 1 : 0}:${i.hasOutOfSync ? 1 : 0}:${(i.syncDiffs || []).join(',')}`))
            });
            if (popKey === this._lastPopHtmlKey && pop.innerHTML) {
                return;
            }
            this._lastPopHtmlKey = popKey;

            const renderGhostBtn = (key, title = 'Hover: Instant ghost preview · Click: Pin Ghost lines on chart') => {
                if (!key || blockedGhostSet.has(key)) return '';
                const on = this.plottedGhosts.has(key);
                return `<button type="button" class="tv-fm-ghost-btn" data-key="${this._esc(key)}" title="${this._esc(title)}" style="height:24px;padding:0 8px;border-radius:5px;border:1px solid ${on ? '#8b5cf6' : border};background:${on ? 'rgba(139,92,246,0.2)' : 'transparent'};color:${on ? '#a78bfa' : muted};font-size:10.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;">${on ? '👁 On' : '👁 Ghost'}</button>`;
            };

            let sectionsHtml = '';

            // 1. Linked Diffs (Bi-directional peer alerts with Draft Visualize -> Approve/Reject)
            if (st.linkedDiffs.length > 0) {
                sectionsHtml += `<div style="margin-bottom:10px;">
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#f59e0b;letter-spacing:0.4px;margin-bottom:5px;">⚠ Linked Trade Updates (${st.linkedDiffs.length})</div>
                    ${st.linkedDiffs.map(d => {
                        const stgState = d.isClosed ? 'none' : this.getStagedSyncStatus(d.targetTicket, d.sourceTargets, d.decimals, Boolean(d.peerQtyChanged));
                        const actBtn = d.isClosed
                            ? `<button type="button" class="tv-fm-mirror-close-btn" data-sig="${this._esc(d.sig)}" style="padding:2px 7px;border-radius:4px;border:none;background:#f23645;color:#fff;font-size:10px;font-weight:800;cursor:pointer;">Confirm Close ✕</button>`
                            : (stgState === 'ready'
                                ? `<button type="button" class="tv-fm-confirm-staged-btn" title="Staged line matches synced state · Click to Confirm & execute on MT5" style="padding:2px 8px;border-radius:4px;border:none;background:#10b981;color:#fff;font-size:10px;font-weight:800;cursor:pointer;">✓ Confirm</button>`
                                : (stgState === 'sending'
                                    ? `<button type="button" disabled style="padding:2px 8px;border-radius:4px;border:none;background:#3b82f6;color:#fff;font-size:10px;font-weight:800;opacity:0.85;cursor:wait;">⏳ Saving…</button>`
                                    : `<button type="button" class="tv-fm-sync-diff-btn" data-sig="${this._esc(d.sig)}" title="Stage synced state onto #${d.targetTicket} on chart" style="padding:2px 7px;border-radius:4px;border:none;background:#d97706;color:#fff;font-size:10px;font-weight:800;cursor:pointer;">↻ Sync #${d.targetTicket}</button>`));
                        return `
                        <div style="background:${isDark ? 'rgba(245,158,11,0.10)' : '#fffbeb'};border:1px solid rgba(245,158,11,0.45);border-radius:7px;padding:7px 9px;margin-bottom:6px;">
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;">
                                <span style="font-weight:800;font-size:11px;">#${d.targetTicket} ↔ ${this._esc(d.sourceAccountLabel)} #${d.sourceTicket}</span>
                                <div style="display:flex;gap:4px;">
                                    ${!d.isClosed ? renderGhostBtn(`${d.sourceAccountId}:${d.sourceTicket}`) : ''}
                                    ${actBtn}
                                    <button type="button" class="tv-fm-unlink-btn" data-tacc="${this._esc(d.targetAccountId)}" data-ttkt="${d.targetTicket}" style="padding:2px 6px;border-radius:4px;border:1px solid ${border};background:transparent;color:${muted};font-size:10px;cursor:pointer;">Unlink</button>
                                </div>
                            </div>
                            <div style="font-size:10.5px;color:${isDark ? '#fde68a' : '#92400e'};line-height:1.35;">${d.diffs.map(x => this._esc(x)).join(' · ')}</div>
                            ${d.qtyNote ? `<div style="font-size:10px;color:${d.peerQtyChanged ? '#fbbf24' : muted};margin-top:2px;">${this._esc(d.qtyNote)}</div>` : ''}
                        </div>`;
                    }).join('')}
                </div>`;
            }

            // 1b. Active Linked Groups (N-account membership visibility & Ghost/Draft inspection)
            if (st.linkedGroups && st.linkedGroups.length > 0) {
                sectionsHtml += `<div style="margin-bottom:10px;">
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#10b981;letter-spacing:0.4px;margin-bottom:5px;">🔗 Linked Trade Groups (${st.linkedGroups.length})</div>
                    ${st.linkedGroups.map(g => `
                        <div style="background:${cardBg};border:1px solid ${border};border-radius:7px;padding:7px 9px;margin-bottom:6px;">
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;">
                                <span style="font-weight:800;font-size:11px;">My #${g.curTicket} · <span style="color:#10b981;">${g.memberCount} accounts linked</span> · Lots ${g.curTargets.lots}</span>
                                <button type="button" class="tv-fm-unlink-btn" data-tacc="${this._esc(g.curAccountId)}" data-ttkt="${g.curTicket}" title="Remove this trade from the linked group (does not close trade)" style="padding:2px 6px;border-radius:4px;border:1px solid ${border};background:transparent;color:${muted};font-size:10px;cursor:pointer;">Unlink</button>
                            </div>
                            ${g.peers.map(p => {
                                const grpStg = (!p.isClosed && p.diffs && p.diffs.length > 0)
                                    ? this.getStagedSyncStatus(g.curTicket, p.desiredTargets || p.targets, dec, Boolean(p.peerQtyChanged))
                                    : 'none';
                                const grpBtnHtml = (p.diffs && p.diffs.length > 0)
                                    ? (grpStg === 'ready'
                                        ? `<button type="button" class="tv-fm-confirm-staged-btn" style="padding:2px 8px;border-radius:4px;border:none;background:#10b981;color:#fff;font-size:10px;font-weight:800;cursor:pointer;">✓ Confirm #${g.curTicket}</button>`
                                        : (grpStg === 'sending'
                                            ? `<button type="button" disabled style="padding:2px 8px;border-radius:4px;border:none;background:#3b82f6;color:#fff;font-size:10px;font-weight:800;opacity:0.85;cursor:wait;">⏳ Saving…</button>`
                                            : `<button type="button" class="tv-fm-group-stage-btn" data-grp="${this._esc(g.groupId)}" data-curtkt="${g.curTicket}" data-pkey="${this._esc(p.peerKey)}" style="padding:2px 7px;border-radius:4px;border:none;background:${p.curMatchesLastState ? '#2962ff' : '#d97706'};color:#fff;font-size:10px;font-weight:800;cursor:pointer;">${p.curMatchesLastState ? `↻ Pull to #${g.curTicket}` : `↻ Sync My #${g.curTicket}`}</button>`))
                                    : '';
                                return `
                                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 0;border-top:1px solid ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'};">
                                    <div style="min-width:0;">
                                        <div style="font-size:10.5px;font-weight:700;">${this._esc(p.accountLabel)} #${p.ticket} <span style="color:${muted};font-weight:500;">${p.isClosed ? '(Closed/Exited)' : `· ${p.targets ? p.targets.lots : ''} lots`}</span></div>
                                        <div style="font-size:10px;color:${p.diffs && p.diffs.length > 0 ? '#f59e0b' : '#10b981'};">${p.diffs && p.diffs.length > 0 ? this._esc(p.diffs.join(' · ')) : 'In sync'}${p.qtyNote ? ` · ${this._esc(p.qtyNote)}` : ''}</div>
                                    </div>
                                    ${!p.isClosed ? `<div style="display:flex;gap:4px;flex-shrink:0;">
                                        ${(p.diffs && p.diffs.length > 0) ? renderGhostBtn(p.peerKey, 'Hover: Preview peer update · Click: Pin Ghost') : ''}
                                        ${grpBtnHtml}
                                    </div>` : ''}
                                </div>`;
                            }).join('')}
                        </div>
                    `).join('')}
                </div>`;
            }

            // 2. Executed Position Matches (Strict: same price+time, draft SL/TP/DynSL on chart for final confirmation)
            if (st.matchGroups.length > 0) {
                sectionsHtml += `<div style="margin-bottom:10px;">
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#a78bfa;letter-spacing:0.4px;margin-bottom:5px;">⚡ Possible Executed Matches (${st.counts.match})</div>
                    ${st.matchGroups.map(g => `
                        <div style="background:${cardBg};border:1px solid ${border};border-radius:7px;padding:7px 9px;margin-bottom:6px;">
                            <div style="font-weight:700;font-size:10.5px;color:${muted};margin-bottom:5px;">Account: <strong style="color:${fg};">${this._esc(g.accountLabel)}</strong></div>
                            ${g.items.map(it => {
                                const tags = this._formatTargetTags(it.targets, dec);
                                const isBuy = it.targets.side === 'BUY';
                                return `
                                <div style="padding:5px 0;border-top:1px solid ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'};">
                                    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                                        <span>
                                            <span style="padding:1px 4px;border-radius:3px;background:${isBuy ? 'rgba(41,98,255,0.18)' : 'rgba(242,54,69,0.18)'};color:${isBuy ? '#60a5fa' : '#f87171'};font-weight:800;font-size:9.5px;">${it.targets.side}</span>
                                            <strong style="margin-left:4px;">#${it.ticket}</strong>
                                            <span style="color:${muted};"> @ ${it.targets.entry.toFixed(dec)}</span>
                                            <span style="color:#a78bfa;font-size:10px;margin-left:4px;">↔ My #${it.targetTicket}</span>
                                        </span>
                                        <div style="display:flex;gap:4px;">
                                            ${(it.diffs && it.diffs.length > 0) ? renderGhostBtn(it.key) : ''}
                                            <button type="button" class="tv-fm-paste-match-btn" data-key="${this._esc(it.key)}" data-ttkt="${it.targetTicket}" style="padding:2px 7px;border-radius:4px;border:none;background:#8b5cf6;color:#fff;font-size:10px;font-weight:800;cursor:pointer;">${it.diffs.length > 0 ? '📝 Draft SL/TP' : '📝 Confirm Link'}</button>
                                        </div>
                                    </div>
                                    <div style="font-size:10px;color:${muted};margin-top:3px;">${tags.length > 0 ? this._esc(tags.join(' · ')) : 'No SL/TP/DynSL set on source'}</div>
                                </div>`;
                            }).join('')}
                        </div>
                    `).join('')}
                </div>`;
            }

            const renderTargetBadges = (t) => {
                const pills = [];
                if (t.tp > 0) {
                    pills.push(`<span style="display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:4px;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.28);color:#10b981;font-size:10px;font-weight:700;">TP ${t.tp.toFixed(dec)}${t.hideTp ? ' 🥷' : ''}</span>`);
                }
                if (t.sl > 0) {
                    pills.push(`<span style="display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:4px;background:rgba(242,54,69,0.12);border:1px solid rgba(242,54,69,0.28);color:#ef4444;font-size:10px;font-weight:700;">SL ${t.sl.toFixed(dec)}${t.hideSl ? ' 🥷' : ''}</span>`);
                }
                if (t.dynRule && t.dynRule.trigger_price > 0) {
                    pills.push(`<span style="display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:4px;background:rgba(139,92,246,0.14);border:1px solid rgba(139,92,246,0.32);color:#8b5cf6;font-size:10px;font-weight:700;">⚡ Dyn ${this._esc(t.dynRule.timeframe)}m @ ${Number(t.dynRule.trigger_price).toFixed(dec)}</span>`);
                }
                return pills.length > 0
                    ? `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:5px;">${pills.join('')}</div>`
                    : `<div style="font-size:10px;color:${muted};margin-top:4px;font-style:italic;">No TP / SL / DynSL set</div>`;
            };

            const renderCopyableTradeGroups = (groups, headerColor, headerLabel) => {
                if (!Array.isArray(groups) || groups.length === 0) return '';
                return `<div style="margin-bottom:12px;">
                    <div style="font-size:10.5px;font-weight:800;text-transform:uppercase;color:${headerColor};letter-spacing:0.45px;margin-bottom:6px;">${headerLabel}</div>
                    ${groups.map(g => {
                        const groupKeys = g.items.filter(x => !blockedGhostSet.has(x.key)).map(x => x.key);
                        const allGroupGhost = groupKeys.length > 0 && groupKeys.every(k => this.plottedGhosts.has(k));
                        return `
                        <div style="background:${cardBg};border:1px solid ${border};border-radius:9px;padding:9px 11px;margin-bottom:8px;">
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;padding-bottom:6px;border-bottom:1px solid ${isDark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.07)'};">
                                <div style="display:flex;align-items:center;gap:6px;font-size:11px;color:${muted};">
                                    <span>Account:</span>
                                    <strong style="color:${fg};font-size:12px;">${this._esc(g.accountLabel)}</strong>
                                    <span style="padding:1px 6px;border-radius:10px;background:${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(19,23,34,0.07)'};color:${fg};font-size:10px;font-weight:700;">${g.items.length}</span>
                                </div>
                                ${groupKeys.length > 1 ? `<button type="button" class="tv-fm-ghost-group-btn" data-keys="${this._esc(groupKeys.join(','))}" style="padding:2px 8px;border-radius:4px;border:1px solid ${allGroupGhost ? '#8b5cf6' : border};background:${allGroupGhost ? 'rgba(139,92,246,0.2)' : 'transparent'};color:${allGroupGhost ? '#a78bfa' : muted};font-size:10px;font-weight:700;cursor:pointer;">${allGroupGhost ? '👁 Hide Group' : '👁 Ghost All'}</button>` : ''}
                            </div>
                            ${g.items.map((it, idx) => {
                                const isBuy = it.targets.side === 'BUY';
                                const typeTxt = it.itemType === 'pending'
                                    ? String(it.targets.orderType || it.targets.side).replace('_', ' ')
                                    : `${it.targets.side} EXEC`;
                                const syncPill = it.isSyncedToActive
                                    ? (it.hasOutOfSync
                                        ? `<span style="padding:1px 6px;border-radius:4px;background:rgba(245,158,11,0.18);border:1px solid rgba(245,158,11,0.42);color:${isDark ? '#fbbf24' : '#b45309'};font-size:10px;font-weight:800;">⚠ Update Available ↔ My #${this._esc(String(it.syncedToTicket || ''))}</span>`
                                        : (it.peerPendingPull
                                            ? `<span style="padding:1px 6px;border-radius:4px;background:rgba(99,102,241,0.16);border:1px solid rgba(99,102,241,0.35);color:${isDark ? '#a5b4fc' : '#4338ca'};font-size:10px;font-weight:800;">⏳ Peer Pending Pull ↔ My #${this._esc(String(it.syncedToTicket || ''))}</span>`
                                            : `<span style="padding:1px 6px;border-radius:4px;background:rgba(16,185,129,0.16);color:#10b981;font-size:10px;font-weight:800;">🔗 Synced ↔ My #${this._esc(String(it.syncedToTicket || ''))}</span>`))
                                    : (it.matchedTargetTicket
                                        ? `<span style="padding:1px 6px;border-radius:4px;background:rgba(139,92,246,0.16);color:#a78bfa;font-size:10px;font-weight:800;">↔ My #${this._esc(String(it.matchedTargetTicket))}</span>`
                                        : '');
                                const diffSummaryHtml = ((it.hasOutOfSync || it.peerPendingPull) && it.syncDiffs && it.syncDiffs.length > 0)
                                    ? `<div style="margin-top:4px;display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                                        ${it.syncDiffs.map(df => `<span style="padding:1px 6px;border-radius:4px;background:${it.peerPendingPull ? 'rgba(99,102,241,0.10)' : 'rgba(245,158,11,0.12)'};border:1px solid ${it.peerPendingPull ? 'rgba(99,102,241,0.28)' : 'rgba(245,158,11,0.35)'};color:${it.peerPendingPull ? (isDark ? '#c7d2fe' : '#3730a3') : (isDark ? '#fde68a' : '#92400e')};font-size:10px;font-weight:700;">${this._esc(df)}</span>`).join('')}
                                        ${it.lastUpdatedByLabel ? `<span style="font-size:9.5px;color:${muted};">Latest by ${this._esc(it.lastUpdatedByLabel)}</span>` : ''}
                                      </div>`
                                    : '';
                                const itStg = (it.isSyncedToActive && it.hasOutOfSync)
                                    ? this.getStagedSyncStatus(it.syncedToTicket, it.lastStateTargets || it.targets, dec)
                                    : 'none';
                                const syncExistingBtnHtml = itStg === 'ready'
                                    ? `<button type="button" class="tv-fm-confirm-staged-btn" title="Chart line matches synced state · Click to Confirm & execute on MT5" style="height:24px;padding:0 10px;border-radius:5px;border:none;background:#10b981;color:#fff;font-size:10.5px;font-weight:800;cursor:pointer;display:inline-flex;align-items:center;gap:4px;">✓ Confirm #${it.syncedToTicket}</button>`
                                    : (itStg === 'sending'
                                        ? `<button type="button" disabled style="height:24px;padding:0 10px;border-radius:5px;border:none;background:#3b82f6;color:#fff;font-size:10.5px;font-weight:800;opacity:0.85;cursor:wait;">⏳ Saving…</button>`
                                        : `<button type="button" class="tv-fm-sync-existing-btn" data-key="${this._esc(it.key)}" title="${it.curMatchesLastState ? `Preview & pull ${it.accountLabel} #${it.ticket} onto My #${it.syncedToTicket}` : `Update My #${it.syncedToTicket} on current chart to match latest state`}" style="height:24px;padding:0 10px;border-radius:5px;border:none;background:${it.curMatchesLastState ? '#2962ff' : '#d97706'};color:#fff;font-size:10.5px;font-weight:800;cursor:pointer;display:inline-flex;align-items:center;gap:4px;">${it.curMatchesLastState ? `↻ Pull to #${it.syncedToTicket}` : `↻ Sync My #${it.syncedToTicket}`}</button>`);
                                const actionBtnsHtml = (it.isSyncedToActive && it.hasOutOfSync)
                                    ? `${syncExistingBtnHtml}
                                       <button type="button" class="tv-fm-clone-btn" data-key="${this._esc(it.key)}" title="Stage a brand new separate Draft order instead of updating My #${it.syncedToTicket}" style="height:24px;padding:0 7px;border-radius:5px;border:1px solid ${border};background:transparent;color:${muted};font-size:10px;font-weight:700;cursor:pointer;">+New</button>`
                                    : (it.isSyncedToActive
                                        ? `<button type="button" class="tv-fm-clone-btn" data-key="${this._esc(it.key)}" title="Already synced with My #${it.syncedToTicket} · Click only to stage an extra Draft order" style="height:24px;padding:0 8px;border-radius:5px;border:1px solid ${border};background:transparent;color:${muted};font-size:10px;font-weight:700;cursor:pointer;">+Draft</button>`
                                        : `<button type="button" class="tv-fm-clone-btn" data-key="${this._esc(it.key)}" title="Replicate full trade (Entry, Qty, TP, SL, Stealth, DynSL) as a Draft on chart · confirm ✓ to execute" style="height:24px;padding:0 10px;border-radius:5px;border:none;background:#2962ff;color:#fff;font-size:10.5px;font-weight:800;cursor:pointer;display:inline-flex;align-items:center;gap:4px;">📝 Draft</button>`);
                                return `
                                <div style="padding:8px 0;${idx > 0 ? `border-top:1px solid ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'};` : ''}">
                                    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
                                        <div style="min-width:0;flex:1;">
                                            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                                <span style="padding:2px 6px;border-radius:4px;background:${isBuy ? 'rgba(41,98,255,0.16)' : 'rgba(242,54,69,0.16)'};color:${isBuy ? '#3b82f6' : '#ef4444'};font-weight:800;font-size:10px;letter-spacing:0.2px;">${this._esc(typeTxt)}</span>
                                                <strong style="font-size:12px;">#${it.ticket}</strong>
                                                <span style="color:${fg};font-weight:800;font-size:12px;font-variant-numeric:tabular-nums;">@ ${it.targets.entry.toFixed(dec)}</span>
                                                <span style="color:${muted};font-size:10.5px;">Src Qty: <strong>${it.targets.lots}</strong></span>
                                                ${syncPill}
                                            </div>
                                            ${renderTargetBadges(it.targets)}
                                            ${diffSummaryHtml}
                                        </div>
                                        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                                            <div style="display:inline-flex;align-items:center;border:1px solid ${border};border-radius:5px;overflow:hidden;height:24px;background:${bg};" title="Draft quantity (defaults to same as ${this._esc(g.accountLabel)}: ${it.targets.lots})">
                                                <button type="button" class="tv-fm-qty-step" data-key="${this._esc(it.key)}" data-dir="-1" style="width:20px;height:100%;border:none;background:transparent;color:${muted};font-weight:800;font-size:12px;cursor:pointer;padding:0;">&minus;</button>
                                                <input type="number" class="tv-fm-qty-input" data-key="${this._esc(it.key)}" value="${it.scaledLots}" min="${volSpec.min_lot}" max="${volSpec.max_lot}" step="${volSpec.lot_step}" style="width:48px;height:100%;border:none;border-left:1px solid ${border};border-right:1px solid ${border};background:transparent;color:${fg};font-size:11px;font-weight:800;text-align:center;outline:none;padding:0 3px;font-variant-numeric:tabular-nums;" />
                                                <button type="button" class="tv-fm-qty-step" data-key="${this._esc(it.key)}" data-dir="1" style="width:20px;height:100%;border:none;background:transparent;color:${muted};font-weight:800;font-size:12px;cursor:pointer;padding:0;">+</button>
                                            </div>
                                            ${renderGhostBtn(it.key)}
                                            ${actionBtnsHtml}
                                        </div>
                                    </div>
                                </div>`;
                            }).join('')}
                        </div>`;
                    }).join('')}
                </div>`;
            };

            // 3. Pending Order Candidates
            sectionsHtml += renderCopyableTradeGroups(st.pendingGroups, '#3b82f6', `📋 Pending Orders (${st.counts.pending})`);

            // 4. Executed Trades (filtered by account / Executed toggle / Synced toggle)
            sectionsHtml += renderCopyableTradeGroups(st.executedGroups, '#10b981', `⚡ Executed Trades (${st.counts.executed})`);

            if (!sectionsHtml) {
                const noneAccs = this.filterAccounts !== null && this.filterAccounts.size === 0;
                const noneTypes = !this.filterTypes.pending && !this.filterTypes.executed;
                const emptyHint = noneAccs
                    ? 'No accounts selected in filter above (select one or more accounts, or click All).'
                    : (noneTypes
                        ? 'Select Pending and/or Executed trade type filter above.'
                        : (this.filterSync === 'synced'
                            ? `No trades currently synced/copied to <strong>${this._esc(st.activeAccLabel || 'this account')}</strong> for <strong>${this._esc(st.canonSym || st.symbol)}</strong>.`
                            : `No matching fleet trades found on selected accounts for <strong>${this._esc(st.canonSym || st.symbol)}</strong>.`));
                sectionsHtml = `<div style="padding:24px 12px;text-align:center;color:${muted};font-size:11.5px;line-height:1.5;border:1px dashed ${border};border-radius:8px;">${emptyHint}</div>`;
            }

            const presets = [
                { id: 'same', label: 'Same (1×)' },
                { id: 'half', label: '0.5×' },
                { id: 'double', label: '2×' },
                { id: 'scaled', label: 'Mult' },
                { id: 'widget', label: `My Qty` }
            ];
            const presetChipsHtml = presets.map(p => {
                const active = this.lotMode === p.id;
                return `<button type="button" class="tv-fm-lot-preset" data-mode="${p.id}" style="padding:3px 8px;border-radius:5px;border:1px solid ${active ? '#2962ff' : border};background:${active ? 'rgba(41,98,255,0.16)' : 'transparent'};color:${active ? '#3b82f6' : muted};font-size:10.5px;font-weight:700;cursor:pointer;">${p.label}</button>`;
            }).join('');

            const avail = st.availableAccounts || [];
            const allAccsOn = this.filterAccounts === null || (avail.length > 0 && avail.every(a => a.selected));
            const noneAccsOn = this.filterAccounts !== null && this.filterAccounts.size === 0;
            const accChipsHtml = avail.map(a => {
                const dot = a.isConnected ? '#10b981' : '#9ca3af';
                const active = a.selected;
                const zeroMute = (!active || a.totalCount === 0) ? 'opacity:0.78;' : '';
                return `<button type="button" class="tv-fm-flt-acc" data-acc-id="${this._esc(a.accountId)}" title="Toggle ${this._esc(a.accountLabel)} (${a.pendingCount} pending, ${a.executedCount} executed)" style="display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:5px;border:1px solid ${active ? '#2962ff' : border};background:${active ? 'rgba(41,98,255,0.14)' : 'transparent'};color:${active ? fg : muted};font-size:10.5px;font-weight:700;cursor:pointer;${zeroMute}"><span style="width:6px;height:6px;border-radius:50%;background:${dot};flex-shrink:0;"></span><span>${this._esc(a.accountLabel)}</span><span style="padding:0 4px;border-radius:8px;background:${a.totalCount > 0 ? 'rgba(41,98,255,0.18)' : (isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)')};color:${a.totalCount > 0 ? '#3b82f6' : muted};font-size:9.5px;font-weight:800;">${a.totalCount}</span></button>`;
            }).join('');
            const chipBtnStyle = (on, accent = '#2962ff') => `padding:3px 8px;border-radius:5px;border:1px solid ${on ? accent : border};background:${on ? `${accent}22` : 'transparent'};color:${on ? fg : muted};font-size:10.5px;font-weight:700;cursor:pointer;`;

            pop.innerHTML = `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px;">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                        <div style="font-weight:800;font-size:13.5px;">Fleet Trades · ${this._esc(st.canonSym || st.symbol)}</div>
                        <span style="padding:2px 8px;border-radius:10px;background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.32);color:#10b981;font-size:10px;font-weight:800;">Target: ${this._esc(st.activeAccLabel || 'Active')}</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                        ${this.plottedGhosts.size > 0 ? `<button id="tv-fm-clear-ghosts-btn" type="button" title="Remove all ghost lines from chart" style="padding:3px 8px;border-radius:5px;border:1px solid #8b5cf6;background:rgba(139,92,246,0.14);color:#8b5cf6;font-size:10px;font-weight:800;cursor:pointer;">Clear Ghosts (${this.plottedGhosts.size})</button>` : ''}
                        <button id="tv-fm-refresh-btn" type="button" title="Sync fresh fleet snapshot" style="padding:4px 8px;border-radius:5px;border:1px solid ${border};background:${cardBg};color:${fg};font-size:11px;font-weight:700;cursor:pointer;">↻</button>
                        <button id="tv-fm-close-pop" type="button" style="background:none;border:none;color:${muted};font-size:15px;cursor:pointer;padding:0 4px;">✕</button>
                    </div>
                </div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid ${border};flex-wrap:wrap;">
                    <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                        <span style="font-size:10.5px;font-weight:700;color:${muted};margin-right:2px;">Copy Qty:</span>
                        ${presetChipsHtml}
                    </div>
                    <span style="font-size:10px;color:${muted};">Full Entry, Qty, TP, SL, Stealth &amp; DynSL replicate to draft</span>
                </div>
                <div style="background:${cardBg};border:1px solid ${border};border-radius:8px;padding:8px 10px;margin-bottom:10px;">
                    <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-bottom:7px;">
                        <span style="font-size:10px;font-weight:800;color:${muted};text-transform:uppercase;min-width:64px;">Accounts:</span>
                        <button type="button" id="tv-fm-flt-acc-all" style="${chipBtnStyle(allAccsOn)}">All</button>
                        <button type="button" id="tv-fm-flt-acc-none" style="${chipBtnStyle(noneAccsOn, '#f23645')}">None</button>
                        ${accChipsHtml || `<span style="font-size:10px;color:${muted};">No other accounts</span>`}
                    </div>
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                            <span style="font-size:10px;font-weight:800;color:${muted};text-transform:uppercase;min-width:64px;">Type:</span>
                            <button type="button" class="tv-fm-flt-type" data-type="pending" style="${chipBtnStyle(this.filterTypes.pending, '#3b82f6')}">Pending (${st.counts.totalPending || 0})</button>
                            <button type="button" class="tv-fm-flt-type" data-type="executed" style="${chipBtnStyle(this.filterTypes.executed, '#10b981')}">Executed (${st.counts.totalExecuted || 0})</button>
                        </div>
                        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                            <span style="font-size:10px;font-weight:800;color:${muted};text-transform:uppercase;margin-right:2px;">Sync:</span>
                            <button type="button" class="tv-fm-flt-sync" data-sync="all" style="${chipBtnStyle(this.filterSync === 'all')}">All</button>
                            <button type="button" class="tv-fm-flt-sync" data-sync="synced" title="Show only trades copied/synced onto ${this._esc(st.activeAccLabel || 'this account')}" style="${chipBtnStyle(this.filterSync === 'synced', '#10b981')}">🔗 Synced (${st.counts.synced || 0})</button>
                            <button type="button" class="tv-fm-flt-sync" data-sync="unsynced" style="${chipBtnStyle(this.filterSync === 'unsynced', '#f59e0b')}">Unsynced</button>
                        </div>
                    </div>
                </div>
                ${sectionsHtml}
            `;

            const reRenderFiltered = () => {
                this._saveFilters();
                this._renderPopover(pillEl, iframeDoc, this.getDiscoveryState(), false);
            };
            const accAllBtn = pop.querySelector('#tv-fm-flt-acc-all');
            if (accAllBtn) accAllBtn.onclick = () => { this.filterAccounts = null; reRenderFiltered(); };
            const accNoneBtn = pop.querySelector('#tv-fm-flt-acc-none');
            if (accNoneBtn) accNoneBtn.onclick = () => { this.filterAccounts = new Set(); reRenderFiltered(); };
            pop.querySelectorAll('.tv-fm-flt-acc').forEach(btn => {
                btn.onclick = () => {
                    const aid = String(btn.getAttribute('data-acc-id') || '');
                    if (!aid) return;
                    if (this.filterAccounts === null) {
                        this.filterAccounts = new Set((st.availableAccounts || []).map(x => String(x.accountId)));
                    }
                    if (this.filterAccounts.has(aid)) this.filterAccounts.delete(aid);
                    else this.filterAccounts.add(aid);
                    reRenderFiltered();
                };
            });
            pop.querySelectorAll('.tv-fm-flt-type').forEach(btn => {
                btn.onclick = () => {
                    const tp = btn.getAttribute('data-type');
                    if (tp === 'pending' || tp === 'executed') {
                        this.filterTypes[tp] = !this.filterTypes[tp];
                        reRenderFiltered();
                    }
                };
            });
            pop.querySelectorAll('.tv-fm-flt-sync').forEach(btn => {
                btn.onclick = () => {
                    const m = btn.getAttribute('data-sync');
                    if (m === 'all' || m === 'synced' || m === 'unsynced') {
                        this.filterSync = m;
                        reRenderFiltered();
                    }
                };
            });

            const closeBtn = pop.querySelector('#tv-fm-close-pop');
            if (closeBtn) closeBtn.onclick = () => { this.isPopoverOpen = false; pop.style.display = 'none'; this._clearHoverGhostPreview(); this.refreshUI(); };
            const refreshBtn = pop.querySelector('#tv-fm-refresh-btn');
            if (refreshBtn) refreshBtn.onclick = () => { if (window.MT5API) window.MT5API.fetchFleetMirrorSnapshot().catch(() => {}); };
            pop.querySelectorAll('.tv-fm-lot-preset').forEach(btn => {
                btn.onclick = () => {
                    this.lotMode = btn.getAttribute('data-mode') || 'same';
                    this.qtyOverrides.clear();
                    try { localStorage.setItem('tv_fleet_mirror_lot_mode', this.lotMode); } catch (_) {}
                    this._renderPopover(pillEl, iframeDoc, this.getDiscoveryState(), false);
                };
            });
            pop.querySelectorAll('.tv-fm-qty-step').forEach(btn => {
                btn.onclick = () => {
                    const key = btn.getAttribute('data-key');
                    const dir = Number(btn.getAttribute('data-dir') || 1);
                    const inp = pop.querySelector(`.tv-fm-qty-input[data-key="${key}"]`);
                    const cur = parseFloat(inp ? inp.value : 0.01) || volSpec.min_lot;
                    const nextRaw = cur + dir * (volSpec.lot_step || 0.01);
                    const snapped = (ui && ui._snapLotsToSpec) ? ui._snapLotsToSpec(nextRaw, st.symbol) : Math.max(volSpec.min_lot, Number(nextRaw.toFixed(2)));
                    this.qtyOverrides.set(key, snapped);
                    if (inp) inp.value = String(snapped);
                };
            });
            pop.querySelectorAll('.tv-fm-qty-input').forEach(inp => {
                inp.onchange = () => {
                    const key = inp.getAttribute('data-key');
                    const val = parseFloat(inp.value);
                    if (Number.isFinite(val) && val > 0) {
                        const snapped = (ui && ui._snapLotsToSpec) ? ui._snapLotsToSpec(val, st.symbol) : Number(val.toFixed(2));
                        this.qtyOverrides.set(key, snapped);
                        inp.value = String(snapped);
                    }
                };
            });

            pop.querySelectorAll('.tv-fm-ghost-btn').forEach(btn => {
                const key = btn.getAttribute('data-key');
                this._bindGhostHoverPreview(btn, key ? [key] : []);
                btn.onclick = () => {
                    if (!key) return;
                    const wasPinned = this.plottedGhosts.has(key);
                    this._hoverPreviewGhostKeys.delete(key);
                    if (wasPinned) this._hoverSuppressedKeys.add(key);
                    else this._hoverSuppressedKeys.delete(key);
                    this.toggleGhostPlot(key);
                };
            });
            pop.querySelectorAll('.tv-fm-ghost-group-btn').forEach(btn => {
                const keys = String(btn.getAttribute('data-keys') || '').split(',').filter(Boolean);
                this._bindGhostHoverPreview(btn, keys);
                btn.onclick = () => {
                    const allOn = keys.length > 0 && keys.every(k => this.plottedGhosts.has(k));
                    for (const k of keys) {
                        this._hoverPreviewGhostKeys.delete(k);
                        if (allOn) {
                            this._hoverSuppressedKeys.add(k);
                            this.plottedGhosts.delete(k);
                        } else {
                            this._hoverSuppressedKeys.delete(k);
                            const it = st.allByKey.get(k);
                            if (it) this.plottedGhosts.set(k, it);
                        }
                    }
                    const uiInst = this._getTradeUI();
                    if (uiInst) this.syncGhostLines(uiInst);
                    this.refreshUI();
                };
            });
            const clearGhostsBtn = pop.querySelector('#tv-fm-clear-ghosts-btn');
            if (clearGhostsBtn) {
                clearGhostsBtn.onclick = () => {
                    this.clearAllGhosts();
                    this.refreshUI();
                };
            }
            pop.querySelectorAll('.tv-fm-sync-existing-btn').forEach(btn => {
                btn.onclick = () => {
                    const key = btn.getAttribute('data-key');
                    const item = st.allByKey.get(key);
                    if (item) this.syncLinkedItemToCurrentChart(item);
                };
            });
            pop.querySelectorAll('.tv-fm-confirm-staged-btn').forEach(btn => {
                btn.onclick = () => this.confirmStagedSync();
            });
            pop.querySelectorAll('.tv-fm-clone-btn').forEach(btn => {
                btn.onclick = () => {
                    const key = btn.getAttribute('data-key');
                    const item = st.allByKey.get(key);
                    const inp = pop.querySelector(`.tv-fm-qty-input[data-key="${key}"]`);
                    const chosenQty = inp ? parseFloat(inp.value) : NaN;
                    if (item) this.clonePendingToDraft(item, Number.isFinite(chosenQty) && chosenQty > 0 ? chosenQty : null);
                };
            });
            pop.querySelectorAll('.tv-fm-paste-match-btn').forEach(btn => {
                btn.onclick = () => {
                    const key = btn.getAttribute('data-key');
                    const tTkt = btn.getAttribute('data-ttkt');
                    for (const g of st.matchGroups) {
                        const found = g.items.find(x => x.key === key && String(x.targetTicket) === String(tTkt));
                        if (found) { this.pasteMatchTargets(found); break; }
                    }
                };
            });
            pop.querySelectorAll('.tv-fm-sync-diff-btn').forEach(btn => {
                btn.onclick = () => {
                    const sig = btn.getAttribute('data-sig');
                    const d = st.linkedDiffs.find(x => x.sig === sig);
                    if (d) this.syncLinkedDiff(d);
                };
            });
            pop.querySelectorAll('.tv-fm-group-stage-btn').forEach(btn => {
                btn.onclick = () => {
                    const grpId = btn.getAttribute('data-grp');
                    const curTkt = btn.getAttribute('data-curtkt');
                    const pKey = btn.getAttribute('data-pkey');
                    const g = (st.linkedGroups || []).find(x => String(x.groupId) === String(grpId) && String(x.curTicket) === String(curTkt));
                    const peer = g && g.peers.find(p => p.peerKey === pKey);
                    if (g && peer && peer.targets) {
                        this._stageTargetsOnChart(
                            g.curAccountId,
                            g.curTicket,
                            g.curTrade.symbol,
                            g.curIsPending,
                            peer.desiredTargets || peer.targets,
                            'copied',
                            {
                                sourceAccountId: peer.accountId,
                                sourceTicket: peer.ticket,
                                sourceSymbol: g.curTrade.symbol,
                                peerQtyChanged: Boolean(peer.peerQtyChanged),
                                qtyNote: peer.qtyNote || ''
                            }
                        );
                    }
                };
            });
            pop.querySelectorAll('.tv-fm-mirror-close-btn').forEach(btn => {
                btn.onclick = () => {
                    const sig = btn.getAttribute('data-sig');
                    const d = st.linkedDiffs.find(x => x.sig === sig);
                    if (d) this.mirrorCloseLinked(d);
                };
            });
            pop.querySelectorAll('.tv-fm-unlink-btn').forEach(btn => {
                btn.onclick = () => {
                    const tAcc = btn.getAttribute('data-tacc');
                    const tTkt = Number(btn.getAttribute('data-ttkt'));
                    if (window.MT5API) window.MT5API.deleteCopierLink(tAcc, tTkt);
                };
            });
        }

        _renderDiffBanner(st) {
            let banner = document.getElementById('tv-fleet-diff-bar');
            const activeDiffs = (st && st.linkedDiffs || []).filter(d => !this._dismissedDiffSigs.has(d.sig));
            if (activeDiffs.length === 0) {
                if (banner) {
                    banner._isShown = false;
                    banner.style.display = 'none';
                    banner._lastDiffKey = '';
                    if (banner.dataset) banner.dataset.diffKey = '';
                }
                return;
            }
            if (!banner) {
                banner = document.createElement('div');
                banner.id = 'tv-fleet-diff-bar';
                document.body.appendChild(banner);
            }
            const d = activeDiffs[0];
            const extraCount = activeDiffs.length - 1;
            const ghostKey = `${d.sourceAccountId}:${d.sourceTicket}`;
            const blockedGhost = this._getBlockedGhostKeys(st, this._getTradeUI());
            const canGhostBanner = !d.isClosed && !blockedGhost.has(ghostKey);
            const ghostOn = canGhostBanner && this.plottedGhosts.has(ghostKey);
            const stageState = d.isClosed ? 'none' : this.getStagedSyncStatus(d.targetTicket, d.sourceTargets, d.decimals, Boolean(d.peerQtyChanged));
            const diffKey = `${d.sig}|${extraCount}|${ghostOn ? 1 : 0}|${canGhostBanner ? 1 : 0}|${d.isClosed ? 1 : 0}|${d.qtyNote || ''}|${stageState}`;
            banner._currentDiffItem = d;
            banner._currentGhostKey = ghostKey;
            if (banner._isShown && banner.style.display === 'flex' && banner._lastDiffKey === diffKey && banner.innerHTML) {
                return;
            }
            banner._lastDiffKey = diffKey;
            if (banner.dataset) banner.dataset.diffKey = diffKey;

            banner.style.cssText = [
                'position: fixed',
                'top: 44px',
                'right: 76px',
                'left: auto',
                'z-index: 100045',
                'display: flex',
                'align-items: center',
                'flex-wrap: wrap',
                'gap: 8px',
                'padding: 6px 11px',
                'border-radius: 8px',
                'max-width: calc(100vw - 96px)',
                `background: ${d.isClosed ? 'rgba(127, 29, 29, 0.96)' : 'rgba(120, 53, 15, 0.96)'}`,
                `border: 1px solid ${d.isClosed ? '#f87171' : '#fbbf24'}`,
                'color: #ffffff',
                'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                'font-size: 11.5px',
                'box-shadow: 0 8px 24px rgba(0,0,0,0.35)',
                'backdrop-filter: blur(8px)'
            ].join(';');
            banner.style.display = 'flex';
            banner._isShown = true;

            const syncActionBtn = d.isClosed
                ? `<button id="tv-fdiff-close" type="button" style="background:#ffffff;color:#991b1b;border:none;border-radius:4px;padding:3px 8px;font-size:10.5px;font-weight:800;cursor:pointer;">Confirm Close ✕</button>`
                : (stageState === 'ready'
                    ? `<button id="tv-fdiff-confirm" type="button" title="Chart line matches latest synced state · Click to Confirm & execute on MT5" style="background:#10b981;color:#ffffff;border:none;border-radius:4px;padding:3px 9px;font-size:10.5px;font-weight:800;cursor:pointer;">✓ Confirm</button>`
                    : (stageState === 'sending'
                        ? `<button id="tv-fdiff-confirm" type="button" disabled style="background:#3b82f6;color:#ffffff;border:none;border-radius:4px;padding:3px 9px;font-size:10.5px;font-weight:800;opacity:0.85;cursor:wait;">⏳ Saving…</button>`
                        : `<button id="tv-fdiff-sync" type="button" title="Update existing #${d.targetTicket} on chart to match latest synced state (confirm ✓ or cancel)" style="background:#f59e0b;color:#111827;border:none;border-radius:4px;padding:3px 8px;font-size:10.5px;font-weight:800;cursor:pointer;">↻ Sync #${d.targetTicket}</button>`));

            banner.innerHTML = `
                <span style="font-weight:800;">⚠️ Linked #${d.targetTicket} ↔ ${this._esc(d.sourceAccountLabel)} #${d.sourceTicket}</span>
                <span style="color:#fde68a;font-weight:600;">${this._esc(d.diffs.join(' · '))}${extraCount > 0 ? ` (+${extraCount} more)` : ''}</span>
                ${d.qtyNote && !d.peerQtyChanged ? `<span style="color:#e5e7eb;font-size:10.5px;">(${this._esc(d.qtyNote)})</span>` : ''}
                ${canGhostBanner ? `<button id="tv-fdiff-ghost" type="button" title="Hover: Instant ghost preview · Click: Pin Ghost lines on chart" style="background:rgba(255,255,255,0.16);color:#fff;border:1px solid rgba(255,255,255,0.35);border-radius:4px;padding:3px 7px;font-size:10.5px;font-weight:700;cursor:pointer;">${ghostOn ? '👁 On' : '👁 Ghost'}</button>` : ''}
                ${syncActionBtn}
                <button id="tv-fdiff-unlink" type="button" style="background:rgba(255,255,255,0.12);color:#e5e7eb;border:none;border-radius:4px;padding:3px 7px;font-size:10.5px;cursor:pointer;">Unlink</button>
                <button id="tv-fdiff-dismiss" type="button" title="Dismiss until value changes" style="background:none;border:none;color:rgba(255,255,255,0.8);font-size:12px;cursor:pointer;">✕</button>
            `;

            const closePop = () => {
                this.isPopoverOpen = false;
                const p = document.getElementById('tv-fleet-mirror-popover');
                if (p) p.style.display = 'none';
            };
            const gBtn = banner.querySelector('#tv-fdiff-ghost');
            if (gBtn) {
                const gk = banner._currentGhostKey || ghostKey;
                this._bindGhostHoverPreview(gBtn, [gk]);
                gBtn.onclick = () => {
                    const curGk = banner._currentGhostKey || gk;
                    const wasPinned = this.plottedGhosts.has(curGk);
                    this._hoverPreviewGhostKeys.delete(curGk);
                    if (wasPinned) this._hoverSuppressedKeys.add(curGk);
                    else this._hoverSuppressedKeys.delete(curGk);
                    this.toggleGhostPlot(curGk);
                };
            }
            const sBtn = banner.querySelector('#tv-fdiff-sync');
            if (sBtn) sBtn.onclick = () => { closePop(); this.syncLinkedDiff(banner._currentDiffItem || d); };
            const confBtn = banner.querySelector('#tv-fdiff-confirm');
            if (confBtn) confBtn.onclick = () => { closePop(); this.confirmStagedSync(); };
            const cBtn = banner.querySelector('#tv-fdiff-close');
            if (cBtn) cBtn.onclick = () => { closePop(); this.mirrorCloseLinked(banner._currentDiffItem || d); };
            const uBtn = banner.querySelector('#tv-fdiff-unlink');
            if (uBtn) uBtn.onclick = () => {
                const curD = banner._currentDiffItem || d;
                if (window.MT5API) window.MT5API.deleteCopierLink(curD.targetAccountId, curD.targetTicket);
            };
            const dBtn = banner.querySelector('#tv-fdiff-dismiss');
            if (dBtn) dBtn.onclick = () => {
                const curD = banner._currentDiffItem || d;
                this._dismissedDiffSigs.add(curD.sig);
                banner.style.display = 'none';
                if (banner.dataset) banner.dataset.diffKey = '';
            };
        }

        // --- Ghost Line Chart Rendering ---
        toggleGhostPlot(key) {
            if (!key) return;
            if (this.plottedGhosts.has(key)) {
                this.plottedGhosts.delete(key);
            } else {
                const st = this._lastDiscovery || this.getDiscoveryState();
                const item = st.allByKey.get(key);
                if (item) this.plottedGhosts.set(key, item);
            }
            this.refreshUI();
        }

        _removeGhostGroup(group) {
            if (!group) return;
            group.destroyed = true;
            ['entryLine', 'tpLine', 'slLine', 'dynLine'].forEach(k => {
                if (group[k]) {
                    try { group[k].remove(); } catch (_) {}
                    group[k] = null;
                }
            });
        }

        syncGhostLines(tradeUI) {
            const ui = tradeUI || this._getTradeUI();
            const tvW = (ui && ui.chartWidget) || window.tvWidget;
            if (!ui || !tvW) return;
            let chart = null;
            try { chart = typeof tvW.activeChart === 'function' ? tvW.activeChart() : (typeof tvW.chart === 'function' ? tvW.chart() : null); } catch (_) { chart = null; }
            if (!chart || typeof chart.createOrderLine !== 'function') return;

            const st = this._lastDiscovery || this.getDiscoveryState();
            const blockedKeys = this._getBlockedGhostKeys(st, ui);
            for (const key of Array.from(this.plottedGhosts.keys())) {
                if (blockedKeys.has(key) || !st.allByKey.has(key)) {
                    this.plottedGhosts.delete(key);
                }
            }
            for (const key of Array.from(this._hoverPreviewGhostKeys || [])) {
                if (blockedKeys.has(key) || !st.allByKey.has(key)) {
                    this._hoverPreviewGhostKeys.delete(key);
                }
            }

            const renderItems = new Map();
            const addRenderKey = (key) => {
                if (!key || blockedKeys.has(key)) return;
                const liveItem = st.allByKey.get(key);
                if (!liveItem) return;
                if (this.plottedGhosts.has(key)) this.plottedGhosts.set(key, liveItem);
                renderItems.set(key, liveItem);
            };
            for (const key of Array.from(this.plottedGhosts.keys())) addRenderKey(key);
            for (const key of Array.from(this._hoverPreviewGhostKeys || [])) addRenderKey(key);
            const activeKeys = new Set(renderItems.keys());

            // Cleanup removed/inactive ghosts
            for (const [key, grp] of this.ghostChartLines.entries()) {
                if (!activeKeys.has(key)) {
                    this._removeGhostGroup(grp);
                    this.ghostChartLines.delete(key);
                }
            }

            const epoch = this._ghostEpoch;
            const ensureLine = (grp, prop, createFlag, price, color, style, text, lots, isCancelable) => {
                if (!(price > 0)) {
                    if (grp[prop]) {
                        try { grp[prop].remove(); } catch (_) {}
                        grp[prop] = null;
                        grp[`last_${prop}`] = null;
                    }
                    return;
                }
                const applyProps = (ln) => {
                    try {
                        if (grp[`last_${prop}_px`] !== price) { grp[`last_${prop}_px`] = price; ln.setPrice(price); }
                        if (grp[`last_${prop}_txt`] !== text) { grp[`last_${prop}_txt`] = text; ln.setText(text); }
                        if (grp[`last_${prop}_lot`] !== lots) { grp[`last_${prop}_lot`] = lots; ln.setQuantity(String(lots || '0')); }
                        if (!grp[`cfg_${prop}`]) {
                            grp[`cfg_${prop}`] = true;
                            ln.setDirection(t.side === 'SELL' ? 'sell' : 'buy')
                                .setEditable(false)
                                .setExtendLeft(true)
                                .setLineStyle(style)
                                .setLineWidth(1)
                                .setCancellable(Boolean(isCancelable));
                            if (typeof ui._styleOrderTargetLine === 'function') {
                                ui._styleOrderTargetLine(ln, color, 0.72);
                            } else {
                                ln.setLineColor(color);
                            }
                            if (isCancelable && typeof ln.onCancel === 'function') {
                                ln.onCancel(() => {
                                    this.plottedGhosts.delete(grp.key);
                                    if (this._hoverPreviewGhostKeys) this._hoverPreviewGhostKeys.delete(grp.key);
                                    this.refreshUI();
                                });
                            }
                        }
                    } catch (_) {}
                };

                if (grp[prop]) {
                    applyProps(grp[prop]);
                } else if (!grp[createFlag]) {
                    grp[createFlag] = true;
                    chart.createOrderLine().then(ln => {
                        grp[createFlag] = false;
                        const isStillWanted = this.plottedGhosts.has(grp.key)
                            || (this._hoverPreviewGhostKeys && this._hoverPreviewGhostKeys.has(grp.key));
                        if (!ln || grp.destroyed || epoch !== this._ghostEpoch || !isStillWanted) {
                            try { if (ln) ln.remove(); } catch (_) {}
                            return;
                        }
                        if (typeof ui._markLineNonPersistent === 'function') ui._markLineNonPersistent(ln);
                        grp[prop] = ln;
                        applyProps(ln);
                    }).catch(() => { grp[createFlag] = false; });
                }
            };

            for (const key of activeKeys) {
                const item = renderItems.get(key);
                if (!item || !item.targets) continue;
                let grp = this.ghostChartLines.get(key);
                if (!grp) {
                    grp = { key, destroyed: false };
                    this.ghostChartLines.set(key, grp);
                }
                const t = item.targets;
                const tag = `👁 ${item.accountLabel} #${item.ticket}`;
                const lotsStr = `${t.lots}`;
                const entryColor = t.side === 'BUY' ? '#06b6d4' : '#f43f5e';
                ensureLine(grp, 'entryLine', '_cEntry', t.entry, entryColor, 1, `${tag} · ${String(t.orderType || t.side).replace('_', ' ')}`, lotsStr, true);
                ensureLine(grp, 'tpLine', '_cTp', t.tp, '#10b981', 2, `${tag} · TP${t.hideTp ? ' 🥷' : ''}`, lotsStr, false);
                ensureLine(grp, 'slLine', '_cSl', t.sl, '#ef4444', 2, `${tag} · SL${t.hideSl ? ' 🥷' : ''}`, lotsStr, false);
                ensureLine(grp, 'dynLine', '_cDyn', t.dynRule ? Number(t.dynRule.trigger_price) : 0, '#8b5cf6', 2, `${tag} · DynSL ${t.dynRule ? t.dynRule.timeframe : '1'}m`, lotsStr, false);
            }
        }

        clearAutoPreviewGhost(key) {
            if (!key) return;
            if (this._autoPreviewGhostKeys && this._autoPreviewGhostKeys.has(key)) {
                this._autoPreviewGhostKeys.delete(key);
                this.plottedGhosts.delete(key);
                const grp = this.ghostChartLines.get(key);
                if (grp) {
                    this._removeGhostGroup(grp);
                    this.ghostChartLines.delete(key);
                }
                this.refreshUI();
            }
        }

        clearAllGhosts() {
            this._ghostEpoch++;
            this.plottedGhosts.clear();
            if (this._hoverPreviewGhostKeys) this._hoverPreviewGhostKeys.clear();
            if (this._hoverSuppressedKeys) this._hoverSuppressedKeys.clear();
            if (this._autoPreviewGhostKeys) this._autoPreviewGhostKeys.clear();
            for (const grp of this.ghostChartLines.values()) {
                this._removeGhostGroup(grp);
            }
            this.ghostChartLines.clear();
        }

        // --- Actions (All Draft / Stage on Chart for Final ✓ Confirmation) ---
        async clonePendingToDraft(item, customLots = null) {
            const ui = this._getTradeUI();
            const api = window.MT5API;
            if (!ui || !api || !item || !item.targets) return;
            const activeAcc = api.getActiveAccount ? api.getActiveAccount() : null;
            const targetAccId = activeAcc ? String(activeAcc.id) : String(api.activeAccountId || '');
            const targetSym = api.resolveBrokerSymbolForAccount(item.symbol || ui.currentSymbol, targetAccId);
            const t = item.targets;
            const rawChosen = (customLots && customLots > 0) ? customLots : this._computeScaledLots(t.lots, activeAcc, targetSym || ui.currentSymbol, item.key);
            const chosenLots = (ui && ui._snapLotsToSpec) ? ui._snapLotsToSpec(rawChosen, targetSym || ui.currentSymbol) : Number(rawChosen);

            this.isPopoverOpen = false;
            const pop = document.getElementById('tv-fleet-mirror-popover');
            if (pop) pop.style.display = 'none';
            if (this.plottedGhosts.has(item.key)) this.plottedGhosts.delete(item.key);
            this._clearHoverGhostPreview(false);

            const srcLots = Number(t.lots || 0);
            const qtyCustom = Math.abs(Number(chosenLots) - srcLots) > 1e-6;
            const stagedQtyNote = qtyCustom
                ? `ℹ Qty custom: ${chosenLots} (Peer ${item.accountLabel}: ${srcLots})`
                : `Same Qty (${chosenLots})`;

            ui.openDraftOrderLine(t.side, t.entry, {
                lots: chosenLots,
                sl: t.sl || 0,
                tp: t.tp || 0,
                hide_sl: Boolean(t.hideSl),
                hide_tp: Boolean(t.hideTp),
                dynSlRule: t.dynRule ? { ...t.dynRule, state: 'pending_order' } : null,
                copiedFrom: {
                    source_account_id: String(item.accountId),
                    source_ticket: Number(item.ticket),
                    source_symbol: String(item.symbol || ''),
                    source_lots: srcLots,
                    target_lots: Number(chosenLots),
                    qty_custom: qtyCustom,
                    link_type: 'copied'
                },
                editorOpts: { force: true, stagedQtyNote }
            });
            this.syncGhostLines(ui);
            this.refreshUI();
        }

        syncLinkedItemToCurrentChart(item) {
            if (!item || !item.syncedToTicket) return;
            const st = this._lastDiscovery || this.getDiscoveryState();
            const desired = item.lastStateTargets || item.targets;
            const curSymbol = (item.curTrade && item.curTrade.symbol) || item.symbol;
            this._stageTargetsOnChart(
                st.activeAccId,
                item.syncedToTicket,
                curSymbol,
                Boolean(item.curIsPending),
                desired,
                item.syncLinkType || 'copied',
                {
                    sourceAccountId: item.accountId,
                    sourceTicket: item.ticket,
                    sourceSymbol: item.symbol || curSymbol
                }
            );
        }

        async publishLinkedTradeUpdate({ accountId, ticket, prevTicket = null, trade = null, isPending = false, explicitTargets = null } = {}) {
            const api = window.MT5API;
            if (!api || !accountId || !ticket) return { updated: false };
            const lookupTicket = prevTicket || ticket;
            const grp = typeof api.getCopierGroupForTrade === 'function' ? api.getCopierGroupForTrade(accountId, lookupTicket) : null;
            const link = typeof api.getCopierLink === 'function' ? api.getCopierLink(accountId, lookupTicket) : null;
            if (!grp && !link) return { updated: false };

            const members = this._getGroupMembers(grp);
            const aidStr = String(accountId);
            const peer = members.find(m => m && String(m.account_id) !== aidStr)
                || (link && String(link.source_account_id) !== aidStr
                    ? { account_id: link.source_account_id, ticket: link.source_ticket, symbol: link.source_symbol }
                    : (link && String(link.target_account_id) !== aidStr
                        ? { account_id: link.target_account_id, ticket: link.target_ticket, symbol: link.target_symbol }
                        : null));
            if (!peer || !peer.account_id || !peer.ticket) return { updated: false };

            const accObj = (api.accounts || []).find(a => String(a.id) === aidStr);
            const accLabel = accObj ? this._getAccLabel(accObj) : aidStr;
            const t = explicitTargets || (trade ? this._extractTradeTargets(accountId, trade, isPending) : null);
            if (!t) return { updated: false };

            const nextSnap = {
                kind: t.kind || (isPending ? 'pending' : 'position'),
                order_type: t.orderType || '',
                price: Number(t.entry || 0),
                lots: Number(t.lots || 0),
                sl: Number(t.sl || 0),
                tp: Number(t.tp || 0),
                hide_sl: Boolean(t.hideSl),
                hide_tp: Boolean(t.hideTp),
                dyn_sl_rule: t.dynRule || null,
                updated_by_account_id: aidStr,
                updated_by_ticket: Number(ticket),
                updated_by_label: accLabel,
                updated_at: Date.now()
            };
            const sym = (trade && trade.symbol) || (link && link.target_symbol) || '';
            const ui = this._getTradeUI();
            const dec = (ui && typeof ui._getSymbolDecimals === 'function')
                ? ui._getSymbolDecimals(sym || ui.currentSymbol || '')
                : 2;
            this.markSelfEdited(accountId, ticket, t, dec);
            if (grp && typeof grp === 'object') {
                grp.shared_snapshot = { ...nextSnap };
                grp.updated_at = Date.now() / 1000;
                const oldK = `${aidStr}:${lookupTicket}`;
                const newK = `${aidStr}:${ticket}`;
                if (grp.members && typeof grp.members === 'object') {
                    if (prevTicket && String(prevTicket) !== String(ticket) && grp.members[oldK] && !grp.members[newK]) {
                        grp.members[newK] = { ...grp.members[oldK], ticket: Number(ticket) };
                        delete grp.members[oldK];
                    }
                    if (grp.members[newK]) {
                        grp.members[newK].baseline_lots = Number(nextSnap.lots || grp.members[newK].baseline_lots || 0);
                    }
                }
            }
            this.refreshUI();
            const res = await api.upsertCopierLink({
                target_account_id: aidStr,
                target_ticket: Number(ticket),
                source_account_id: String(peer.account_id),
                source_ticket: Number(peer.ticket),
                symbol_canonical: this._canonSym(sym || peer.symbol || ''),
                source_symbol: String(peer.symbol || sym || ''),
                target_symbol: String(sym || ''),
                side: String(t.side || 'BUY').toUpperCase(),
                link_type: (link && link.link_type) || 'copied',
                target_lots: Number(t.lots || 0),
                last_synced_snapshot: nextSnap
            });
            this.refreshUI();
            return { updated: true, res };
        }

        async recordClonedLink({ targetAccountId, targetTicket, sourceAccountId, sourceTicket, symbol, sourceSymbol, side, kind, orderType, price, lots, sourceLots, targetLots, qtyCustom, sl, tp, hideSl, hideTp, dynSlRule, linkType = 'copied' }) {
            const api = window.MT5API;
            if (!api || !targetAccountId || !targetTicket || !sourceAccountId || !sourceTicket) return;
            const tLots = Number(targetLots !== undefined ? targetLots : (lots || 0));
            const sLots = Number(sourceLots !== undefined ? sourceLots : (lots || 0));
            const accObj = (api.accounts || []).find(a => String(a.id) === String(targetAccountId));
            const accLabel = accObj ? this._getAccLabel(accObj) : String(targetAccountId);
            const nextSnap = {
                kind: kind || 'pending',
                order_type: orderType || '',
                price: Number(price || 0),
                lots: tLots,
                sl: Number(sl || 0),
                tp: Number(tp || 0),
                hide_sl: Boolean(hideSl),
                hide_tp: Boolean(hideTp),
                dyn_sl_rule: dynSlRule || null,
                updated_by_account_id: String(targetAccountId),
                updated_by_ticket: Number(targetTicket),
                updated_by_label: accLabel,
                updated_at: Date.now()
            };
            const ui = this._getTradeUI();
            const dec = (ui && typeof ui._getSymbolDecimals === 'function')
                ? ui._getSymbolDecimals(symbol || sourceSymbol || ui.currentSymbol || '')
                : 2;
            this.markSelfEdited(targetAccountId, targetTicket, this._targetsFromSnapshot(nextSnap, side || 'BUY'), dec);
            const existingGrp = typeof api.getCopierGroupForTrade === 'function'
                ? (api.getCopierGroupForTrade(targetAccountId, targetTicket) || api.getCopierGroupForTrade(sourceAccountId, sourceTicket))
                : null;
            if (existingGrp && typeof existingGrp === 'object') {
                existingGrp.shared_snapshot = { ...nextSnap };
                existingGrp.updated_at = Date.now() / 1000;
            }
            const res = await api.upsertCopierLink({
                target_account_id: String(targetAccountId),
                target_ticket: Number(targetTicket),
                source_account_id: String(sourceAccountId),
                source_ticket: Number(sourceTicket),
                symbol_canonical: this._canonSym(symbol || sourceSymbol),
                source_symbol: String(sourceSymbol || ''),
                target_symbol: String(symbol || ''),
                side: String(side || '').toUpperCase(),
                link_type: linkType || 'copied',
                source_lots: sLots,
                target_lots: tLots,
                qty_custom: Boolean(qtyCustom !== undefined ? qtyCustom : (sLots > 0 && tLots > 0 && Math.abs(sLots - tLots) > 1e-6)),
                last_synced_snapshot: nextSnap
            });
            this.refreshUI();
            return res;
        }

        _stageTargetsOnChart(targetAccId, ticket, symbol, isPending, srcTargets, linkType, sourceInfo) {
            const ui = this._getTradeUI();
            if (!ui) return;
            const ghostKey = `${sourceInfo.sourceAccountId}:${sourceInfo.sourceTicket}`;
            if (this.plottedGhosts.has(ghostKey)) this.plottedGhosts.delete(ghostKey);
            this._clearHoverGhostPreview(false);

            this.isPopoverOpen = false;
            const pop = document.getElementById('tv-fleet-mirror-popover');
            if (pop) pop.style.display = 'none';

            if (isPending) {
                const ordData = ui.nativeOrderLines ? ui.nativeOrderLines.get(ticket) : null;
                const ordObj = (ordData && ordData.ord) || ((window.MT5API && window.MT5API.orders) || []).find(o => String(o.ticket) === String(ticket));
                if (!ordObj) return;
                const curOrdLots = Number(ordObj.lots || 0);
                const peerLots = Number(srcTargets.lots || curOrdLots);
                const opts = {
                    force: true,
                    nextPrice: srcTargets.entry,
                    nextTp: srcTargets.tp || 0,
                    nextSl: srcTargets.sl || 0,
                    hideTp: Boolean(srcTargets.hideTp),
                    hideSl: Boolean(srcTargets.hideSl),
                    stagedDynRule: srcTargets.dynRule ? { ...srcTargets.dynRule } : null,
                    stagedQtyNote: sourceInfo.qtyNote || (Math.abs(peerLots - curOrdLots) > 1e-6 ? `ℹ Qty kept: ${curOrdLots} (Peer ${peerLots})` : ''),
                    stagedLinkMeta: { ...sourceInfo, sourceLots: peerLots, linkType }
                };
                if (sourceInfo.peerQtyChanged && peerLots > 0) {
                    opts.nextLots = peerLots;
                }
                ui.openPendingOrderInlineEditor(ordObj, ordData, ordData && ordData.line, opts);
            } else {
                const posData = ui.nativeLines ? ui.nativeLines.get(ticket) : null;
                const posObj = (posData && posData.pos) || ((window.MT5API && window.MT5API.positions) || []).find(p => String(p.ticket) === String(ticket));
                if (!posObj) return;
                const curPosLots = Number(posObj.lots || 0);
                const peerLots = Number(srcTargets.lots || curPosLots);
                ui._openInlineProtectionEditor(posData, posObj, posData && posData.posLine, {
                    force: true,
                    nextTp: srcTargets.tp || 0,
                    nextSl: srcTargets.sl || 0,
                    hideTp: Boolean(srcTargets.hideTp),
                    hideSl: Boolean(srcTargets.hideSl),
                    stagedDynRule: srcTargets.dynRule ? { ...srcTargets.dynRule } : null,
                    stagedQtyNote: sourceInfo.qtyNote || (Math.abs(peerLots - curPosLots) > 1e-6 ? `ℹ Qty kept: ${curPosLots} (Peer ${peerLots})` : ''),
                    stagedLinkMeta: { ...sourceInfo, sourceLots: peerLots, linkType }
                });
            }
            this.syncGhostLines(ui);
            this.refreshUI();
        }

        pasteMatchTargets(matchItem) {
            this._stageTargetsOnChart(
                matchItem.targetAccountId,
                matchItem.targetTicket,
                matchItem.targetTrade.symbol || matchItem.symbol,
                false,
                matchItem.targets,
                'matched',
                {
                    sourceAccountId: matchItem.accountId,
                    sourceTicket: matchItem.ticket,
                    sourceSymbol: matchItem.symbol
                }
            );
        }

        syncLinkedDiff(diffItem) {
            this._stageTargetsOnChart(
                diffItem.targetAccountId,
                diffItem.targetTicket,
                diffItem.targetTrade.symbol,
                diffItem.targetIsPending,
                diffItem.sourceTargets,
                diffItem.link.link_type || 'copied',
                {
                    sourceAccountId: diffItem.sourceAccountId,
                    sourceTicket: diffItem.sourceTicket,
                    sourceSymbol: diffItem.link.source_symbol || diffItem.targetTrade.symbol,
                    peerQtyChanged: Boolean(diffItem.peerQtyChanged),
                    qtyNote: diffItem.qtyNote || ''
                }
            );
        }

        mirrorCloseLinked(diffItem) {
            const ui = this._getTradeUI();
            if (!ui) return;
            this.isPopoverOpen = false;
            const pop = document.getElementById('tv-fleet-mirror-popover');
            if (pop) pop.style.display = 'none';

            if (diffItem.targetIsPending) {
                const ordData = ui.nativeOrderLines ? ui.nativeOrderLines.get(diffItem.targetTicket) : null;
                const ordObj = (ordData && ordData.ord) || diffItem.targetTrade;
                if (typeof ui._queueCancelOrderConfirm === 'function') {
                    ui._queueCancelOrderConfirm(ordData, ordObj, ordData && ordData.line);
                }
            } else {
                const posData = ui.nativeLines ? ui.nativeLines.get(diffItem.targetTicket) : null;
                const posObj = (posData && posData.pos) || diffItem.targetTrade;
                if (typeof ui._queueCloseConfirm === 'function') {
                    ui._queueCloseConfirm(posData, posObj, posData && posData.posLine);
                }
            }
        }
    }

    window.TVFleetMirror = new TVFleetMirror();
})();
