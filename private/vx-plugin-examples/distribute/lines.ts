/** Each line of a pipe. One decoder for all of it: a chunk may end inside a character. */
export async function* lines(pipe: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffered = ''
  for await (const chunk of pipe) {
    buffered += decoder.decode(chunk, { stream: true })
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      yield buffered.slice(0, at)
      buffered = buffered.slice(at + 1)
    }
  }
}
