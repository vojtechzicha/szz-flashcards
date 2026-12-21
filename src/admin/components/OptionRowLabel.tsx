'use client'

import { useRowLabel } from '@payloadcms/ui'

/** Labels the question option rows A–D with the start of the answer text. */
export default function OptionRowLabel() {
  const { data, rowNumber } = useRowLabel<{ text?: string }>()
  const letter = 'ABCD'[rowNumber ?? 0] ?? String((rowNumber ?? 0) + 1)
  const text = (data?.text ?? '').replace(/\s+/g, ' ').trim()
  return <span>{text ? `${letter}: ${text.length > 60 ? `${text.slice(0, 59)}…` : text}` : letter}</span>
}
