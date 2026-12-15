export const meta = {
  name: 'mini-pipeline',
  description: 'Two items through two stages: a rhyme, then its letter count. Used by the OpenCode smoke test.',
}

const items = args?.items ?? ['apple', 'river']
// Optional harness model, e.g. 'opencode/big-pickle'; without it the harness picks its default.
const model = args?.model ? { model: args.model } : {}

return await pipeline(
  items,
  (item) =>
    agent(`Give one English word that rhymes with "${item}". Answer with that word only.`, {
      label: `rhyme ${item}`,
      ...model,
      dw: { permissions: { mode: 'read-only' } },
    }),
  (rhyme, item) =>
    agent(`How many letters are in the word "${String(rhyme).trim()}"?`, {
      label: `count ${item}`,
      ...model,
      schema: { type: 'object', properties: { word: { type: 'string' }, letters: { type: 'integer' } }, required: ['word', 'letters'] },
      dw: { permissions: { mode: 'read-only' } },
    }),
)
