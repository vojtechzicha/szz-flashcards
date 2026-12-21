import { describe, expect, it } from 'vitest'

import { importSectionCounts, mapImportItems, parseImportJson, planImport, previewOf } from './import'
import { duplicateInsertResult } from './indexes'
import { externalIdConflicts, orderExternalIdTransfers, prepareCreateItems } from './validation'

// Neutral dummy content only: this repository is public.
const item = (n: number, over: Record<string, unknown> = {}) => ({
  id: `Q-${String(n).padStart(3, '0')}`,
  section: n <= 2 ? 'Part 1: Shapes' : 'Part 2: Colours',
  q: `Dummy question ${n}: which shape has three sides?`,
  options: ['Triangle', 'Square', 'Circle', 'Hexagon'],
  why: ['Three sides.', 'Four sides.', 'No sides.', 'Six sides.'],
  correct: 0,
  src: ['S-01', 'S-02'],
  ...over,
})

describe('parseImportJson', () => {
  it('accepts a JSON array', () => {
    expect(parseImportJson(JSON.stringify([item(1)]))).toEqual({ items: [item(1)] })
  })
  it('rejects invalid JSON, non-arrays and empty arrays', () => {
    expect(parseImportJson('{nope')).toMatchObject({ error: expect.stringMatching(/Not valid JSON/) })
    expect(parseImportJson('{"a":1}')).toMatchObject({ error: expect.stringMatching(/array/) })
    expect(parseImportJson('[]')).toMatchObject({ error: expect.stringMatching(/no questions/) })
  })
})

describe('mapImportItems', () => {
  it('maps the file format onto question fields', () => {
    const { items, problems } = mapImportItems([item(1, { q: '  Spaced?  ', topic_id: 't1' })])
    expect(problems).toEqual([])
    expect(items[0]).toEqual({
      index: 0,
      externalId: 'Q-001',
      topicId: 't1',
      stem: 'Spaced?',
      options: [
        { text: 'Triangle', explanation: 'Three sides.' },
        { text: 'Square', explanation: 'Four sides.' },
        { text: 'Circle', explanation: 'No sides.' },
        { text: 'Hexagon', explanation: 'Six sides.' },
      ],
      correct: 0,
      section: 'Part 1: Shapes',
      source: 'S-01, S-02',
      note: null,
    })
  })

  it('accepts src as a string, and missing optional fields', () => {
    const { items } = mapImportItems([item(1, { src: 'S-09', section: undefined }), item(2, { src: undefined })])
    expect(items.map((i) => [i.source, i.section])).toEqual([
      ['S-09', null],
      [null, 'Part 1: Shapes'],
    ])
  })

  it('reports every problem with item index and id, and keeps only valid items', () => {
    const { items, problems } = mapImportItems([
      item(1),
      item(2, { options: ['A', 'B', 'C'], why: ['a', 'b', 'c'] }),
      item(3, { correct: 4 }),
      item(4, { why: ['only one'] }),
      item(5, { id: 'Q-001' }),
      item(6, { id: '' }),
      item(7, { q: '' }),
      item(8, { options: ['A', 2, 'C', 'D'] }),
      'nope',
      item(10, { src: [1] }),
    ])
    expect(items.map((i) => i.externalId)).toEqual(['Q-001'])
    expect(problems).toEqual([
      { index: 1, id: 'Q-002', message: 'options: exactly 4 options required, got 3.' },
      { index: 2, id: 'Q-003', message: 'correct: must be the index of the correct option, 0–3 (0 = A).' },
      { index: 3, id: 'Q-004', message: 'why: 1 explanations for 4 options' },
      { index: 4, id: 'Q-001', message: 'id: duplicate of item 0' },
      { index: 5, id: null, message: 'id: required (non-empty string)' },
      { index: 6, id: 'Q-007', message: 'q: required.' },
      { index: 7, id: 'Q-008', message: 'options: every option must be a string' },
      { index: 8, id: null, message: 'not an object' },
      { index: 9, id: 'Q-010', message: 'src: must be a string or an array of strings' },
    ])
  })

  it('reports empty explanations by their file field name', () => {
    const { problems } = mapImportItems([item(1, { why: ['x', '', 'y', 'z'] })])
    expect(problems).toEqual([{ index: 0, id: 'Q-001', message: 'why[1]: required.' }])
  })
})

describe('importSectionCounts', () => {
  it('counts per section in file order', () => {
    const { items } = mapImportItems([item(1), item(2), item(3), item(4, { section: null })])
    expect(importSectionCounts(items)).toEqual([
      { section: 'Part 1: Shapes', count: 2 },
      { section: 'Part 2: Colours', count: 1 },
      { section: null, count: 1 },
    ])
  })
})

describe('planImport', () => {
  const { items } = mapImportItems([item(1), item(2), item(3)])
  it('append skips ids already in the subject and orders the rest after the existing questions', () => {
    const plan = planImport(items, { mode: 'append', existingExternalIds: new Set(['Q-002']), startOrder: 41 })
    expect(plan.toCreate.map((c) => [c.externalId, c.order])).toEqual([
      ['Q-001', 41],
      ['Q-003', 42],
    ])
    expect(plan.skipped).toEqual([{ index: 1, id: 'Q-002' }])
  })

  it('a retried append of the same file creates nothing', () => {
    const all = new Set(items.map((i) => i.externalId))
    expect(planImport(items, { mode: 'append', existingExternalIds: all, startOrder: 1 }).toCreate).toEqual([])
  })

  it('replace imports everything from order 1', () => {
    const plan = planImport(items, { mode: 'replace', existingExternalIds: new Set(['Q-002']), startOrder: 1 })
    expect(plan.toCreate.map((c) => c.order)).toEqual([1, 2, 3])
    expect(plan.skipped).toEqual([])
  })
})

describe('previewOf', () => {
  it('flattens whitespace and truncates to 100 characters', () => {
    expect(previewOf(' a\n b ')).toBe('a b')
    expect(previewOf('x'.repeat(150))).toHaveLength(100)
  })
})

describe('prepareCreateItems external_id (MCP)', () => {
  const q = { stem: 'Q?', options: item(1).options.map((text, i) => ({ text, explanation: item(1).why[i] })), correct: 0 }
  it('passes external_id through and rejects duplicates in one batch', () => {
    const { planned, problems } = prepareCreateItems(
      [
        { ...q, external_id: ' Q-1 ' },
        { ...q, external_id: 'Q-1' },
        { ...q },
      ],
      { subject_id: 's1' },
    )
    expect(planned.map((p) => p.externalId)).toEqual(['Q-1', null])
    expect(problems).toEqual(['questions[1].external_id: "Q-1" repeats questions[0].'])
  })
})

describe('externalIdConflicts (MCP update_questions)', () => {
  const f = (questionId: string, subjectId: string, externalId: string | null, changed = true) => ({
    questionId,
    subjectId,
    externalId,
    changed,
    label: `updates[${questionId}]`,
  })
  it('catches two updates setting the same new id', () => {
    expect(externalIdConflicts([f('a', 's1', 'X'), f('b', 's1', 'X')], [])).toHaveLength(2)
  })
  it('catches a move into a subject that already uses the id', () => {
    const problems = externalIdConflicts([f('a', 's2', 'X')], [{ questionId: 'c', subjectId: 's2', externalId: 'X' }])
    expect(problems).toEqual(['updates[a].external_id: "X" would also be used by question c in subject s2.'])
  })
  it('allows the same id in different subjects and ids freed in the same batch', () => {
    expect(externalIdConflicts([f('a', 's1', 'X'), f('b', 's2', 'X')], [])).toEqual([])
    // c currently holds X but is renamed to Y in the same batch.
    expect(
      externalIdConflicts([f('a', 's1', 'X'), f('c', 's1', 'Y')], [{ questionId: 'c', subjectId: 's1', externalId: 'X' }]),
    ).toEqual([])
  })
  it('ignores cleared ids and reports only the items that changed', () => {
    expect(externalIdConflicts([f('a', 's1', null)], [{ questionId: 'c', subjectId: 's1', externalId: 'X' }])).toEqual([])
    const problems = externalIdConflicts([f('a', 's1', 'X'), f('b', 's1', 'X', false)], [])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/^updates\[a\]/)
  })
})

describe('duplicateInsertResult (overlapping append imports)', () => {
  it('counts duplicates refused by the unique index as skipped', () => {
    const err = Object.assign(new Error('E11000'), {
      writeErrors: [{ index: 1, err: { code: 11000, index: 1 } }, { index: 3, code: 11000 }],
      insertedDocs: [{}, {}],
    })
    expect(duplicateInsertResult(err, 4)).toEqual({ inserted: 2, duplicates: [1, 3] })
  })
  it('rethrows other errors', () => {
    const other = Object.assign(new Error('boom'), { writeErrors: [{ index: 0, code: 121 }] })
    expect(() => duplicateInsertResult(other, 1)).toThrow('boom')
    expect(() => duplicateInsertResult(new Error('network'), 1)).toThrow('network')
  })
})

describe('orderExternalIdTransfers (MCP update_questions write order)', () => {
  const u = (id: string, takes: string | null, releases: string | null) => ({ id, takes, releases })
  it('runs the release before the assignment that needs it', () => {
    // A takes X, which B (listed later) releases by renaming to Y.
    const out = orderExternalIdTransfers([u('A', 's\0X', null), u('B', 's\0Y', 's\0X'), u('C', null, null)])
    expect('ordered' in out && out.ordered.map((x) => x.id)).toEqual(['B', 'C', 'A'])
  })
  it('handles chains and keeps request order otherwise', () => {
    const out = orderExternalIdTransfers([u('A', 's\0X', null), u('B', 's\0Y', 's\0X'), u('C', 's\0Z', 's\0Y')])
    expect('ordered' in out && out.ordered.map((x) => x.id)).toEqual(['C', 'B', 'A'])
    const plain = orderExternalIdTransfers([u('A', 's\0P', null), u('B', null, 's\0Q')])
    expect('ordered' in plain && plain.ordered.map((x) => x.id)).toEqual(['A', 'B'])
  })
  it('reports a swap as a cycle', () => {
    const out = orderExternalIdTransfers([u('A', 's\0Y', 's\0X'), u('B', 's\0X', 's\0Y'), u('C', null, null)])
    expect('cycle' in out && out.cycle.map((x) => x.id)).toEqual(['A', 'B'])
  })
  it('a question keeping its own id is not a dependency on itself', () => {
    const out = orderExternalIdTransfers([u('A', 's2\0X', 's1\0X')])
    expect('ordered' in out && out.ordered.map((x) => x.id)).toEqual(['A'])
  })
})
