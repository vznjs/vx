// `<vx-run-story>`: plays `RunStory.astro`. The first time the picture is
// on screen it plays every step once, each as the run itself: a playhead
// sweeps the time axis and each bar grows while its task runs, then the
// step holds. A step button plays that step; Replay plays them all again.
// Nothing loops. Under reduced motion a step shows its end at once.
import { ends, laneHtml, marksHtml, metric, pct, savedStyle, type Story } from './story.js'

/** Screen time per axis unit, so a full-axis run plays in about two seconds. */
const SWEEP_MS = 2100
/** The shortest sweep, so a run of cache hits is still seen to happen. */
const MIN_SWEEP_MS = 700
const HOLD_MS = 2600

class RunStory extends HTMLElement {
  #story!: Story
  #frame = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  #reduced = matchMedia('(prefers-reduced-motion: reduce)')

  connectedCallback() {
    this.#story = JSON.parse(this.querySelector('script[type="application/json"]')!.textContent!)
    const replay = this.querySelector<HTMLButtonElement>('.st-replay')!
    replay.hidden = false
    replay.addEventListener('click', () => this.#play(0, true))
    for (const b of this.querySelectorAll<HTMLButtonElement>('.st-step'))
      b.addEventListener('click', () => this.#play(Number(b.dataset['i']), false))
    if (this.#reduced.matches) return
    this.#enter(0, 0)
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
    cancelAnimationFrame(this.#frame)
    clearTimeout(this.#timer)
  }

  #play(i: number, onward: boolean) {
    cancelAnimationFrame(this.#frame)
    clearTimeout(this.#timer)
    const step = this.#story.steps[i]!
    const end = ends(step)
    if (this.#reduced.matches) {
      this.#enter(i, end)
      return
    }
    const from = step.from ?? 0
    const sweep = Math.max(MIN_SWEEP_MS, ((end - from) / this.#story.axis.end) * SWEEP_MS)
    this.#enter(i, from)
    this.classList.add('playing')
    let t0 = 0
    const tick = (now: number) => {
      if (t0 === 0) t0 = now
      const k = Math.min(1, (now - t0) / sweep)
      // Ease out, so a run settles onto its end instead of stopping dead.
      this.#at(i, from + (end - from) * (1 - (1 - k) ** 2))
      if (k < 1) {
        this.#frame = requestAnimationFrame(tick)
        return
      }
      this.classList.remove('playing')
      if (onward && i + 1 < this.#story.steps.length)
        this.#timer = setTimeout(() => this.#play(i + 1, true), HOLD_MS)
    }
    this.#frame = requestAnimationFrame(tick)
  }

  /** Shows step `i`, drawn `t` units into its run. */
  #enter(i: number, t: number) {
    const story = this.#story
    const step = story.steps[i]!
    this.dataset['step'] = String(i)
    for (const b of this.querySelectorAll('.st-step'))
      b.setAttribute('aria-pressed', String(b.getAttribute('data-i') === String(i)))
    this.querySelector('.st-did')!.textContent = step.did
    this.querySelector('.st-say')!.textContent = step.say
    this.querySelectorAll<HTMLElement>('.st-lane').forEach((lane, row) => {
      lane.innerHTML = laneHtml(story, step, row, t)
    })
    this.querySelector('.st-marks')!.innerHTML = marksHtml(story, step, t)
    const saved = this.querySelector<HTMLElement>('.st-saved')!
    saved.hidden = step.saved === undefined
    saved.setAttribute('style', savedStyle(story, step))
    saved.querySelector('.st-saved-l')!.textContent = step.saved?.label ?? ''
    this.querySelector<HTMLElement>('.st-end')!.style.left = pct(ends(step), story.axis.end)
    this.#at(i, t)
  }

  /** Moves step `i`'s run to `t` units: bars, marks, tags, playhead, number. */
  #at(i: number, t: number) {
    const story = this.#story
    const step = story.steps[i]!
    const end = ends(step)
    const done = t >= end - 1e-9
    const axis = story.axis.end
    for (const bar of this.querySelectorAll<HTMLElement>('.st-lane .bar')) {
      if (bar.classList.contains('ghost') || bar.classList.contains('past')) continue
      const s = Number(bar.dataset['s'])
      const e = Number(bar.dataset['e'])
      bar.style.width = pct(Math.max(0, Math.min(t, e) - s), axis)
      bar.toggleAttribute('data-off', !(t > s || done))
    }
    for (const tag of this.querySelectorAll('.st-lane .tag')) tag.toggleAttribute('data-off', !done)
    for (const m of this.querySelectorAll<HTMLElement>('.st-mark'))
      m.toggleAttribute('data-off', t < Number(m.dataset['at']) - 1e-9)
    this.querySelector<HTMLElement>('.st-head-line')!.style.left = pct(Math.min(t, end), axis)
    this.toggleAttribute('data-done', done)
    const n = this.querySelector('.st-metric-n')!
    // A step with its own headline shows it only once its run is over.
    if (done) n.textContent = metric(story, step)
    else if (step.metric !== undefined) n.textContent = '…'
    else n.textContent = `${Math.min(t, end).toFixed(1)} ${story.axis.unit}`
  }
}

customElements.define('vx-run-story', RunStory)
