/**
 * Canonical country name / ISO-3 / government feed alias -> ISO 3166-1 alpha-2 normalizer.
 * Handles naming conventions across US OFAC SDN, US CSL, UN SC Consolidated, and UK OFSI.
 */

const COUNTRY_ALIASES = Object.freeze({
  // ISO-3 & common official feed names -> ISO-2
  AFG: 'AF', AFGHANISTAN: 'AF',
  ARE: 'AE', 'UNITED ARAB EMIRATES': 'AE', UAE: 'AE',
  ARM: 'AM', ARMENIA: 'AM',
  AUT: 'AT', AUSTRIA: 'AT',
  AZE: 'AZ', AZERBAIJAN: 'AZ',
  BEL: 'BE', BELGIUM: 'BE',
  BGR: 'BG', BULGARIA: 'BG',
  BLR: 'BY', BELARUS: 'BY', 'REPUBLIC OF BELARUS': 'BY',
  BRA: 'BR', BRAZIL: 'BR',
  CAF: 'CF', 'CENTRAL AFRICAN REPUBLIC': 'CF',
  CAN: 'CA', CANADA: 'CA',
  CHE: 'CH', SWITZERLAND: 'CH',
  CHN: 'CN', CHINA: 'CN', 'PEOPLES REPUBLIC OF CHINA': 'CN', 'PRC': 'CN',
  COD: 'CD', 'DEMOCRATIC REPUBLIC OF THE CONGO': 'CD', 'DR CONGO': 'CD', 'CONGO DEMOCRATIC REPUBLIC OF THE': 'CD',
  CUB: 'CU', CUBA: 'CU',
  CYP: 'CY', CYPRUS: 'CY',
  CZE: 'CZ', CZECHIA: 'CZ', 'CZECH REPUBLIC': 'CZ',
  DEU: 'DE', GERMANY: 'DE',
  DNK: 'DK', DENMARK: 'DK',
  EGY: 'EG', EGYPT: 'EG',
  ERI: 'ER', ERITREA: 'ER',
  ESP: 'ES', SPAIN: 'ES',
  EST: 'EE', ESTONIA: 'EE',
  ETH: 'ET', ETHIOPIA: 'ET',
  FIN: 'FI', FINLAND: 'FI',
  FRA: 'FR', FRANCE: 'FR',
  GBR: 'GB', 'UNITED KINGDOM': 'GB', UK: 'GB', 'GREAT BRITAIN': 'GB',
  GEO: 'GE', GEORGIA: 'GE',
  GNB: 'GW', 'GUINEA BISSAU': 'GW',
  GRC: 'GR', GREECE: 'GR',
  HKG: 'HK', 'HONG KONG': 'HK',
  HRV: 'HR', CROATIA: 'HR',
  HTI: 'HT', HAITI: 'HT',
  HUN: 'HU', HUNGARY: 'HU',
  IND: 'IN', INDIA: 'IN',
  IRL: 'IE', IRELAND: 'IE',
  IRN: 'IR', IRAN: 'IR', 'IRAN ISLAMIC REPUBLIC OF': 'IR', 'ISLAMIC REPUBLIC OF IRAN': 'IR',
  IRQ: 'IQ', IRAQ: 'IQ',
  ISR: 'IL', ISRAEL: 'IL',
  ITA: 'IT', ITALY: 'IT',
  JPN: 'JP', JAPAN: 'JP',
  KAZ: 'KZ', KAZAKHSTAN: 'KZ',
  KGZ: 'KG', KYRGYZSTAN: 'KG', 'KYRGYZ REPUBLIC': 'KG',
  KOR: 'KR', 'SOUTH KOREA': 'KR', 'KOREA SOUTH': 'KR', 'REPUBLIC OF KOREA': 'KR',
  LBN: 'LB', LEBANON: 'LB',
  LBY: 'LY', LIBYA: 'LY',
  LTU: 'LT', LITHUANIA: 'LT',
  LUX: 'LU', LUXEMBOURG: 'LU',
  LVA: 'LV', LATVIA: 'LV',
  MEX: 'MX', MEXICO: 'MX',
  MLI: 'ML', MALI: 'ML',
  MLT: 'MT', MALTA: 'MT',
  MMR: 'MM', MYANMAR: 'MM', BURMA: 'MM',
  MYS: 'MY', MALAYSIA: 'MY',
  NIC: 'NI', NICARAGUA: 'NI',
  NLD: 'NL', NETHERLANDS: 'NL',
  NOR: 'NO', NORWAY: 'NO',
  PAK: 'PK', PAKISTAN: 'PK',
  POL: 'PL', POLAND: 'PL',
  PRK: 'KP', 'NORTH KOREA': 'KP', 'KOREA NORTH': 'KP', 'DPRK': 'KP',
  'DEMOCRATIC PEOPLES REPUBLIC OF KOREA': 'KP', 'KOREA DEMOCRATIC PEOPLES REPUBLIC OF': 'KP',
  PRT: 'PT', PORTUGAL: 'PT',
  ROU: 'RO', ROMANIA: 'RO',
  RUS: 'RU', RUSSIA: 'RU', 'RUSSIAN FEDERATION': 'RU',
  SAU: 'SA', 'SAUDI ARABIA': 'SA',
  SDN: 'SD', SUDAN: 'SD',
  SGP: 'SG', SINGAPORE: 'SG',
  SOM: 'SO', SOMALIA: 'SO',
  SRB: 'RS', SERBIA: 'RS',
  SSD: 'SS', 'SOUTH SUDAN': 'SS',
  SVK: 'SK', SLOVAKIA: 'SK',
  SVN: 'SI', SLOVENIA: 'SI',
  SWE: 'SE', SWEDEN: 'SE',
  SYR: 'SY', SYRIA: 'SY', 'SYRIAN ARAB REPUBLIC': 'SY',
  TJK: 'TJ', TAJIKISTAN: 'TJ',
  TUR: 'TR', TURKEY: 'TR', TURKIYE: 'TR',
  TWN: 'TW', TAIWAN: 'TW',
  UKR: 'UA', UKRAINE: 'UA',
  USA: 'US', 'UNITED STATES': 'US', 'UNITED STATES OF AMERICA': 'US',
  UZB: 'UZ', UZBEKISTAN: 'UZ',
  VEN: 'VE', VENEZUELA: 'VE', 'VENEZUELA BOLIVARIAN REPUBLIC OF': 'VE',
  VNM: 'VN', VIETNAM: 'VN', 'VIET NAM': 'VN',
  YEM: 'YE', YEMEN: 'YE',
  ZAF: 'ZA', 'SOUTH AFRICA': 'ZA',
  ZWE: 'ZW', ZIMBABWE: 'ZW',
});

/**
 * Normalize a country name, ISO-3, or ISO-2 string into a canonical ISO-2 code (or cleaned uppercase fallback).
 * @param {string} raw
 * @returns {string}
 */
export function normalizeCountryCode(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’.,()/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

  if (!cleaned) return '';
  if (COUNTRY_ALIASES[cleaned]) return COUNTRY_ALIASES[cleaned];
  if (/^[A-Z]{2}$/.test(cleaned)) return cleaned;
  return cleaned;
}
