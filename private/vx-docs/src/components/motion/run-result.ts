// `<vx-run-result>`: lights `RunResult.astro`'s path once, the first time the
// picture is on screen. Nothing loops; under reduced motion nothing moves.
class RunResult extends HTMLElement {
  connectedCallback() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    this.toggleAttribute('data-arm', true)
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        seen.disconnect()
        // One frame armed first, so the transitions start from it.
        requestAnimationFrame(() => this.toggleAttribute('data-play', true))
      },
      { threshold: 0.6 },
    )
    seen.observe(this)
  }
}

customElements.define('vx-run-result', RunResult)
