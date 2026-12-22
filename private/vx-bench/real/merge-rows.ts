// real-repos.yml's last job: the rows each repo's job measured, in one file.
//
//   bun real/merge-rows.ts real-repos.json parts/*/real-repos.json
import { readFileSync, writeFileSync } from 'node:fs'
import { joinRows, serializeData, type DataRow } from './rows.js'

const [file, ...parts] = process.argv.slice(2)
if (file === undefined || parts.length === 0) throw new Error('merge-rows <file> <part…>')
const read = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as { rows: DataRow[] }
const data = read(file)
const rows = joinRows(
  data.rows,
  parts.map((p) => read(p).rows),
)
writeFileSync(file, serializeData({ ...data, rows }))
console.log(`merge-rows: ${rows.length} rows, ${parts.length} parts`)
