import { task } from '../../vx-preset.ts'

// What `post-install` generates here, from the schema that keys it.
const files = ['**/*', '!enums/**', '!generated/**', '!zod/**']

export default {
  tasks: {
    'post-install': task({
      // `prisma format` writes schema.prisma back, bytes unchanged.
      command: 'yarn generate-schemas',
      files,
      rewritesInputs: true,
      env: ['PRISMA_GENERATE_DATAPROXY'],
      uncached: true,
    }),
    build: task({
      dependsOn: ['post-install'],
      command: 'ts-node --transpile-only ./auto-migrations.ts',
      files,
      uncached: true,
    }),
  },
}
