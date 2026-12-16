/* Tests for the browser-side CSV, store and predictor.
 *
 *   node tests/test_web.js
 *   node tests/test_web.js --emit DIR    write export CSVs for the bridge test
 *
 * The modules are loaded into a vm context with a localStorage stub, so they are
 * exercised exactly as the page loads them — no build step, no DOM.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB_JS = path.join(__dirname, '..', 'web', 'js');
const FILES = ['csv.js', 'store.js', 'predict.js'];

/* ── harness ──────────────────────────────────────────────────────────────── */

function makeLocalStorage(seed) {
  const data = new Map(seed || []);
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    key: (i) => Array.from(data.keys())[i] || null,
    get length() { return data.size; },
    _data: data
  };
}

/* A fresh page load sharing the given storage — this is how "does it survive a
 * refresh?" gets tested. */
const QUIET_CONSOLE = { log() {}, warn() {}, error() {} };

function boot(localStorage, options) {
  const opts = options || {};
  const win = {
    localStorage: localStorage || makeLocalStorage(),
    console: opts.quiet ? QUIET_CONSOLE : console
  };
  win.window = win;
  const context = vm.createContext(win);
  for (const name of FILES) {
    const file = path.join(WEB_JS, name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  return win.Sillage;
}

const PERFUME = {
  brand: 'Dior',
  name: 'Sauvage',
  perfume_type: 'Woody',
  perfume_medium: 'Spray Perfume (EDT)',
  top_notes: ['bergamot', 'pink pepper'],
  middle_notes: ['lavender'],
  base_notes: ['ambroxan']
};

function withPerfume(overrides) {
  return Object.assign({}, PERFUME, overrides || {});
}

/* Values built inside the vm realm have their own Array/Object prototypes, so
 * deepStrictEqual would reject them as "same structure but not reference-equal".
 * Normalising through JSON compares what we actually care about. */
function eq(actual, expected, label) {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected, label);
}

function throws(fn, label) {
  try {
    fn();
  } catch (err) {
    assert.strictEqual(err.name, 'ValidationError', `${label}: wrong error ${err.name}: ${err.message}`);
    return;
  }
  assert.fail(`${label} should have been refused`);
}

/* ── csv ──────────────────────────────────────────────────────────────────── */

const tests = {};

tests['editing a perfume keeps its id, date, ratings and pairs'] = () => {
  const { Store } = boot();
  const a = Store.logPerfume({ brand: 'Dior', name: 'Sauvag', top_notes: ['bergamot'] });
  const b = Store.logPerfume({ brand: 'Chanel', name: 'Bleu', top_notes: ['grapefruit'] });
  Store.logRating({ perfumeId: a.perfume_id, rating: 4.5 });
  Store.logCombination(a.perfume_id, b.perfume_id);
  const edited = Store.updatePerfume(a.perfume_id, {
    brand: 'Dior', name: 'Sauvage', perfume_type: ['Woody', 'Spicy'],
    top_notes: ['bergamot', 'pepper']
  });
  assert.strictEqual(edited.perfume_id, a.perfume_id);
  assert.strictEqual(edited.logged_at, a.logged_at);
  eq(Store.perfumes().map((p) => p.name), ['Sauvage', 'Bleu']);
  eq(Store.perfumesById()[a.perfume_id].top_notes, ['bergamot', 'pepper']);
  assert.strictEqual(Store.currentRatings(Store.SUBJECT_PERFUME)[a.perfume_id].rating, 4.5);
  assert.strictEqual(Store.combinations().length, 1);
  throws(() => Store.updatePerfume(99, { name: 'x', top_notes: ['a'] }), 'unknown id');
};

tests['brands are distinct, case-insensitive, most-used first'] = () => {
  const { Store } = boot();
  eq(Store.brands(), []);
  Store.logPerfume({ brand: 'Chanel', name: 'Bleu', top_notes: ['grapefruit'] });
  Store.logPerfume({ brand: 'dior', name: 'Sauvage', top_notes: ['bergamot'] });
  Store.logPerfume({ brand: ' Dior ', name: 'Fahrenheit', top_notes: ['violet'] });
  Store.logPerfume({ brand: '', name: 'Mystery', top_notes: ['musk'] });
  Store.logPerfume({ brand: 'Byredo', name: 'Gypsy Water', top_notes: ['juniper'] });
  eq(Store.brands(), ['Dior', 'Byredo', 'Chanel']);
};

tests['storage key is fixed; the freshest older copy wins, not the highest version'] = () => {
  const copy = (name, at) => JSON.stringify({
    schema_version: 11,
    perfumes: [{ perfume_id: 1, brand: 'B', name, perfume_type: '', perfume_medium: '',
      perfume_strength: '', top_notes: ['musk'], middle_notes: [], base_notes: [],
      comment: '', logged_at: at }],
    combinations: [], ratings: [], predictions: [], preferences: []
  });
  /* v11 was written later (a stale tab) than v12. */
  const storage = makeLocalStorage([
    ['sillage.log.v12', copy('Older', '2026-12-16T10:00:00')],
    ['sillage.log.v11', copy('Saved later in a stale tab', '2026-12-17T01:00:00')]
  ]);
  const { Store } = boot(storage, { quiet: true });
  eq(Store.perfumes().map((p) => p.name), ['Saved later in a stale tab']);
  assert.strictEqual(Store.STORAGE_KEY, 'sillage.log');
  assert.ok(storage.getItem('sillage.log'), 'saved under the fixed key');
  eq(Store.olderCopies().map((c) => c.key), ['sillage.log.v11', 'sillage.log.v12']);
  /* Both old keys are left alone. */
  assert.ok(storage.getItem('sillage.log.v12') && storage.getItem('sillage.log.v11'));
  const files = Store.exportOlderCopy('sillage.log.v12');
  const perfumes = files.find((f) => f.table === 'perfumes');
  assert.strictEqual(perfumes.name, 'v12-perfumes.csv');
  assert.ok(perfumes.text.includes('Older'));
  assert.ok(!perfumes.text.includes('perfume_strength'));
};

tests['perfume_strength and comment are gone; old files still import'] = () => {
  const { Store } = boot();
  const p = Store.logPerfume(withPerfume({ perfume_strength: 'Strong', comment: 'hi' }));
  assert.ok(!('perfume_strength' in p) && !('comment' in p));
  const header = Store.exportFiles().find((f) => f.table === 'perfumes').text.split('\r\n')[0];
  eq(header.split(','), ['perfume_id', 'brand', 'name', 'perfume_type', 'perfume_medium',
    'top_notes', 'middle_notes', 'base_notes', 'logged_at']);

  /* An old backup with both columns still imports; filled-in values are counted. */
  const old = 'perfume_id,brand,name,perfume_type,perfume_medium,perfume_strength,' +
    'top_notes,middle_notes,base_notes,comment,logged_at\r\n' +
    '1,Dior,Sauvage,,,Strong,bergamot,,,lovely,2026-01-01T00:00:00\r\n' +
    '2,Chanel,Bleu,,,,grapefruit,,,,2026-01-02T00:00:00\r\n';
  const report = Store.prepareImport([{ name: 'perfumes.csv', text: old }]);
  assert.strictEqual(report.rejected, 0);
  assert.strictEqual(report.accepted, 2);
  assert.strictEqual(report.retired, 2);
  assert.ok(!('comment' in report.staged.perfumes[0]));
};

tests['perfume ids are codes: brand prefix + base-36 counter, fixed once given'] = () => {
  const { Store } = boot();
  assert.strictEqual(Store.codePrefix('Bellavita'), 'BEL');
  assert.strictEqual(Store.codePrefix('Hermès'), 'HER');
  assert.strictEqual(Store.codePrefix('YS'), 'YSX');
  assert.strictEqual(Store.codePrefix(''), 'XXX');
  assert.strictEqual(Store.nextCode('Bellavita', ['BEL-09']), 'BEL-0A');
  assert.strictEqual(Store.nextCode('Bellavita', ['BEL-0Z']), 'BEL-10');
  assert.strictEqual(Store.nextCode('Bellavita', ['BEL-ZZ']), 'BEL-100');
  assert.strictEqual(Store.nextCode('Bella Freud', ['BEL-03']), 'BEL-04');

  const a = Store.logPerfume(withPerfume({ brand: 'Bellavita', name: 'CEO Man' }));
  const b = Store.logPerfume(withPerfume({ brand: 'moody', name: 'Amber Oudh' }));
  const c = Store.logPerfume(withPerfume({ brand: 'Bellavita', name: 'Klub Man' }));
  eq([a, b, c].map((p) => p.perfume_id), ['BEL-01', 'MOO-01', 'BEL-02']);
  Store.logRating({ perfumeId: 'bel-01', rating: 4 });          /* case doesn't matter */
  assert.strictEqual(Store.currentRatings(Store.SUBJECT_PERFUME)['BEL-01'].rating, 4);
  /* Editing — even the brand — keeps the id, so the rating stays attached. */
  const edited = Store.updatePerfume('BEL-01', withPerfume({ brand: 'Bella Vita', name: 'CEO Man' }));
  assert.strictEqual(edited.perfume_id, 'BEL-01');
  assert.strictEqual(Store.currentRatings(Store.SUBJECT_PERFUME)['BEL-01'].rating, 4);
  Store.deletePerfume('BEL-02');
  eq(Store.perfumes().map((p) => p.perfume_id), ['BEL-01', 'MOO-01']);
};

tests['perfume ids: numeric ids in an older log and old backups become codes, references follow'] = () => {
  const perfume = (id, brand, name, extra) => Object.assign({
    perfume_id: id, brand, name, perfume_type: '', perfume_medium: '',
    top_notes: ['musk'], middle_notes: [], base_notes: [], logged_at: '2026-01-0' + id + 'T00:00:00'
  }, extra || {});
  const storage = makeLocalStorage([['sillage.log', JSON.stringify({
    schema_version: 15,
    perfumes: [perfume(2, 'moody', 'Amber Oudh', { perfume_code: 'MOO-01' }),
      perfume(1, 'Bellavita', 'CEO Man', { perfume_code: 'BEL-01' }),
      perfume(3, 'Bellavita', 'Klub Man')],
    combinations: [{ combination_id: 1, perfume_id_a: 2, perfume_id_b: 3, applied_first: 'a',
      comment: '', created_at: '2026-01-04T00:00:00' }],
    ratings: [
      { rating_id: 1, subject_type: 'perfume', subject_id: 1, rating: 4.5, context: '', rated_at: '2026-01-05T00:00:00' },
      { rating_id: 2, subject_type: 'combination', subject_id: 1, rating: 4, context: '', rated_at: '2026-01-06T00:00:00' }],
    predictions: [{ prediction_id: 1, subject_type: 'perfume', subject_id: 2, value: 3.9, interval_low: null,
      interval_high: null, model_version: 'x', spec_hash: '', predicted_at: '2026-01-02T00:00:00' }],
    preferences: []
  })]]);
  const { Store } = boot(storage, { quiet: true });
  eq(Store.perfumes().map((p) => p.perfume_id), ['MOO-01', 'BEL-01', 'BEL-02']);
  assert.ok(!('perfume_code' in Store.perfumes()[0]));
  eq(Store.trainingSet().map((t) => [t.perfume.name, t.rating]), [['CEO Man', 4.5]]);
  assert.strictEqual(Store.latestPredictions(Store.SUBJECT_PERFUME)['MOO-01'].value, 3.9);
  const combo = Store.combinations()[0];
  eq([combo.combination_id, combo.perfume_id_a, combo.perfume_id_b], [1, 'BEL-02', 'MOO-01']);
  /* Amber Oudh went on first; that survives the reorder. */
  assert.strictEqual(combo.applied_first === 'a' ? combo.perfume_id_a : combo.perfume_id_b, 'MOO-01');
  assert.strictEqual(JSON.parse(storage.getItem('sillage.log')).schema_version, 17);

  /* A numeric-id backup CSV imports the same way. */
  const old = 'perfume_id,brand,name,perfume_type,perfume_medium,top_notes,middle_notes,base_notes,logged_at\r\n' +
    '1,Bellavita,CEO Man,,,lemon,,,2026-01-01T00:00:00\r\n' +
    '2,Bellavita,Klub Man,,,lemon,,,2026-01-02T00:00:00\r\n';
  const ratings = 'rating_id,subject_type,subject_id,rating,context,rated_at\r\n' +
    '1,perfume,2,5,,2026-01-03T00:00:00\r\n';
  const report = Store.prepareImport([{ name: 'p.csv', text: old }, { name: 'r.csv', text: ratings }]);
  assert.strictEqual(report.rejected, 0);
  eq(report.staged.perfumes.map((p) => p.perfume_id), ['BEL-01', 'BEL-02']);
  assert.strictEqual(report.staged.ratings[0].subject_id, 'BEL-02');
};

tests['csv survives quotes, commas and newlines'] = () => {
  const { Csv } = boot();
  const fields = ['a', 'b', 'c'];
  const rows = [{ a: 'Marc "B683"', b: 'Ganymede, the moon', c: 'two\nlines' }];
  const text = Csv.toCsv(fields, rows);
  const parsed = Csv.parseObjects(text);
  eq(parsed.header, fields);
  eq(parsed.rows, rows);
};

tests['csv strips a BOM and accepts LF or CRLF'] = () => {
  const { Csv } = boot();
  const lf = Csv.parseObjects('﻿a,b\n1,2\n');
  const crlf = Csv.parseObjects('a,b\r\n1,2\r\n');
  eq(lf.rows, [{ a: '1', b: '2' }]);
  eq(crlf.rows, [{ a: '1', b: '2' }]);
};

tests['csv skips blank lines'] = () => {
  const { Csv } = boot();
  assert.strictEqual(Csv.parseObjects('a,b\n1,2\n\n\n3,4\n').rows.length, 2);
};

/* ── store: writes and validation ─────────────────────────────────────────── */

tests['perfume round trip keeps notes and casing'] = () => {
  const { Store } = boot();
  const saved = Store.logPerfume(withPerfume({ top_notes: ['Black Pepper', 'black pepper', ' Yuzu '] }));
  assert.strictEqual(saved.perfume_id, 'DIO-01');
  assert.ok(saved.logged_at, 'logged_at should be stamped');
  eq(Store.perfumes()[0].top_notes, ['Black Pepper', 'Yuzu']);
};

tests['invalid records are refused'] = () => {
  const { Store } = boot();
  const p = Store.logPerfume(withPerfume());
  throws(() => Store.logPerfume(withPerfume({ top_notes: [], middle_notes: [], base_notes: [] })), 'no notes');
  throws(() => Store.logPerfume(withPerfume({ top_notes: ['bergamot; lemon'] })), 'separator in a note');
  throws(() => Store.logRating({ perfumeId: p.perfume_id, rating: 6 }), 'rating above range');
  throws(() => Store.logRating({ perfumeId: p.perfume_id, rating: 0 }), 'rating below range');
  throws(() => Store.logRating({ perfumeId: p.perfume_id, rating: 4.3 }), 'off-step rating');
  throws(() => Store.logRating({ perfumeId: p.perfume_id, rating: 'great' }), 'non-numeric rating');
  throws(() => Store.logRating({ perfumeId: 99, rating: 4 }), 'orphan rating');
  throws(() => Store.logRating({ rating: 4 }), 'no subject');
  assert.strictEqual(Store.perfumes().length, 1);
  assert.strictEqual(Store.ratingEvents().length, 0);
};

tests['ids are max plus one, not length plus one'] = () => {
  const { Store } = boot();
  Store.logPerfume(withPerfume({ name: 'A' }));
  Store.logPerfume(withPerfume({ name: 'B' }));
  Store.logPerfume(withPerfume({ name: 'C' }));

  /* Restore a backup with the middle row missing — the situation where the legacy
   * length+1 scheme reissued an id and attached new ratings to the wrong perfume. */
  const exported = Store.exportFiles()[0].text;
  const lines = exported.split('\r\n').filter((line) => !/^DIO-02,/.test(line));
  const report = Store.prepareImport([{ name: 'perfumes.csv', text: lines.join('\r\n') }]);
  assert.strictEqual(report.tables.perfumes.accepted, 2);
  Store.applyImport(report);

  assert.strictEqual(Store.logPerfume(withPerfume({ name: 'D' })).perfume_id, 'DIO-04');
};

/* ── store: the predictions/ratings separation ────────────────────────────── */

tests['training set never contains predictions'] = () => {
  const { Store } = boot();
  const rated = Store.logPerfume(withPerfume({ name: 'Rated' }));
  const unrated = Store.logPerfume(withPerfume({ name: 'Unrated' }));
  Store.logRating({ perfumeId: rated.perfume_id, rating: 4.5 });
  Store.logPrediction({ subjectId: unrated.perfume_id, value: 4.9, modelVersion: 'x' });
  Store.logPrediction({ subjectId: rated.perfume_id, value: 2.0, modelVersion: 'x' });

  eq(
    Store.trainingSet().map((t) => [t.perfume.name, t.rating]),
    [['Rated', 4.5]]
  );
  eq(Store.unrated().map((p) => p.name), ['Unrated']);
  assert.strictEqual(Store.predictions().length, 2);
};

tests['re-rating appends and the latest wins'] = () => {
  const { Store } = boot();
  const p = Store.logPerfume(withPerfume());
  Store.logRating({ perfumeId: p.perfume_id, rating: 3.0, ratedAt: '2026-01-01T10:00:00' });
  Store.logRating({ perfumeId: p.perfume_id, rating: 4.5, ratedAt: '2026-06-01T10:00:00' });
  assert.strictEqual(Store.ratingEvents().length, 2, 'history must survive');
  assert.strictEqual(Store.currentRatings()[p.perfume_id].rating, 4.5);
  eq(Store.trainingSet().map((t) => t.rating), [4.5]);
};

/* ── store: persistence ───────────────────────────────────────────────────── */

tests['the log survives a page reload'] = () => {
  const storage = makeLocalStorage();
  const first = boot(storage);
  const p = first.Store.logPerfume(withPerfume({ name: 'Persisted' }));
  first.Store.logRating({ perfumeId: p.perfume_id, rating: 4.0 });

  const second = boot(storage); // fresh "page load", same browser storage
  eq(second.Store.perfumes().map((x) => x.name), ['Persisted']);
  eq(second.Store.trainingSet().map((t) => t.rating), [4.0]);
};

tests['a log from another schema version is ignored, not misread'] = () => {
  const storage = makeLocalStorage([['sillage.log.v1', JSON.stringify({
    schema_version: 99, perfumes: [{ perfume_id: 1, name: 'Future' }]
  })]]);
  const { Store } = boot(storage, { quiet: true });
  eq(Store.perfumes(), []);
};

tests['corrupt storage does not break the page'] = () => {
  const storage = makeLocalStorage([['sillage.log.v1', '{not json']]);
  const { Store } = boot(storage, { quiet: true });
  eq(Store.perfumes(), []);
};

/* ── store: combinations ──────────────────────────────────────────────────── */

function pair(Store) {
  return [
    Store.logPerfume(withPerfume({ name: 'Sauvage' })),
    Store.logPerfume(withPerfume({ brand: 'Chanel', name: 'Bleu' }))
  ];
}

tests['combination members are canonically ordered'] = () => {
  const { Store } = boot();
  const [a, b] = pair(Store);
  /* Members are stored in id order (CHA-01 before DIO-01) whatever the call order,
   * and applied_first follows the perfume, not the position. */
  const combo = Store.logCombination(b.perfume_id, a.perfume_id, 'a');
  eq([combo.perfume_id_a, combo.perfume_id_b], [a.perfume_id, b.perfume_id].sort());
  const again = Store.logCombination(a.perfume_id, b.perfume_id, 'b');
  assert.strictEqual(again.combination_id, combo.combination_id, 'same pair, same order: one record');
  assert.strictEqual(combo.applied_first === 'a' ? combo.perfume_id_a : combo.perfume_id_b, b.perfume_id,
    'order must follow the swap');
};

tests['re-logging a pair reuses its id'] = () => {
  const { Store } = boot();
  const [a, b] = pair(Store);
  const first = Store.logCombination(a.perfume_id, b.perfume_id, 'b');
  const again = Store.logCombination(b.perfume_id, a.perfume_id, 'a');
  assert.strictEqual(again.combination_id, first.combination_id);
  assert.strictEqual(Store.combinations().length, 1);
};

tests['pair ratings stay out of the single-perfume training set'] = () => {
  const { Store } = boot();
  const [a, b] = pair(Store);
  const combo = Store.logCombination(a.perfume_id, b.perfume_id, 'b');
  Store.logRating({ perfumeId: a.perfume_id, rating: 4.0 });
  Store.logRating({ combinationId: combo.combination_id, rating: 2.5 });

  eq(Store.trainingSet().map((t) => t.rating), [4.0]);
  const pairs = Store.pairTrainingSet();
  assert.strictEqual(pairs.length, 1);
  assert.strictEqual(pairs[0].rating, 2.5);
  eq([pairs[0].a.name, pairs[0].b.name].sort(), ['Bleu', 'Sauvage']);
  assert.strictEqual(Store.summary().mean_rating, 4.0, 'pair ratings must not move this');
};

tests['invalid combinations are refused'] = () => {
  const { Store } = boot();
  const [a, b] = pair(Store);
  throws(() => Store.logCombination(a.perfume_id, a.perfume_id), 'self-layering');
  throws(() => Store.logCombination(a.perfume_id, 99), 'unknown member');
  throws(() => Store.logCombination(a.perfume_id, b.perfume_id, 'first'), 'bad applied_first');
  assert.strictEqual(Store.combinations().length, 0);
};

/* ── store: grouping ──────────────────────────────────────────────────────── */

tests['group key merges concentrations but not flankers'] = () => {
  const { Store } = boot();
  assert.strictEqual(
    Store.groupKey('Chanel', 'Bleu de Chanel EDT'),
    Store.groupKey('Chanel', 'Bleu de Chanel EDP')
  );
  assert.strictEqual(
    Store.groupKey('Chanel', 'Bleu de Chanel Parfum'),
    Store.groupKey('Chanel', 'bleu  de   chanel!')
  );
  assert.notStrictEqual(Store.groupKey('Dior', 'Sauvage'), Store.groupKey('Dior', 'Sauvage Intense'));
  assert.notStrictEqual(Store.groupKey('Dior', 'Sauvage'), Store.groupKey('Guerlain', 'Sauvage'));
};

/* ── store: export and import ─────────────────────────────────────────────── */

tests['export writes all five files even when empty'] = () => {
  const { Store } = boot();
  Store.logPerfume(withPerfume());
  const files = Store.exportFiles();
  eq(
    files.map((f) => f.name),
    ['perfumes.csv', 'combinations.csv', 'ratings.csv', 'predictions.csv',
      'preferences.csv']
  );
  files.forEach((f) => assert.ok(f.text.split('\r\n')[0].length, `${f.name} needs a header`));
};

tests['deleting a perfume cascades to its ratings, predictions and pairs'] = () => {
  const { Store } = boot();
  const [a, b] = pair(Store);
  const c = Store.logPerfume(withPerfume({ brand: 'Other', name: 'Keeper' }));
  const combo = Store.logCombination(a.perfume_id, b.perfume_id, 'a');
  const kept = Store.logCombination(b.perfume_id, c.perfume_id, '');
  Store.logRating({ perfumeId: a.perfume_id, rating: 4.5 });
  Store.logRating({ perfumeId: b.perfume_id, rating: 3.0 });
  Store.logRating({ combinationId: combo.combination_id, rating: 4.0 });
  Store.logRating({ combinationId: kept.combination_id, rating: 2.5 });
  Store.logPrediction({ subjectId: a.perfume_id, value: 4.2, modelVersion: 'x' });
  Store.logPrediction({ subjectType: 'combination', subjectId: combo.combination_id, value: 3.9, modelVersion: 'x' });

  eq(Store.deletionImpact(a.perfume_id), { pairs: 1, ratings: 1 });
  const removed = Store.deletePerfume(a.perfume_id);
  eq(removed, { perfumes: 1, combinations: 1, ratings: 2, predictions: 2 });

  eq(Store.perfumes().map((p) => p.perfume_id), [b.perfume_id, c.perfume_id]);
  eq(Store.combinations().map((x) => x.combination_id), [kept.combination_id]);
  /* Nothing left pointing at the deleted perfume or pair. */
  assert.ok(Store.ratingEvents().every((r) => !(r.subject_type === 'perfume' && r.subject_id === a.perfume_id)));
  assert.ok(Store.ratingEvents().every((r) => !(r.subject_type === 'combination' && r.subject_id === combo.combination_id)));
  assert.strictEqual(Store.predictions().length, 0);
  eq(Store.trainingSet().map((t) => t.rating), [3.0]);
  eq(Store.pairTrainingSet().map((t) => t.rating), [2.5]);
  /* And the export still imports cleanly, i.e. no orphans. */
  const report = boot().Store.prepareImport(Store.exportFiles());
  assert.strictEqual(report.rejected, 0, JSON.stringify(report.tables));
};

tests['deleting a pair leaves its perfumes alone'] = () => {
  const { Store } = boot();
  const [a, b] = pair(Store);
  const combo = Store.logCombination(a.perfume_id, b.perfume_id, '');
  Store.logRating({ combinationId: combo.combination_id, rating: 4.0 });
  eq(Store.deleteCombination(combo.combination_id), { combinations: 1, ratings: 1, predictions: 0 });
  assert.strictEqual(Store.combinations().length, 0);
  assert.strictEqual(Store.perfumes().length, 2);
  assert.throws(() => Store.deleteCombination(combo.combination_id));
};

tests['a snapshot undoes a delete exactly, and survives a reload'] = () => {
  const storage = makeLocalStorage();
  const { Store } = boot(storage);
  const [a, b] = pair(Store);
  Store.logCombination(a.perfume_id, b.perfume_id, 'b');
  Store.logRating({ perfumeId: a.perfume_id, rating: 4.5 });
  const before = Store.summary();
  const snap = Store.snapshot();
  Store.deletePerfume(a.perfume_id);
  assert.notDeepStrictEqual(Store.summary(), before);
  Store.restoreSnapshot(snap);
  eq(Store.summary(), JSON.parse(JSON.stringify(before)));
  eq(boot(storage).Store.summary(), JSON.parse(JSON.stringify(before)));
};

tests['export and import round trip is lossless'] = () => {
  const { Store } = boot();
  const [a, b] = pair(Store);
  const combo = Store.logCombination(a.perfume_id, b.perfume_id, 'b');
  Store.logRating({ perfumeId: a.perfume_id, rating: 4.5, context: 'hot afternoon' });
  Store.logRating({ perfumeId: b.perfume_id, rating: 3.0 });
  Store.logRating({ combinationId: combo.combination_id, rating: 4.0 });
  Store.logPrediction({ subjectId: a.perfume_id, value: 4.2, modelVersion: 'ridge-v1' });
  const before = Store.summary();

  const files = Store.exportFiles();
  const fresh = boot().Store;
  const report = fresh.prepareImport(files);
  assert.strictEqual(report.rejected, 0, JSON.stringify(report.tables));
  fresh.applyImport(report);

  const after = fresh.summary();
  ['perfumes', 'rated', 'rating_events', 'combinations', 'rated_combinations',
    'predictions_logged', 'mean_rating', 'distinct_notes'].forEach((key) => {
    assert.strictEqual(after[key], before[key], `${key} changed across the round trip`);
  });
  assert.strictEqual(fresh.ratingEvents()[0].context, 'hot afternoon');
  /* b (Bleu) went on first; members are stored in id order, so check by id. */
  const c = fresh.pairTrainingSet()[0].combination;
  assert.strictEqual(c.applied_first === 'a' ? c.perfume_id_a : c.perfume_id_b, b.perfume_id);
};

tests['files are identified by header, not name'] = () => {
  const { Store } = boot();
  Store.logPerfume(withPerfume());
  const perfumes = Store.exportFiles()[0];
  const report = Store.prepareImport([{ name: 'perfumes (1).csv', text: perfumes.text }]);
  assert.strictEqual(report.tables.perfumes.accepted, 1);
  eq(report.unrecognised, []);
};

tests['unrelated csvs are reported, not imported'] = () => {
  const { Store } = boot();
  const report = Store.prepareImport([{ name: 'shopping.csv', text: 'item,qty\nmilk,2\n' }]);
  eq(report.unrecognised, ['shopping.csv']);
  assert.strictEqual(report.accepted, 0);
};

tests['orphan and duplicate rows are rejected individually'] = () => {
  const { Store } = boot();
  const perfumes = 'perfume_id,brand,name,perfume_type,perfume_medium,perfume_strength,' +
    'top_notes,middle_notes,base_notes,comment,logged_at\r\n' +
    '1,Dior,Sauvage,Woody,,,bergamot,,,,2026-01-01T00:00:00\r\n' +
    '1,Dior,Clash,Woody,,,lemon,,,,2026-01-01T00:00:00\r\n' +
    '2,Nobody,Nothing,,,,,,,,\r\n';
  const ratings = 'rating_id,subject_type,subject_id,rating,context,rated_at\r\n' +
    '1,perfume,1,4.5,,2026-01-02T00:00:00\r\n' +
    '2,perfume,99,5,,2026-01-03T00:00:00\r\n';

  const report = Store.prepareImport([
    { name: 'perfumes.csv', text: perfumes },
    { name: 'ratings.csv', text: ratings }
  ]);
  assert.strictEqual(report.tables.perfumes.accepted, 1);
  assert.strictEqual(report.tables.perfumes.rejected.length, 2);
  assert.ok(report.tables.perfumes.rejected.some((r) => /duplicate perfume_id/.test(r)));
  assert.strictEqual(report.tables.ratings.accepted, 1);
  assert.ok(/99/.test(report.tables.ratings.rejected[0]));
};

tests['a rejected import leaves the existing log untouched'] = () => {
  const { Store } = boot();
  Store.logPerfume(withPerfume({ name: 'Mine' }));
  const report = Store.prepareImport([{ name: 'shopping.csv', text: 'item,qty\nmilk,2\n' }]);
  assert.strictEqual(report.accepted, 0);
  eq(Store.perfumes().map((p) => p.name), ['Mine']);
};

/* ── store: declared preferences ──────────────────────────────────────────── */

tests['palette round trip'] = () => {
  const { Store } = boot();
  Store.logPreference('family', 'citrus', 1.0);
  Store.logPreference('family', 'animalic', -1.0);
  Store.logPreference('note', 'Vetiver', 0.5);
  Store.logPreference('medium', 'Spray Perfume (EDP)', 1.0);
  Store.logPreference('axis', 'powdery', -0.5);

  const palette = Store.palette();
  eq(palette.family, { citrus: 1.0, animalic: -1.0 });
  eq(palette.note, { Vetiver: 0.5 });
  eq(palette.medium, { 'Spray Perfume (EDP)': 1.0 });
  eq(palette.axis, { powdery: -0.5 });
  assert.ok(Store.hasPalette());
};

tests['declared preferences never reach the training set'] = () => {
  const { Store } = boot();
  const p = Store.logPerfume(withPerfume());
  Store.logPreference('family', 'citrus', 1.0);
  Store.logPreference('note', 'bergamot', 1.0);
  eq(Store.trainingSet(), []);

  Store.logRating({ perfumeId: p.perfume_id, rating: 4.0 });
  eq(Store.trainingSet().map((t) => t.rating), [4.0]);
  assert.strictEqual(Store.summary().mean_rating, 4.0, 'declarations must not move this');
};

tests['redeclaring appends and the latest wins'] = () => {
  const { Store } = boot();
  Store.logPreference('family', 'woody', 0.5, '2026-01-01T00:00:00');
  Store.logPreference('family', 'woody', -1.0, '2026-06-01T00:00:00');
  eq(Store.palette().family, { woody: -1.0 });
  assert.strictEqual(Store.preferenceEvents().length, 2, 'history must survive');
};

tests['a retraction leaves the palette empty but stays on disk'] = () => {
  const { Store } = boot();
  Store.logPreference('family', 'gourmand', 1.0, '2026-01-01T00:00:00');
  Store.logPreference('family', 'gourmand', 0.0, '2026-02-01T00:00:00');
  eq(Store.palette(), {});
  assert.ok(!Store.hasPalette());
  eq(Store.palette(true).family, { gourmand: 0.0 });
  assert.strictEqual(Store.preferenceEvents().length, 2);
};

tests['invalid preferences are refused'] = () => {
  const { Store } = boot();
  throws(() => Store.logPreference('vibe', 'citrus', 1.0), 'unknown scope');
  throws(() => Store.logPreference('family', 'petrichor', 1.0), 'unknown family');
  throws(() => Store.logPreference('axis', 'loud', 1.0), 'unknown axis');
  throws(() => Store.logPreference('note', '   ', 1.0), 'empty key');
  throws(() => Store.logPreference('family', 'citrus', 2.0), 'weight above range');
  /* 4.5 is a plausible rating, which is the confusion the signed scale prevents. */
  throws(() => Store.logPreference('family', 'citrus', 4.5), 'rating-shaped weight');
  throws(() => Store.logPreference('family', 'citrus', 'lots'), 'non-numeric weight');
  eq(Store.preferenceEvents(), []);
};

tests['setPalette skips no-op writes'] = () => {
  const { Store } = boot();
  Store.logPreference('family', 'citrus', 1.0);
  /* Unchanged value, and a zero for something never declared: neither is a change. */
  const written = Store.setPalette([
    { scope: 'family', key: 'citrus', weight: 1.0 },
    { scope: 'family', key: 'woody', weight: 0.0 },
    { scope: 'family', key: 'amber', weight: -0.5 }
  ]);
  assert.strictEqual(written.length, 1);
  eq(Store.palette().family, { citrus: 1.0, amber: -0.5 });
  assert.strictEqual(Store.preferenceEvents().length, 2);
};

tests['a v1 log in localStorage is upgraded, not discarded'] = () => {
  const storage = makeLocalStorage([['sillage.log.v1', JSON.stringify({
    schema_version: 1,
    perfumes: [{
      perfume_id: 1, brand: 'Dior', name: 'Sauvage', perfume_type: 'Woody',
      perfume_medium: '', perfume_strength: '', top_notes: ['bergamot'],
      middle_notes: [], base_notes: [], comment: '', logged_at: '2026-01-01T00:00:00'
    }],
    combinations: [],
    ratings: [{
      rating_id: 1, subject_type: 'perfume', subject_id: 1, rating: 4.5,
      context: '', rated_at: '2026-01-02T00:00:00'
    }],
    predictions: []
  })]]);
  const { Store } = boot(storage, { quiet: true });
  eq(Store.perfumes().map((p) => p.name), ['Sauvage']);
  eq(Store.trainingSet().map((t) => t.rating), [4.5]);
  eq(Store.palette(), {});
  /* Persisted under the new key, with the old one left as an accidental backup. */
  assert.ok(storage.getItem('sillage.log'), 'should be saved under the fixed key');
  assert.strictEqual(JSON.parse(storage.getItem('sillage.log')).schema_version, 17);
};

tests['a v3 log in localStorage is upgraded to v17, nothing lost'] = () => {
  const storage = makeLocalStorage([['sillage.log.v3', JSON.stringify({
    schema_version: 3,
    perfumes: [{
      perfume_id: 1, brand: 'Dior', name: 'Sauvage', perfume_type: 'Woody;Spicy',
      perfume_medium: '', perfume_strength: '', top_notes: ['bergamot'],
      middle_notes: [], base_notes: [], comment: '', logged_at: '2026-01-01T00:00:00'
    }],
    combinations: [], ratings: [], predictions: [], preferences: []
  })]]);
  const { Store } = boot(storage, { quiet: true });
  eq(Store.perfumes().map((p) => Store.perfumeTypes(p)), [['Woody', 'Spicy']]);
  assert.strictEqual(JSON.parse(storage.getItem('sillage.log')).schema_version, 17);
  assert.ok(storage.getItem('sillage.log.v3'), 'the v3 key is left alone as a backup');
};

tests['a v2 log in localStorage is upgraded to v17, single families intact'] = () => {
  const storage = makeLocalStorage([['sillage.log.v2', JSON.stringify({
    schema_version: 2,
    perfumes: [{
      perfume_id: 1, brand: 'Dior', name: 'Sauvage', perfume_type: 'Woody',
      perfume_medium: '', perfume_strength: '', top_notes: ['bergamot'],
      middle_notes: [], base_notes: [], comment: '', logged_at: '2026-01-01T00:00:00'
    }],
    combinations: [], ratings: [], predictions: [],
    preferences: [{ preference_id: 1, scope: 'family', key: 'woody', weight: 1,
      declared_at: '2026-01-01T00:00:00' }]
  })]]);
  const { Store } = boot(storage, { quiet: true });
  eq(Store.perfumes().map((p) => Store.perfumeTypes(p)), [['Woody']]);
  eq(Store.palette().family, { woody: 1 });
  assert.strictEqual(JSON.parse(storage.getItem('sillage.log')).schema_version, 17);
  /* The v2 key is left alone as an accidental backup. */
  assert.ok(storage.getItem('sillage.log.v2'));
};

tests['preferences survive the export/import round trip'] = () => {
  const { Store } = boot();
  Store.logPreference('family', 'citrus', 1.0);
  Store.logPreference('note', 'Cumin', -1.0);
  const files = Store.exportFiles();
  assert.ok(files.some((f) => f.name === 'preferences.csv'));

  const fresh = boot().Store;
  const report = fresh.prepareImport(files);
  assert.strictEqual(report.rejected, 0, JSON.stringify(report.tables));
  fresh.applyImport(report);
  eq(fresh.palette().family, { citrus: 1.0 });
  eq(fresh.palette().note, { Cumin: -1.0 });
};

/* ── predictor ────────────────────────────────────────────────────────────── */

tests['predictor learns from actual ratings only'] = () => {
  const { Store, Predict } = boot();
  const p = Store.logPerfume(withPerfume({ top_notes: ['zzzfictional'] }));
  Store.logPrediction({ subjectId: p.perfume_id, value: 5.0, modelVersion: 'x' });

  /* A logged prediction of 5.0 must not make its notes count as liked. */
  const beforeLearned = Predict.learnedPreferences(Store.trainingSet());
  assert.strictEqual(beforeLearned.count, 0);
  eq(Object.keys(beforeLearned.liked), []);

  Store.logRating({ perfumeId: p.perfume_id, rating: 5.0 });
  const afterLearned = Predict.learnedPreferences(Store.trainingSet());
  assert.strictEqual(afterLearned.count, 1);
  assert.ok(afterLearned.liked.zzzfictional, 'an actual 5-star rating should teach it');
};

tests['a dislike beats a like for the same note'] = () => {
  const { Predict } = boot();
  const learned = Predict.learnedPreferences([
    { perfume: { top_notes: ['cumin'], middle_notes: [], base_notes: [] }, rating: 5 },
    { perfume: { top_notes: ['cumin'], middle_notes: [], base_notes: [] }, rating: 1 }
  ]);
  assert.ok(learned.disliked.cumin);
  assert.ok(!learned.liked.cumin, 'a note in a hated perfume is not evidence of liking it');
};

tests['a declared note preference beats the shipped seed list'] = () => {
  const { Predict } = boot();
  /* "rose" is in the built-in disliked seed. Declaring you love it must win. */
  const seeded = Predict.run(['rose'], [], [], '', [], null, '');
  const declared = Predict.run(['rose'], [], [], '', [], { note: { rose: 1.0 } }, '');
  assert.ok(declared.total > seeded.total, 'a declaration should override the seed');
  assert.strictEqual(declared.declarationsUsed, 1);
};

tests['a real rating beats a declared preference'] = () => {
  const { Predict } = boot();
  const palette = { note: { zzzfictional: 1.0 } };
  const withDeclaration = Predict.run(['zzzfictional'], [], [], '', [], palette, '');
  const contradicted = Predict.run(['zzzfictional'], [], [], '', [
    { perfume: { top_notes: ['zzzfictional'], middle_notes: [], base_notes: [] }, rating: 1 }
  ], palette, '');
  assert.ok(contradicted.total < withDeclaration.total,
    'evidence must override declaration');
};

tests['a declared family preference applies only via a mapped scent family'] = () => {
  const { Predict } = boot();
  const palette = { family: { woody: -1.0 } };
  const base = Predict.run(['bergamot'], [], [], 'Woody', [], null, '');
  const disliked = Predict.run(['bergamot'], [], [], 'Woody', [], palette, '');
  assert.ok(disliked.total < base.total);
  assert.strictEqual(disliked.declaredFamily, 'woody');

  /* Chypre has no single family in the taxonomy, so nothing is applied. */
  const unmapped = Predict.run(['bergamot'], [], [], 'Chypre', [], palette, '');
  assert.strictEqual(unmapped.declaredFamily, null);
};

tests['a perfume can be logged with several scent families'] = () => {
  const { Store } = boot();
  const saved = Store.logPerfume(withPerfume({ perfume_type: ['Woody', 'Spicy', 'woody', ' '] }));
  assert.strictEqual(saved.perfume_type, 'Woody;Spicy');
  eq(Store.perfumeTypes(saved), ['Woody', 'Spicy']);

  /* A single family, and the old string form, are still accepted as-is. */
  const single = Store.logPerfume(withPerfume({ name: 'Single', perfume_type: 'Floral' }));
  eq(Store.perfumeTypes(single), ['Floral']);

  /* And the list survives a CSV round trip. */
  const fresh = boot().Store;
  fresh.applyImport(fresh.prepareImport(Store.exportFiles()));
  eq(fresh.perfumes().map((p) => Store.perfumeTypes(p)), [['Woody', 'Spicy'], ['Floral']]);
};

tests['several scent families average rather than stack'] = () => {
  const { Predict } = boot();
  const citrus = Predict.run(['bergamot'], [], [], ['Citrus'], [], null, '');
  const gourmand = Predict.run(['bergamot'], [], [], ['Gourmand'], [], null, '');
  const both = Predict.run(['bergamot'], [], [], ['Citrus', 'Gourmand'], [], null, '');
  assert.ok(both.total <= citrus.total && both.total >= gourmand.total,
    'two families must land between their individual scores');
  assert.ok('Scent Families' in both.breakdown);
  eq(both.families, ['Citrus', 'Gourmand']);

  /* A stored ";"-joined value is read the same way as the form's array. */
  eq(Predict.run(['bergamot'], [], [], 'Citrus;Gourmand', [], null, '').total, both.total);

  /* Declared family preferences apply for every mapped family that was ticked. */
  const palette = { family: { woody: -1.0, spicy: -1.0 } };
  const declared = Predict.run(['bergamot'], [], [], ['Woody', 'Spicy', 'Chypre'], [], palette, '');
  eq(declared.declaredFamilies, ['woody', 'spicy']);
  assert.strictEqual(declared.declaredFamily, 'woody');
};

tests['the Fruity scent family maps onto the fruity palette family'] = () => {
  const { Predict, Store } = boot();
  assert.ok(Store.FAMILIES.indexOf(Predict.TYPE_TO_FAMILY.Fruity) !== -1);
  const loved = Predict.run(['bergamot'], [], [], ['Fruity'], [], { family: { fruity: 1.0 } }, '');
  const plain = Predict.run(['bergamot'], [], [], ['Fruity'], [], null, '');
  assert.strictEqual(loved.declaredFamily, 'fruity');
  assert.ok(loved.total > plain.total);
};

tests['a declared medium preference applies on exact match'] = () => {
  const { Predict } = boot();
  const palette = { medium: { 'Attar / Oil': 1.0 } };
  const matched = Predict.run(['bergamot'], [], [], '', [], palette, 'Attar / Oil');
  const other = Predict.run(['bergamot'], [], [], '', [], palette, 'Body Mist');
  assert.strictEqual(matched.declaredMedium, 'Attar / Oil');
  assert.strictEqual(other.declaredMedium, null);
  assert.ok(matched.total > other.total);
};

tests['no palette is a valid complete answer'] = () => {
  const { Predict } = boot();
  const none = Predict.run(['bergamot'], [], [], 'Citrus', [], null, '');
  const empty = Predict.run(['bergamot'], [], [], 'Citrus', [], {}, '');
  assert.strictEqual(none.total, empty.total);
  assert.strictEqual(empty.declarationsUsed, 0);
};

tests['unknown notes are reported instead of nudging the score'] = () => {
  const { Predict } = boot();
  const result = Predict.run(['zzzunknownnote'], [], [], '', []);
  eq(result.unknownNotes, ['zzzunknownnote']);
  assert.strictEqual(result.knownFraction, 0);
  assert.strictEqual(result.ratingsUsed, 0);
};

tests['empty input predicts nothing'] = () => {
  const { Predict } = boot();
  assert.strictEqual(Predict.run([], [], [], 'Woody', []), null);
};

tests['scores stay inside 1..5 and the verdict is stable'] = () => {
  const { Predict } = boot();
  const loved = Predict.run(['bergamot'], ['jasmine'], ['vanilla'], 'Citrus', []);
  const hated = Predict.run(['civet'], ['indole'], ['castoreum'], 'Gourmand', []);
  [loved, hated].forEach((r) => {
    assert.ok(r.total >= 1 && r.total <= 5, `score ${r.total} out of range`);
  });
  assert.ok(loved.total > hated.total, 'liked notes should outscore disliked ones');
  assert.strictEqual(Predict.verdict(loved.total), Predict.verdict(loved.total));
};

tests['a palette-only log is still worth backing up'] = () => {
  /* The download guard used to check "has the user logged a perfume", which made a
   * declared palette with no perfumes yet — the normal onboarding state —
   * unbackupable. */
  const { Store } = boot();
  assert.ok(Store.isEmpty(), 'a fresh log should be empty');

  Store.logPreference('family', 'citrus', 1.0);
  assert.ok(!Store.isEmpty(), 'a declared palette is something to back up');

  const files = Store.exportFiles();
  const preferences = files.filter((f) => f.name === 'preferences.csv')[0];
  assert.ok(/citrus/.test(preferences.text), 'the declaration must be in the CSV');

  /* And all five files are still written, so the backup stays complete. */
  assert.strictEqual(files.length, 5);
  files.forEach((f) => assert.ok(f.text.split('\r\n')[0].length, f.name + ' needs a header'));
};

tests['a palette-only backup restores on its own'] = () => {
  const { Store } = boot();
  Store.logPreference('family', 'amber', 1.0);
  Store.logPreference('note', 'Cumin', -1.0);

  const fresh = boot().Store;
  const report = fresh.prepareImport(Store.exportFiles());
  assert.strictEqual(report.rejected, 0, JSON.stringify(report.tables));
  fresh.applyImport(report);
  eq(fresh.palette().family, { amber: 1.0 });
  eq(fresh.palette().note, { Cumin: -1.0 });
  eq(fresh.perfumes(), []);
};

/* ── static markup / stylesheet checks ────────────────────────────────────── */

/* These are lints, not render tests — there is no DOM here. They exist because the
 * bugs they catch are invisible in unit tests and obvious in a browser. */

const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const STYLES_CSS = fs.readFileSync(path.join(__dirname, '..', 'web', 'styles.css'), 'utf8');
/* Comments mention selectors, so order checks must run on the declarations only. */
const STYLES_CODE = STYLES_CSS.replace(/\/\*[\s\S]*?\*\//g, '');

tests['[hidden] is forced off, so view switching actually hides views'] = () => {
  /* The `hidden` attribute is only honoured by the UA stylesheet, so any author rule
   * setting `display` on the element beats it. `.main-content { display: grid }` did
   * exactly that, and both views rendered stacked. */
  const hiddenElements = INDEX_HTML.match(/<[^>]*\shidden(?=[\s>])[^>]*>/g) || [];
  assert.ok(hiddenElements.length, 'expected at least one element using [hidden]');

  const rule = /\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/.test(STYLES_CODE);
  assert.ok(rule, '[hidden] { display: none !important } is missing from styles.css');

  /* And it must come before anything that sets a display value, or a later rule of
   * equal specificity would win again. */
  const hiddenAt = STYLES_CODE.search(/\[hidden\]\s*\{/);
  const mainContentAt = STYLES_CODE.search(/\.main-content\s*\{/);
  assert.ok(hiddenAt < mainContentAt,
    'the [hidden] rule must precede .main-content, which sets display: grid');
};

tests['every view has a tab and every tab has a view'] = () => {
  const views = (INDEX_HTML.match(/data-view="([^"]+)"/g) || [])
    .map((m) => m.replace(/.*"([^"]+)"/, '$1'));
  const targets = (INDEX_HTML.match(/data-view-target="([^"]+)"/g) || [])
    .map((m) => m.replace(/.*"([^"]+)"/, '$1'));
  assert.ok(views.length >= 2, 'expected at least two views');
  eq(views.slice().sort(), targets.slice().sort());
};

tests['exactly one view starts visible'] = () => {
  /* Two visible on load is the stacked-views bug; zero is a blank page. */
  const sections = INDEX_HTML.match(/<div[^>]*data-view="[^"]*"[^>]*>/g) || [];
  const visible = sections.filter((tag) => !/\shidden(?=[\s>])/.test(tag));
  assert.strictEqual(visible.length, 1,
    'exactly one [data-view] section should lack the hidden attribute, found ' +
    visible.length);
};

tests['every download trigger in the markup is wired up'] = () => {
  const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'app.js'), 'utf8');
  ['downloadBtn', 'downloadAllBtn', 'downloadPaletteBtn'].forEach((id) => {
    assert.ok(INDEX_HTML.indexOf('id="' + id + '"') !== -1, id + ' missing from markup');
    assert.ok(APP_JS.indexOf("$('" + id + "')") !== -1, id + ' not wired in app.js');
  });
};

tests['top bar: secondary actions sit in the overflow menu, which has a toggle'] = () => {
  const menu = INDEX_HTML.match(/<div class="topbar-menu" id="topbarMenu"[\s\S]*?\n    <\/div>/);
  assert.ok(menu, 'topbarMenu wrapper exists');
  ['downloadBtn', 'restoreBtn', 'themeBtn'].forEach((id) => {
    assert.ok(menu[0].includes('id="' + id + '"'), id + ' is inside the menu');
    assert.ok(new RegExp('id="' + id + '"[\\s\\S]*?btn-label').test(menu[0]), id + ' has a text label');
  });
  assert.ok(/id="moreBtn"[^>]*aria-controls="topbarMenu"/.test(INDEX_HTML), 'toggle points at the menu');
  assert.ok(/initTopbarMenu\(\)/.test(fs.readFileSync(path.join(WEB_JS, 'app.js'), 'utf8')), 'menu is wired up');
};

tests['every local CSS/JS link carries ?v=<app version>, so browsers never use stale copies'] = () => {
  const { Store } = boot();
  const links = INDEX_HTML.match(/(?:src|href)="web\/[^"]+\.(?:js|css)[^"]*"/g) || [];
  assert.ok(links.length >= 10, 'expected the stylesheet and all scripts');
  links.forEach((link) => {
    assert.ok(link.endsWith('?v=' + Store.SCHEMA_VERSION + '"'),
      link + ' must end with ?v=' + Store.SCHEMA_VERSION + ' (bump it with the version)');
  });
};

tests['scripts load in dependency order and are classic, not modules'] = () => {
  const srcs = (INDEX_HTML.match(/<script src="([^"]+)"/g) || [])
    .map((m) => m.replace(/.*"([^"]+)"/, '$1').replace(/\?v=\d+$/, ''));
  /* theme.js first (in <head>, so the saved theme applies before paint); it has
   * no dependencies. layering.js needs Store and Predict, and app.js needs all.
   * selectsearch.js is standalone and goes last so it sees the filled selects. */
  eq(srcs, ['web/js/theme.js', 'web/js/csv.js', 'web/js/store.js', 'web/js/predict.js',
    'web/js/preferences.js', 'web/js/layering.js', 'web/js/sync.js', 'web/js/app.js',
    'web/js/selectsearch.js']);
  assert.ok(!/<script[^>]*type="module"/.test(INDEX_HTML),
    'ES modules are blocked by file:// CORS; keep these classic scripts');
};

/* ── storage folder (sync.js) ─────────────────────────────────────────────── */

/* Page load with sync.js on top. No setTimeout in the vm, so writes happen at once. */
function bootSync(storage) {
  const win = {
    localStorage: storage || makeLocalStorage(),
    console: QUIET_CONSOLE
  };
  win.window = win;
  const context = vm.createContext(win);
  for (const name of FILES.concat(['sync.js'])) {
    const file = path.join(WEB_JS, name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  win.Sillage.Sync.init();
  return win.Sillage;
}

function fsError(name) { const e = new Error(name); e.name = name; return e; }

/* An in-memory stand-in for a FileSystemDirectoryHandle. */
function makeFolder(files) {
  let clock = 1000;
  const data = new Map();
  Object.keys(files || {}).forEach((n) => data.set(n, { text: files[n], modified: ++clock }));
  return {
    name: 'userdata',
    data,
    touch(n, text) { data.set(n, { text, modified: ++clock }); },
    text(n) { return data.has(n) ? data.get(n).text : null; },
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFileHandle(n, opts) {
      if (!data.has(n) && !(opts && opts.create)) throw fsError('NotFoundError');
      return {
        async getFile() {
          const f = data.get(n);
          if (!f) throw fsError('NotFoundError');
          return { lastModified: f.modified, text: async () => f.text };
        },
        async createWritable() {
          let buf = '';
          return {
            write: async (t) => { buf += t; },
            close: async () => { data.set(n, { text: buf, modified: ++clock }); }
          };
        }
      };
    }
  };
}

/* A real directory on disk, for the Python bridge test. */
function diskFolder(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return {
    name: path.basename(dir),
    async getFileHandle(n, opts) {
      const p = path.join(dir, n);
      if (!fs.existsSync(p) && !(opts && opts.create)) throw fsError('NotFoundError');
      return {
        async getFile() {
          if (!fs.existsSync(p)) throw fsError('NotFoundError');
          const text = fs.readFileSync(p, 'utf8');
          return { lastModified: fs.statSync(p).mtimeMs, text: async () => text };
        },
        async createWritable() {
          let buf = '';
          return {
            write: async (t) => { buf += t; },
            close: async () => { fs.writeFileSync(p, buf, 'utf8'); }
          };
        }
      };
    }
  };
}

async function connect(S, folder) {
  await S.Sync.connectTarget(S.Sync.folderTarget(folder));
  return S.Sync.state();
}

tests['storage: an empty folder receives the browser log, with _meta.json'] = async () => {
  const S = bootSync();
  S.Store.logPerfume(withPerfume());
  const folder = makeFolder();
  const st = await connect(S, folder);
  assert.strictEqual(st.status, 'connected');
  assert.ok(folder.text('perfumes.csv').includes('Sauvage'));
  ['combinations.csv', 'ratings.csv', 'predictions.csv', 'preferences.csv'].forEach((n) => {
    assert.ok(folder.text(n), n + ' is written even when empty');
  });
  const meta = JSON.parse(folder.text('_meta.json'));
  assert.strictEqual(meta.schema_version, S.Store.SCHEMA_VERSION);
  assert.ok(meta.created_at);
};

tests['storage: every change is saved to the folder'] = async () => {
  const S = bootSync();
  const folder = makeFolder();
  await connect(S, folder);
  const p = S.Store.logPerfume(withPerfume({ name: 'Fahrenheit' }));
  S.Store.logRating({ perfumeId: p.perfume_id, rating: 4 });
  await S.Sync.flush();
  assert.ok(folder.text('perfumes.csv').includes('Fahrenheit'));
  assert.ok(/,4(\.0)?,/.test(folder.text('ratings.csv')) || folder.text('ratings.csv').includes('4'));
  assert.ok(S.Sync.state().lastSaved, 'records when it last saved');
};

tests['storage: an empty browser loads the folder'] = async () => {
  const source = bootSync();
  source.Store.logPerfume(withPerfume({ name: 'Bleu' }));
  const folder = makeFolder();
  await connect(source, folder);

  const S = bootSync();                        /* another browser, empty */
  const st = await connect(S, folder);
  assert.strictEqual(st.status, 'connected');
  eq(S.Store.perfumes().map((p) => p.name), ['Bleu']);
};

tests['storage: two different logs ask instead of overwriting'] = async () => {
  const a = bootSync();
  a.Store.logPerfume(withPerfume({ name: 'In folder' }));
  const folder = makeFolder();
  await connect(a, folder);

  const S = bootSync();
  S.Store.logPerfume(withPerfume({ name: 'In browser' }));
  let st = await connect(S, folder);
  assert.strictEqual(st.status, 'conflict');
  assert.strictEqual(st.conflict.reason, 'differs');
  assert.ok(folder.text('perfumes.csv').includes('In folder'), 'folder untouched until you choose');

  await S.Sync.useFolder();
  st = S.Sync.state();
  assert.strictEqual(st.status, 'connected');
  eq(S.Store.perfumes().map((p) => p.name), ['In folder']);
};

tests['storage: choosing the browser log overwrites the folder'] = async () => {
  const a = bootSync();
  a.Store.logPerfume(withPerfume({ name: 'In folder' }));
  const folder = makeFolder();
  await connect(a, folder);

  const S = bootSync();
  S.Store.logPerfume(withPerfume({ name: 'In browser' }));
  await connect(S, folder);
  await S.Sync.useBrowser();
  assert.strictEqual(S.Sync.state().status, 'connected');
  assert.ok(folder.text('perfumes.csv').includes('In browser'));
  assert.ok(!folder.text('perfumes.csv').includes('In folder'));
};

tests['storage: changes made outside the page are picked up'] = async () => {
  const S = bootSync();
  S.Store.logPerfume(withPerfume({ name: 'Sauvage' }));
  const folder = makeFolder();
  await connect(S, folder);

  /* Python appends a perfume to the same file. */
  const other = bootSync();
  other.Store.logPerfume(withPerfume({ name: 'Sauvage' }));
  other.Store.logPerfume(withPerfume({ name: 'Added by Python' }));
  const csv = other.Store.exportFiles().find((f) => f.name === 'perfumes.csv').text;
  folder.touch('perfumes.csv', csv);

  assert.strictEqual(await S.Sync.checkOutside(), true);
  eq(S.Store.perfumes().map((p) => p.name), ['Sauvage', 'Added by Python']);
  assert.strictEqual(S.Sync.state().status, 'connected');
};

tests['storage: an outside change never gets silently overwritten'] = async () => {
  const S = bootSync();
  S.Store.logPerfume(withPerfume({ name: 'Sauvage' }));
  const folder = makeFolder();
  await connect(S, folder);
  folder.touch('perfumes.csv', folder.text('perfumes.csv'));   /* edited elsewhere */

  S.Store.logPerfume(withPerfume({ name: 'Typed in the page' }));
  await S.Sync.flush();
  const st = S.Sync.state();
  assert.strictEqual(st.status, 'conflict');
  assert.strictEqual(st.conflict.reason, 'external');
  assert.ok(!folder.text('perfumes.csv').includes('Typed in the page'), 'nothing written until you choose');
};

tests['storage: rows that fail validation stop it writing'] = async () => {
  const S = bootSync();
  S.Store.logPerfume(withPerfume());
  const good = S.Store.exportFiles().find((f) => f.name === 'perfumes.csv').text;
  const folder = makeFolder({ 'perfumes.csv': good + '2,Dior,Broken,,,,,,,,not-a-date\r\n' });
  const before = folder.text('perfumes.csv');

  const fresh = bootSync();
  const st = await connect(fresh, folder);
  assert.strictEqual(st.status, 'conflict');
  assert.strictEqual(st.conflict.reason, 'invalid');
  assert.strictEqual(st.conflict.canUseFolder, false);
  assert.strictEqual(folder.text('perfumes.csv'), before);
};

tests['storage: a folder from a newer schema is refused'] = async () => {
  const S = bootSync();
  const folder = makeFolder({ '_meta.json': JSON.stringify({ schema_version: 999 }) });
  const st = await connect(S, folder);
  assert.strictEqual(st.status, 'error');
  assert.ok(/v999/.test(st.message));
};

tests['storage: an older _meta.json is upgraded the way Python does it'] = async () => {
  const S = bootSync();
  const folder = makeFolder({ '_meta.json': JSON.stringify({ schema_version: 9, created_at: '2026-01-01T00:00:00' }) });
  await connect(S, folder);
  const meta = JSON.parse(folder.text('_meta.json'));
  assert.strictEqual(meta.schema_version, S.Store.SCHEMA_VERSION);
  assert.strictEqual(meta.created_at, '2026-01-01T00:00:00');
  assert.strictEqual(meta.upgrades[0].from, 9);
};

tests['storage: unsupported browsers say so and keep working'] = async () => {
  const S = bootSync();
  assert.strictEqual(S.Sync.state().status, 'unsupported');
  S.Store.logPerfume(withPerfume());
  await S.Sync.flush();
  assert.strictEqual(S.Store.perfumes().length, 1);
};

/* ── runner ───────────────────────────────────────────────────────────────── */

/* Emit a populated export for tests/test_bridge.py to feed to the Python importer. */
function populate(Store) {
  const a = Store.logPerfume(withPerfume({
    brand: 'Marc-Antoine Barrois "B683"',
    name: 'Ganymede, the moon',
    perfume_type: ['Woody', 'Spicy', 'Fresh'],
    top_notes: ['Mandarin', 'Violet Leaf'],
    middle_notes: ['Osmanthus Tincture'],
    base_notes: ['Suede', 'Ambroxan']
  }));
  const b = Store.logPerfume(withPerfume({ brand: 'Chanel', name: 'Bleu EDP' }));
  const combo = Store.logCombination(a.perfume_id, b.perfume_id, 'b');
  Store.logRating({ perfumeId: a.perfume_id, rating: 4.5, context: 'hot afternoon' });
  Store.logRating({ perfumeId: b.perfume_id, rating: 3.0 });
  Store.logRating({ combinationId: combo.combination_id, rating: 4.0 });
  Store.logPrediction({ subjectId: a.perfume_id, value: 4.2, modelVersion: 'legacy-heuristic-js' });
  Store.logPreference('family', 'citrus', 1.0);
  Store.logPreference('family', 'animalic', -1.0);
  Store.logPreference('note', 'Ambroxan', 0.5);
  Store.logPreference('medium', 'Spray Perfume (EDP)', 1.0);
}

function emit(dir) {
  const { Store } = boot();
  populate(Store);
  fs.mkdirSync(dir, { recursive: true });
  Store.exportFiles().forEach((file) => {
    fs.writeFileSync(path.join(dir, file.name), file.text, 'utf8');
  });
  process.stdout.write(JSON.stringify(Store.summary()) + '\n');
}

/* Save a populated log through the storage-folder path into a real directory. */
async function emitFolder(dir) {
  const S = bootSync();
  populate(S.Store);
  await connect(S, diskFolder(dir));
  await S.Sync.flush();
  process.stdout.write(JSON.stringify(Object.assign({ status: S.Sync.state().status }, S.Store.summary())) + '\n');
}

/* Open a directory as a fresh, empty browser would, and report what it loaded. */
async function readFolder(dir) {
  const S = bootSync();
  const st = await connect(S, diskFolder(dir));
  process.stdout.write(JSON.stringify(Object.assign({ status: st.status }, S.Store.summary())) + '\n');
}

async function main() {
  const emitFlag = process.argv.indexOf('--emit');
  if (emitFlag !== -1) {
    emit(process.argv[emitFlag + 1]);
    return 0;
  }
  const folderFlag = process.argv.indexOf('--emit-folder');
  if (folderFlag !== -1) {
    await emitFolder(process.argv[folderFlag + 1]);
    return 0;
  }
  const readFlag = process.argv.indexOf('--read-folder');
  if (readFlag !== -1) {
    await readFolder(process.argv[readFlag + 1]);
    return 0;
  }

  const names = Object.keys(tests);
  let failed = 0;
  for (const name of names) {
    try {
      await tests[name]();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${name}: ${err.message}`);
    }
  }
  console.log(`\n${names.length - failed}/${names.length} passed`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(err);
  process.exit(1);
});
