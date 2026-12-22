/// The default symbol universe shown on the dashboard, search and scanner —
/// a port of lib/symbols.ts. Conids are resolved live from IBKR, so this list
/// is metadata only: any other symbol still works via search.
class SymbolInfo {
  final String symbol;
  final String name;
  final String sector;
  const SymbolInfo(this.symbol, this.name, this.sector);
}

const symbolUniverse = <SymbolInfo>[
  SymbolInfo('AAPL', 'Apple Inc.', 'Technology'),
  SymbolInfo('MSFT', 'Microsoft Corp.', 'Technology'),
  SymbolInfo('NVDA', 'NVIDIA Corp.', 'Semiconductors'),
  SymbolInfo('GOOGL', 'Alphabet Inc.', 'Communication'),
  SymbolInfo('AMZN', 'Amazon.com Inc.', 'Consumer Disc.'),
  SymbolInfo('META', 'Meta Platforms', 'Communication'),
  SymbolInfo('TSLA', 'Tesla Inc.', 'Consumer Disc.'),
  SymbolInfo('NFLX', 'Netflix Inc.', 'Communication'),
  SymbolInfo('AMD', 'Advanced Micro Devices', 'Semiconductors'),
  SymbolInfo('AVGO', 'Broadcom Inc.', 'Semiconductors'),
  SymbolInfo('INTC', 'Intel Corp.', 'Semiconductors'),
  SymbolInfo('QCOM', 'Qualcomm Inc.', 'Semiconductors'),
  SymbolInfo('TXN', 'Texas Instruments', 'Semiconductors'),
  SymbolInfo('ORCL', 'Oracle Corp.', 'Technology'),
  SymbolInfo('ADBE', 'Adobe Inc.', 'Technology'),
  SymbolInfo('CRM', 'Salesforce Inc.', 'Technology'),
  SymbolInfo('INTU', 'Intuit Inc.', 'Technology'),
  SymbolInfo('IBM', 'IBM Corp.', 'Technology'),
  SymbolInfo('ACN', 'Accenture PLC', 'Technology'),
  SymbolInfo('CSCO', 'Cisco Systems', 'Technology'),
  SymbolInfo('JPM', 'JPMorgan Chase', 'Financials'),
  SymbolInfo('V', 'Visa Inc.', 'Financials'),
  SymbolInfo('MA', 'Mastercard Inc.', 'Financials'),
  SymbolInfo('BAC', 'Bank of America', 'Financials'),
  SymbolInfo('WFC', 'Wells Fargo', 'Financials'),
  SymbolInfo('GS', 'Goldman Sachs', 'Financials'),
  SymbolInfo('AXP', 'American Express', 'Financials'),
  SymbolInfo('UNH', 'UnitedHealth Group', 'Healthcare'),
  SymbolInfo('JNJ', 'Johnson & Johnson', 'Healthcare'),
  SymbolInfo('PFE', 'Pfizer Inc.', 'Healthcare'),
  SymbolInfo('ABBV', 'AbbVie Inc.', 'Healthcare'),
  SymbolInfo('LLY', 'Eli Lilly', 'Healthcare'),
  SymbolInfo('TMO', 'Thermo Fisher', 'Healthcare'),
  SymbolInfo('BA', 'Boeing Co.', 'Industrials'),
  SymbolInfo('CAT', 'Caterpillar Inc.', 'Industrials'),
  SymbolInfo('GE', 'General Electric', 'Industrials'),
  SymbolInfo('HON', 'Honeywell', 'Industrials'),
  SymbolInfo('XOM', 'Exxon Mobil', 'Energy'),
  SymbolInfo('CVX', 'Chevron Corp.', 'Energy'),
  SymbolInfo('WMT', 'Walmart Inc.', 'Consumer Staples'),
  SymbolInfo('PG', 'Procter & Gamble', 'Consumer Staples'),
  SymbolInfo('KO', 'Coca-Cola Co.', 'Consumer Staples'),
  SymbolInfo('PEP', 'PepsiCo Inc.', 'Consumer Staples'),
  SymbolInfo('COST', 'Costco Wholesale', 'Consumer Staples'),
  SymbolInfo('HD', 'Home Depot', 'Consumer Disc.'),
  SymbolInfo('DIS', 'Walt Disney Co.', 'Communication'),
  SymbolInfo('VZ', 'Verizon', 'Communication'),
  SymbolInfo('T', 'AT&T Inc.', 'Communication'),
  SymbolInfo('NEE', 'NextEra Energy', 'Utilities'),
  SymbolInfo('BABA', 'Alibaba Group', 'Consumer Disc.'),
];

final universeSymbols = symbolUniverse.map((s) => s.symbol).toList(growable: false);

SymbolInfo symbolInfo(String symbol) {
  final up = symbol.toUpperCase();
  for (final s in symbolUniverse) {
    if (s.symbol == up) return s;
  }
  return SymbolInfo(up, up, 'Other');
}

/// The four majors the Market Mood row and the charts endpoint cover.
const indexSymbols = ['SPY', 'QQQ', 'DIA', 'IWM'];

/// Inverse ETFs rise when the market falls — buying one is a bearish play
/// without a short sale (no borrow, cash-account friendly). Shown when a major
/// index is red; the engine's own SHORT alerts cover single names.
const inverseEtfs = <SymbolInfo>[
  SymbolInfo('SH', 'Inverse S&P 500 (1x)', 'Inverse'),
  SymbolInfo('PSQ', 'Inverse NASDAQ-100 (1x)', 'Inverse'),
  SymbolInfo('DOG', 'Inverse Dow 30 (1x)', 'Inverse'),
  SymbolInfo('SQQQ', 'Inverse NASDAQ-100 (3x)', 'Inverse'),
  SymbolInfo('SPXU', 'Inverse S&P 500 (3x)', 'Inverse'),
  SymbolInfo('SDOW', 'Inverse Dow 30 (3x)', 'Inverse'),
];
