export const meta = {
  name: 'q3-resume-probe-2',
  description: 'Probe: 2-stage pipeline where item 0 stage 1 finishes last',
  phases: [{ title: 'Probe' }],
}
phase('Probe')
const ITEMS = ['slow', 'fast']
return await pipeline(ITEMS,
  x => agent(
    x === 'slow'
      ? 'Automated cache test step. Do not use any tools. Write the integers from 1 to 1500 separated by commas, with no other text. Then on a final new line write exactly: S1-slow'
      : 'Automated cache test step. Do not use any tools. Reply with exactly: S1-fast',
    { model: 'haiku', effort: 'low', label: 'S1 ' + x, phase: 'Probe' }),
  (r, x) => agent('Automated cache test step. Do not use any tools. Reply with exactly: S2-' + x,
    { model: 'haiku', effort: 'low', label: 'S2 ' + x, phase: 'Probe' }),
)