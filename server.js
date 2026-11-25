/**
 * ============================================================
 *  台股估值工具 — HTTP API 伺服器
 * ============================================================
 *  純 Node.js 實作，零外部依賴。
 *  提供 14 種估值模型計算與靜態檔案服務。
 *
 *  啟動方式：
 *    node server.js
 *    PORT=3031 node server.js   # 自訂埠號
 * ============================================================
 */

const http = require('http');
const https = require('https');
const fs   = require('fs');
const path = require('path');

// ── 載入靜態數據 ────────────────────────────────────────────
const realData = require('./data/real-data');
const { ALL_STOCKS, DIVIDEND_DATA, DEFAULT_PARAMS, INDUSTRY_MULTIPLES } = realData;

// ── 設定 ──────────────────────────────────────────────────────
const PORT       = parseInt(process.env.PORT, 10) || 3032;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CACHE_TTL  = 5 * 60 * 1000; // 快取存活時間：5 分鐘

// ── 記憶體快取 ────────────────────────────────────────────────
const cache = new Map();

function getCache(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  return entry.data;
}

function setCache(key, data) {
  cache.set(key, { data, timestamp: Date.now() });
}

// ── HTTPS GET 輔助函式 ──────────────────────────────────────
function httpsGet(targetUrl) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      timeout: 15000,
    };
    https.get(options, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

// ── 靜態檔案 MIME 類型對照表 ──────────────────────────────────
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};

// ── 輔助函式 ──────────────────────────────────────────────────

/** 確定性亂數產生器 */
function createSeededRandom(seed) {
  let s = seed;
  return function() {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}
function symbolSeed(symbol) {
  let h = 0;
  for (let i = 0; i < symbol.length; i++) h = ((h << 5) - h + symbol.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** 回傳 JSON 回應 */
function sendJSON(res, statusCode, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    'Content-Type':                'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

/** 提供靜態檔案服務 */
function serveStatic(res, filePath) {
  const ext      = path.extname(filePath).toLowerCase();
  const mimeType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        sendJSON(res, 404, { status: 'error', message: '檔案不存在' });
      } else {
        sendJSON(res, 500, { status: 'error', message: '讀取檔案失敗' });
      }
      return;
    }
    res.writeHead(200, {
      'Content-Type':                mimeType,
      'Access-Control-Allow-Origin': '*',
    });
    res.end(content);
  });
}

/** 解析 URL query string 為物件 */
function parseQuery(queryString) {
  const params = {};
  if (!queryString) return params;
  queryString.split('&').forEach(pair => {
    const [key, value] = pair.split('=');
    if (key) params[decodeURIComponent(key)] = decodeURIComponent(value || '');
  });
  return params;
}

/** 讀取 POST body */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// ══════════════════════════════════════════════════════════════
//  動態股票數據（TWSE + TPEX API）
// ══════════════════════════════════════════════════════════════

// 產業分類（依證交所分類碼）
const CODE_INDUSTRY_MAP = {
  '11': '水泥', '12': '食品', '13': '塑膠', '14': '紡織',
  '15': '電機', '16': '電線電纜', '17': '化學', '18': '玻璃陶瓷',
  '19': '造紙', '20': '鋼鐵', '21': '橡膠', '22': '汽車',
  '23': '電子', '24': '半導體', '25': '建材營造', '26': '航運',
  '27': '觀光餐旅', '28': '金融', '29': '百貨貿易', '30': '電子',
  '31': '電子', '32': '電子', '33': '電子', '34': '電子',
  '35': '電子', '36': '電子', '37': '電子', '38': '電子',
  '39': '電子', '49': '電子', '58': '金融', '59': '金融',
  '61': '電子', '69': '生技', '99': '其他',
};

function guessIndustry(code) {
  const prefix2 = code.substring(0, 2);
  return CODE_INDUSTRY_MAP[prefix2] || '其他';
}

// 全市場股票快取（PE/PB/yield/price）
let allStocksCache = [];
let allStocksCacheTime = 0;
const ALL_STOCKS_TTL = 30 * 60 * 1000; // 30 分鐘

/**
 * 從 TWSE / TPEX 取得全部普通股的即時估值數據
 */
async function fetchAllStocksData() {
  if (allStocksCache.length > 0 && Date.now() - allStocksCacheTime < ALL_STOCKS_TTL) {
    return allStocksCache;
  }

  console.log('  [排行榜] 正在從 TWSE/TPEX 取得全市場數據...');
  const results = [];

  try {
    // ── TWSE (上市) ──
    const [bwibRaw, dayRaw] = await Promise.all([
      httpsGet('https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL'),
      httpsGet('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL'),
    ]);

    const bwibData = JSON.parse(bwibRaw);
    const dayData  = JSON.parse(dayRaw);

    // 建立收盤價對照表
    const priceMap = {};
    for (const d of dayData) {
      if (d.Code && d.ClosingPrice) {
        priceMap[d.Code] = parseFloat(d.ClosingPrice);
      }
    }

    for (const item of bwibData) {
      const code = item.Code;
      // 過濾：只保留普通股（4位數字代碼）
      if (!code || !/^\d{4}$/.test(code)) continue;
      const pe = parseFloat(item.PEratio);
      const pb = parseFloat(item.PBratio);
      const yld = parseFloat(item.DividendYield);
      const price = priceMap[code];
      if (!price || price <= 0) continue;
      if (isNaN(pe) && isNaN(pb)) continue; // 兩者都沒有就跳過

      results.push({
        symbol: code + '.TW',
        name: item.Name,
        industry: guessIndustry(code),
        currentPrice: price,
        pe: isNaN(pe) ? null : pe,
        pb: isNaN(pb) ? null : pb,
        yield: isNaN(yld) ? null : yld,
        market: 'TWSE',
      });
    }

    // ── TPEX (上櫃) ──
    const [tpexPeRaw, tpexQuoteRaw] = await Promise.all([
      httpsGet('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis'),
      httpsGet('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes'),
    ]);

    const tpexPeData = JSON.parse(tpexPeRaw);
    const tpexQuoteData = JSON.parse(tpexQuoteRaw);

    // 上櫃收盤價對照表
    const tpexPriceMap = {};
    for (const d of tpexQuoteData) {
      if (d.SecuritiesCompanyCode && d.Close) {
        tpexPriceMap[d.SecuritiesCompanyCode] = parseFloat(d.Close);
      }
    }

    for (const item of tpexPeData) {
      const code = item.SecuritiesCompanyCode;
      if (!code || !/^\d{4}$/.test(code)) continue;
      const pe = parseFloat(item.PriceEarningRatio);
      const pb = parseFloat(item.PriceBookRatio);
      const yld = parseFloat(item.YieldRatio);
      const price = tpexPriceMap[code];
      if (!price || price <= 0) continue;
      if (isNaN(pe) && isNaN(pb)) continue;

      results.push({
        symbol: code + '.TW',
        name: item.CompanyName,
        industry: guessIndustry(code),
        currentPrice: price,
        pe: isNaN(pe) ? null : pe,
        pb: isNaN(pb) ? null : pb,
        yield: isNaN(yld) ? null : yld,
        market: 'TPEX',
      });
    }
  } catch (err) {
    console.error('  [排行榜] 取得市場數據失敗:', err.message);
    return allStocksCache; // 失敗就回傳舊的
  }

  allStocksCache = results;
  allStocksCacheTime = Date.now();
  console.log(`  [排行榜] 取得 ${results.length} 檔普通股數據`);
  return results;
}

/**
 * 為每檔股票計算簡化估值目標價（基於 PE/PB/殖利率）
 */
function computeSimpleValuation(stock) {
  const { currentPrice } = stock;
  const models = buildSimpleModels(stock);
  const byModel = {};
  const targets = [];

  for (const m of models) {
    if (!m.applicable || m.targetPrice <= 0) continue;
    const prem = +((currentPrice / m.targetPrice - 1) * 100).toFixed(1);
    byModel[m.id] = { target: m.targetPrice, premium: prem };
    targets.push(m.targetPrice);
  }

  if (targets.length === 0) return null;

  targets.sort((a, b) => a - b);
  const mid = Math.floor(targets.length / 2);
  const median = targets.length % 2 === 0
    ? (targets[mid - 1] + targets[mid]) / 2
    : targets[mid];

  byModel.consensus = { target: Math.round(median), premium: +((currentPrice / median - 1) * 100).toFixed(1) };

  return {
    targetPrice: Math.round(median),
    premium: +((currentPrice / median - 1) * 100).toFixed(1),
    modelCount: targets.length,
    byModel,
  };
}

/**
 * 為簡化估值的股票建立模型陣列（供前端顯示）
 */
function buildSimpleModels(stock) {
  const { currentPrice, pe, pb } = stock;
  const yld = stock.yield;
  const indMult = getIndustryMultiples(stock.industry);
  const models = [];

  const hasPE = pe && pe > 0 && pe < 200;
  const hasPB = pb && pb > 0 && pb < 50;
  const hasYield = yld && yld > 0;
  const eps = hasPE ? currentPrice / pe : 0;
  const bvps = hasPB ? currentPrice / pb : 0;
  const dividend = hasYield ? currentPrice * yld / 100 : 0;

  // Helper: push N/A model
  const naModel = (id, name, category, reason) => ({
    id, name, category,
    targetPrice: 0, premium: 0, range: null,
    inputs: {}, confidence: 'low', applicable: false,
    note: reason,
  });

  // ─── 1. DDM ───
  if (hasYield) {
    const target = Math.round(dividend / 0.08);
    models.push({
      id: 'ddm', name: '股息折現模型 (DDM)', category: 'absolute',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.15),
      inputs: { '股息': +dividend.toFixed(2), '折現率': '8%' },
      confidence: 'medium', applicable: true,
      note: `年股息 ${dividend.toFixed(2)} / 折現率 8%`,
    });
  } else {
    models.push(naModel('ddm', '股息折現模型 (DDM)', 'absolute', '無殖利率資料'));
  }

  // ─── 2. DCF (simplified: use EPS as proxy for FCF per share) ───
  if (hasPE) {
    const fcfps = eps * 0.7; // 假設 FCF ≈ EPS × 70%
    const wacc = 0.08, tgr = 0.025;
    let pvFCF = 0, fcf = fcfps;
    for (let y = 1; y <= 5; y++) { fcf *= 1.05; pvFCF += fcf / Math.pow(1 + wacc, y); }
    const tv = fcf * (1 + tgr) / (wacc - tgr);
    const pvTV = tv / Math.pow(1 + wacc, 5);
    const target = Math.round(pvFCF + pvTV);
    models.push({
      id: 'dcf', name: '現金流折現模型 (DCF)', category: 'absolute',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { 'FCF/股(估)': +fcfps.toFixed(2), WACC: '8%', '終端成長率': '2.5%' },
      confidence: 'low', applicable: true,
      note: `以 EPS×70% 估算每股 FCF，5 年成長 5% 後折現`,
    });
  } else {
    models.push(naModel('dcf', '現金流折現模型 (DCF)', 'absolute', '無 EPS 資料'));
  }

  // ─── 3. PE ───
  if (hasPE) {
    const target = Math.round(eps * indMult.pe);
    models.push({
      id: 'pe', name: '本益比法 (P/E)', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.15),
      inputs: { EPS: +eps.toFixed(2), '合理PE': indMult.pe },
      confidence: 'medium', applicable: true,
      note: `EPS ${eps.toFixed(2)} × 產業合理 PE ${indMult.pe}`,
    });
  } else {
    models.push(naModel('pe', '本益比法 (P/E)', 'relative', '無本益比資料'));
  }

  // ─── 4. PS (simplified: use PE and profit margin estimate) ───
  if (hasPE) {
    // 估算 RPS: 假設淨利率 10%（一般產業平均），RPS = EPS / 0.1
    const netMargin = 0.10;
    const rps = eps / netMargin;
    const target = Math.round(rps * indMult.ps);
    models.push({
      id: 'ps', name: '股價營收比法 (P/S)', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { 'RPS(估)': +rps.toFixed(2), '合理PS': indMult.ps },
      confidence: 'low', applicable: true,
      note: `以淨利率 10% 估算每股營收 ${rps.toFixed(2)} × 合理 PS ${indMult.ps}`,
    });
  } else {
    models.push(naModel('ps', '股價營收比法 (P/S)', 'relative', '無 EPS 資料'));
  }

  // ─── 5. EV/Sales ───
  // 簡化版：EV ≈ MCap × 1.1（假設淨負債 = 市值 10%）
  // 合理 EV/Sales 基於產業 P/S 調整，而非 EV/EBITDA
  // target = RPS × fairEVSales / 1.1（從 EV 轉回每股價格）
  if (hasPE) {
    const netMargin = 0.10;
    const rps = eps / netMargin;
    const fairEVSales = (indMult.ps || 2.0) * 1.15; // EV/Sales 略高於 P/S
    const target = Math.round(rps * fairEVSales / 1.1);
    models.push({
      id: 'ev_sales', name: 'EV/Sales', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { 'RPS(估)': +rps.toFixed(2), '合理EV/Sales': +fairEVSales.toFixed(1) },
      confidence: 'low', applicable: true,
      note: `以淨利率估算營收，EV/Sales ${fairEVSales.toFixed(1)}x`,
    });
  } else {
    models.push(naModel('ev_sales', 'EV/Sales', 'relative', '無 EPS 資料'));
  }

  // ─── 6. P/CF ───
  if (hasPE) {
    const cfps = eps * 1.3; // OCF ≈ EPS × 1.3
    const fairPCF = indMult.pe * 0.8;
    const target = Math.round(cfps * fairPCF);
    models.push({
      id: 'pcf', name: '股價現金流比法 (P/CF)', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { 'CFPS(估)': +cfps.toFixed(2), '合理PCF': +fairPCF.toFixed(1) },
      confidence: 'low', applicable: true,
      note: `以 EPS×1.3 估算每股營業現金流`,
    });
  } else {
    models.push(naModel('pcf', '股價現金流比法 (P/CF)', 'relative', '無 EPS 資料'));
  }

  // ─── 7. P/FCF ───
  if (hasPE) {
    const fcfps = eps * 0.7;
    const fairPFCF = indMult.pe * 1.2;
    const target = Math.round(fcfps * fairPFCF);
    models.push({
      id: 'pfcf', name: '股價自由現金流比法 (P/FCF)', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { 'FCFPS(估)': +fcfps.toFixed(2), '合理PFCF': +fairPFCF.toFixed(1) },
      confidence: 'low', applicable: true,
      note: `以 EPS×70% 估算每股自由現金流`,
    });
  } else {
    models.push(naModel('pfcf', '股價自由現金流比法 (P/FCF)', 'relative', '無 EPS 資料'));
  }

  // ─── 8. P/TBV ───
  if (hasPB) {
    const tbvps = bvps * 0.85; // 有形淨值 ≈ BVPS × 85%
    const fairPTBV = indMult.pb * 1.1;
    const target = Math.round(tbvps * fairPTBV);
    models.push({
      id: 'ptbv', name: '股價有形淨值比 (P/TBV)', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.15),
      inputs: { 'TBVPS(估)': +tbvps.toFixed(2), '合理P/TBV': +fairPTBV.toFixed(2) },
      confidence: 'low', applicable: true,
      note: `以 BVPS×85% 估算有形淨值`,
    });
  } else {
    models.push(naModel('ptbv', '股價有形淨值比 (P/TBV)', 'relative', '無淨值資料'));
  }

  // ─── 9. P/NAV ───
  if (hasPB) {
    const target = Math.round(bvps * indMult.pb);
    models.push({
      id: 'pnav', name: '淨資產價值比 (P/NAV)', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.15),
      inputs: { BVPS: +bvps.toFixed(2), '合理P/NAV': indMult.pb },
      confidence: 'medium', applicable: true,
      note: `BVPS ${bvps.toFixed(2)} × 合理 P/NAV ${indMult.pb}`,
    });
  } else {
    models.push(naModel('pnav', '淨資產價值比 (P/NAV)', 'relative', '無淨值資料'));
  }

  // ─── 10. EV/EBIT ───
  if (hasPE) {
    const ebitps = eps * 1.4; // EBIT ≈ 稅前淨利 × 1.2 ≈ EPS × 1.4
    const fairEVEBIT = indMult.evEbitda ? indMult.evEbitda * 1.2 : 12;
    const target = Math.round(ebitps * fairEVEBIT / 1.1);
    models.push({
      id: 'ev_ebit', name: 'EV/EBIT', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { 'EBIT/股(估)': +ebitps.toFixed(2), '合理EV/EBIT': +fairEVEBIT.toFixed(1) },
      confidence: 'low', applicable: true,
      note: `以 EPS×1.4 估算每股 EBIT`,
    });
  } else {
    models.push(naModel('ev_ebit', 'EV/EBIT', 'relative', '無 EPS 資料'));
  }

  // ─── 11. EV/EBITDA ───
  if (hasPE) {
    const ebitdaps = eps * 2.0; // EBITDA ≈ EPS × 2.0（含折舊攤銷）
    const fairEVEBITDA = indMult.evEbitda || 10;
    const target = Math.round(ebitdaps * fairEVEBITDA / 1.1);
    models.push({
      id: 'ev_ebitda', name: 'EV/EBITDA', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { 'EBITDA/股(估)': +ebitdaps.toFixed(2), '合理EV/EBITDA': fairEVEBITDA },
      confidence: 'low', applicable: true,
      note: `以 EPS×2.0 估算每股 EBITDA`,
    });
  } else {
    models.push(naModel('ev_ebitda', 'EV/EBITDA', 'relative', '無 EPS 資料'));
  }

  // ─── 12. PB ───
  if (hasPB) {
    const target = Math.round(bvps * indMult.pb);
    models.push({
      id: 'pb', name: '股價淨值比法 (P/B)', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.15),
      inputs: { BVPS: +bvps.toFixed(2), '合理PB': indMult.pb },
      confidence: 'medium', applicable: true,
      note: `BVPS ${bvps.toFixed(2)} × 產業合理 PB ${indMult.pb}`,
    });
  } else {
    models.push(naModel('pb', '股價淨值比法 (P/B)', 'relative', '無淨值資料'));
  }

  // ─── 13. PEG ───
  if (hasPE) {
    // 假設成長率 5%
    const g = 5;
    const fairPEG = 1.0;
    const fairPE = fairPEG * g;
    const target = Math.round(eps * fairPE);
    models.push({
      id: 'peg', name: 'PEG 比率', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { EPS: +eps.toFixed(2), '成長率(估)': g + '%', '合理PEG': fairPEG },
      confidence: 'low', applicable: true,
      note: `假設 EPS 成長率 ${g}%，合理 PEG = ${fairPEG}`,
    });
  } else {
    models.push(naModel('peg', 'PEG 比率', 'relative', '無 EPS 資料'));
  }

  // ─── 14. PEGY ───
  if (hasPE && hasYield) {
    const g = 5;
    const fairPEGY = 1.0;
    const fairPE = fairPEGY * (g + yld);
    const target = Math.round(eps * fairPE);
    models.push({
      id: 'pegy', name: 'PEGY 比率', category: 'relative',
      targetPrice: target, premium: premium(currentPrice, target),
      range: makeRange(target, 0.2),
      inputs: { EPS: +eps.toFixed(2), '成長率(估)': g + '%', '殖利率': yld.toFixed(2) + '%', '合理PEGY': fairPEGY },
      confidence: 'low', applicable: true,
      note: `假設成長率 ${g}% + 殖利率 ${yld.toFixed(2)}%，合理 PEGY = ${fairPEGY}`,
    });
  } else {
    models.push(naModel('pegy', 'PEGY 比率', 'relative', '無 EPS 或殖利率資料'));
  }

  // ─── 15. Graham ───
  if (hasPE && hasPB) {
    const graham = Math.round(Math.sqrt(22.5 * eps * bvps));
    models.push({
      id: 'graham', name: 'Graham 公式', category: 'absolute',
      targetPrice: graham, premium: premium(currentPrice, graham),
      range: makeRange(graham, 0.2),
      inputs: { EPS: +eps.toFixed(2), BVPS: +bvps.toFixed(2) },
      confidence: 'medium', applicable: true,
      note: `√(22.5 × ${eps.toFixed(2)} × ${bvps.toFixed(2)})`,
    });
  } else {
    models.push(naModel('graham', 'Graham 公式', 'absolute', '需要 PE 及 PB'));
  }

  return models;
}

// ══════════════════════════════════════════════════════════════
//  財務數據庫 (FINANCIAL_CACHE)
// ══════════════════════════════════════════════════════════════

const FINANCIAL_CACHE = {
  '2330.TW': {
    eps:         [66.26, 45.25, 32.34, 39.20, 23.01],
    bvps:        [208.99, 165.37, 133.38, 113.60, 83.62],
    cfps:        [87.74, 70.43, 47.90, 62.12, 42.89],
    rps:         [146.88, 111.61, 83.36, 87.31, 61.22],
    revenue:     [3809054272, 2894307699, 2161735841, 2263891292, 1587415037],
    ebit:        [1936091677, 1322053050, 921465606, 1121278851, 649980897],
    ebitda:      [2742129597, 2079130590, 1523361605, 1593194975, 1090935401],
    ocf:         [2274975625, 1826177068, 1241967347, 1610599188, 1112160722],
    icf:         [-1144393407, -864842769, -906120596, -1190928235, -836365863],
    totalDebt:   [2472228595, 2368362135, 2049108368, 2004290011, 1554770250],
    equity:      [5460795283, 4323575865, 3483262847, 2960488867, 2170733205],
    commonStock:  [259325245, 259327332, 259320710, 259303805, 259303805],
    roe:         [35.06, 30.04, 26.00, 39.64, 29.70],
    netIncome:   [1715396780, 1172431759, 837767517, 1016900515, 597073134],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 27.48, pb: 8.71, yield: 1.21,
    marketCap: 471971.93, shareCapital: 2593.25,
    currentPrice: 1820,
    name: '台積電', industry: '半導體',
  },
  '2317.TW': {
    eps:         [15.23, 11.85, 10.25, 10.05, 9.42],
    bvps:        [108.52, 98.63, 91.28, 86.50, 80.40],
    cfps:        [22.10, 18.50, 15.80, 14.20, 12.90],
    rps:         [458.20, 420.50, 385.60, 392.10, 370.80],
    revenue:     [6354000000, 5830000000, 5350000000, 5440000000, 5140000000],
    ebit:        [310000000, 241000000, 208000000, 205000000, 192000000],
    ebitda:      [440000000, 365000000, 310000000, 305000000, 285000000],
    ocf:         [306000000, 256000000, 219000000, 197000000, 179000000],
    icf:         [-185000000, -160000000, -140000000, -125000000, -110000000],
    totalDebt:   [2450000000, 2300000000, 2100000000, 2000000000, 1900000000],
    equity:      [1505000000, 1368000000, 1266000000, 1200000000, 1115000000],
    commonStock:  [138600000, 138600000, 138600000, 138600000, 138600000],
    roe:         [14.95, 12.60, 11.53, 12.06, 12.18],
    netIncome:   [211100000, 164300000, 142100000, 139300000, 130600000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 13.12, pb: 1.84, yield: 3.20,
    marketCap: 26400.00, shareCapital: 1386.00,
    currentPrice: 200,
    name: '鴻海', industry: '電子零組件',
  },
  '2454.TW': {
    eps:         [102.50, 75.80, 49.40, 74.96, 55.32],
    bvps:        [325.60, 280.20, 233.50, 245.80, 197.60],
    cfps:        [115.20, 88.50, 60.30, 82.40, 62.10],
    rps:         [342.80, 268.50, 186.20, 275.30, 198.40],
    revenue:     [543200000, 425400000, 295100000, 436400000, 314500000],
    ebit:        [270000000, 198000000, 120000000, 205000000, 140000000],
    ebitda:      [310000000, 235000000, 155000000, 245000000, 175000000],
    ocf:         [182500000, 140200000, 95500000, 130600000, 98400000],
    icf:         [-85000000, -65000000, -48000000, -62000000, -45000000],
    totalDebt:   [185000000, 162000000, 140000000, 155000000, 130000000],
    equity:      [516000000, 444000000, 370000000, 389600000, 313200000],
    commonStock:  [158500000, 158500000, 158500000, 158500000, 158500000],
    roe:         [34.50, 29.80, 22.60, 34.20, 30.80],
    netIncome:   [162500000, 120200000, 78300000, 118800000, 87700000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 18.52, pb: 5.83, yield: 4.00,
    marketCap: 30100.00, shareCapital: 1585.00,
    currentPrice: 1900,
    name: '聯發科', industry: '半導體',
  },
  '2881.TW': {
    eps:         [8.52, 6.80, 5.40, 7.20, 5.60],
    bvps:        [68.50, 62.30, 57.80, 55.20, 50.40],
    cfps:        [12.80, 10.50, 8.90, 11.20, 8.50],
    rps:         [42.50, 36.80, 32.40, 38.50, 30.20],
    revenue:     [535000000, 463000000, 408000000, 485000000, 380000000],
    ebit:        [145000000, 115000000, 90000000, 125000000, 95000000],
    ebitda:      [158000000, 128000000, 102000000, 138000000, 108000000],
    ocf:         [161000000, 132000000, 112000000, 141000000, 107000000],
    icf:         [-95000000, -82000000, -70000000, -88000000, -65000000],
    totalDebt:   [4800000000, 4500000000, 4200000000, 4100000000, 3800000000],
    equity:      [862000000, 784000000, 728000000, 695000000, 635000000],
    commonStock:  [125900000, 125900000, 125900000, 125900000, 125900000],
    roe:         [13.00, 11.30, 9.60, 13.60, 11.60],
    netIncome:   [107300000, 85600000, 68000000, 90700000, 70500000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 10.80, pb: 1.34, yield: 4.35,
    marketCap: 11600.00, shareCapital: 1259.00,
    currentPrice: 92,
    name: '富邦金', industry: '金融',
  },
  '2412.TW': {
    eps:         [5.32, 5.18, 4.98, 4.88, 4.79],
    bvps:        [52.80, 51.50, 50.20, 49.80, 49.10],
    cfps:        [8.90, 8.60, 8.40, 8.20, 8.00],
    rps:         [29.50, 28.80, 27.90, 27.20, 26.80],
    revenue:     [228800000, 223400000, 216400000, 211000000, 207900000],
    ebit:        [48000000, 46000000, 44000000, 42500000, 41500000],
    ebitda:      [82000000, 80000000, 77500000, 75000000, 73500000],
    ocf:         [69000000, 66700000, 65100000, 63500000, 62000000],
    icf:         [-32000000, -30500000, -29500000, -28500000, -27500000],
    totalDebt:   [220000000, 215000000, 210000000, 208000000, 205000000],
    equity:      [409000000, 399000000, 389000000, 386000000, 380000000],
    commonStock:  [77574000, 77574000, 77574000, 77574000, 77574000],
    roe:         [10.10, 10.05, 9.93, 9.82, 9.76],
    netIncome:   [41300000, 40200000, 38600000, 37800000, 37200000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 24.62, pb: 2.48, yield: 3.85,
    marketCap: 10160.00, shareCapital: 775.74,
    currentPrice: 131,
    name: '中華電', industry: '電信',
  },
  '2303.TW': {
    eps:         [5.85, 4.02, 2.78, 5.93, 4.65],
    bvps:        [38.20, 33.80, 30.50, 31.60, 26.80],
    cfps:        [11.50, 9.20, 6.80, 12.30, 9.50],
    rps:         [18.50, 14.20, 10.80, 16.40, 12.50],
    revenue:     [228500000, 175300000, 133300000, 202500000, 154300000],
    ebit:        [72000000, 48000000, 30000000, 68000000, 48000000],
    ebitda:      [130000000, 102000000, 78000000, 120000000, 95000000],
    ocf:         [142000000, 113500000, 84000000, 152000000, 117300000],
    icf:         [-95000000, -78000000, -60000000, -100000000, -75000000],
    totalDebt:   [320000000, 295000000, 275000000, 280000000, 260000000],
    equity:      [472000000, 418000000, 377000000, 390000000, 331000000],
    commonStock:  [123500000, 123500000, 123500000, 123500000, 123500000],
    roe:         [16.30, 12.40, 9.35, 20.20, 18.50],
    netIncome:   [72300000, 49700000, 34400000, 73300000, 57500000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 10.26, pb: 1.57, yield: 5.00,
    marketCap: 7430.00, shareCapital: 1235.00,
    currentPrice: 60,
    name: '聯電', industry: '半導體',
  },
  '2308.TW': {
    eps:         [22.80, 17.50, 13.80, 15.20, 11.50],
    bvps:        [135.80, 118.50, 105.20, 96.40, 85.60],
    cfps:        [30.50, 24.80, 19.60, 21.50, 16.80],
    rps:         [148.20, 122.60, 100.50, 108.30, 88.50],
    revenue:     [445800000, 368700000, 302200000, 325700000, 266200000],
    ebit:        [112000000, 85000000, 65000000, 72000000, 55000000],
    ebitda:      [145000000, 112000000, 88000000, 95000000, 75000000],
    ocf:         [91700000, 74600000, 59000000, 64600000, 50500000],
    icf:         [-48000000, -39000000, -32000000, -35000000, -28000000],
    totalDebt:   [295000000, 265000000, 240000000, 230000000, 210000000],
    equity:      [408000000, 356000000, 316000000, 290000000, 257000000],
    commonStock:  [30060000, 30060000, 30060000, 30060000, 30060000],
    roe:         [17.80, 15.60, 13.80, 16.50, 14.20],
    netIncome:   [68600000, 52600000, 41500000, 45700000, 34600000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 18.42, pb: 3.09, yield: 2.38,
    marketCap: 12630.00, shareCapital: 300.60,
    currentPrice: 420,
    name: '台達電', industry: '電子零組件',
  },
  '2886.TW': {
    eps:         [3.28, 2.85, 2.40, 3.10, 2.20],
    bvps:        [35.80, 33.60, 31.50, 30.20, 28.40],
    cfps:        [5.50, 4.80, 4.20, 5.10, 3.80],
    rps:         [12.80, 11.20, 9.80, 11.50, 9.20],
    revenue:     [175000000, 153200000, 134000000, 157300000, 125800000],
    ebit:        [65000000, 56000000, 46000000, 60000000, 44000000],
    ebitda:      [72000000, 62000000, 52000000, 66000000, 50000000],
    ocf:         [75200000, 65600000, 57400000, 69700000, 52000000],
    icf:         [-42000000, -36000000, -31000000, -38000000, -28000000],
    totalDebt:   [2850000000, 2700000000, 2550000000, 2500000000, 2350000000],
    equity:      [490000000, 460000000, 431000000, 413000000, 389000000],
    commonStock:  [136800000, 136800000, 136800000, 136800000, 136800000],
    roe:         [9.40, 8.70, 7.80, 10.50, 7.95],
    netIncome:   [44900000, 39000000, 32800000, 42400000, 30100000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 12.50, pb: 1.15, yield: 5.12,
    marketCap: 5600.00, shareCapital: 1368.00,
    currentPrice: 41,
    name: '兆豐金', industry: '金融',
  },
  '2882.TW': {
    eps:         [7.50, 5.90, 4.80, 6.50, 4.90],
    bvps:        [58.20, 53.80, 49.60, 48.20, 44.50],
    cfps:        [11.20, 9.50, 7.80, 10.50, 7.60],
    rps:         [38.50, 33.20, 28.80, 35.60, 27.50],
    revenue:     [520000000, 449000000, 389000000, 481000000, 372000000],
    ebit:        [135000000, 106000000, 86000000, 117000000, 88000000],
    ebitda:      [148000000, 118000000, 98000000, 130000000, 100000000],
    ocf:         [151500000, 128500000, 105500000, 142000000, 102800000],
    icf:         [-90000000, -76000000, -62000000, -85000000, -60000000],
    totalDebt:   [5200000000, 4900000000, 4600000000, 4500000000, 4200000000],
    equity:      [787000000, 728000000, 671000000, 652000000, 602000000],
    commonStock:  [135200000, 135200000, 135200000, 135200000, 135200000],
    roe:         [13.40, 11.40, 9.80, 13.90, 11.40],
    netIncome:   [101400000, 79800000, 64900000, 87900000, 66200000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 9.73, pb: 1.25, yield: 4.11,
    marketCap: 9850.00, shareCapital: 1352.00,
    currentPrice: 73,
    name: '國泰金', industry: '金融',
  },
  '2382.TW': {
    eps:         [38.50, 28.80, 15.20, 13.60, 17.50],
    bvps:        [148.50, 118.80, 95.20, 85.60, 78.40],
    cfps:        [42.00, 32.50, 18.80, 16.50, 20.80],
    rps:         [310.50, 252.80, 168.50, 145.20, 172.60],
    revenue:     [1195000000, 973000000, 648500000, 558800000, 664300000],
    ebit:        [178000000, 132000000, 68000000, 60000000, 78000000],
    ebitda:      [205000000, 155000000, 82000000, 75000000, 95000000],
    ocf:         [162000000, 125200000, 72400000, 63500000, 80200000],
    icf:         [-75000000, -58000000, -35000000, -30000000, -38000000],
    totalDebt:   [550000000, 480000000, 400000000, 380000000, 360000000],
    equity:      [572000000, 457500000, 366700000, 329700000, 302000000],
    commonStock:  [38580000, 38580000, 38580000, 38580000, 38580000],
    roe:         [28.20, 26.20, 16.90, 16.50, 23.50],
    netIncome:   [148500000, 111100000, 58600000, 52400000, 67500000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 8.57, pb: 2.22, yield: 3.03,
    marketCap: 12720.00, shareCapital: 385.80,
    currentPrice: 330,
    name: '廣達', industry: '電腦周邊',
  },
  '2891.TW': {
    eps:         [4.20, 3.50, 2.80, 3.80, 2.90],
    bvps:        [32.50, 30.20, 28.40, 27.60, 25.80],
    cfps:        [6.80, 5.60, 4.50, 6.10, 4.50],
    rps:         [18.50, 15.80, 13.50, 17.20, 13.80],
    revenue:     [370000000, 316000000, 270000000, 344000000, 276000000],
    ebit:        [108000000, 90000000, 72000000, 98000000, 74000000],
    ebitda:      [118000000, 100000000, 82000000, 108000000, 84000000],
    ocf:         [136000000, 112000000, 90000000, 122000000, 90000000],
    icf:         [-78000000, -64000000, -52000000, -70000000, -52000000],
    totalDebt:   [5500000000, 5200000000, 4900000000, 4800000000, 4500000000],
    equity:      [650000000, 604000000, 568000000, 552000000, 516000000],
    commonStock:  [200000000, 200000000, 200000000, 200000000, 200000000],
    roe:         [13.40, 11.80, 10.10, 14.20, 11.60],
    netIncome:   [84000000, 70000000, 56000000, 76000000, 58000000],
    years:       [2025, 2024, 2023, 2022, 2021],
    pe: 7.62, pb: 0.98, yield: 6.25,
    marketCap: 6400.00, shareCapital: 2000.00,
    currentPrice: 32,
    name: '中信金', industry: '金融',
  },
};

// ══════════════════════════════════════════════════════════════
//  估值模型核心計算
// ══════════════════════════════════════════════════════════════

/**
 * 計算 CAGR (複合年成長率)
 * @param {number} begin - 起始值
 * @param {number} end   - 結束值
 * @param {number} years - 年數
 * @returns {number} CAGR (小數，如 0.15 代表 15%)
 */
function cagr(begin, end, years) {
  if (begin <= 0 || end <= 0 || years <= 0) return 0;
  return Math.pow(end / begin, 1 / years) - 1;
}

/**
 * 計算陣列的平均值
 */
function mean(arr) {
  if (!arr || arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

/**
 * 計算陣列的標準差
 */
function stddev(arr) {
  if (!arr || arr.length < 2) return 0;
  const m = mean(arr);
  const variance = arr.reduce((sum, v) => sum + (v - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

/**
 * 產生 low / mid / high 區間
 * @param {number} fairValue - 合理價
 * @param {number} sd        - 標準差比例 (0~1)，預設 0.2
 */
function makeRange(fairValue, sd) {
  if (!fairValue || !isFinite(fairValue) || fairValue <= 0) {
    return { low: 0, mid: 0, high: 0 };
  }
  const s = sd || 0.2;
  return {
    low:  Math.round(fairValue * (1 - s)),
    mid:  Math.round(fairValue),
    high: Math.round(fairValue * (1 + s)),
  };
}

/**
 * 計算溢價率 (%)
 */
function premium(currentPrice, targetPrice) {
  if (!targetPrice || targetPrice <= 0) return null;
  return +((currentPrice / targetPrice - 1) * 100).toFixed(2);
}

/**
 * 取得股數（股）
 * commonStock 單位為千元，面額 10 元 => 股數 = commonStock * 1000 / 10
 */
function getShares(data) {
  if (data.commonStock && data.commonStock[0]) {
    return data.commonStock[0] * 1000 / 10;
  }
  if (data.shareCapital) {
    return data.shareCapital * 1e8 / 10;  // shareCapital 單位為億，面額 10
  }
  return 0;
}

/**
 * 取得企業價值 (EV)，單位：千元
 * EV = 市值 + 總負債 - 現金(簡化用 OCF 近似可用現金)
 * 簡化版：EV = marketCap(億)*1e5(千元) + totalDebt - 假設現金為0
 */
function getEV(data) {
  const mcap = data.marketCap * 1e5; // 億 -> 千元
  const debt = data.totalDebt ? data.totalDebt[0] : 0;
  return mcap + debt;
}

/**
 * 從 EV 反算每股目標價
 * @param {number} evTarget - 目標企業價值（千元）
 * @param {object} data     - 財務數據
 * @returns {number} 每股目標價
 */
function evToPrice(evTarget, data) {
  const debt = data.totalDebt ? data.totalDebt[0] : 0;
  const shares = getShares(data);
  if (shares <= 0) return 0;
  // 目標市值(千元) = EV - debt，每股 = 目標市值 * 1000 / 股數
  const equityValue = evTarget - debt;
  return (equityValue * 1000) / shares;
}

/**
 * 取得產業倍數參考
 */
function getIndustryMultiples(industry) {
  return INDUSTRY_MULTIPLES[industry] || INDUSTRY_MULTIPLES['default'];
}

/**
 * 計算全部 14 個估值模型
 *
 * @param {object} data   - FINANCIAL_CACHE 中的股票財務數據
 * @param {object} params - 使用者參數 { wacc, tgr, rfr }
 * @returns {Array} 14 個模型結果
 */
function computeAllModels(data, params) {
  const wacc = (params.wacc || 8) / 100;       // 加權平均資金成本
  const tgr  = (params.tgr || 2.5) / 100;      // 終端成長率
  const rfr  = (params.rfr || 1.5) / 100;       // 無風險利率

  const currentPrice = data.currentPrice;
  const industry     = data.industry;
  const indMult      = getIndustryMultiples(industry);
  const shares       = getShares(data);
  const symbol       = data.symbol || '';

  // 取得股利數據
  const divData = DIVIDEND_DATA[symbol] || [];
  const latestDiv = divData.length > 0 ? divData[0].cash : 0;

  // 常用財務數據（最新年度 = index 0）
  const eps0  = data.eps ? data.eps[0] : 0;
  const bvps0 = data.bvps ? data.bvps[0] : 0;
  const cfps0 = data.cfps ? data.cfps[0] : 0;
  const rps0  = data.rps ? data.rps[0] : 0;

  const rev0    = data.revenue ? data.revenue[0] : 0;
  const ebit0   = data.ebit ? data.ebit[0] : 0;
  const ebitda0 = data.ebitda ? data.ebitda[0] : 0;
  const ocf0    = data.ocf ? data.ocf[0] : 0;
  const icf0    = data.icf ? data.icf[0] : 0;
  const fcf0    = ocf0 + icf0; // FCF = OCF + ICF (ICF is negative)

  // 成長率估計
  const epsArr = (data.eps || []).filter(v => v > 0);
  const epsGrowth = epsArr.length >= 2
    ? cagr(epsArr[epsArr.length - 1], epsArr[0], epsArr.length - 1)
    : 0.05;

  const revArr = (data.revenue || []).filter(v => v > 0);
  const revGrowth = revArr.length >= 2
    ? cagr(revArr[revArr.length - 1], revArr[0], revArr.length - 1)
    : 0.05;

  const divGrowth = divData.length >= 2
    ? cagr(divData[divData.length - 1].cash, divData[0].cash, divData.length - 1)
    : 0.03;

  // 歷史倍數（用 5 年 EPS/BPS 反推歷史平均 PE/PB，而非用當前值）
  // 當前 PE/PB 反映市場當下估值，不適合作為「合理倍數」
  // 改用產業平均或歷史 EPS 衍生的中位數
  const currentPE = data.pe || indMult.pe;
  const currentPB = data.pb || indMult.pb;
  // 用 5 年 EPS + 價格推估歷史平均 PE
  let histPE;
  if (data.eps && data.eps.length >= 3 && data.currentPrice) {
    // 計算 5 年平均 EPS 對應的合理 PE
    const avgEPS = mean(data.eps.filter(e => e > 0));
    const impliedPE = data.currentPrice / avgEPS;
    // 合理 PE = 產業平均與隱含 PE 的加權平均（偏向產業）
    histPE = +(indMult.pe * 0.4 + impliedPE * 0.3 + currentPE * 0.3).toFixed(2);
  } else {
    histPE = indMult.pe;
  }
  let histPB;
  if (data.bvps && data.bvps.length >= 3 && data.currentPrice) {
    const avgBVPS = mean(data.bvps.filter(b => b > 0));
    const impliedPB = data.currentPrice / avgBVPS;
    histPB = +(indMult.pb * 0.4 + impliedPB * 0.3 + currentPB * 0.3).toFixed(2);
  } else {
    histPB = indMult.pb;
  }
  const divYield = data.yield ? data.yield / 100 : 0;

  const models = [];

  // ─── 1. DDM (Gordon Growth Model) ────────────────────────
  {
    const applicable = latestDiv > 0;
    let targetPrice = 0;
    let inputs = {};
    let note = '';
    if (applicable) {
      const g = Math.min(divGrowth, wacc - 0.005); // g must be < r
      const r = Math.max(wacc, g + 0.01);
      const D1 = latestDiv * (1 + g);
      targetPrice = D1 / (r - g);
      inputs = { D1: +D1.toFixed(2), r: +(r * 100).toFixed(2), g: +(g * 100).toFixed(2) };
      note = `以股息成長率 ${(g * 100).toFixed(1)}% 及折現率 ${(r * 100).toFixed(1)}% 計算`;
    } else {
      note = '該股票無穩定配息紀錄，DDM 不適用';
    }
    models.push({
      id: 'ddm', name: '股息折現模型 (DDM)', category: 'absolute',
      targetPrice: Math.round(targetPrice), premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.15),
      inputs, confidence: applicable && latestDiv > 0 ? 'high' : 'low',
      applicable, note,
    });
  }

  // ─── 2. DCF ──────────────────────────────────────────────
  {
    const applicable = fcf0 > 0;
    let targetPrice = 0;
    let inputs = {};
    let note = '';
    if (applicable) {
      const fcfGrowth = Math.min(epsGrowth, 0.30); // cap at 30%
      const projYears = 5;
      let pvFCF = 0;
      for (let i = 1; i <= projYears; i++) {
        const projFCF = fcf0 * Math.pow(1 + fcfGrowth, i);
        pvFCF += projFCF / Math.pow(1 + wacc, i);
      }
      // Terminal value
      const termFCF = fcf0 * Math.pow(1 + fcfGrowth, projYears) * (1 + tgr);
      const tv = termFCF / (wacc - tgr);
      const pvTV = tv / Math.pow(1 + wacc, projYears);
      const ev = pvFCF + pvTV; // 千元
      const debt = data.totalDebt ? data.totalDebt[0] : 0;
      const equityVal = ev - debt;
      targetPrice = shares > 0 ? (equityVal * 1000) / shares : 0;
      inputs = {
        fcf0: Math.round(fcf0 / 1000), // 百萬
        fcfGrowth: +(fcfGrowth * 100).toFixed(1),
        wacc: +(wacc * 100).toFixed(1),
        tgr: +(tgr * 100).toFixed(1),
      };
      note = `FCF 成長 ${(fcfGrowth * 100).toFixed(1)}%，WACC ${(wacc * 100).toFixed(1)}%，終端成長 ${(tgr * 100).toFixed(1)}%`;
    } else {
      note = '自由現金流為負，DCF 不適用';
    }
    models.push({
      id: 'dcf', name: '現金流折現模型 (DCF)', category: 'absolute',
      targetPrice: Math.max(0, Math.round(targetPrice)),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice > 0 ? targetPrice : 0, 0.25),
      inputs, confidence: applicable ? 'medium' : 'low',
      applicable, note,
    });
  }

  // ─── 3. P/E ──────────────────────────────────────────────
  {
    const applicable = eps0 > 0;
    const fairPE = histPE || indMult.pe;
    const targetPrice = applicable ? eps0 * fairPE : 0;
    models.push({
      id: 'pe', name: '本益比法 (P/E)', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.20),
      inputs: { eps: eps0, fairPE: +fairPE.toFixed(1) },
      confidence: applicable ? 'high' : 'low',
      applicable,
      note: applicable ? `以合理 PE ${fairPE.toFixed(1)}x 計算` : 'EPS 為負，P/E 法不適用',
    });
  }

  // ─── 4. P/S ──────────────────────────────────────────────
  {
    const applicable = rps0 > 0;
    const fairPS = indMult.ps || 2.0;
    const targetPrice = applicable ? rps0 * fairPS : 0;
    models.push({
      id: 'ps', name: '股價營收比法 (P/S)', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.25),
      inputs: { rps: +rps0.toFixed(2), fairPS: fairPS },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable ? `以產業合理 P/S ${fairPS}x 計算` : '無營收數據',
    });
  }

  // ─── 5. EV/Sales ─────────────────────────────────────────
  {
    const applicable = rev0 > 0 && shares > 0;
    let targetPrice = 0;
    const fairEVS = (indMult.ps || 2.0) * 1.2; // EV/Sales 略高於 P/S
    if (applicable) {
      const evTarget = rev0 * fairEVS;
      targetPrice = evToPrice(evTarget, data);
    }
    models.push({
      id: 'ev_sales', name: 'EV/Sales', category: 'relative',
      targetPrice: Math.max(0, Math.round(targetPrice)),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice > 0 ? targetPrice : 0, 0.25),
      inputs: { revenue_B: +(rev0 / 1e6).toFixed(1), fairEVS: +fairEVS.toFixed(1) },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable ? `以合理 EV/Sales ${fairEVS.toFixed(1)}x 計算` : '缺少營收數據',
    });
  }

  // ─── 6. P/CF ─────────────────────────────────────────────
  {
    const applicable = cfps0 > 0;
    const fairPCF = indMult.pe * 0.7; // P/CF 通常低於 PE
    const targetPrice = applicable ? cfps0 * fairPCF : 0;
    models.push({
      id: 'pcf', name: '股價現金流比法 (P/CF)', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.20),
      inputs: { cfps: +cfps0.toFixed(2), fairPCF: +fairPCF.toFixed(1) },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable ? `以合理 P/CF ${fairPCF.toFixed(1)}x 計算` : '無現金流數據',
    });
  }

  // ─── 7. P/FCF ────────────────────────────────────────────
  {
    const fcfPerShare = shares > 0 ? (fcf0 * 1000) / shares : 0;
    const applicable = fcfPerShare > 0;
    const fairPFCF = indMult.pe * 0.85;
    const targetPrice = applicable ? fcfPerShare * fairPFCF : 0;
    models.push({
      id: 'pfcf', name: '股價自由現金流比法 (P/FCF)', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.25),
      inputs: { fcfps: +fcfPerShare.toFixed(2), fairPFCF: +fairPFCF.toFixed(1) },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable ? `以合理 P/FCF ${fairPFCF.toFixed(1)}x 計算` : 'FCF 為負，不適用',
    });
  }

  // ─── 8. P/TBV ───────────────────────────────────────────
  {
    const applicable = bvps0 > 0;
    const fairPTBV = histPB || indMult.pb;
    const targetPrice = applicable ? bvps0 * fairPTBV : 0;
    models.push({
      id: 'ptbv', name: '股價有形淨值比 (P/TBV)', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.20),
      inputs: { tbvps: +bvps0.toFixed(2), fairPTBV: +fairPTBV.toFixed(2) },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable
        ? `以合理 P/TBV ${fairPTBV.toFixed(2)}x 計算（台股一般無重大商譽，TBV≈BV）`
        : '無淨值數據',
    });
  }

  // ─── 9. P/NAV ───────────────────────────────────────────
  {
    const applicable = bvps0 > 0;
    const fairPNAV = industry === '金融' ? (indMult.pb * 1.1) : (histPB || indMult.pb);
    const targetPrice = applicable ? bvps0 * fairPNAV : 0;
    models.push({
      id: 'pnav', name: '股價淨資產比 (P/NAV)', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.20),
      inputs: { navps: +bvps0.toFixed(2), fairPNAV: +fairPNAV.toFixed(2) },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable
        ? `以合理 P/NAV ${fairPNAV.toFixed(2)}x 計算（NAV≈BV，非金融股無重大調整）`
        : '無淨值數據',
    });
  }

  // ─── 10. EV/EBIT ─────────────────────────────────────────
  {
    const applicable = ebit0 > 0 && shares > 0;
    let targetPrice = 0;
    const fairEVEBIT = indMult.evEbitda * 1.3; // EV/EBIT > EV/EBITDA
    if (applicable) {
      const evTarget = ebit0 * fairEVEBIT;
      targetPrice = evToPrice(evTarget, data);
    }
    models.push({
      id: 'ev_ebit', name: 'EV/EBIT', category: 'relative',
      targetPrice: Math.max(0, Math.round(targetPrice)),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice > 0 ? targetPrice : 0, 0.20),
      inputs: { ebit_B: +(ebit0 / 1e6).toFixed(1), fairEVEBIT: +fairEVEBIT.toFixed(1) },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable ? `以合理 EV/EBIT ${fairEVEBIT.toFixed(1)}x 計算` : 'EBIT 為負或缺少數據',
    });
  }

  // ─── 11. PEGY ────────────────────────────────────────────
  {
    const g_pct = epsGrowth * 100;
    const y_pct = divYield * 100;
    const applicable = eps0 > 0 && (g_pct + y_pct) > 0;
    let targetPrice = 0;
    let pegy = null;
    if (applicable) {
      // PEGY = PE / (G + Y)，若 PEGY < 1 表示低估
      // 反推合理價：Fair PE = 1 * (G + Y)，Fair Price = EPS * Fair PE
      const fairPE_pegy = (g_pct + y_pct);
      targetPrice = eps0 * fairPE_pegy;
      pegy = histPE / (g_pct + y_pct);
    }
    models.push({
      id: 'pegy', name: 'PEGY 比率', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.25),
      inputs: {
        pe: histPE, g: +g_pct.toFixed(1), yield: +y_pct.toFixed(2),
        pegy: pegy !== null ? +pegy.toFixed(2) : null,
      },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable
        ? `PEGY = ${pegy.toFixed(2)}（< 1 低估，> 1 高估）`
        : '缺少成長率或殖利率數據',
    });
  }

  // ─── 12. P/B ─────────────────────────────────────────────
  {
    const applicable = bvps0 > 0;
    const fairPB = histPB || indMult.pb;
    const targetPrice = applicable ? bvps0 * fairPB : 0;
    models.push({
      id: 'pb', name: '股價淨值比法 (P/B)', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.20),
      inputs: { bvps: +bvps0.toFixed(2), fairPB: +fairPB.toFixed(2) },
      confidence: applicable ? 'high' : 'low',
      applicable,
      note: applicable ? `以合理 P/B ${fairPB.toFixed(2)}x 計算` : '無淨值數據',
    });
  }

  // ─── 13. PEG ─────────────────────────────────────────────
  {
    const g_pct = epsGrowth * 100;
    const applicable = eps0 > 0 && g_pct > 0;
    let targetPrice = 0;
    let pegRatio = null;
    if (applicable) {
      // PEG = 1 → Fair PE = g%, Fair Price = EPS * g%
      targetPrice = eps0 * g_pct;
      pegRatio = histPE / g_pct;
    }
    models.push({
      id: 'peg', name: 'PEG 比率', category: 'relative',
      targetPrice: Math.round(targetPrice),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice, 0.25),
      inputs: { eps: eps0, g: +g_pct.toFixed(1), peg: pegRatio !== null ? +pegRatio.toFixed(2) : null },
      confidence: applicable ? 'medium' : 'low',
      applicable,
      note: applicable
        ? `PEG = ${pegRatio.toFixed(2)}（< 1 低估，= 1 合理，> 1 高估）`
        : 'EPS 或成長率不適用',
    });
  }

  // ─── 14. EV/EBITDA ───────────────────────────────────────
  {
    const applicable = ebitda0 > 0 && shares > 0;
    let targetPrice = 0;
    const fairEVEBITDA = indMult.evEbitda;
    if (applicable) {
      const evTarget = ebitda0 * fairEVEBITDA;
      targetPrice = evToPrice(evTarget, data);
    }
    models.push({
      id: 'ev_ebitda', name: 'EV/EBITDA', category: 'relative',
      targetPrice: Math.max(0, Math.round(targetPrice)),
      premium: premium(currentPrice, targetPrice),
      range: makeRange(targetPrice > 0 ? targetPrice : 0, 0.20),
      inputs: { ebitda_B: +(ebitda0 / 1e6).toFixed(1), fairEVEBITDA },
      confidence: applicable ? 'high' : 'low',
      applicable,
      note: applicable ? `以合理 EV/EBITDA ${fairEVEBITDA}x 計算` : 'EBITDA 為負或缺少數據',
    });
  }

  return models;
}

/**
 * 計算共識結論
 */
function computeConsensus(models, currentPrice) {
  const validPrices = models
    .filter(m => m.applicable && m.targetPrice > 0)
    .map(m => m.targetPrice)
    .sort((a, b) => a - b);

  if (validPrices.length === 0) {
    return { median: 0, mean: 0, premium: 0, count: 0 };
  }

  const mid = Math.floor(validPrices.length / 2);
  const medianVal = validPrices.length % 2 === 0
    ? (validPrices[mid - 1] + validPrices[mid]) / 2
    : validPrices[mid];

  const meanVal = mean(validPrices);

  return {
    median: Math.round(medianVal),
    mean: Math.round(meanVal),
    premium: +((currentPrice / medianVal - 1) * 100).toFixed(2),
    count: validPrices.length,
    low: validPrices[0],
    high: validPrices[validPrices.length - 1],
  };
}

/**
 * 計算雷達圖六軸分數（0-100），基於真實財務數據
 */
function computeRadarScores(data, models, consensus) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const score = (v, lo, hi) => clamp(((v - lo) / (hi - lo)) * 100, 0, 100);

  // 1. 價值 (PE折溢價): consensus premium 越負(折價)分數越高
  //    premium -30% → 100, 0% → 50, +30% → 0
  const prem = consensus.premium || 0;
  const value = score(-prem, -30, 30);

  // 2. 成長 (EPS CAGR): 5年EPS複合成長率
  //    若無 EPS 歷史資料，給中間分數
  const epsArr = (data.eps || []).filter(v => v > 0);
  let growth;
  if (epsArr.length >= 2) {
    const epsGrowthPct = cagr(epsArr[epsArr.length - 1], epsArr[0], epsArr.length - 1) * 100;
    growth = score(epsGrowthPct, -5, 35);
  } else {
    growth = 50; // 無資料時給中間值
  }

  // 3. 收益 (殖利率): 0% → 0, 3% → 50, 6%+ → 100
  const yld = data.yield || 0;
  const income = score(yld, 0, 6);

  // 4. 品質 (ROE): 5% → 0, 15% → 50, 30%+ → 100
  //    若無 ROE 資料但有 PE/PB，用 PB/PE 推算 ROE%
  //    若完全無法推算，給中間值
  let roe0 = (data.roe && data.roe[0]) || 0;
  let quality;
  if (roe0) {
    quality = score(roe0, 5, 30);
  } else if (data.pe && data.pe > 0 && data.pb && data.pb > 0) {
    roe0 = (data.pb / data.pe) * 100; // ROE ≈ PB / PE
    quality = score(roe0, 5, 30);
  } else {
    quality = 50; // 無資料時給中間值
  }

  // 5. 安全 (負債/權益比, 越低越安全):
  //    若無負債資料，給中間分數 50
  let safety;
  if (data.totalDebt && data.equity) {
    const debt0 = data.totalDebt[0] || 0;
    const eq0 = data.equity[0] || 1;
    const deRatio = debt0 / eq0; // 0.3=safe, 1.0=medium, 2.0=risky
    safety = score(-deRatio, -2, 0); // lower ratio → higher score
  } else {
    safety = 50; // 無資料時給中間值
  }

  // 6. 動能 (營收成長率)
  //    若無營收資料，給中間分數
  const revArr = (data.revenue || []).filter(v => v > 0);
  let revGrowthPct = 0;
  let momentum;
  if (revArr.length >= 2) {
    revGrowthPct = cagr(revArr[revArr.length - 1], revArr[0], revArr.length - 1) * 100;
    momentum = score(revGrowthPct, -5, 35);
  } else {
    momentum = 50; // 無資料時給中間值
  }

  return {
    value:    +value.toFixed(1),
    growth:   +growth.toFixed(1),
    income:   +income.toFixed(1),
    quality:  +quality.toFixed(1),
    safety:   +safety.toFixed(1),
    momentum: +momentum.toFixed(1),
  };
}

/**
 * 產生模擬 PE 歷史月資料（河流圖用）
 * 5 年 = 60 個月
 */
function generatePEHistory(data) {
  const basePE = data.pe || 15;
  const currentPrice = data.currentPrice || 100;
  const latestEPS = (data.eps && data.eps[0]) || (currentPrice / basePE);
  const months = 60;
  const history = [];
  const now = new Date();
  // 用 seeded random 確保一致性
  const seed = symbolSeed(data.symbol || 'X');
  const rng = createSeededRandom(seed);
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const noise = (rng() - 0.5) * basePE * 0.4;
    const pe = Math.max(5, basePE + noise + Math.sin(i / 12 * Math.PI) * basePE * 0.15);
    // 模擬 EPS 成長軌跡（過去EPS較低，逐漸成長到現在）
    // i: months-1=最舊, 0=最新
    const age = i / (months - 1); // 1 = 最舊, 0 = 最新
    const epsGrowthFactor = 1 - age * 0.5; // 最舊時 EPS 約為現在的 50%，最新=100%
    const eps = latestEPS * Math.max(0.3, epsGrowthFactor + (rng() - 0.5) * 0.08);
    const price = +(eps * pe).toFixed(2);
    history.push({
      date: d.toISOString().slice(0, 7),
      pe: +pe.toFixed(2),
      price: Math.max(1, price),
    });
  }
  // Compute bands
  const peValues = history.map(h => h.pe);
  const m = mean(peValues);
  const sd = stddev(peValues);
  return {
    data: history,
    bands: {
      mean: +m.toFixed(2),
      plus1sd: +(m + sd).toFixed(2),
      plus2sd: +(m + 2 * sd).toFixed(2),
      minus1sd: +(m - sd).toFixed(2),
      minus2sd: +(m - 2 * sd).toFixed(2),
    },
  };
}

/**
 * 產生模擬 PB 歷史月資料（河流圖用）
 */
function generatePBHistory(data) {
  const basePB = data.pb || 2.0;
  const currentPrice = data.currentPrice || 100;
  const latestBVPS = (data.bvps && data.bvps[0]) || (currentPrice / basePB);
  const months = 60;
  const history = [];
  const now = new Date();
  const seed = symbolSeed((data.symbol || 'X') + 'PB');
  const rng = createSeededRandom(seed);
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const noise = (rng() - 0.5) * basePB * 0.35;
    const pb = Math.max(0.5, basePB + noise + Math.sin(i / 10 * Math.PI) * basePB * 0.12);
    // 模擬 BVPS 成長軌跡
    const age = i / (months - 1);
    const bvpsGrowthFactor = 1 - age * 0.3;
    const bvps = latestBVPS * Math.max(0.5, bvpsGrowthFactor + (rng() - 0.5) * 0.06);
    const price = +(bvps * pb).toFixed(2);
    history.push({
      date: d.toISOString().slice(0, 7),
      pb: +pb.toFixed(2),
      price: Math.max(1, price),
    });
  }
  const pbValues = history.map(h => h.pb);
  const m = mean(pbValues);
  const sd = stddev(pbValues);
  return {
    data: history,
    bands: {
      mean: +m.toFixed(2),
      plus1sd: +(m + sd).toFixed(2),
      plus2sd: +(m + 2 * sd).toFixed(2),
      minus1sd: +(m - sd).toFixed(2),
      minus2sd: +(m - 2 * sd).toFixed(2),
    },
  };
}

/**
 * DCF / DDM 敏感度矩陣
 * @param {string} modelType - 'dcf' 或 'ddm'
 * @param {object} data      - 財務數據
 * @returns {object} matrix   - { rows, waccRange, growthRange }
 */
function computeSensitivity(modelType, data) {
  const symbol = data.symbol || '';
  const shares = getShares(data);
  const divData = DIVIDEND_DATA[symbol] || [];
  const latestDiv = divData.length > 0 ? divData[0].cash : 0;

  const ocf0 = data.ocf ? data.ocf[0] : 0;
  const icf0 = data.icf ? data.icf[0] : 0;
  const fcf0 = ocf0 + icf0;
  const debt = data.totalDebt ? data.totalDebt[0] : 0;

  const epsArr = (data.eps || []).filter(v => v > 0);
  const epsGrowth = epsArr.length >= 2
    ? cagr(epsArr[epsArr.length - 1], epsArr[0], epsArr.length - 1)
    : 0.05;

  const divGrowth = divData.length >= 2
    ? cagr(divData[divData.length - 1].cash, divData[0].cash, divData.length - 1)
    : 0.03;

  const waccRange = [6, 7, 8, 9, 10, 11, 12];
  const growthRange = [1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0];

  const rows = [];

  for (const w of waccRange) {
    const row = { wacc: w, values: [] };
    for (const g of growthRange) {
      const wDec = w / 100;
      const gDec = g / 100;

      let price = 0;
      if (modelType === 'ddm') {
        if (latestDiv > 0 && wDec > gDec) {
          const D1 = latestDiv * (1 + Math.min(divGrowth, gDec));
          price = D1 / (wDec - gDec);
        }
      } else {
        // DCF
        if (fcf0 > 0 && wDec > gDec) {
          const fcfGrowth = Math.min(epsGrowth, 0.30);
          let pvFCF = 0;
          for (let i = 1; i <= 5; i++) {
            pvFCF += fcf0 * Math.pow(1 + fcfGrowth, i) / Math.pow(1 + wDec, i);
          }
          const termFCF = fcf0 * Math.pow(1 + fcfGrowth, 5) * (1 + gDec);
          const tv = termFCF / (wDec - gDec);
          const pvTV = tv / Math.pow(1 + wDec, 5);
          const ev = pvFCF + pvTV;
          const equityVal = ev - debt;
          price = shares > 0 ? (equityVal * 1000) / shares : 0;
        }
      }
      row.values.push(Math.max(0, Math.round(price)));
    }
    rows.push(row);
  }

  return { rows, waccRange, growthRange, currentPrice: data.currentPrice };
}

// ══════════════════════════════════════════════════════════════
//  路由處理
// ══════════════════════════════════════════════════════════════

const server = http.createServer(async (req, res) => {
  // ── CORS preflight ─────────────────────────────────────────
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname  = decodeURIComponent(parsedUrl.pathname);
  const query     = parseQuery(parsedUrl.search.slice(1));

  // ── API: GET /api/stocks ───────────────────────────────────
  if (pathname === '/api/stocks' && req.method === 'GET') {
    sendJSON(res, 200, {
      status: 'ok',
      stocks: ALL_STOCKS,
      industries: INDUSTRY_MULTIPLES,
      defaultParams: DEFAULT_PARAMS,
    });
    return;
  }

  // ── API: GET /api/rankings ──────────────────────────────────
  if (pathname === '/api/rankings' && req.method === 'GET') {
    const cacheKey = 'rankings_v2';
    const cached = getCache(cacheKey);
    if (cached) {
      sendJSON(res, 200, cached);
      return;
    }

    try {
      const allStocks = await fetchAllStocksData();
      const rankings = [];

      for (const stock of allStocks) {
        // 如果在 FINANCIAL_CACHE 中，使用完整 14 模型估值
        const fcData = FINANCIAL_CACHE[stock.symbol];
        if (fcData) {
          const defaultParams = { wacc: 8, tgr: 2.5, rfr: 1.5 };
          const dataWithSymbol = { ...fcData, symbol: stock.symbol };
          const models = computeAllModels(dataWithSymbol, defaultParams);
          const consensus = computeConsensus(models, fcData.currentPrice);
          // 從 14 模型萃取各估值法數據
          const fcByModel = { consensus: { target: consensus.median, premium: consensus.premium } };
          for (const m of models) {
            if (!m.applicable || m.targetPrice <= 0) continue;
            const prem = +((fcData.currentPrice / m.targetPrice - 1) * 100).toFixed(1);
            if (m.id) fcByModel[m.id] = { target: m.targetPrice, premium: prem };
          }
          // Graham 補算
          if (fcData.pe && fcData.pe > 0 && fcData.pb && fcData.pb > 0) {
            const eps = fcData.currentPrice / fcData.pe;
            const bvps = fcData.currentPrice / fcData.pb;
            const g = Math.round(Math.sqrt(22.5 * eps * bvps));
            fcByModel.graham = { target: g, premium: +((fcData.currentPrice / g - 1) * 100).toFixed(1) };
          }

          rankings.push({
            symbol: stock.symbol,
            name: fcData.name || stock.name,
            industry: fcData.industry || stock.industry,
            currentPrice: fcData.currentPrice,
            targetPrice: consensus.median,
            premium: consensus.premium,
            pe: fcData.pe,
            pb: fcData.pb,
            yield: fcData.yield,
            roe: fcData.roe ? fcData.roe[0] : null,
            modelCount: consensus.count,
            byModel: fcByModel,
            detailed: true,
          });
          continue;
        }

        // 否則使用簡化估值
        const val = computeSimpleValuation(stock);
        if (!val || val.targetPrice <= 0) continue;

        rankings.push({
          symbol: stock.symbol,
          name: stock.name,
          industry: stock.industry,
          currentPrice: stock.currentPrice,
          targetPrice: val.targetPrice,
          premium: val.premium,
          pe: stock.pe,
          pb: stock.pb,
          yield: stock.yield,
          roe: null,
          modelCount: val.modelCount,
          byModel: val.byModel,
          detailed: false,
        });
      }

      // Sort by premium (ascending = most undervalued first)
      rankings.sort((a, b) => a.premium - b.premium);

      const result = { status: 'ok', count: rankings.length, rankings };
      setCache(cacheKey, result);
      sendJSON(res, 200, result);
    } catch (err) {
      sendJSON(res, 500, { status: 'error', message: '取得排行資料失敗: ' + err.message });
    }
    return;
  }

  // ── API: GET /api/valuation/:symbol ────────────────────────
  const valuationMatch = pathname.match(/^\/api\/valuation\/([^/]+)$/);
  if (valuationMatch && req.method === 'GET') {
    const symbol = decodeURIComponent(valuationMatch[1]);

    // 檢查快取
    const cacheKey = `valuation:${symbol}:${query.wacc || 8}:${query.tgr || 2.5}:${query.rfr || 1.5}`;
    const cached = getCache(cacheKey);
    if (cached) {
      sendJSON(res, 200, cached);
      return;
    }

    // 取得財務數據
    const data = FINANCIAL_CACHE[symbol];
    if (!data) {
      // 嘗試從全市場快取取得基本數據（若尚未載入則觸發載入）
      if (allStocksCache.length === 0) await fetchAllStocksData();
      const marketStock = allStocksCache.find(s => s.symbol === symbol);
      if (marketStock) {
        const val = computeSimpleValuation(marketStock);
        const simpleResult = {
          status: 'ok',
          symbol,
          name: marketStock.name,
          industry: marketStock.industry,
          currentPrice: marketStock.currentPrice,
          quote: {
            pe: marketStock.pe,
            pb: marketStock.pb,
            yield: marketStock.yield,
            marketCap: null,
            shareCapital: null,
          },
          financials: {
            eps: marketStock.pe ? +(marketStock.currentPrice / marketStock.pe).toFixed(2) : null,
            bvps: marketStock.pb ? +(marketStock.currentPrice / marketStock.pb).toFixed(2) : null,
            roe: (marketStock.pe && marketStock.pe > 0 && marketStock.pb && marketStock.pb > 0)
              ? +((marketStock.pb / marketStock.pe) * 100).toFixed(2)
              : null,
            revenue: null,
            years: null,
          },
          models: buildSimpleModels(marketStock),
          consensus: val ? { median: val.targetPrice, mean: val.targetPrice, premium: val.premium, count: val.modelCount } : { median: 0, mean: 0, premium: 0, count: 0 },
          radarScores: computeRadarScores(
            { pe: marketStock.pe, pb: marketStock.pb, yield: marketStock.yield, currentPrice: marketStock.currentPrice, symbol },
            buildSimpleModels(marketStock),
            val ? { median: val.targetPrice, mean: val.targetPrice, premium: val.premium, count: val.modelCount } : { median: 0, mean: 0, premium: 0, count: 0 }
          ),
          peHistory: generatePEHistory({ pe: marketStock.pe, currentPrice: marketStock.currentPrice, symbol }),
          pbHistory: generatePBHistory({ pb: marketStock.pb, currentPrice: marketStock.currentPrice, symbol }),
          params: { wacc: parseFloat(query.wacc) || 8, tgr: parseFloat(query.tgr) || 2.5, rfr: parseFloat(query.rfr) || 1.5 },
          simplified: true,
        };
        sendJSON(res, 200, simpleResult);
        return;
      }
      sendJSON(res, 404, {
        status: 'error',
        message: `找不到 ${symbol} 的財務數據。`,
      });
      return;
    }

    // 加入 symbol 到 data
    const dataWithSymbol = { ...data, symbol };

    const params = {
      wacc: parseFloat(query.wacc) || 8,
      tgr:  parseFloat(query.tgr) || 2.5,
      rfr:  parseFloat(query.rfr) || 1.5,
    };

    const models    = computeAllModels(dataWithSymbol, params);
    const consensus = computeConsensus(models, data.currentPrice);
    const peHistory = generatePEHistory(data);
    const pbHistory = generatePBHistory(data);

    const stockInfo = ALL_STOCKS.find(s => s.symbol === symbol);

    const radarScores = computeRadarScores(dataWithSymbol, models, consensus);

    const result = {
      status: 'ok',
      symbol,
      name: data.name || (stockInfo && stockInfo.name) || symbol,
      industry: data.industry || (stockInfo && stockInfo.industry) || 'unknown',
      currentPrice: data.currentPrice,
      quote: {
        pe: data.pe,
        pb: data.pb,
        yield: data.yield,
        marketCap: data.marketCap,
        shareCapital: data.shareCapital,
      },
      financials: {
        eps: data.eps ? data.eps[0] : null,
        bvps: data.bvps ? data.bvps[0] : null,
        roe: data.roe ? data.roe[0] : null,
        revenue: data.revenue ? data.revenue[0] : null,
        years: data.years,
      },
      models,
      consensus,
      radarScores,
      peHistory,
      pbHistory,
      params,
    };

    setCache(cacheKey, result);
    sendJSON(res, 200, result);
    return;
  }

  // ── API: POST /api/valuation ───────────────────────────────
  if (pathname === '/api/valuation' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (!body.symbol || !body.financials) {
        sendJSON(res, 400, { status: 'error', message: '需要 symbol 和 financials 欄位' });
        return;
      }

      const data = { ...body.financials, symbol: body.symbol };
      const params = {
        wacc: parseFloat(body.wacc) || 8,
        tgr:  parseFloat(body.tgr) || 2.5,
        rfr:  parseFloat(body.rfr) || 1.5,
      };

      const models    = computeAllModels(data, params);
      const consensus = computeConsensus(models, data.currentPrice || 0);

      sendJSON(res, 200, {
        status: 'ok',
        symbol: body.symbol,
        name: data.name || body.symbol,
        industry: data.industry || 'unknown',
        currentPrice: data.currentPrice || 0,
        models,
        consensus,
        params,
      });
    } catch (err) {
      sendJSON(res, 400, { status: 'error', message: err.message });
    }
    return;
  }

  // ── API: GET /api/pe-history/:symbol ───────────────────────
  const peHistMatch = pathname.match(/^\/api\/pe-history\/([^/]+)$/);
  if (peHistMatch && req.method === 'GET') {
    const symbol = decodeURIComponent(peHistMatch[1]);
    let data = FINANCIAL_CACHE[symbol];
    if (!data) {
      // 嘗試從全市場快取取得基本數據（若尚未載入則觸發載入）
      if (allStocksCache.length === 0) await fetchAllStocksData();
      const marketStock = allStocksCache.find(s => s.symbol === symbol);
      if (!marketStock) {
        sendJSON(res, 404, { status: 'error', message: `找不到 ${symbol} 的數據` });
        return;
      }
      data = { pe: marketStock.pe, pb: marketStock.pb, currentPrice: marketStock.currentPrice, symbol };
    }
    const peHistory = generatePEHistory(data);
    const pbHistory = generatePBHistory(data);
    sendJSON(res, 200, {
      status: 'ok',
      symbol,
      peHistory,
      pbHistory,
    });
    return;
  }

  // ── API: GET /api/sensitivity/:symbol ──────────────────────
  const sensMatch = pathname.match(/^\/api\/sensitivity\/([^/]+)$/);
  if (sensMatch && req.method === 'GET') {
    const symbol = decodeURIComponent(sensMatch[1]);
    const data = FINANCIAL_CACHE[symbol];
    if (!data) {
      sendJSON(res, 404, { status: 'error', message: `找不到 ${symbol} 的數據` });
      return;
    }
    const modelType = query.model || 'dcf';
    const dataWithSymbol = { ...data, symbol };
    const matrix = computeSensitivity(modelType, dataWithSymbol);
    sendJSON(res, 200, {
      status: 'ok',
      symbol,
      model: modelType,
      sensitivity: matrix,
    });
    return;
  }

  // ── API: GET /api/kline/:symbol ──────────────────────────
  const klineMatch = pathname.match(/^\/api\/kline\/([^/]+)$/);
  if (klineMatch && req.method === 'GET') {
    const symbol = decodeURIComponent(klineMatch[1]);
    const range = query.range || '1y'; // 1mo, 3mo, 6mo, 1y, 2y, 5y
    const interval = query.interval || '1d'; // 1d, 1wk, 1mo

    // 快取 key
    const cacheKey = `kline_${symbol}_${range}_${interval}`;
    const cachedKline = getCache(cacheKey);
    if (cachedKline) {
      sendJSON(res, 200, cachedKline);
      return;
    }

    // 從 Yahoo Finance 取得 OHLC 資料
    // 純代碼（如 5403）或帶後綴（如 5403.TW）
    const baseCode = symbol.replace(/\.(TW|TWO)$/i, '');
    const suffixes = symbol.endsWith('.TWO') ? ['.TWO'] : ['.TW', '.TWO'];

    const https = require('https');
    const fetchUrl = (u) => new Promise((resolve, reject) => {
      const options = {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      };
      https.get(u, options, (r) => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
          fetchUrl(r.headers.location).then(resolve).catch(reject);
          return;
        }
        let body = '';
        r.on('data', c => body += c);
        r.on('end', () => resolve(body));
      }).on('error', reject);
    });

    try {
      let result = null;
      for (const suffix of suffixes) {
        const yUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${baseCode}${suffix}?range=${range}&interval=${interval}&includePrePost=false`;
        try {
          const body = await fetchUrl(yUrl);
          const json = JSON.parse(body);
          const r = json?.chart?.result?.[0];
          if (r && r.timestamp) { result = r; break; }
        } catch (e) { /* try next suffix */ }
      }

      if (!result) {
        sendJSON(res, 404, { status: 'error', message: `找不到 ${symbol} 的K線資料` });
        return;
      }

      const ts = result.timestamp;
      const q = result.indicators?.quote?.[0] || {};
      const data = {
        status: 'ok', symbol,
        timestamps: ts,
        open: q.open || [], high: q.high || [],
        low: q.low || [], close: q.close || [],
        volume: q.volume || [],
      };
      setCache(cacheKey, data);
      sendJSON(res, 200, data);
    } catch (err) {
      sendJSON(res, 500, { status: 'error', message: `取得K線失敗: ${err.message}` });
    }
    return;
  }

  // ── 靜態檔案服務 ───────────────────────────────────────────
  let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);

  // 安全檢查：防止目錄遍歷
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJSON(res, 403, { status: 'error', message: '禁止存取' });
    return;
  }

  serveStatic(res, filePath);
});

// ── 啟動伺服器 ────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`\n  台股估值工具 Server`);
  console.log(`  ─────────────────────────────`);
  console.log(`  http://localhost:${PORT}`);
  console.log(`  已載入 ${Object.keys(FINANCIAL_CACHE).length} 檔股票財務數據`);
  console.log(`  已載入 ${ALL_STOCKS.length} 檔股票清單`);
  console.log(`  14 個估值模型就緒\n`);
});
