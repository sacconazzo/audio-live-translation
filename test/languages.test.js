import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FREQUENT, LANGUAGES, languageName, matchLanguage } from '../public/languages.js';

describe('languages', () => {
  it('names are English and sorted by name', () => {
    assert.equal(languageName('it'), 'Italian');
    assert.equal(languageName('zh-Hans'), 'Simplified Chinese');
    assert.equal(languageName('xx'), 'xx', 'unknown codes pass through');
    const names = Object.values(LANGUAGES);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en')));
  });

  it('every frequent language is supported', () => {
    for (const code of FREQUENT) assert.ok(code in LANGUAGES, code);
  });

  it('matchLanguage prefers an exact match, then the base language', () => {
    assert.equal(matchLanguage('pt-PT'), 'pt-PT');
    assert.equal(matchLanguage('it-IT'), 'it');
    assert.equal(matchLanguage('en-GB'), 'en');
    assert.equal(matchLanguage('de'), 'de');
  });

  it('matchLanguage falls back to the first code sharing the base language', () => {
    assert.equal(matchLanguage('pt'), 'pt-BR');
    assert.equal(matchLanguage('pt-AO'), 'pt-BR');
    assert.equal(matchLanguage('zh-CN'), 'zh-Hans');
    assert.equal(matchLanguage('zh-TW'), 'zh-Hant');
    assert.equal(matchLanguage('nb-NO'), 'no');
  });

  it('matchLanguage falls back to English for unsupported or invalid tags', () => {
    assert.equal(matchLanguage('xx-XX'), 'en');
    assert.equal(matchLanguage(''), 'en');
    assert.equal(matchLanguage(undefined), 'en');
  });
});
