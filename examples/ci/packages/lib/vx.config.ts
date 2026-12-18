import { defineProject } from '@vzn/vx/config'

export default defineProject({
  tasks: {
    lint: {
      exec: { command: 'grep -q . src/*.js' },
      inputs: { files: ['src/**'] },
      outputs: { files: [] },
      cache: true,
    },
    build: {
      exec: { command: 'mkdir -p dist && cp src/*.js dist/' },
      // package.json's `exports` picks the file a dependant's bundler reads.
      inputs: { files: ['src/**', 'package.json'] },
      outputs: { files: ['dist/**'] },
      cache: true,
    },
  },
})
