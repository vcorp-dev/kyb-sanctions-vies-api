import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeText, computeCompositeScore } from '../src/sanctions/normalize.js';
import {
  parseOfacSdnXml,
  parseUsCslCsv,
  parseUnConsolidatedXml,
  parseUkOfsiCsv,
} from '../src/sanctions/parsers.js';
import { SanctionsStore } from '../src/sanctions/store.js';
import { SanctionsMatcher } from '../src/sanctions/matcher.js';

describe('Public-domain sanctions normalizer, parsers & fuzzy matcher', () => {
  it('transliterates Cyrillic and diacritics cleanly to ASCII', () => {
    assert.equal(normalizeText('Сбербанк России'), 'sberbank rossii');
    assert.equal(normalizeText('Müller & Söhne GmbH'), 'muller sohne gmbh');
    assert.equal(normalizeText('Виктор Анатольевич Бут'), 'viktor anatolevich but');
  });

  it('scores exact, reordered, typo, and unrelated names with high precision/recall', () => {
    const exact = computeCompositeScore(normalizeText('Mahan Air'), normalizeText('Mahan Air'));
    const typo = computeCompositeScore(normalizeText('Mahan Ailines'), normalizeText('Mahan Airlines'));
    const reordered = computeCompositeScore(normalizeText('Bout, Viktor'), normalizeText('Viktor Bout'));
    const unrelated = computeCompositeScore(normalizeText('Stripe Payments Europe'), normalizeText('Lazarus Group'));

    assert.equal(exact, 1);
    assert.ok(typo >= 0.85, `Expected typo score >= 0.85, got ${typo}`);
    assert.ok(reordered >= 0.95, `Expected reordered score >= 0.95, got ${reordered}`);
    assert.ok(unrelated < 0.5, `Expected unrelated score < 0.5, got ${unrelated}`);
  });

  it('matches primary names, aliases, Cyrillic transliterations, and enforces DOB/country filters', () => {
    const store = new SanctionsStore(':memory:');
    store.seedFromFixturesIfEmpty();
    const matcher = new SanctionsMatcher(store);

    // 1. Alias match (Hidden Cobra -> Lazarus Group)
    const aliasHit = matcher.screen({ name: 'Hidden Cobra' });
    assert.equal(aliasHit.hit, true);
    assert.equal(aliasHit.matches[0].name, 'Lazarus Group');
    assert.equal(aliasHit.matches[0].isAlias, true);
    assert.equal(aliasHit.matches[0].provenance.list, 'OFAC_SDN');
    assert.equal(aliasHit.matches[0].provenance.sourceId, 'OFAC-29411');
    assert.equal(aliasHit.matches[0].provenance.program, 'DPRK3');

    // 2. Cyrillic query matching UK OFSI entry
    const cyrillicHit = matcher.screen({ name: 'Сбербанк России', country: 'RU' });
    assert.equal(cyrillicHit.hit, true);
    assert.equal(cyrillicHit.matches[0].provenance.list, 'UK_OFSI');

    // 3. DOB + country filter precision
    const dobMatch = matcher.screen({ name: 'Victor Bout', country: 'RU', dob: '1967' });
    assert.equal(dobMatch.hit, true);
    assert.equal(dobMatch.matches[0].provenance.sourceId, 'OFAC-7142');

    const dobMismatch = matcher.screen({ name: 'Victor Bout', country: 'RU', dob: '1999' });
    assert.equal(dobMismatch.hit, false);

    const countryMismatch = matcher.screen({ name: 'Victor Bout', country: 'US' });
    assert.equal(countryMismatch.hit, false);

    // 4. Clean corporate entity has zero false positives
    const clean = matcher.screen({ name: 'Nordic Cloud Infrastructure AB', country: 'SE' });
    assert.equal(clean.hit, false);
    assert.equal(clean.matchCount, 0);

    store.close();
  });

  it('parses official OFAC SDN XML, US CSL CSV, UN SC XML, and UK OFSI CSV formats', () => {
    const ofacXml = `<?xml version="1.0"?>
      <sdnList>
        <publshInformation><Publish_Date>12/29/2026</Publish_Date></publshInformation>
        <sdnEntry>
          <uid>1001</uid>
          <lastName>ACME SANCTIONED CORP</lastName>
          <sdnType>Entity</sdnType>
          <programList><program>IRAN</program></programList>
          <akaList><aka><lastName>ACME TRADING</lastName></aka></akaList>
          <addressList><address><country>IR</country></address></addressList>
        </sdnEntry>
      </sdnList>`;
    const ofacRecs = parseOfacSdnXml(ofacXml);
    assert.equal(ofacRecs.length, 1);
    assert.equal(ofacRecs[0].list, 'OFAC_SDN');
    assert.equal(ofacRecs[0].sourceId, '1001');
    assert.deepEqual(ofacRecs[0].aliases, ['ACME TRADING']);

    const cslCsv = `id,source,entity_number,type,programs,name,alt_names,country,dates_of_birth
CSL-9,Entity List,99,Entity,EL,"Sample Export Ltd","Sample Exp;SEL",CN,`;
    const cslRecs = parseUsCslCsv(cslCsv, '2026-12-29');
    assert.equal(cslRecs.length, 1);
    assert.equal(cslRecs[0].list, 'US_CSL');
    assert.deepEqual(cslRecs[0].aliases, ['Sample Exp', 'SEL']);

    const unXml = `<?xml version="1.0"?>
      <CONSOLIDATED_LIST dateGenerated="2026-12-29">
        <INDIVIDUALS>
          <INDIVIDUAL>
            <DATAID>555</DATAID>
            <FIRST_NAME>JOHN</FIRST_NAME>
            <SECOND_NAME>DOE</SECOND_NAME>
            <UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE>
            <REFERENCE_NUMBER>QDi.001</REFERENCE_NUMBER>
            <INDIVIDUAL_ALIAS><ALIAS_NAME>JONNY DOE</ALIAS_NAME></INDIVIDUAL_ALIAS>
            <INDIVIDUAL_DATE_OF_BIRTH><YEAR>1975</YEAR></INDIVIDUAL_DATE_OF_BIRTH>
          </INDIVIDUAL>
        </INDIVIDUALS>
      </CONSOLIDATED_LIST>`;
    const unRecs = parseUnConsolidatedXml(unXml);
    assert.equal(unRecs.length, 1);
    assert.equal(unRecs[0].list, 'UN_SC');
    assert.equal(unRecs[0].name, 'JOHN DOE');
    assert.deepEqual(unRecs[0].aliases, ['JONNY DOE']);

    const ofsiCsv = `Last Updated,29/12/2026
Name 6,Name 1,Group Type,Alias Type,Regime,DOB,Country,Group ID,Last Updated
IVANOV,ALEXEY,Individual,Primary name,Russia,01/02/1970,RU,8888,29/12/2026
IVANOV,ALEKSEI,Individual,AKA,Russia,01/02/1970,RU,8888,29/12/2026`;
    const ofsiRecs = parseUkOfsiCsv(ofsiCsv);
    assert.equal(ofsiRecs.length, 1);
    assert.equal(ofsiRecs[0].list, 'UK_OFSI');
    assert.equal(ofsiRecs[0].sourceId, '8888');
    assert.equal(ofsiRecs[0].aliases.length, 1);
  });
});
