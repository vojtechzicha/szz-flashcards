import { describe, expect, it } from 'vitest'

import { AnswerQueue, BACKOFF_MAX_MS, backoffDelay, BATCH_SIZE, queueKey, type PendingAnswer, type SendResult, type StorageLike } from './answer-queue'
import { applyAnswers, EMPTY_PROGRESS, parseAnswerBatch, RECENT_EVENTS, saveAnswers, type ProgressRow } from './progress'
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
  const row = (over: Partial<ProgressRow>): ProgressRow => ({ ...EMPTY_PROGRESS, ...over })

  it('creates progress from the first answers; mastered follows the newest one', () => {
    const { row: r, applied } = applyAnswers(null, [
      { eventId: 'b', correct: true, answeredAt: t(2) },
      { eventId: 'a', correct: false, answeredAt: t(1) },
    ])
    expect(applied).toBe(2)
    expect(r).toMatchObject({ attempts: 2, correctCount: 1, lastCorrect: true, mastered: true, lastAnsweredAt: t(2) })
    expect(r.recentEventIds).toEqual(['a', 'b'])
  })

  it('a wrong answer clears mastered', () => {
    const { row: r } = applyAnswers(row({ attempts: 3, correctCount: 3, lastCorrect: true, mastered: true, lastAnsweredAt: t(5) }), [
      { eventId: 'x', correct: false, answeredAt: t(6) },
    ])
    expect(r).toMatchObject({ attempts: 4, correctCount: 3, lastCorrect: false, mastered: false })
  })

  it('ignores replayed events whatever their timestamp (stable identity)', () => {
    const first = applyAnswers(null, [{ eventId: 'e1', correct: true, answeredAt: t(5) }]).row
    const replay = applyAnswers(first, [{ eventId: 'e1', correct: true, answeredAt: t(9) }])
    expect(replay.applied).toBe(0)
    expect(replay.row).toEqual(first)
  })

  it('counts a late older answer as an attempt without changing mastery', () => {
    const existing = row({ attempts: 1, correctCount: 1, lastCorrect: true, mastered: true, lastAnsweredAt: t(5), recentEventIds: ['n'] })
    const { row: r, applied } = applyAnswers(existing, [{ eventId: 'old', correct: false, answeredAt: t(4) }])
    expect(applied).toBe(1)
    expect(r).toMatchObject({ attempts: 2, correctCount: 1, mastered: true, lastAnsweredAt: t(5) })
  })

  it('skips older answers without an event id (cannot tell them from replays)', () => {
    const existing = row({ attempts: 1, lastAnsweredAt: t(5) })
    expect(applyAnswers(existing, [{ correct: false, answeredAt: t(5) }]).applied).toBe(0)
  })

  it('keeps batch order for equal timestamps (clamped batch): wrong then right ends mastered', () => {
    const { row: r } = applyAnswers(null, [
      { eventId: 'w', correct: false, answeredAt: t(3) },
      { eventId: 'r', correct: true, answeredAt: t(3) },
    ])
    expect(r.mastered).toBe(true)
    expect(r.attempts).toBe(2)
  })

  it('ignores answers from an older reset generation, independent of timestamps', () => {
    const reset = row({ resetAt: t(10), resetGen: 2 })
    const { applied, row: r } = applyAnswers(reset, [
      // Made before the reset but delivered after it, even with a clock running ahead (late timestamp).
      { eventId: 'stale', correct: true, answeredAt: t(50), gen: 1 },
      // Made after the reset on a device whose clock runs behind (early timestamp): still counts.
      { eventId: 'fresh', correct: false, answeredAt: t(5), gen: 2 },
      // Legacy answers without a generation count as generation 0.
      { eventId: 'legacy', correct: true, answeredAt: t(60) },
    ])
    expect(applied).toBe(1)
    expect(r).toMatchObject({ attempts: 1, correctCount: 0, mastered: false, lastAnsweredAt: t(5), resetGen: 2 })
  })

  it('a row never reset accepts generation 0', () => {
    expect(applyAnswers(null, [{ eventId: 'a', correct: true, answeredAt: t(1), gen: 0 }]).applied).toBe(1)
  })

  it('remembers only the latest event ids', () => {
    const many = Array.from({ length: RECENT_EVENTS + 5 }, (_, i) => ({ eventId: `e${i}`, correct: true, answeredAt: t(i) }))
    const { row: r } = applyAnswers(null, many)
    expect(r.recentEventIds).toHaveLength(RECENT_EVENTS)
    expect(r.recentEventIds.at(-1)).toBe(`e${RECENT_EVENTS + 4}`)
  })

  it('skips invalid timestamps', () => {
    expect(applyAnswers(null, [{ eventId: 'x', correct: true, answeredAt: 'nope' }]).applied).toBe(0)
  })
})

describe('saveAnswers (compare-and-set)', () => {
  const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString()

  /** In-memory store; `interleave` runs once before the first write, like a parallel request. */
  function memoryStore(initial: ProgressRow | null, interleave?: (s: ReturnType<typeof memoryStore>) => Promise<void>) {
    let stored: { row: ProgressRow; version: string } | null = initial ? { row: initial, version: 'v0' } : null
    let n = 0
    let pending = interleave
    const store = {
      writes: 0,
      get row() {
        return stored?.row ?? null
      },
      async load() {
        return stored ? { row: stored.row, version: stored.version } : null
      },
      async insert(row: ProgressRow) {
        if (pending) {
          const run = pending
          pending = undefined
          await run(store)
        }
        if (stored) return 'conflict' as const
        stored = { row, version: `v${++n}` }
        store.writes++
        return 'ok' as const
      },
      async replace(version: string, row: ProgressRow) {
        if (pending) {
          const run = pending
          pending = undefined
          await run(store)
        }
        if (!stored || stored.version !== version) return 'conflict' as const
        stored = { row, version: `v${++n}` }
        store.writes++
        return 'ok' as const
      },
    }
    return store
  }

  it('merges into a row another request changed in the meantime (no lost attempt, newest wins)', async () => {
    const start: ProgressRow = { ...EMPTY_PROGRESS, attempts: 1, correctCount: 0, lastAnsweredAt: t(1), recentEventIds: ['a'] }
    const store = memoryStore(start, async (s) => {
      // A parallel request saves a NEWER correct answer first.
      await saveAnswers(s, [{ eventId: 'c', correct: true, answeredAt: t(3) }])
    })
    // This request carries an OLDER wrong answer.
    await saveAnswers(store, [{ eventId: 'b', correct: false, answeredAt: t(2) }])
    expect(store.row).toMatchObject({ attempts: 3, correctCount: 1, mastered: true, lastAnsweredAt: t(3) })
    expect(store.row!.recentEventIds.sort()).toEqual(['a', 'b', 'c'])
  })

  it('falls back to merging when a parallel request inserted the row first', async () => {
    const store = memoryStore(null, async (s) => {
      await saveAnswers(s, [{ eventId: 'p', correct: true, answeredAt: t(5) }])
    })
    expect(await saveAnswers(store, [{ eventId: 'q', correct: true, answeredAt: t(6) }])).toBe(1)
    expect(store.row).toMatchObject({ attempts: 2, correctCount: 2, mastered: true })
  })

  it('re-reads a reset that happened during the request and drops the older answer', async () => {
    const start: ProgressRow = { ...EMPTY_PROGRESS, attempts: 4, mastered: true, lastAnsweredAt: t(1) }
    const store = memoryStore(start, async (s) => {
      const cur = await s.load()
      await s.replace(cur!.version, { ...EMPTY_PROGRESS, resetAt: t(10), resetGen: 1 })
    })
    expect(await saveAnswers(store, [{ eventId: 'late', correct: true, answeredAt: t(9), gen: 0 }])).toBe(0)
    expect(store.row).toMatchObject({ attempts: 0, mastered: false, resetGen: 1 })
  })

  it('writes nothing when nothing applies', async () => {
    const store = memoryStore({ ...EMPTY_PROGRESS, recentEventIds: ['a'], lastAnsweredAt: t(1), attempts: 1 })
    expect(await saveAnswers(store, [{ eventId: 'a', correct: true, answeredAt: t(1) }])).toBe(0)
    expect(store.writes).toBe(0)
  })

  it('gives up after too many conflicts', async () => {
    const store = {
      load: async () => ({ row: EMPTY_PROGRESS, version: 'v' }),
      insert: async () => 'conflict' as const,
      replace: async () => 'conflict' as const,
    }
    await expect(saveAnswers(store, [{ eventId: 'x', correct: true, answeredAt: t(1) }])).rejects.toThrow()
  })
})

describe('parseAnswerBatch', () => {
  const a = { eventId: 'e1', questionId: 'q1', correct: true, answeredAt: '2026-01-01T00:00:00.000Z' }
  const now = Date.parse('2026-06-01T00:00:00.000Z')
  it('accepts a valid batch with its owner', () => {
    expect(parseAnswerBatch({ userId: 'u1', answers: [a] }, now)).toEqual({ userId: 'u1', answers: [{ ...a, gen: 0 }] })
    expect(parseAnswerBatch({ userId: 'u1', answers: [{ ...a, gen: 3 }] }, now)?.answers[0].gen).toBe(3)
    expect(parseAnswerBatch({ userId: 'u1', answers: [{ ...a, gen: -1 }] }, now)).toBeNull()
    expect(parseAnswerBatch({ answers: [a] }, now)?.userId).toBeNull()
  })

  it('shifts a batch from a clock running ahead as a whole, keeping order and spacing', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    const at = (ms: number) => new Date(ms).toISOString()
    const batch = {
      answers: [
        { ...a, eventId: 'w', answeredAt: at(base + 3_600_000) },
        { ...a, eventId: 'r', answeredAt: at(base + 3_605_000) },
      ],
    }
    const out = parseAnswerBatch(batch, base)!.answers
    expect(out.map((x) => x.answeredAt)).toEqual([at(base - 5_000), at(base)])
    expect(out.map((x) => x.eventId)).toEqual(['w', 'r'])
    // Slight skew (under a minute) is left alone.
    const slight = parseAnswerBatch({ answers: [{ ...a, answeredAt: at(base + 30_000) }] }, base)!.answers
    expect(slight[0].answeredAt).toBe(at(base + 30_000))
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

  it('exclusive() waits for the batch in flight and holds new sends until done (progress reset)', async () => {
    const storage = new MemoryStorage()
    const log: string[] = []
    let release!: () => void
    const queue = new AnswerQueue({
      userId: 'u1',
      storage,
      send: (batch) => {
        log.push(`send ${batch.map((x) => x.eventId).join(',')}`)
        if (batch[0].eventId === 'e1') return new Promise<SendResult>((r) => (release = () => r('ok')))
        return Promise.resolve('ok')
      },
    })
    queue.enqueue(answer(1)) // e1 goes in flight
    const reset = queue.exclusive(async () => {
      log.push('reset')
      queue.enqueue(answer(2)) // answered meanwhile: must not be sent during the reset
      log.push(`pending ${queue.pending().length}`)
    })
    await Promise.resolve()
    expect(log).toEqual(['send e1'])
    release()
    await reset
    await queue.flush()
    expect(log).toEqual(['send e1', 'reset', 'pending 1', 'send e2'])
    expect(queue.pending()).toEqual([])
  })

  it('exclusive() releases the pause when the reset fails', async () => {
    const storage = new MemoryStorage()
    const queue = new AnswerQueue({ userId: 'u1', storage, send: async () => 'ok' })
    await expect(queue.exclusive(async () => { throw new Error('offline') })).rejects.toThrow('offline')
    queue.enqueue(answer(3))
    await queue.flush()
    expect(queue.pending()).toEqual([])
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

describe('revFilter (progress compare-and-set version)', () => {
  it('matches rows written before rev existed as version 0', async () => {
    const { revFilter } = await import('./progress-store')
    expect(revFilter(0)).toEqual({ $or: [{ rev: 0 }, { rev: { $exists: false } }, { rev: null }] })
    expect(revFilter(4)).toEqual({ rev: 4 })
  })
})
