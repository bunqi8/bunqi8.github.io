let _duckInitPromise = null;

async function initDuckDB() {
    if (window.db) return window.db;
    console.log("Initializing DuckDB-WASM...");
    const duckdb = await import('https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.28.1-dev106.0/+esm');
    const JSDELIVR_BUNDLES = duckdb.getJsDelivrBundles();
    
    // Select a bundle based on browser checks
    const bundle = await duckdb.selectBundle(JSDELIVR_BUNDLES);
    
    // Instantiate the worker
    const worker_url = URL.createObjectURL(
        new Blob([`importScripts("${bundle.mainWorker}");`], {type: 'text/javascript'})
    );
    
    const worker = new Worker(worker_url);
    const logger = new duckdb.ConsoleLogger();
    const db = new duckdb.AsyncDuckDB(logger, worker);
    
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
    URL.revokeObjectURL(worker_url);
    
    console.log("DuckDB-WASM Initialized Successfully!");
    window.db = db;
    // Increase WASM memory limit to prevent out-of-bounds crashes on Parquet decoding
    const conn = await db.connect();
    await conn.query(`PRAGMA memory_limit='1GB'`);
    await conn.close();
    
    // Let TradingView know the DB is ready
    window.dispatchEvent(new Event('DuckDBReady'));
    return db;
}

// Lazy on-demand + post-chartReady initializer so 33MB WASM never starves initial script/chart boot
window.__ensureDuckDB = function () {
    if (window.db) return Promise.resolve(window.db);
    if (!_duckInitPromise) {
        _duckInitPromise = initDuckDB().catch((e) => {
            _duckInitPromise = null;
            console.error(e);
            return null;
        });
    }
    return _duckInitPromise;
};

const startDuckAfterChart = () => {
    const kick = () => {
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(() => window.__ensureDuckDB(), { timeout: 1500 });
        } else {
            setTimeout(() => window.__ensureDuckDB(), 250);
        }
    };
    if (window.__tvChartReady) {
        setTimeout(kick, 150);
    } else {
        let kicked = false;
        const onceKick = () => {
            if (kicked) return;
            kicked = true;
            setTimeout(kick, 150);
        };
        window.addEventListener('tv:chartReady', onceKick, { once: true });
        setTimeout(onceKick, 12000);
    }
};
startDuckAfterChart();
