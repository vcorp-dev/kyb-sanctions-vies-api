import { XMLParser } from 'fast-xml-parser';
import { normalizeCountryCode } from './countries.js';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
  parseTagValue: false,
});

function asArray(val) {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

/**
 * Minimal RFC 4180 compliant CSV parser (handles quoted fields, escaped quotes, CRLF/LF).
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function cleanCountry(raw) {
  return normalizeCountryCode(raw);
}

function uniqueStrings(arr) {
  return [...new Set(arr.map((s) => String(s || '').trim()).filter(Boolean))];
}

/**
 * Parse US Treasury OFAC SDN XML (`sdn.xml`).
 * Public Domain (US Federal Government work, 17 U.S.C. § 105).
 */
export function parseOfacSdnXml(xmlText, lastUpdated = new Date().toISOString()) {
  const parsed = xmlParser.parse(xmlText);
  const root = parsed?.sdnList;
  if (!root) return [];

  const pubDate = root.publshInformation?.Publish_Date || lastUpdated;
  const entries = asArray(root.sdnEntry);

  return entries.map((e) => {
    const firstName = e.firstName ? String(e.firstName).trim() : '';
    const lastName = e.lastName ? String(e.lastName).trim() : '';
    const primaryName = [firstName, lastName].filter(Boolean).join(' ').trim();

    const aliases = asArray(e.akaList?.aka)
      .map((a) => [a.firstName, a.lastName].filter(Boolean).join(' ').trim())
      .filter((a) => a && a !== primaryName);

    const programs = asArray(e.programList?.program).map((p) => String(p).trim());
    const countries = uniqueStrings([
      ...asArray(e.addressList?.address).map((a) => cleanCountry(a.country)),
      ...asArray(e.nationalityList?.nationality).map((n) => cleanCountry(n.country)),
    ]);
    const dobs = uniqueStrings(
      asArray(e.dateOfBirthList?.dateOfBirthItem).map((d) => String(d.dateOfBirth || '').trim()),
    );

    const entityType =
      String(e.sdnType || '').toLowerCase() === 'individual' ? 'individual' : 'entity';

    return {
      list: 'OFAC_SDN',
      sourceId: String(e.uid || ''),
      entityType,
      name: primaryName,
      aliases: uniqueStrings(aliases),
      programs: uniqueStrings(programs),
      countries,
      dobs,
      lastUpdated: String(pubDate),
    };
  }).filter((r) => r.sourceId && r.name);
}

/**
 * Parse US Trade.gov Consolidated Screening List (CSL) CSV (`consolidated.csv`).
 * Public Domain (US Department of Commerce / ITA).
 */
export function parseUsCslCsv(csvText, lastUpdated = new Date().toISOString()) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.toLowerCase());
  const idx = (name) => header.indexOf(name);

  const iId = idx('id');
  const iSource = idx('source');
  const iEntityNum = idx('entity_number');
  const iType = idx('type');
  const iPrograms = idx('programs');
  const iName = idx('name');
  const iAltNames = idx('alt_names');
  const iCountry = idx('country');
  const iNationalities = idx('nationalities');
  const iCitizenships = idx('citizenships');
  const iDobs = idx('dates_of_birth');

  const records = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const name = cols[iName] || '';
    const sourceId = cols[iId] || cols[iEntityNum] || `csl-${r}`;
    if (!name) continue;

    const rawAliases = iAltNames >= 0 && cols[iAltNames]
      ? cols[iAltNames].split(';').map((s) => s.trim())
      : [];
    const rawPrograms = iPrograms >= 0 && cols[iPrograms]
      ? cols[iPrograms].split(';').map((s) => s.trim())
      : [];
    if (iSource >= 0 && cols[iSource]) rawPrograms.unshift(cols[iSource]);

    const countries = [];
    for (const colIdx of [iCountry, iNationalities, iCitizenships]) {
      if (colIdx >= 0 && cols[colIdx]) {
        countries.push(...cols[colIdx].split(/[;|]/).map(cleanCountry));
      }
    }

    const dobs = iDobs >= 0 && cols[iDobs]
      ? cols[iDobs].split(';').map((s) => s.trim())
      : [];

    const rawType = (iType >= 0 ? cols[iType] : '').toLowerCase();
    const entityType = rawType.includes('individual') ? 'individual' : 'entity';

    records.push({
      list: 'US_CSL',
      sourceId: String(sourceId),
      entityType,
      name,
      aliases: uniqueStrings(rawAliases.filter((a) => a !== name)),
      programs: uniqueStrings(rawPrograms),
      countries: uniqueStrings(countries),
      dobs: uniqueStrings(dobs),
      lastUpdated,
    });
  }
  return records;
}

/**
 * Parse UN Security Council Consolidated Sanctions List XML (`consolidated.xml`).
 * Public UN official sanctions feed.
 */
export function parseUnConsolidatedXml(xmlText, lastUpdated = new Date().toISOString()) {
  const parsed = xmlParser.parse(xmlText);
  const root = parsed?.CONSOLIDATED_LIST;
  if (!root) return [];

  const dateGen = root['@_dateGenerated'] || lastUpdated;
  const records = [];

  for (const ind of asArray(root.INDIVIDUALS?.INDIVIDUAL)) {
    const name = [ind.FIRST_NAME, ind.SECOND_NAME, ind.THIRD_NAME, ind.FOURTH_NAME]
      .filter(Boolean)
      .join(' ')
      .trim();
    if (!name) continue;

    const aliases = asArray(ind.INDIVIDUAL_ALIAS)
      .map((a) => String(a.ALIAS_NAME || '').trim())
      .filter((a) => a && a !== name);

    const countries = uniqueStrings([
      ...asArray(ind.NATIONALITY).flatMap((n) => asArray(n?.VALUE)).map(cleanCountry),
      ...asArray(ind.INDIVIDUAL_ADDRESS).map((a) => cleanCountry(a.COUNTRY)),
    ]);

    const dobs = uniqueStrings(
      asArray(ind.INDIVIDUAL_DATE_OF_BIRTH).map((d) => String(d.DATE || d.YEAR || '').trim()),
    );

    const programs = uniqueStrings([
      ind.UN_LIST_TYPE,
      ind.REFERENCE_NUMBER,
    ]);

    records.push({
      list: 'UN_SC',
      sourceId: String(ind.DATAID || ind.REFERENCE_NUMBER || ''),
      entityType: 'individual',
      name,
      aliases: uniqueStrings(aliases),
      programs,
      countries,
      dobs,
      lastUpdated: String(dateGen),
    });
  }

  for (const ent of asArray(root.ENTITIES?.ENTITY)) {
    const name = String(ent.FIRST_NAME || '').trim();
    if (!name) continue;

    const aliases = asArray(ent.ENTITY_ALIAS)
      .map((a) => String(a.ALIAS_NAME || '').trim())
      .filter((a) => a && a !== name);

    const countries = uniqueStrings(
      asArray(ent.ENTITY_ADDRESS).map((a) => cleanCountry(a.COUNTRY)),
    );

    const programs = uniqueStrings([
      ent.UN_LIST_TYPE,
      ent.REFERENCE_NUMBER,
    ]);

    records.push({
      list: 'UN_SC',
      sourceId: String(ent.DATAID || ent.REFERENCE_NUMBER || ''),
      entityType: 'entity',
      name,
      aliases: uniqueStrings(aliases),
      programs,
      countries,
      dobs: [],
      lastUpdated: String(dateGen),
    });
  }

  return records.filter((r) => r.sourceId && r.name);
}

/**
 * Parse UK HM Treasury OFSI Consolidated List CSV (`ConList.csv`).
 * Open Government Licence v3.0 (commercial use permitted with attribution).
 */
export function parseUkOfsiCsv(csvText, lastUpdated = new Date().toISOString()) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return [];

  let headerRowIdx = 0;
  for (let i = 0; i < Math.min(5, rows.length); i++) {
    const lower = rows[i].map((c) => c.toLowerCase());
    if (lower.includes('group id') || lower.includes('name 6')) {
      headerRowIdx = i;
      break;
    }
  }

  const header = rows[headerRowIdx].map((h) => h.toLowerCase());
  const idx = (name) => header.indexOf(name);

  const iGroupId = idx('group id');
  const iGroupType = idx('group type');
  const iAliasType = idx('alias type');
  const iRegime = idx('regime');
  const iDob = idx('dob');
  const iCountry = idx('country');
  const iNationality = idx('nationality');
  const iLastUpdated = idx('last updated');
  const nameCols = ['name 1', 'name 2', 'name 3', 'name 4', 'name 5', 'name 6']
    .map(idx)
    .filter((i) => i >= 0);

  const grouped = new Map();

  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const cols = rows[r];
    const groupId = iGroupId >= 0 ? cols[iGroupId] : `ofsi-${r}`;
    if (!groupId) continue;

    const parts = nameCols.map((c) => cols[c]).filter(Boolean);
    const fullName = parts.join(' ').trim();
    if (!fullName) continue;

    const aliasType = (iAliasType >= 0 ? cols[iAliasType] : '').toLowerCase();
    const isPrimary = !aliasType || aliasType.includes('primary');
    const groupType = (iGroupType >= 0 ? cols[iGroupType] : '').toLowerCase();
    const entityType = groupType === 'individual' ? 'individual' : 'entity';

    let rec = grouped.get(groupId);
    if (!rec) {
      rec = {
        list: 'UK_OFSI',
        sourceId: String(groupId),
        entityType,
        name: fullName,
        aliases: [],
        programs: [],
        countries: [],
        dobs: [],
        lastUpdated: (iLastUpdated >= 0 && cols[iLastUpdated]) || lastUpdated,
      };
      grouped.set(groupId, rec);
    } else if (isPrimary) {
      if (rec.name !== fullName) rec.aliases.push(rec.name);
      rec.name = fullName;
    } else if (fullName !== rec.name) {
      rec.aliases.push(fullName);
    }

    if (iRegime >= 0 && cols[iRegime]) rec.programs.push(cols[iRegime]);
    if (iCountry >= 0 && cols[iCountry]) rec.countries.push(cleanCountry(cols[iCountry]));
    if (iNationality >= 0 && cols[iNationality]) rec.countries.push(cleanCountry(cols[iNationality]));
    if (iDob >= 0 && cols[iDob]) rec.dobs.push(cols[iDob]);
  }

  return [...grouped.values()].map((rec) => ({
    ...rec,
    aliases: uniqueStrings(rec.aliases.filter((a) => a !== rec.name)),
    programs: uniqueStrings(rec.programs),
    countries: uniqueStrings(rec.countries),
    dobs: uniqueStrings(rec.dobs),
  }));
}
