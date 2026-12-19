// Graph stories: the same boxes shown as a dependency graph, then dropped
// onto a time axis as the run (view 'run'), or lit step by step to show
// what a change reaches (states). Ideal example values (M 12-07).

export type State = 'changed' | 'reached' | 'skipped' | 'blocked'

export interface GraphNode {
  id: string
  /** Column and row in the graph view. */
  col: number
  row: number
  /** Lane, start and end in the run view. */
  lane?: number
  start?: number
  end?: number
}

export interface GraphStep {
  name: string
  did: string
  say: string
  view: 'graph' | 'run'
  /** How each node reads in this step; a node not named is plain. */
  states?: Record<string, State>
  /** A short word under a node, such as "runs". */
  notes?: Record<string, string>
  metric: string
  /** The headline's label for this step, when it differs from the story's. */
  metricLabel?: string
}

export interface GraphStory {
  id: string
  command: string
  nodes: GraphNode[]
  /** [from, to]: `to` waits for `from`. */
  edges: Array<[string, string]>
  cols: number
  rows: number
  /** A box's width in the graph view, as a share of the stage (default NODE_W). */
  nodeWidth?: number
  lanes: number
  axis: { end: number; ticks: number[]; unit: string }
  metricLabel: string
  steps: GraphStep[]
  caption: string
}

/** Pixel sizes of the stage, shared by the server render and the player. */
export const SIZE = { graphRow: 56, node: 32, lane: 34, bar: 24, axis: 26 }
/** A node's width in the graph view, as a share of the stage. */
const NODE_W = 24

export const stageHeight = (s: GraphStory): number =>
  Math.max(s.rows * SIZE.graphRow, s.lanes * SIZE.lane + SIZE.axis)

const graphLeft = (s: GraphStory, n: GraphNode): number =>
  s.cols === 1 ? 0 : (n.col * (100 - (s.nodeWidth ?? NODE_W))) / (s.cols - 1)
const graphTop = (s: GraphStory, n: GraphNode): number =>
  n.row * SIZE.graphRow +
  (stageHeight(s) - s.rows * SIZE.graphRow) / 2 +
  (SIZE.graphRow - SIZE.node) / 2

/** A node's box in a view: left and width in %, top and height in px. */
export function box(s: GraphStory, n: GraphNode, view: 'graph' | 'run') {
  if (view === 'run' && n.lane !== undefined && n.start !== undefined && n.end !== undefined)
    return {
      left: (n.start / s.axis.end) * 100,
      width: ((n.end - n.start) / s.axis.end) * 100,
      top: n.lane * SIZE.lane + (SIZE.lane - SIZE.bar) / 2,
      height: SIZE.bar,
    }
  return {
    left: graphLeft(s, n),
    width: s.nodeWidth ?? NODE_W,
    top: graphTop(s, n),
    height: SIZE.node,
  }
}

export const boxStyle = (b: ReturnType<typeof box>): string =>
  `left:${b.left.toFixed(3)}%;width:${b.width.toFixed(3)}%;top:${b.top}px;height:${b.height}px`

/** The graph view's edges as SVG paths, in a 100-wide, stage-high box. */
export function edgePaths(s: GraphStory): Array<{ from: string; to: string; d: string }> {
  const at = (id: string) => s.nodes.find((n) => n.id === id)!
  return s.edges.map(([from, to]) => {
    const a = box(s, at(from), 'graph')
    const b = box(s, at(to), 'graph')
    const x1 = a.left + a.width
    const y1 = a.top + a.height / 2
    const x2 = b.left
    const y2 = b.top + b.height / 2
    const mid = (x1 + x2) / 2
    return {
      from,
      to,
      d: `M${x1.toFixed(2)} ${y1} C${mid.toFixed(2)} ${y1} ${mid.toFixed(2)} ${y2} ${x2.toFixed(2)} ${y2}`,
    }
  })
}

/** When the run view's run ends. */
export const runEnd = (s: GraphStory): number => Math.max(0, ...s.nodes.map((n) => n.end ?? 0))

/** How an edge reads in a step: blocked when its source is, lit when both ends are in play. */
export function edgeState(
  step: GraphStep,
  from: string,
  to: string,
): 'blocked' | 'lit' | undefined {
  const a = step.states?.[from]
  const b = step.states?.[to]
  if (a === 'blocked') return 'blocked'
  const on = (x: State | undefined) => x !== undefined && x !== 'skipped'
  return on(a) && on(b) ? 'lit' : undefined
}
