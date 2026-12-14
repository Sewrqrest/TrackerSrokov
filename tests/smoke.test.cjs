const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('index.html', 'utf8');
const match = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(match, 'inline application script exists');
const appScript = match[1];

function boot(seed = {}) {
  const elements = new Map();
  const makeElement = () => ({
    value: '', innerHTML: '', textContent: '', dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, click() {}
  });
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    querySelectorAll() { return []; }
  };
  const store = { ...seed };
  const localStorage = {
    getItem(key) { return store[key] ?? null; },
    setItem(key, value) { store[key] = value; }
  };
  const context = vm.createContext({ document, localStorage, setTimeout() { return 0; } });
  vm.runInContext(appScript + `
    globalThis.__test = {
      App, dbState, validateDatabase, plus, isWorkDay,
      recalcFrom, recalcDependents, historyMarkup,
      get storageBlocked() { return storageBlocked; }
    };
  `, context);
  return { api: context.__test, store, elements };
}

test('inline JavaScript parses', () => {
  assert.doesNotThrow(() => new vm.Script(appScript));
});

test('working-day override can make Saturday a workday', () => {
  const { api } = boot();
  api.dbState.mode = 'work';
  api.dbState.holidays = [];
  api.dbState.workingDays = ['2027-02-20'];
  assert.equal(api.plus('2027-02-19', 1, 'work', []), '2027-02-20');
  assert.equal(api.isWorkDay('2027-02-20'), true);
});

test('date shift cascades through active dependencies', () => {
  const { api } = boot();
  api.dbState.mode = 'cal';
  api.dbState.holidays = [];
  const project = { id: 'p', title: 'Test', stages: [
    { id: 'a', title: 'A', status: 'in_progress', forecastStart: '2027-01-01', forecastFinish: '2027-01-01' },
    { id: 'b', title: 'B', status: 'not_started', predecessorId: 'a', forecastStart: '2027-01-02', forecastFinish: '2027-01-02' },
    { id: 'c', title: 'C', status: 'not_started', predecessorId: 'b', forecastStart: '2027-01-03', forecastFinish: '2027-01-03' }
  ] };
  const result = api.recalcFrom(project, 'a', 2, 'test');
  assert.deepEqual(Array.from(result.changes, x => x.stageId), ['a', 'b', 'c']);
  assert.deepEqual(Array.from(project.stages, x => x.forecastFinish), ['2027-01-03', '2027-01-04', '2027-01-05']);
});

test('completed dependency stops downstream automatic cascade', () => {
  const { api } = boot();
  api.dbState.mode = 'cal';
  api.dbState.holidays = [];
  const project = { id: 'p', title: 'Test', stages: [
    { id: 'a', title: 'A', status: 'in_progress', forecastStart: '2027-01-01', forecastFinish: '2027-01-01' },
    { id: 'b', title: 'B', status: 'completed', predecessorId: 'a', forecastStart: '2027-01-02', forecastFinish: '2027-01-02' },
    { id: 'c', title: 'C', status: 'not_started', predecessorId: 'b', forecastStart: '2027-01-03', forecastFinish: '2027-01-03' }
  ] };
  const result = api.recalcFrom(project, 'a', 2, 'test');
  assert.deepEqual(Array.from(result.changes, x => x.stageId), ['a']);
  assert.equal(project.stages[1].forecastFinish, '2027-01-02');
  assert.equal(project.stages[2].forecastFinish, '2027-01-03');
});

test('manual forecast edit is undoable together with dependent changes', () => {
  const { api } = boot();
  api.dbState.mode = 'cal';
  api.dbState.holidays = [];
  const project = { id: 'p1', title: 'Test', stages: [
    { id: 'a', title: 'A', status: 'in_progress', forecastStart: '2027-01-01', forecastFinish: '2027-01-01' },
    { id: 'b', title: 'B', status: 'not_started', predecessorId: 'a', forecastStart: '2027-01-02', forecastFinish: '2027-01-02' }
  ] };
  api.dbState.projects = [project];
  api.dbState.currentProjectId = 'p1';
  project.stages[0].forecastFinish = '2027-01-03';
  api.recalcDependents(project, 'a', 2, 'manual edit', {
    stageId: 'a', stageTitle: 'A',
    oldForecastStart: '2027-01-01', newForecastStart: '2027-01-01',
    oldForecastFinish: '2027-01-01', newForecastFinish: '2027-01-03'
  });
  assert.equal(api.dbState.history[0].changes.length, 2);
  api.App.undo(api.dbState.history[0].id);
  assert.equal(project.stages[0].forecastFinish, '2027-01-01');
  assert.equal(project.stages[1].forecastFinish, '2027-01-02');
});

test('backup validation rejects invalid dates, cycles, unsafe IDs and future schemas', () => {
  const { api } = boot();
  const stage = (id, predecessorId = null, start = '2027-01-01') => ({
    id, title: 'Stage', status: 'not_started', predecessorId,
    baselineStart: start, baselineFinish: '2027-01-02',
    forecastStart: start, forecastFinish: '2027-01-02', duration: 2
  });
  assert.throws(() => api.validateDatabase({ schemaVersion: 3, projects: [{ id: 'p', title: 'Bad date', stages: [stage('s', null, '2027-02-30')] }] }));
  assert.throws(() => api.validateDatabase({ schemaVersion: 3, projects: [{ id: 'p', title: 'Cycle', stages: [stage('a', 'b'), stage('b', 'a')] }] }));
  assert.throws(() => api.validateDatabase({ schemaVersion: 3, projects: [{ id: "p' onclick='x", title: 'Unsafe', stages: [] }] }));
  assert.throws(() => api.validateDatabase({ schemaVersion: 99, projects: [] }));
});

test('corrupt local database is preserved and writes are blocked', () => {
  const raw = '{broken json';
  const { api, store } = boot({ shiftmaster_exact_db: raw });
  assert.equal(api.storageBlocked, true);
  assert.equal(store.shiftmaster_exact_db, raw);
  assert.equal(store.shiftmaster_exact_db_recovery, raw);
});


test('undo history entries cannot be undone again', () => {
  const { api } = boot();
  const entry = { id: 'undo_1', type: 'undo', reason: 'Отмена переноса', createdAt: new Date().toISOString(), changes: [] };
  const markup = api.historyMarkup([entry]);
  assert.match(markup, /Отменено/);
  assert.doesNotMatch(markup, /App\\.undo/);
});

test('one-click completion never creates an actual finish before actual start', () => {
  const { api } = boot();
  api.dbState.projects = [{ id: 'p1', title: 'Completion', stages: [
    { id: 'future', title: 'Future stage', status: 'in_progress', forecastStart: '2099-01-01', forecastFinish: '2099-01-05' }
  ] }];
  api.dbState.currentProjectId = 'p1';
  api.App.completeStage('future');
  const stage = api.dbState.projects[0].stages[0];
  assert.equal(stage.status, 'completed');
  assert.match(stage.actualStart, /^\\d{4}-\\d{2}-\\d{2}$/);
  assert.equal(stage.actualStart, stage.actualFinish);
});

test('legacy schema migrates to current calendar schema', () => {
  const { api } = boot();
  const migrated = api.validateDatabase({ schemaVersion: 2, projects: [], holidays: [] });
  assert.equal(migrated.schemaVersion, 3);
  assert.ok(migrated.holidays.includes('2026-12-31'));
  assert.ok(migrated.workingDays.includes('2027-02-20'));
});
