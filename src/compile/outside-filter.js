'use strict'

const LINE_SEPARATOR = /[\u2028\u2029]/

const EVERY_PATH = /.*/

const escapeChar = char => (/[\\^$.*+?()[\]{}|/-]/.test(char) ? `\\${char}` : char)

const literal = chars => chars.map(escapeChar).join('')

const divergingWithin = chars => {
  if (chars.length === 1) return `$|[^${literal(chars)}]`
  const head = chars.slice(0, chars.length >> 1)
  const tail = chars.slice(head.length)
  return `${divergingWithin(head)}|(${literal(head)}(?:${divergingWithin(tail)}))`
}

const sharedLength = ([first, ...rest]) => {
  let length = 0
  while (length < first.length && rest.every(chars => chars[length] === first[length])) length++
  return length
}

const isExhausted = tails => tails.some(tail => tail.length === 0)

const divergingFrom = prefixes => {
  const length = sharedLength(prefixes)
  if (length > 0) {
    const shared = prefixes[0].slice(0, length)
    const tails = prefixes.map(chars => chars.slice(length))
    const within = divergingWithin(shared)
    return isExhausted(tails) ? within : `${within}|(${literal(shared)}(?:${divergingFrom(tails)}))`
  }
  const heads = [...new Set(prefixes.map(([head]) => head))]
  const branches = heads.flatMap(head => {
    const tails = prefixes.filter(chars => chars[0] === head).map(chars => chars.slice(1))
    return isExhausted(tails) ? [] : [`${escapeChar(head)}(?:${divergingFrom(tails)})`]
  })
  return [`$|[^${literal(heads)}]`, ...branches].join('|')
}

module.exports = prefixes =>
  prefixes.length && !prefixes.some(prefix => LINE_SEPARATOR.test(prefix))
    ? new RegExp(`^(?:${divergingFrom(prefixes.map(prefix => [...prefix]))})`)
    : EVERY_PATH
