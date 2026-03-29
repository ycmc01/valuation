// 估值工具 — 靜態數據快照
// 股票清單 + 預設估值參數

const ALL_STOCKS = [
  { symbol: '2330.TW', name: '台積電', industry: '半導體' },
  { symbol: '2317.TW', name: '鴻海', industry: '電子零組件' },
  { symbol: '2454.TW', name: '聯發科', industry: '半導體' },
  { symbol: '2881.TW', name: '富邦金', industry: '金融' },
  { symbol: '2882.TW', name: '國泰金', industry: '金融' },
  { symbol: '2308.TW', name: '台達電', industry: '電子零組件' },
  { symbol: '2303.TW', name: '聯電', industry: '半導體' },
  { symbol: '2412.TW', name: '中華電', industry: '電信' },
  { symbol: '2886.TW', name: '兆豐金', industry: '金融' },
  { symbol: '2891.TW', name: '中信金', industry: '金融' },
  { symbol: '2884.TW', name: '玉山金', industry: '金融' },
  { symbol: '3711.TW', name: '日月光投控', industry: '半導體' },
  { symbol: '2382.TW', name: '廣達', industry: '電腦周邊' },
  { symbol: '2357.TW', name: '華碩', industry: '電腦周邊' },
  { symbol: '3008.TW', name: '大立光', industry: '光學' },
  { symbol: '1301.TW', name: '台塑', industry: '塑膠' },
  { symbol: '1303.TW', name: '南亞', industry: '塑膠' },
  { symbol: '2002.TW', name: '中鋼', industry: '鋼鐵' },
  { symbol: '2207.TW', name: '和泰車', industry: '汽車' },
  { symbol: '2912.TW', name: '統一超', industry: '零售' },
  { symbol: '1216.TW', name: '統一', industry: '食品' },
  { symbol: '2885.TW', name: '元大金', industry: '金融' },
  { symbol: '5871.TW', name: '中租-KY', industry: '租賃' },
  { symbol: '2327.TW', name: '國巨', industry: '被動元件' },
  { symbol: '3037.TW', name: '欣興', industry: 'PCB' },
  { symbol: '2345.TW', name: '智邦', industry: '網通設備' },
  { symbol: '2379.TW', name: '瑞昱', industry: '半導體' },
  { symbol: '3034.TW', name: '聯詠', industry: '半導體' },
  { symbol: '6446.TW', name: '藥華藥', industry: '生技' },
  { symbol: '2603.TW', name: '長榮', industry: '航運' },
];

// 已知的股利數據（從公開資訊觀測站）
const DIVIDEND_DATA = {
  '2330.TW': [
    { year: 2025, cash: 22.00 },
    { year: 2024, cash: 14.50 },
    { year: 2023, cash: 11.00 },
    { year: 2022, cash: 11.00 },
    { year: 2021, cash: 10.50 },
    { year: 2020, cash: 10.00 },
    { year: 2019, cash: 9.50 },
    { year: 2018, cash: 8.00 },
    { year: 2017, cash: 8.00 },
    { year: 2016, cash: 6.00 },
  ],
  '2317.TW': [
    { year: 2025, cash: 6.40 },
    { year: 2024, cash: 5.70 },
    { year: 2023, cash: 5.30 },
    { year: 2022, cash: 5.20 },
    { year: 2021, cash: 4.00 },
  ],
  '2454.TW': [
    { year: 2025, cash: 76.00 },
    { year: 2024, cash: 55.00 },
    { year: 2023, cash: 47.00 },
    { year: 2022, cash: 73.00 },
    { year: 2021, cash: 41.00 },
  ],
  '2881.TW': [
    { year: 2025, cash: 4.00 },
    { year: 2024, cash: 3.00 },
    { year: 2023, cash: 2.50 },
    { year: 2022, cash: 3.50 },
    { year: 2021, cash: 2.50 },
  ],
  '2412.TW': [
    { year: 2025, cash: 5.04 },
    { year: 2024, cash: 4.96 },
    { year: 2023, cash: 4.74 },
    { year: 2022, cash: 4.68 },
    { year: 2021, cash: 4.61 },
  ],
};

// 預設估值參數
const DEFAULT_PARAMS = {
  riskFreeRate: 1.5,     // 無風險利率 (%)
  marketRiskPremium: 6.0, // 市場風險溢酬 (%)
  terminalGrowthRate: 2.5, // 終端成長率 (%)
  defaultBeta: 1.0,       // 預設 Beta
  fairPEG: 1.0,           // 合理 PEG
  fairPEGY: 1.0,          // 合理 PEGY
};

// 產業預設倍數參考
const INDUSTRY_MULTIPLES = {
  '半導體':     { pe: 20, pb: 4.0, ps: 8.0, evEbitda: 15 },
  '電子零組件': { pe: 15, pb: 2.5, ps: 1.5, evEbitda: 10 },
  '金融':       { pe: 12, pb: 1.2, ps: 3.0, evEbitda: 8 },
  '電信':       { pe: 18, pb: 3.0, ps: 3.5, evEbitda: 10 },
  '塑膠':       { pe: 12, pb: 1.5, ps: 1.0, evEbitda: 8 },
  '鋼鐵':       { pe: 10, pb: 1.0, ps: 0.8, evEbitda: 6 },
  '食品':       { pe: 20, pb: 3.0, ps: 2.0, evEbitda: 12 },
  '零售':       { pe: 25, pb: 6.0, ps: 1.5, evEbitda: 15 },
  '航運':       { pe: 8,  pb: 1.2, ps: 1.0, evEbitda: 5 },
  '生技':       { pe: 30, pb: 5.0, ps: 10,  evEbitda: 20 },
  'default':    { pe: 15, pb: 2.0, ps: 2.0, evEbitda: 10 },
};

module.exports = { ALL_STOCKS, DIVIDEND_DATA, DEFAULT_PARAMS, INDUSTRY_MULTIPLES };
