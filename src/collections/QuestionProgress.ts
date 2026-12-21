import type { CollectionConfig } from 'payload'
import { adminOrOwnerWhere, isAdmin, isSignedIn } from '@/access'

/**
 * Per-user state of one test-bank question. `mastered` = the last answer was
 * correct (a wrong answer clears it). Written by POST /api/questions/answers
 * (compare-and-set on `rev`, see src/lib/questions/progress.ts), zeroed by
 * POST /api/questions/reset, which also bumps `resetGen`; rows go away with
 * their question.
 */
export const QuestionProgress: CollectionConfig = {
  slug: 'questionProgress',
  labels: {
    singular: { en: 'Question progress', cs: 'Pokrok v otázce' },
    plural: { en: 'Question progress', cs: 'Pokrok v otázkách' },
  },
  admin: {
    useAsTitle: 'id',
    group: { en: 'System', cs: 'Systém' },
    defaultColumns: ['user', 'question', 'mastered', 'attempts', 'correctCount', 'lastAnsweredAt'],
  },
  access: {
    read: adminOrOwnerWhere,
    create: isSignedIn,
    update: adminOrOwnerWhere,
    delete: isAdmin,
  },
  indexes: [
    {
      fields: ['user', 'question'],
      unique: true,
    },
  ],
  fields: [
    {
      name: 'user',
      type: 'relationship',
      relationTo: 'users',
      required: true,
      index: true,
      label: { en: 'User', cs: 'Uživatel' },
    },
    {
      name: 'question',
      type: 'relationship',
      relationTo: 'questions',
      required: true,
      index: true,
      label: { en: 'Question', cs: 'Otázka' },
    },
    { name: 'attempts', type: 'number', defaultValue: 0, label: { en: 'Attempts', cs: 'Pokusy' } },
    { name: 'correctCount', type: 'number', defaultValue: 0, label: { en: 'Correct', cs: 'Správně' } },
    { name: 'lastCorrect', type: 'checkbox', defaultValue: false, label: { en: 'Last answer correct', cs: 'Poslední odpověď správně' } },
    { name: 'mastered', type: 'checkbox', defaultValue: false, index: true, label: { en: 'Mastered', cs: 'Zvládnuto' } },
    { name: 'lastAnsweredAt', type: 'date', label: { en: 'Last answered', cs: 'Naposledy zodpovězeno' } },
    {
      name: 'resetAt',
      type: 'date',
      label: { en: 'Reset at', cs: 'Resetováno' },
      admin: { readOnly: true },
    },
    /* Bumped by every reset; answers made under an older generation are ignored. */
    {
      name: 'resetGen',
      type: 'number',
      defaultValue: 0,
      label: { en: 'Reset generation', cs: 'Generace resetu' },
      admin: { readOnly: true },
    },
    /* Compare-and-set version, incremented by every write (answers and resets). */
    { name: 'rev', type: 'number', defaultValue: 0, admin: { hidden: true } },
    /* Ids of the latest answer events, so a resent batch is not counted twice. */
    {
      name: 'recentEventIds',
      type: 'text',
      hasMany: true,
      label: { en: 'Recent answer events', cs: 'Poslední odpovědi' },
      admin: { hidden: true },
    },
  ],
}
