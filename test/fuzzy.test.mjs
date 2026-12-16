import assert from 'node:assert/strict'
import test from 'node:test'
import { fuzzyMatch } from '../src/fuzzy.mjs'

test('fuzzy filter matches runs, letters in order and several words', () => {
  const path = 'src/app/core/services/auth.ts'
  assert.deepEqual(fuzzyMatch(path, 'auth'), [22, 23, 24, 25])
  assert.deepEqual(fuzzyMatch(path, 'AUTH.TS'), [22, 23, 24, 25, 26, 27, 28])
  // Letters in order inside the file name, before trying the whole path.
  assert.deepEqual(fuzzyMatch(path, 'ats'), [22, 24, 28])
  assert.deepEqual(fuzzyMatch(path, 'scsa'), [0, 2, 13, 22])
  // Every word has to match, in any order.
  assert.deepEqual(fuzzyMatch(path, 'auth core'), [8, 9, 10, 11, 22, 23, 24, 25])
  assert.deepEqual(fuzzyMatch(path, '  services   src '), [0, 1, 2, 13, 14, 15, 16, 17, 18, 19, 20])
  assert.equal(fuzzyMatch(path, 'auth zzz'), null)
  assert.equal(fuzzyMatch(path, 'tsa'), null)
  assert.deepEqual(fuzzyMatch(path, ''), [])
  // The run nearest the file name wins over an earlier one.
  assert.deepEqual(fuzzyMatch('test/test.mjs', 'test'), [5, 6, 7, 8])
})
