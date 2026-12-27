/**
 * Resolve a label by name from a list of labels.
 *
 * An exact (case-insensitive) name match always wins. Only when no label has
 * that exact name does the lookup fall back to the first case-insensitive
 * substring match, so "ux" resolves to the label "ux" rather than "UI/UX"
 * regardless of list order, while a partial name such as "back" still finds
 * "Backend".
 *
 * An empty or whitespace-only name matches nothing: as a substring it would
 * otherwise match every label.
 */
export function findLabelByName<T extends { name: string }>(
  labels: readonly T[] | undefined,
  labelName: string,
): T | undefined {
  if (!labels || !labelName.trim()) return undefined

  const nameLower = labelName.toLowerCase()
  const exactMatch = labels.find((l) => l.name.toLowerCase() === nameLower)
  const substringMatch = labels.find((l) => l.name.toLowerCase().includes(nameLower))

  return exactMatch ?? substringMatch
}
