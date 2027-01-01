import { afterEach, beforeEach } from 'bun:test'

const SEVERITY = 'VX_INPUTS_STABILITY_SEVERITY'

/**
 * This file's runs keep going over an input that changed while its task ran,
 * as `inputs.stability.severity: 'warn'` has them: what they check is what
 * such a run saves. `'error'`, the default, is strict-inputs.test.ts.
 */
export function warnOnMove(): void {
  let before: string | undefined
  beforeEach(() => {
    before = process.env[SEVERITY]
    process.env[SEVERITY] = 'warn'
  })
  afterEach(() => {
    if (before === undefined) delete process.env[SEVERITY]
    else process.env[SEVERITY] = before
  })
}
