import { APIError, type CollectionAfterDeleteHook, type CollectionBeforeValidateHook, type CollectionConfig } from 'payload'

import { isAdmin, isSignedIn } from '@/access'
import { previewOf } from '@/lib/questions/import'
import { OPTION_COUNT } from '@/lib/questions/validation'

const idOf = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    return id === undefined || id === null ? null : String(id)
  }
  return String(value)
}

/**
 * A question always belongs to a subject. The topic is optional even when the
 * subject is topical (unlike cards), but if set it must be under that subject.
 */
const topicBelongsToSubject: CollectionBeforeValidateHook = async ({ data, originalDoc, req }) => {
  if (!data) return data
  if (!('topic' in data) && !('subject' in data)) return data
  const subjectId = idOf('subject' in data ? data.subject : originalDoc?.subject)
  const topicId = idOf('topic' in data ? data.topic : originalDoc?.topic)
  if (!subjectId || !topicId) return data
  const topic = await req.payload.findByID({ collection: 'topics', id: topicId, depth: 0, overrideAccess: true, req })
  if (idOf((topic as { subject?: unknown }).subject) !== subjectId) {
    throw new APIError('The selected topic does not belong to the selected subject.', 400)
  }
  return data
}

/** Everyone's progress on a deleted question goes with it (admin UI, REST and MCP alike). */
const deleteProgress: CollectionAfterDeleteHook = async ({ id, req }) => {
  await req.payload.delete({
    collection: 'questionProgress',
    where: { question: { equals: id } },
    overrideAccess: true,
    req,
  })
}

const sameSubject = ({ siblingData }: { siblingData: unknown }) => {
  const subjectId = idOf((siblingData as { subject?: unknown } | null)?.subject)
  if (!subjectId) return false
  return { subject: { equals: subjectId } }
}

export const Questions: CollectionConfig = {
  slug: 'questions',
  labels: {
    singular: { en: 'Test question', cs: 'Testová otázka' },
    plural: { en: 'Test questions', cs: 'Testové otázky' },
  },
  admin: {
    useAsTitle: 'preview',
    group: { en: 'Content', cs: 'Obsah' },
    defaultColumns: ['preview', 'section', 'subject', 'correct', 'order'],
    listSearchableFields: ['stem', 'section', 'source'],
    pagination: { defaultLimit: 50 },
  },
  defaultSort: 'order',
  // (subject, externalId) is unique for imported questions: a partial index Payload can't
  // declare, created on init by ensureQuestionIndexes (src/lib/questions/indexes.ts).
  access: {
    read: isSignedIn,
    create: isAdmin,
    update: isAdmin,
    delete: isAdmin,
  },
  hooks: {
    beforeValidate: [topicBelongsToSubject],
    afterDelete: [deleteProgress],
  },
  fields: [
    {
      type: 'row',
      fields: [
        {
          name: 'subject',
          type: 'relationship',
          relationTo: 'subjects',
          required: true,
          index: true,
          label: { en: 'Subject', cs: 'Předmět' },
        },
        {
          name: 'topic',
          type: 'relationship',
          relationTo: 'topics',
          index: true,
          label: { en: 'Topic (optional)', cs: 'Téma (nepovinné)' },
          filterOptions: sameSubject,
        },
      ],
    },
    {
      type: 'row',
      fields: [
        {
          name: 'section',
          type: 'text',
          index: true,
          label: { en: 'Section', cs: 'Sekce' },
          admin: {
            description: {
              en: 'Free text used for filtering and stats, e.g. "Part 3: Basics".',
              cs: 'Volný text pro filtrování a statistiky, např. „Téma 3: Základy“.',
            },
          },
        },
        {
          name: 'source',
          type: 'text',
          label: { en: 'Source', cs: 'Zdroj' },
          admin: { description: { en: 'E.g. slide ids.', cs: 'Např. čísla snímků.' } },
        },
      ],
    },
    {
      name: 'stem',
      type: 'textarea',
      required: true,
      label: { en: 'Question', cs: 'Zadání' },
    },
    {
      name: 'options',
      type: 'array',
      required: true,
      minRows: OPTION_COUNT,
      maxRows: OPTION_COUNT,
      label: { en: 'Options (A–D)', cs: 'Možnosti (A–D)' },
      labels: {
        singular: { en: 'Option', cs: 'Možnost' },
        plural: { en: 'Options', cs: 'Možnosti' },
      },
      admin: {
        initCollapsed: false,
        components: { RowLabel: '@/admin/components/OptionRowLabel#default' },
      },
      fields: [
        { name: 'text', type: 'textarea', required: true, label: { en: 'Answer', cs: 'Odpověď' } },
        {
          name: 'explanation',
          type: 'textarea',
          required: true,
          label: { en: 'Explanation', cs: 'Vysvětlení' },
        },
      ],
    },
    {
      name: 'correct',
      type: 'number',
      required: true,
      min: 0,
      max: OPTION_COUNT - 1,
      label: { en: 'Correct option', cs: 'Správná možnost' },
      validate: (value: number | null | undefined) =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < OPTION_COUNT
          ? true
          : 'Enter 0–3 (0 = A, 1 = B, 2 = C, 3 = D).',
      admin: {
        position: 'sidebar',
        step: 1,
        description: { en: '0 = A, 1 = B, 2 = C, 3 = D', cs: '0 = A, 1 = B, 2 = C, 3 = D' },
      },
    },
    {
      name: 'externalId',
      type: 'text',
      index: true,
      label: { en: 'Import id', cs: 'ID z importu' },
      admin: {
        position: 'sidebar',
        description: {
          en: 'Id from the imported file; re-imports skip questions whose id already exists in the subject.',
          cs: 'ID z importovaného souboru; opakovaný import přeskočí otázky, jejichž ID už v předmětu je.',
        },
      },
    },
    {
      name: 'order',
      type: 'number',
      defaultValue: 0,
      label: { en: 'Order', cs: 'Pořadí' },
      admin: { position: 'sidebar' },
    },
    {
      name: 'note',
      type: 'textarea',
      label: { en: 'Note', cs: 'Poznámka' },
      admin: { position: 'sidebar' },
    },
    /* Plain-text start of the stem for `useAsTitle` and the list view. */
    {
      name: 'preview',
      type: 'text',
      label: { en: 'Question', cs: 'Otázka' },
      admin: { components: { Field: '@/admin/components/HiddenField#default' } },
      hooks: {
        beforeChange: [
          ({ data, value }) => {
            const stem = data?.stem
            if (typeof stem !== 'string') return value
            return previewOf(stem)
          },
        ],
      },
    },
  ],
}
