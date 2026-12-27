'use strict'

/**
 * Runs the tasks of one key one at a time, in order, and the tasks of
 * different keys at the same time. A key is forgotten once its last task
 * settles.
 */
module.exports = () => {
  const tails = new Map()

  const run = (key, task) => {
    const result = (tails.get(key) ?? Promise.resolve()).then(task)
    const forget = () => {
      if (tails.get(key) === tail) tails.delete(key)
    }
    const tail = result.then(forget, forget)
    tails.set(key, tail)
    return result
  }

  return {
    run,
    get size () {
      return tails.size
    }
  }
}
