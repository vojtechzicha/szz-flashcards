import { describe, expect, it } from 'vitest'

import { REINSERT_OFFSET_MAX, REINSERT_OFFSET_MIN } from './learning'
import {
  advanceQuiz,
  answerQuiz,
  applyMastery,
  createQuiz,
  currentQuestionId,
  inSections,
  isQuizDone,
  NO_SECTION,
  quizProgress,
  restartQuiz,
  restoreQuiz,
  sectionKey,
  sectionStats,
  selectSessionIds,
  shuffleOptions,
  type QuizState,
} from './questions'

const bank = [
  { id: 'q1', section: 'Part 1' },
  { id: 'q2', section: 'Part 1' },
  { id: 'q3', section: 'Part 2' },
  { id: 'q4', section: null },
  { id: 'q5', section: '  ' },
  { id: 'q6', section: 'Part 2' },
]

/** Deterministic rand from a fixed sequence (cycled). */
const seq = (...values: number[]) => {
  let i = 0
  return () => values[i++ % values.length]
}

const stateOf = (overrides: Partial<QuizState>): QuizState => ({
  version: 1,
  mode: 'learn',
  questionIds: [],
  queue: [],
  optionOrder: [0, 1, 2, 3],
  answered: null,
  answeredCount: 0,
  correctCount: 0,
  wrongIds: [],
  ...overrides,
})

describe('sections', () => {
  it('maps blank sections to the no-section bucket', () => {
    expect(sectionKey(null)).toBe(NO_SECTION)
    expect(sectionKey('  ')).toBe(NO_SECTION)
    expect(sectionKey(' Part 1 ')).toBe('Part 1')
  })

  it('counts totals and mastered per section, unsectioned last', () => {
    const stats = sectionStats(bank, new Set(['q1', 'q4', 'q6']))
    expect(stats).toEqual([
      { key: 'Part 1', section: 'Part 1', total: 2, mastered: 1 },
      { key: 'Part 2', section: 'Part 2', total: 2, mastered: 1 },
      { key: NO_SECTION, section: null, total: 2, mastered: 1 },
    ])
  })

  it('filters by section keys; empty filter means all', () => {
    expect(inSections(bank, []).map((q) => q.id)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6'])
    expect(inSections(bank, ['Part 2', NO_SECTION]).map((q) => q.id)).toEqual(['q3', 'q4', 'q5', 'q6'])
  })
})

describe('selectSessionIds', () => {
  const mastered = new Set(['q1', 'q3'])
  it('fresh scope takes every question in the sections', () => {
    expect(selectSessionIds(bank, { sections: ['Part 1', 'Part 2'], scope: 'fresh', mastered })).toEqual(['q1', 'q2', 'q3', 'q6'])
  })
  it('overall scope skips mastered questions', () => {
    expect(selectSessionIds(bank, { sections: ['Part 1', 'Part 2'], scope: 'overall', mastered })).toEqual(['q2', 'q6'])
    expect(selectSessionIds(bank, { sections: [], scope: 'overall', mastered })).toEqual(['q2', 'q4', 'q5', 'q6'])
  })
})

describe('applyMastery', () => {
  it('last answer wins: correct masters, wrong clears', () => {
    const out = applyMastery(new Set(['a', 'b']), [
      { questionId: 'a', correct: false },
      { questionId: 'c', correct: true },
      { questionId: 'd', correct: true },
      { questionId: 'd', correct: false },
      { questionId: 'b', correct: false },
      { questionId: 'b', correct: true },
    ])
    expect([...out].sort()).toEqual(['b', 'c'])
  })
})

describe('shuffleOptions', () => {
  it('is always a permutation of 0..3', () => {
    for (let r = 0; r < 1; r += 0.07) {
      expect([...shuffleOptions(() => r)].sort()).toEqual([0, 1, 2, 3])
    }
  })
  it('varies with the random source', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 200; i++) seen.add(shuffleOptions().join(''))
    expect(seen.size).toBeGreaterThan(5)
  })
})

describe('createQuiz', () => {
  it('shuffles the ids once, dedupes, starts unanswered', () => {
    const s = createQuiz('shuffle', ['a', 'b', 'c', 'a'], () => 0)
    expect([...s.questionIds].sort()).toEqual(['a', 'b', 'c'])
    expect(s.queue).toEqual(s.questionIds)
    expect(s.answered).toBeNull()
    expect(currentQuestionId(s)).toBe(s.queue[0])
  })
  it('handles an empty set', () => {
    const s = createQuiz('learn', [])
    expect(isQuizDone(s)).toBe(true)
    expect(currentQuestionId(s)).toBeNull()
  })
})

describe('answerQuiz', () => {
  it('records a correct answer', () => {
    const s = answerQuiz(stateOf({ questionIds: ['a'], queue: ['a'] }), 2, 2)
    expect(s.answered).toEqual({ choice: 2, correct: true })
    expect(s.correctCount).toBe(1)
    expect(s.answeredCount).toBe(1)
    expect(s.wrongIds).toEqual([])
  })
  it('records a wrong answer once in wrongIds', () => {
    let s = stateOf({ questionIds: ['a'], queue: ['a'], wrongIds: ['a'] })
    s = answerQuiz(s, 0, 1)
    expect(s.wrongIds).toEqual(['a'])
    expect(s.correctCount).toBe(0)
  })
  it('ignores a second answer to the same showing', () => {
    const s = answerQuiz(stateOf({ questionIds: ['a'], queue: ['a'] }), 0, 1)
    expect(answerQuiz(s, 1, 1)).toBe(s)
  })
  it('does nothing when the deck is empty', () => {
    const s = stateOf({})
    expect(answerQuiz(s, 0, 0)).toBe(s)
  })
})

describe('advanceQuiz', () => {
  it('needs an answer first', () => {
    const s = stateOf({ questionIds: ['a', 'b'], queue: ['a', 'b'] })
    expect(advanceQuiz(s)).toBe(s)
  })

  it('shuffle mode drops the question whether right or wrong', () => {
    let s = stateOf({ mode: 'shuffle', questionIds: ['a', 'b', 'c'], queue: ['a', 'b', 'c'] })
    s = advanceQuiz(answerQuiz(s, 0, 1), () => 0)
    expect(s.queue).toEqual(['b', 'c'])
    expect(s.answered).toBeNull()
    s = advanceQuiz(answerQuiz(s, 1, 1), () => 0)
    expect(s.queue).toEqual(['c'])
    expect(quizProgress(s)).toMatchObject({ total: 3, position: 3, remaining: 1, correct: 1, answered: 2 })
  })

  it('learn mode removes a correctly answered question', () => {
    const s = advanceQuiz(answerQuiz(stateOf({ questionIds: ['a', 'b'], queue: ['a', 'b'] }), 1, 1), () => 0)
    expect(s.queue).toEqual(['b'])
  })

  it('learn mode re-inserts a wrong answer at offset MIN when rand=0', () => {
    const q = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const s = advanceQuiz(answerQuiz(stateOf({ questionIds: q, queue: q }), 0, 1), () => 0)
    expect(s.queue).toEqual(['b', 'c', 'a', 'd', 'e', 'f', 'g'])
  })

  it('learn mode re-inserts a wrong answer at offset MAX when rand≈1', () => {
    const q = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const s = advanceQuiz(answerQuiz(stateOf({ questionIds: q, queue: q }), 0, 1), seq(0.999, 0))
    expect(s.queue).toEqual(['b', 'c', 'd', 'e', 'f', 'a', 'g'])
  })

  it('keeps the offset within [MIN, MAX] and clamps to the deck', () => {
    const q = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    for (let r = 0; r < 1; r += 0.01) {
      const s = advanceQuiz(answerQuiz(stateOf({ questionIds: q, queue: q }), 0, 1), seq(r, 0))
      const pos = s.queue.indexOf('a')
      expect(pos).toBeGreaterThanOrEqual(REINSERT_OFFSET_MIN)
      expect(pos).toBeLessThanOrEqual(REINSERT_OFFSET_MAX)
    }
    const short = advanceQuiz(answerQuiz(stateOf({ questionIds: ['a', 'b'], queue: ['a', 'b'] }), 0, 1), () => 0.999)
    expect(short.queue).toEqual(['b', 'a'])
    const sole = advanceQuiz(answerQuiz(stateOf({ questionIds: ['a'], queue: ['a'] }), 0, 1), () => 0.5)
    expect(sole.queue).toEqual(['a'])
  })

  it('learn session ends only when every question was answered correctly once', () => {
    let s = createQuiz('learn', ['a', 'b', 'c'], () => 0.3)
    const correct: Record<string, number> = { a: 0, b: 1, c: 2 }
    const wrongOnce = new Set<string>()
    let steps = 0
    while (!isQuizDone(s) && steps++ < 50) {
      const id = currentQuestionId(s)!
      // First showing of each question is answered wrong, the next one right.
      const choice = wrongOnce.has(id) ? correct[id] : (correct[id] + 1) % 4
      wrongOnce.add(id)
      s = advanceQuiz(answerQuiz(s, choice, correct[id]))
    }
    expect(isQuizDone(s)).toBe(true)
    expect(s.answeredCount).toBe(6)
    expect(s.correctCount).toBe(3)
    expect([...s.wrongIds].sort()).toEqual(['a', 'b', 'c'])
    expect(quizProgress(s)).toMatchObject({ total: 3, position: 3, remaining: 0 })
  })

  it('reshuffles the option order for every showing', () => {
    let s = stateOf({ questionIds: ['a', 'b'], queue: ['a', 'b'], optionOrder: [0, 1, 2, 3] })
    s = advanceQuiz(answerQuiz(s, 0, 0), () => 0)
    expect([...s.optionOrder].sort()).toEqual([0, 1, 2, 3])
    expect(s.optionOrder).not.toEqual([0, 1, 2, 3])
  })
})

describe('restartQuiz', () => {
  it('keeps the question set and resets counters', () => {
    let s = createQuiz('shuffle', ['a', 'b', 'c'])
    s = advanceQuiz(answerQuiz(s, 0, 1))
    const r = restartQuiz(s)
    expect([...r.questionIds].sort()).toEqual(['a', 'b', 'c'])
    expect(r.queue.length).toBe(3)
    expect(r.answeredCount).toBe(0)
    expect(r.wrongIds).toEqual([])
  })
})

describe('restoreQuiz', () => {
  const existing = new Set(['a', 'b', 'c', 'd'])

  it('round-trips a saved state', () => {
    const s = answerQuiz(createQuiz('learn', ['a', 'b', 'c']), 0, 1)
    const restored = restoreQuiz(JSON.parse(JSON.stringify(s)), existing)
    expect(restored).toEqual(s)
  })

  it('drops deleted questions and re-rolls the current showing if it was removed', () => {
    const s = stateOf({
      questionIds: ['x', 'a', 'b'],
      queue: ['x', 'b'],
      wrongIds: ['x', 'a'],
      answered: { choice: 1, correct: false },
      answeredCount: 3,
      correctCount: 1,
    })
    const restored = restoreQuiz(s, existing)!
    expect(restored.questionIds).toEqual(['a', 'b'])
    expect(restored.queue).toEqual(['b'])
    expect(restored.wrongIds).toEqual(['a'])
    expect(restored.answered).toBeNull()
  })

  it('rejects garbage', () => {
    expect(restoreQuiz(null, existing)).toBeNull()
    expect(restoreQuiz({ version: 2 }, existing)).toBeNull()
    expect(restoreQuiz({ ...stateOf({ questionIds: ['zz'], queue: ['zz'] }) }, existing)).toBeNull()
    expect(restoreQuiz({ ...stateOf({ questionIds: ['a'], queue: ['a'] }), answeredCount: -1 }, existing)).toBeNull()
  })

  it('repairs an invalid option order', () => {
    const restored = restoreQuiz(stateOf({ questionIds: ['a'], queue: ['a'], optionOrder: [0, 0, 1, 2] }), existing)!
    expect([...restored.optionOrder].sort()).toEqual([0, 1, 2, 3])
  })
})
