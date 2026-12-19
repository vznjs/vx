// `<vx-graph-story>`: plays `GraphStory.astro`. A graph step lights its
// boxes and arrows; a run step slides every box from the graph onto its
// lane of the time axis, then a playhead fills each one while its task
// runs. Plays once when first on screen; nothing loops. Under reduced
// motion a step shows its end at once.
import { box, boxStyle, edgeState, runEnd, type GraphStory } from './graph.js'

const SLIDE_MS = 700
const SWEEP_MS = 2200
const HOLD_MS = 2800

class GraphStoryEl extends HTMLElement {
  #story!: GraphStory
  #frame = 0
  #timers: Array<ReturnType<typeof setTimeout>> = []
  #reduced = matchMedia('(prefers-reduced-motion: reduce)')

  connectedCallback() {
    this.#story = JSON.parse(this.querySelector('script[type="application/json"]')!.textContent!)
    const replay = this.querySelector<HTMLButtonElement>('.st-replay')!
    replay.hidden = false
    replay.addEventListener('click', () => this.#play(0, true))
    for (const b of this.querySelectorAll<HTMLButtonElement>('.st-step'))
      b.addEventListener('click', () => this.#play(Number(b.dataset['i']), false))
    if (this.#reduced.matches) return
    this.#show(0, 0)
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        seen.disconnect()
        this.#play(0, true)
      },
      { threshold: 0.6 },
    )
    seen.observe(this)
  }

  disconnectedCallback() {
    this.#stop()
  }

  #stop() {
    cancelAnimationFrame(this.#frame)
    for (const t of this.#timers.splice(0)) clearTimeout(t)
  }

  #later(fn: () => void, ms: number) {
    this.#timers.push(setTimeout(fn, ms))
  }

  #play(i: number, onward: boolean) {
    this.#stop()
    const step = this.#story.steps[i]!
    const next = () => {
      if (onward && i + 1 < this.#story.steps.length)
        this.#later(() => this.#play(i + 1, true), HOLD_MS)
    }
    if (this.#reduced.matches || step.view === 'graph') {
      this.#show(i, 1)
      next()
      return
    }
    // A run: slide into lanes empty, then fill along the playhead.
    this.#show(i, 0)
    this.#later(() => {
      this.classList.add('playing')
      let t0 = 0
      const tick = (now: number) => {
        if (t0 === 0) t0 = now
        const k = Math.min(1, (now - t0) / SWEEP_MS)
        this.#fill(k * runEnd(this.#story))
        if (k < 1) {
          this.#frame = requestAnimationFrame(tick)
          return
        }
        this.classList.remove('playing')
        this.#setMetric(step.metric)
        next()
      }
      this.#frame = requestAnimationFrame(tick)
    }, SLIDE_MS)
  }

  /** Shows step `i`; `k` is 0 for a run about to play, 1 for its end. */
  #show(i: number, k: number) {
    const story = this.#story
    const step = story.steps[i]!
    this.dataset['step'] = String(i)
    this.dataset['view'] = step.view
    for (const b of this.querySelectorAll('.st-step'))
      b.setAttribute('aria-pressed', String(b.getAttribute('data-i') === String(i)))
    this.querySelector('.st-did')!.textContent = step.did
    this.querySelector('.st-say')!.textContent = step.say
    for (const el of this.querySelectorAll<HTMLElement>('.gs-node')) {
      const n = story.nodes.find((x) => x.id === el.dataset['id'])!
      el.setAttribute('style', boxStyle(box(story, n, step.view)))
      const state = step.states?.[n.id]
      if (state === undefined) delete el.dataset['state']
      else el.dataset['state'] = state
      el.querySelector('.gs-note')!.textContent = step.notes?.[n.id] ?? ''
    }
    for (const p of this.querySelectorAll<SVGPathElement>('.gs-edges path')) {
      const state = edgeState(step, p.dataset['from']!, p.dataset['to']!)
      p.classList.toggle('lit', state === 'lit')
      p.classList.toggle('blocked', state === 'blocked')
    }
    this.querySelector('.st-metric-l')!.textContent = step.metricLabel ?? story.metricLabel
    this.#fill(k * runEnd(story))
    this.#setMetric(step.view === 'run' && k < 1 ? '0.0 s' : step.metric)
  }

  #fill(t: number) {
    const story = this.#story
    for (const el of this.querySelectorAll<HTMLElement>('.gs-node')) {
      const n = story.nodes.find((x) => x.id === el.dataset['id'])!
      const len = (n.end ?? 0) - (n.start ?? 0)
      const k = len === 0 ? 1 : Math.max(0, Math.min(1, (t - (n.start ?? 0)) / len))
      el.querySelector<HTMLElement>('.gs-fill')!.style.width = `${(k * 100).toFixed(2)}%`
    }
    const head = this.querySelector<HTMLElement>('.st-head-line')
    if (head !== null) head.style.left = `${((t / story.axis.end) * 100).toFixed(3)}%`
    if (this.classList.contains('playing')) this.#setMetric(`${t.toFixed(1)} ${story.axis.unit}`)
  }

  #setMetric(text: string) {
    this.querySelector('.st-metric-n')!.textContent = text
  }
}

customElements.define('vx-graph-story', GraphStoryEl)
