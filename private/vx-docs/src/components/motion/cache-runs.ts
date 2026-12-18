// `<vx-cache-runs>`: plays `CacheRuns.astro`. The first time the picture is
// on screen it plays the three runs once, each as the run itself: a
// playhead sweeps the shared time axis and each bar grows while its task
// runs, then the step holds. A step button plays that run; Replay plays all
// three again. Nothing loops. Under reduced motion every step shows its end
// at once.
import type { Bar, Step } from './model.js'

/** Screen time per second of run: a 7 s run plays in about two seconds. */
const MS_PER_S = 300
/** The shortest sweep, so a run of cache hits is still seen to happen. */
const MIN_SWEEP_MS = 700
const HOLD_MS = 2600

const pct = (s: number, axis: number) => `${((s / axis) * 100).toFixed(3)}%`
const wall = (step: Step) => Math.max(...step.bars.map((b) => b.end))

class CacheRuns extends HTMLElement {
  #steps: Step[] = []
  #axis = 1
  #frame = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  #reduced = matchMedia('(prefers-reduced-motion: reduce)')

  connectedCallback() {
    const data = JSON.parse(this.querySelector('script[type="application/json"]')!.textContent!)
    this.#steps = data.steps
    this.#axis = data.axis
    const replay = this.querySelector<HTMLButtonElement>('.replay')!
    replay.hidden = false
    replay.addEventListener('click', () => this.#play(0, true))
    for (const b of this.querySelectorAll<HTMLButtonElement>('.step'))
      b.addEventListener('click', () => this.#play(Number(b.dataset['i']), false))
    if (this.#reduced.matches) return
    // Start on the first run's empty axis, then play once it is seen.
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
    clearTimeout(this.#timer)
  }

  #play(i: number, onward: boolean) {
    this.#stop()
    const step = this.#steps[i]!
    const end = wall(step)
    if (this.#reduced.matches) {
      this.#show(i, end)
      return
    }
    const sweep = Math.max(MIN_SWEEP_MS, end * MS_PER_S)
    let t0 = 0
    this.classList.add('playing')
    const tick = (now: number) => {
      if (t0 === 0) t0 = now
      const k = Math.min(1, (now - t0) / sweep)
      this.#show(i, k * end)
      if (k < 1) {
        this.#frame = requestAnimationFrame(tick)
        return
      }
      this.classList.remove('playing')
      if (onward && i + 1 < this.#steps.length)
        this.#timer = setTimeout(() => this.#play(i + 1, true), HOLD_MS)
    }
    this.#show(i, 0)
    this.#frame = requestAnimationFrame(tick)
  }

  /** Draws step `i` as it is `t` seconds into its run. */
  #show(i: number, t: number) {
    const step = this.#steps[i]!
    const end = wall(step)
    const done = t >= end
    if (this.dataset['step'] !== String(i)) {
      this.dataset['step'] = String(i)
      for (const b of this.querySelectorAll('.step'))
        b.setAttribute('aria-pressed', String(b.getAttribute('data-i') === String(i)))
      this.querySelector('.did-t')!.textContent = step.did
      this.querySelector('.say')!.textContent = step.say
    }
    for (const track of this.querySelectorAll<HTMLElement>('.track')) {
      const bar = step.bars.find((b: Bar) => b.task === track.dataset['task'])!
      const el = track.querySelector<HTMLElement>('.bar')!
      const grown = Math.max(0, Math.min(t, bar.end) - bar.start)
      el.classList.toggle('run', bar.kind === 'run')
      el.classList.toggle('hit', bar.kind === 'hit')
      el.style.left = pct(bar.start, this.#axis)
      el.style.width = pct(grown, this.#axis)
      el.style.visibility = t > bar.start || done ? 'visible' : 'hidden'
      const tag = track.querySelector<HTMLElement>('.tag')!
      tag.style.left = pct(bar.end, this.#axis)
      tag.hidden = !(bar.kind === 'hit' && done)
    }
    const at = pct(Math.min(t, end), this.#axis)
    this.querySelector<HTMLElement>('.head-line')!.style.left = at
    this.querySelector<HTMLElement>('.end')!.style.left = pct(end, this.#axis)
    const full = wall(this.#steps[0]!)
    const saved = this.querySelector<HTMLElement>('.saved')!
    saved.style.left = pct(end, this.#axis)
    saved.style.width = pct(full - end, this.#axis)
    saved.querySelector('.saved-l')!.textContent = `${(full - end).toFixed(1)} s saved`
    this.querySelector('.wall-n')!.textContent = `${Math.min(t, end).toFixed(1)} s`
  }
}

customElements.define('vx-cache-runs', CacheRuns)
