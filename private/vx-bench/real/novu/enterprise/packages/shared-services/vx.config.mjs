import { build } from '../../../vx-preset.ts'

export default {
  tasks: {
    // The public repository holds none of its sources: this build writes nothing.
    build: build(undefined, []),
  },
}
