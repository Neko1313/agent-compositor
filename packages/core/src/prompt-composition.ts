const MAX_SECTIONS = 32;
const MAX_ADDED_CHARACTERS = 24_000;

/** Append complete, distinct section bodies to a turn's existing instructions. */
export function composePromptInstructions(base: unknown, composition: unknown): string {
  const instructions = typeof base === 'string' ? base : '';
  if (!composition || typeof composition !== 'object' || !('sections' in composition) || !Array.isArray(composition.sections)) return instructions;

  const parts = instructions ? [instructions] : [];
  const ids = new Set<string>();
  let remaining = MAX_ADDED_CHARACTERS;
  for (const section of composition.sections.slice(0, MAX_SECTIONS)) {
    if (!section || typeof section !== 'object' || typeof section.id !== 'string' || typeof section.text !== 'string') continue;
    const id = section.id.trim();
    const length = section.text.length + (parts.length ? 2 : 0);
    if (!id || ids.has(id) || length > remaining || !section.text.trim()) continue;
    ids.add(id);
    parts.push(section.text);
    remaining -= length;
  }
  return parts.join('\n\n');
}
