'use strict'

const { isBuiltin } = require('module')

const parseDependency = require('./parse-dependency')
const walkSpecifiers = require('./walk-specifiers')

const isBuiltinModule = moduleName => isBuiltin(moduleName) || moduleName === 'node:ffi'

module.exports = code => {
  const dependencies = new Set()
  walkSpecifiers(code, specifier => {
    if (!isBuiltinModule(specifier)) dependencies.add(parseDependency(specifier))
  })
  return Array.from(dependencies)
}

module.exports.parseDependency = parseDependency
module.exports.isBuiltinModule = isBuiltinModule
