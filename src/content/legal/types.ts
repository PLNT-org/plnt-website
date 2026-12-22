export type LegalBlock =
  | { t: 'h2'; text: string }
  | { t: 'p'; text: string; label?: string }
  | { t: 'li'; text: string }

export interface LegalDoc {
  title: string
  date: string
  blocks: LegalBlock[]
}
