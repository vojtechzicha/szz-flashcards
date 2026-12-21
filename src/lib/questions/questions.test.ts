import { describe, expect, it } from 'vitest'

import { AnswerQueue, BACKOFF_MAX_MS, backoffDelay, BATCH_SIZE, queueKey, type PendingAnswer, type SendResult, type StorageLike } from './answer-queue'
import { applyAnswers, parseAnswerBatch } from './progress'
import { listSessions, loadSession, saveSession } from './session-store'
import { mergeQuestionPatch, normalizeQuestion, prepareCreateItems, questionProblems } from './validation'
import { createQuiz } from '@/lib/learning/questions'

// Neutral dummy content only: this repository is public.
const valid = {
  stem: 'Which colour do you get by mixing blue and yellow?',
  options: [
    { text: 'Green', explanation: 'Blue and yellow pigments mix to green.' },
    { text: 'Purple', explanation: 'Purple needs red and blue.' },
    { text: 'Orange', explanation: 'Orange needs red and yellow.' },
    { text: 'Brown', explanation: 'Brown is a mix of all three primaries.' },
  ],
  correct: 0,
}

class MemoryStorage implements StorageLike {
  map = new Map<string, string>()
  getItem(k: string) {
    return this.map.get(k) ?? null
  }
  setItem(k: string, v: string) {
    this.map.set(k, v)
  }
  removeItem(k: string) {
    this.map.delete(k)
  }
}

describe('questionProblems', () => {
  it('accepts a valid question', () => {
    expect(questionProblems(valid)).toEqual([])
    expect(questionProblems({ ...valid, section: 'Part 1', source: 'S-01', note: null })).toEqual([])
  })

  it('requires exactly four options', () => {
    expect(questionProblems({ ...valid, options: valid.options.slice(0, 3) })).toEqual([
      'question.options: exactly 4 options required, got 3.',
    ])
    expect(questionProblems({ ...valid, options: [...valid.options, valid.options[0]] })[0]).toMatch(/exactly 4/)
    expect(questionProblems({ ...valid, options: undefined })[0]).toMatch(/options: required/)
  })

  it('requires text and explanation for every option', () => {
    const options = valid.options.map((o, i) => (i === 2 ? { text: ' ', explanation: '' } : o))
    expect(questionProblems({ ...valid, options }, 'items[3]')).toEqual([
      'items[3].options[2].text: required.',
      'items[3].options[2].explanation: required.',
    ])
  })

  it('requires a correct index 0–3', () => {
    for (const correct of [-1, 4, 1.5, '1', undefined]) {
      expect(questionProblems({ ...valid, correct })).toHaveLength(1)
    }
    for (const correct of [0, 1, 2, 3]) expect(questionProblems({ ...valid, correct })).toEqual([])
  })

  it('requires a stem and checks lengths', () => {
    expect(questionProblems({ ...valid, stem: '  ' })).toEqual(['question.stem: required.'])
    expect(questionProblems({ ...valid, stem: 'x'.repeat(5001) })[0]).toMatch(/longer than 5000/)
    expect(questionProblems({ ...valid, section: 'x'.repeat(201) })[0]).toMatch(/section: longer/)
    expect(questionProblems({ ...valid, source: 42 })[0]).toMatch(/source: must be text/)
  })

  it('normalizes whitespace and blank optionals', () => {
    const n = normalizeQuestion({ ...valid, stem: '  Q?  ', section: '  ', source: ' S-1 ', note: '' })
    expect(n.stem).toBe('Q?')
    expect(n.section).toBeNull()
    expect(n.source).toBe('S-1')
    expect(n.note).toBeNull()
  })
})

describe('applyAnswers', () => {
  const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString()

  it('creates progress from the first answers; mastered follows the last one', () => {
    const { row, applied } = applyAnswers(null, [
      { correct: true, answeredAt: t(2) },
      { correct: false, answeredAt: t(1) },
    ])
    expect(applied).toBe(2)
    expect(row).toEqual({ attempts: 2, correctCount: 1, lastCorrect: true, mastered: true, lastAnsweredAt: t(2) })
  })

  it('a wrong answer clears mastered', () => {
    const { row } = applyAnswers(
      { attempts: 3, correctCount: 3, lastCorrect: true, mastered: true, lastAnsweredAt: t(5) },
      [{ correct: false, answeredAt: t(6) }],
    )
    expect(row).toMatchObject({ attempts: 4, correctCount: 3, lastCorrect: false, mastered: false })
  })

  it('ignores replays and answers older than the stored one', () => {
    const existing = { attempts: 1, correctCount: 1, lastCorrect: true, mastered: true, lastAnsweredAt: t(5) }
    const { row, applied } = applyAnswers(existing, [
      { correct: true, answeredAt: t(5) },
      { correct: false, answeredAt: t(4) },
    ])
    expect(applied).toBe(0)
    expect(row).toEqual(existing)
  })

  it('skips invalid timestamps', () => {
    expect(applyAnswers(null, [{ correct: true, answeredAt: 'nope' }]).applied).toBe(0)
  })
})

describe('parseAnswerBatch', () => {
  const a = { eventId: 'e1', questionId: 'q1', correct: true, answeredAt: '2026-01-01T00:00:00.000Z' }
  it('accepts a valid batch', () => {
    expect(parseAnswerBatch({ answers: [a] }, Date.parse('2026-06-01T00:00:00.000Z'))).toEqual([a])
  })
  it('clamps timestamps from a clock running ahead', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z')
    const ahead = { ...a, answeredAt: '2026-01-01T01:00:00.000Z' }
    const slight = { ...a, answeredAt: '2026-01-01T00:00:30.000Z' }
    expect(parseAnswerBatch({ answers: [ahead, slight] }, now)?.map((x) => x.answeredAt)).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:30.000Z',
    ])
  })

  it('rejects malformed batches', () => {
    expect(parseAnswerBatch(null)).toBeNull()
    expect(parseAnswerBatch({ answers: [] })).toBeNull()
    expect(parseAnswerBatch({ answers: [{ ...a, correct: 'yes' }] })).toBeNull()
    expect(parseAnswerBatch({ answers: [{ ...a, answeredAt: 'x' }] })).toBeNull()
    expect(parseAnswerBatch({ answers: [{ ...a, questionId: '' }] })).toBeNull()
    expect(parseAnswerBatch({ answers: Array(201).fill(a) })).toBeNull()
  })
})

describe('AnswerQueue', () => {
  const answer = (n: number, subjectId = 's1'): PendingAnswer => ({
    eventId: `e${n}`,
    questionId: `q${n}`,
    subjectId,
    correct: n % 2 === 0,
    answeredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
  })

  function setup(results: SendResult[] | ((batch: PendingAnswer[]) => SendResult)) {
    const storage = new MemoryStorage()
    const sent: PendingAnswer[][] = []
    const timers: Array<{ fn: () => void; ms: number }> = []
    let i = 0
    const queue = new AnswerQueue({
      userId: 'u1',
      storage,
      send: async (batch) => {
        sent.push(batch)
        if (typeof results === 'function') return results(batch)
        return results[i++] ?? 'ok'
      },
      setTimer: (fn, ms) => {
        timers.push({ fn, ms })
        return timers.length
      },
      clearTimer: () => {},
    })
    return { storage, sent, timers, queue }
  }

  it('persists answers and removes them once delivered', async () => {
    const { queue, storage, sent } = setup(['ok'])
    queue.enqueue(answer(1))
    await queue.flush()
    expect(sent).toEqual([[answer(1)]])
    expect(queue.pending()).toEqual([])
    expect(storage.getItem(queueKey('u1'))).toBeNull()
  })

  it('keeps answers on failure and retries with backoff', async () => {
    const { queue, sent, timers } = setup(['retry', 'retry', 'ok'])
    queue.enqueue(answer(1))
    await queue.flush()
    expect(queue.pending()).toHaveLength(1)
    expect(queue.lastError).toBe(true)
    expect(timers.map((t) => t.ms)).toEqual([1000])
    timers[0].fn()
    await queue.flush()
    expect(timers.map((t) => t.ms)).toEqual([1000, 2000])
    timers[1].fn()
    await queue.flush()
    expect(queue.pending()).toEqual([])
    expect(queue.lastError).toBe(false)
    expect(sent).toHaveLength(3)
  })

  it('treats a thrown send (offline) as retry', async () => {
    const storage = new MemoryStorage()
    const queue = new AnswerQueue({ userId: 'u1', storage, send: async () => { throw new TypeError('Failed to fetch') } })
    queue.enqueue(answer(1))
    await queue.flush()
    expect(queue.pending()).toHaveLength(1)
  })

  it('sends FIFO batches and survives a reload (new instance, same storage)', async () => {
    const { storage } = setup([])
    const offline = new AnswerQueue({ userId: 'u1', storage, send: async () => 'retry' })
    for (let n = 0; n < BATCH_SIZE + 5; n++) offline.enqueue(answer(n))
    await offline.flush()
    const sent: string[][] = []
    const online = new AnswerQueue({
      userId: 'u1',
      storage,
      send: async (b) => {
        sent.push(b.map((a) => a.eventId))
        return 'ok'
      },
    })
    expect(online.pending()).toHaveLength(BATCH_SIZE + 5)
    await online.flush()
    expect(sent.map((b) => b.length)).toEqual([BATCH_SIZE, 5])
    expect(sent.flat()[0]).toBe('e0')
    expect(online.pending()).toEqual([])
  })

  it('drops a batch the server rejects as malformed instead of jamming', async () => {
    const { queue } = setup(['drop'])
    queue.enqueue(answer(1))
    await queue.flush()
    expect(queue.pending()).toEqual([])
  })

  it('keeps answers enqueued while a send is in flight', async () => {
    let release!: () => void
    const storage = new MemoryStorage()
    const queue = new AnswerQueue({
      userId: 'u1',
      storage,
      send: (batch) =>
        new Promise<SendResult>((resolve) => {
          if (batch[0].eventId === 'e1') release = () => resolve('ok')
          else resolve('ok')
        }),
    })
    queue.enqueue(answer(1))
    queue.enqueue(answer(2))
    release()
    await queue.flush()
    expect(queue.pending()).toEqual([])
  })

  it('removeWhere drops queued answers (progress reset)', () => {
    const storage = new MemoryStorage()
    const queue = new AnswerQueue({ userId: 'u1', storage, send: async () => 'retry' })
    queue.enqueue(answer(1, 's1'))
    queue.enqueue(answer(2, 's2'))
    queue.removeWhere((a) => a.subjectId === 's1')
    expect(queue.pending().map((a) => a.eventId)).toEqual(['e2'])
  })

  it('caps the backoff', () => {
    expect(backoffDelay(1)).toBe(1000)
    expect(backoffDelay(4)).toBe(8000)
    expect(backoffDelay(30)).toBe(BACKOFF_MAX_MS)
  })
})

describe('session store', () => {
  it('saves, lists and loads sessions per mode and scope', () => {
    const storage = new MemoryStorage()
    const state = createQuiz('learn', ['a', 'b'])
    saveSession(storage, 'u1', 's1', { mode: 'learn', scope: 'overall', sections: ['Part 1'], state, savedAt: 'now' })
    saveSession(storage, 'u1', 's2', { mode: 'shuffle', scope: 'fresh', sections: [], state, savedAt: 'now' })
    expect(listSessions(storage, 'u1', 's1').map((s) => `${s.mode}:${s.scope}`)).toEqual(['learn:overall'])
    expect(loadSession(storage, 'u1', 's1', 'learn', 'overall')?.sections).toEqual(['Part 1'])
    expect(loadSession(storage, 'u1', 's1', 'shuffle', 'fresh')).toBeNull()
    expect(loadSession(storage, 'u2', 's1', 'learn', 'overall')).toBeNull()
  })

  it('ignores corrupt entries', () => {
    const storage = new MemoryStorage()
    storage.setItem('qb:session:v1:u1:s1:learn:fresh', '{nope')
    expect(listSessions(storage, 'u1', 's1')).toEqual([])
  })
})

describe('prepareCreateItems (MCP create_questions)', () => {
  it('applies batch defaults and normalizes', () => {
    const { problems, planned } = prepareCreateItems(
      [
        { ...valid, stem: '  First? ' },
        { ...valid, section: 'Part 2', topic_id: 't9' },
        { ...valid, subject_id: 's2' },
      ],
      { subject_id: 's1', topic_id: 't1', section: 'Part 1' },
    )
    expect(problems).toEqual([])
    expect(planned.map((p) => [p.subjectId, p.topicId, p.section, p.stem.slice(0, 6)])).toEqual([
      ['s1', 't1', 'Part 1', 'First?'],
      ['s1', 't9', 'Part 2', 'Which '],
      ['s2', null, 'Part 1', 'Which '],
    ])
  })

  it('reports every broken item and plans none of them', () => {
    const { problems, planned } = prepareCreateItems([
      { ...valid, subject_id: 's1' },
      { ...valid, subject_id: 's1', options: valid.options.slice(0, 2) },
      { ...valid, correct: 7 },
    ])
    expect(planned.map((p) => p.index)).toEqual([0])
    expect(problems).toEqual([
      'questions[1].options: exactly 4 options required, got 2.',
      'questions[2]: give subject_id (or topic_id).',
      'questions[2].correct: must be the index of the correct option, 0–3 (0 = A).',
    ])
  })
})

describe('mergeQuestionPatch (MCP update_questions)', () => {
  const before = { ...valid, section: 'Part 1', source: null, note: null, order: 3 }

  it('validates the merged question and lists only real changes', () => {
    const { changes, problems, merged } = mergeQuestionPatch(before, { correct: 2, section: ' Part 1 ', source: 'S-9' })
    expect(problems).toEqual([])
    expect(Object.keys(changes)).toEqual(['correct', 'source'])
    expect(merged.correct).toBe(2)
  })

  it('rejects a patch that breaks the question', () => {
    expect(mergeQuestionPatch(before, { options: valid.options.slice(0, 3) }).problems[0]).toMatch(/exactly 4/)
    expect(mergeQuestionPatch(before, { correct: 4 }).problems).toHaveLength(1)
  })

  it('clears optional fields with null', () => {
    const { changes } = mergeQuestionPatch(before, { section: null })
    expect(changes).toEqual({ section: { from: 'Part 1', to: null } })
  })
})
