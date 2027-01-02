'use strict'

const os = require('os')

const [cpu] = os.cpus()
os.cpus = () => Array.from({ length: Number(process.env.STUB_CPUS) }, () => cpu)
