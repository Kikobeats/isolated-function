'use strict'

const parseSpecifier = require('./parse-specifier')
const walkSpecifiers = require('./walk-specifiers')
const { isBuiltinModule } = require('./detect-dependencies')

module.exports = (code, requireAs = new Map(), builtinAliases = new Map()) => {
  const moduleName = value => {
    const { name, version, subpath } = parseSpecifier(value)
    if (version === undefined) return
    const spec = `${name}@${version}`
    const packageName = `${requireAs.get(spec) ?? name}${subpath}`
    if (!isBuiltinModule(packageName)) return packageName
    const alias = builtinAliases.get(spec)
    return alias ? `${alias}${subpath}` : `${packageName}/`
  }

  const replacements = []
  walkSpecifiers(code, (specifier, node) => {
    const name = moduleName(specifier)
    if (name && name !== specifier) replacements.push({ start: node.start, end: node.end, name })
  })

  let newCode = ''
  let lastIndex = 0
  for (const { start, end, name } of replacements.sort((a, b) => a.start - b.start)) {
    newCode += `${code.substring(lastIndex, start)}'${name}'`
    lastIndex = end
  }
  return newCode + code.substring(lastIndex)
}
