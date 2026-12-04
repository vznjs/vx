// The Distributed task execution guides' pictures (docs/distributed-task-execution/*).

import type { Picture } from '../../guide/diagram/diagram.js'

export const dteWorkerTypes: Picture = {
  name: 'dte-worker-types',
  label:
    'Both builds go to the linux workers. The e2e task names exec.worker e2e, so it goes only to the e2e workers.',
  caption: 'A task that names a worker type runs only there; the rest take the first type.',
  height: 250,
  boxes: [
    { id: 'ui', x: 10, y: 10, w: 160, label: '@demo/ui#build' },
    { id: 'web', x: 10, y: 96, w: 160, label: '@demo/web#build' },
    { id: 'e2e', x: 10, y: 182, w: 160, label: '@demo/web#e2e', tone: 'accent' },
    { id: 'linux', x: 420, y: 50, w: 170, label: 'linux.cpu4', sub: 'first type' },
    { id: 'tests', x: 420, y: 176, w: 170, label: 'e2e.cpu4', sub: 'its own type', tone: 'accent' },
  ],
  arrows: [
    {
      from: 'ui',
      to: 'linux',
      via: [
        [300, 36],
        [300, 80],
      ],
    },
    {
      from: 'web',
      to: 'linux',
      via: [
        [300, 122],
        [300, 80],
      ],
    },
    { from: 'e2e', to: 'tests', label: 'exec.worker', tone: 'accent' },
  ],
  narrow: {
    width: 340,
    height: 330,
    boxes: [
      { id: 'ui', x: 0, y: 10, w: 160, label: '@demo/ui#build' },
      { id: 'web', x: 180, y: 10, w: 160, label: '@demo/web#build' },
      { id: 'e2e', x: 0, y: 130, w: 160, label: '@demo/web#e2e', tone: 'accent' },
      { id: 'linux', x: 180, y: 130, w: 160, label: 'linux.cpu4', sub: 'first type' },
      { id: 'tests', x: 0, y: 260, w: 160, label: 'e2e.cpu4', sub: 'its own type', tone: 'accent' },
    ],
    arrows: [
      {
        from: 'ui',
        to: 'linux',
        via: [
          [80, 100],
          [230, 100],
        ],
      },
      { from: 'web', to: 'linux' },
      { from: 'e2e', to: 'tests', label: 'exec.worker', tone: 'accent' },
    ],
  },
}

export const dteBiggerMachine: Picture = {
  name: 'dte-bigger-machine',
  label:
    'In run 1 the build used every core of a linux.cpu4 machine. vx remembers that, so in run 2 the same build goes to a linux.cpu16 machine.',
  caption: 'A task that filled its machine gets a bigger one next run.',
  height: 250,
  boxes: [
    { id: 'b1', x: 10, y: 20, w: 170, label: '@demo/web#build', sub: 'run 1' },
    { id: 'm1', x: 400, y: 20, w: 190, label: 'linux.cpu4', sub: 'every core busy', tone: 'warn' },
    { id: 'b2', x: 10, y: 170, w: 170, label: '@demo/web#build', sub: 'run 2' },
    { id: 'm2', x: 400, y: 170, w: 190, label: 'linux.cpu16', sub: 'room to spare', tone: 'ok' },
  ],
  arrows: [
    { from: 'b1', to: 'm1' },
    { from: 'm1', to: 'm2', label: 'vx remembers', dashed: true },
    { from: 'b2', to: 'm2', tone: 'accent' },
  ],
  narrow: {
    width: 340,
    height: 330,
    boxes: [
      { id: 'b1', x: 180, y: 10, w: 160, label: '@demo/web#build', sub: 'run 1' },
      {
        id: 'm1',
        x: 0,
        y: 10,
        w: 160,
        label: 'linux.cpu4',
        sub: 'every core busy',
        tone: 'warn',
      },
      { id: 'b2', x: 180, y: 260, w: 160, label: '@demo/web#build', sub: 'run 2' },
      { id: 'm2', x: 0, y: 260, w: 160, label: 'linux.cpu16', sub: 'room to spare', tone: 'ok' },
    ],
    arrows: [
      { from: 'b1', to: 'm1' },
      { from: 'm1', to: 'm2', label: 'vx remembers', dashed: true },
      { from: 'b2', to: 'm2', tone: 'accent' },
    ],
  },
}
