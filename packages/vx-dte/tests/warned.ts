/** `run` whose runs go on over an input that changed while its task ran: what it checks is what they save. */
export const warned = (run: () => Promise<void>) => async (): Promise<void> => {
  process.env['VX_INPUTS_STABILITY_SEVERITY'] = 'warn'
  try {
    await run()
  } finally {
    delete process.env['VX_INPUTS_STABILITY_SEVERITY']
  }
}
