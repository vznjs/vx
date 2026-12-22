import { buildPlugin } from '../../../vx-preset.ts'

export default {
  tasks: {
    // The command writes that one file among its own sources.
    'build:plugin': {
      ...buildPlugin,
      inputs: { ...buildPlugin.inputs, files: ['**/*', '!src/admin/__admin-extensions__.js'] },
    },
  },
}
