/**
 * The wire contract: the schemas a model sees, and the handlers behind them.
 *
 * `index.js` is the only place the model's view of these tools exists, so this
 * file pins two things that drift silently otherwise: every advertised name has
 * a handler and every handler is advertised, and every cap the plan schemas
 * publish is the constant `lib/plan.js` actually enforces. A schema that says
 * 500 while the tool refuses at 400 is worse than no schema at all.
 *
 * Numbered as in the brief (§G, tests 29-30).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HANDLERS, RETIRED_TOOLS, TOOL_SCHEMAS, services } from '../index.js'
import {
  MAX_DEPENDS_ON,
  MAX_GOAL,
  MAX_NEW_TASKS_PER_CALL,
  MAX_TASK_NOTE,
  MAX_TASK_TITLE,
  MAX_TASKS,
  OWNER_PATTERN,
  PLAN_SCHEMA_VERSION,
  TASK_ID_PATTERN,
  TASK_STATUSES,
} from '../lib/plan.js'

const names = TOOL_SCHEMAS.map((schema) => schema.name)
/** The context a retired answer may look at; only `todo.write` reads a file. */
const retiredContext = () =>
  services.tools({ workspace: process.cwd(), fs: { async stat() { return null } }, process: {}, log: {} })
const schemaFor = (name) => TOOL_SCHEMAS.find((schema) => schema.name === name)
const properties = (name) => schemaFor(name).parameters.properties

// 29. One handler per advertised name, one schema per handler.
test('every advertised tool has a handler and every handler is advertised', async () => {
  assert.equal(new Set(names).size, names.length, 'a tool name is advertised twice')
  for (const name of names) {
    assert.equal(typeof HANDLERS[name], 'function', `${name} has no handler`)
  }
  for (const name of Object.keys(HANDLERS)) {
    assert.ok(names.includes(name), `${name} has a handler but no schema`)
  }
  for (const name of Object.keys(RETIRED_TOOLS)) {
    assert.equal(names.includes(name), false, `${name} is retired but still advertised`)
    assert.equal(HANDLERS[name], undefined, `${name} is retired but still handled`)
    // A retired answer is a string, or a function of the workspace when what
    // it says about `.z1` cannot be stated without looking (see `todo.write`).
    const retired = RETIRED_TOOLS[name]
    assert.ok(
      typeof retired === 'string' || typeof retired === 'function',
      `${name} has no retired answer`,
    )
    const answer = typeof retired === 'function' ? await retired(retiredContext()) : retired
    assert.match(answer, new RegExp(`^${name.replace('.', '\\.')}: E_RETIRED `, 'u'))
  }
})

test('every schema is a well-formed tool description', async () => {
  for (const schema of TOOL_SCHEMAS) {
    assert.equal(typeof schema.name, 'string', 'a schema has no name')
    assert.equal(typeof schema.description, 'string')
    assert.ok(schema.description.length > 20, `${schema.name} has no description`)
    assert.equal(schema.parameters.type, 'object', `${schema.name} is not an object schema`)
    assert.equal(schema.parameters.additionalProperties, false, `${schema.name} accepts extras`)
    assert.ok(Array.isArray(schema.parameters.required), `${schema.name} has no required list`)
    for (const key of schema.parameters.required) {
      assert.ok(
        Object.hasOwn(schema.parameters.properties, key),
        `${schema.name} requires an undeclared property ${key}`,
      )
    }
    for (const [key, property] of Object.entries(schema.parameters.properties)) {
      const types = Array.isArray(property.type) ? property.type : [property.type]
      assert.ok(types.every((type) => typeof type === 'string'), `${schema.name}.${key} has no type`)
      assert.equal(typeof property.description, 'string', `${schema.name}.${key} has no description`)
    }
  }
})

test('the service lists and runs the same table', async () => {
  const service = services.tools({ workspace: process.cwd(), fs: {}, process: {}, log: {} })
  assert.deepEqual(service.list(), TOOL_SCHEMAS)
  // `assert.rejects` matches a RegExp against the string form of the error.
  await assert.rejects(service.call('plan.reads', {}), /^Error: unknown tool "plan\.reads"$/u)
  await assert.rejects(service.call('plan.read', { nope: true }), /^Error: plan\.read: E_ARG /u)
})

// 30. The published caps are the enforced ones.
test('the plan schemas carry the caps the tools enforce', () => {
  const update = properties('task.update')
  assert.deepEqual(update.status.enum, [...TASK_STATUSES])
  assert.equal(update.title.maxLength, MAX_TASK_TITLE)
  assert.equal(update.note.maxLength, MAX_TASK_NOTE)
  assert.deepEqual(update.note.type, ['string', 'null'])
  assert.equal(update.owner.pattern, OWNER_PATTERN.source)
  assert.equal(update.dependsOn.maxItems, MAX_DEPENDS_ON)
  assert.equal(update.id.pattern, TASK_ID_PATTERN.source)
  assert.equal(update.revision.minimum, 1)

  const write = properties('plan.write')
  assert.equal(write.goal.maxLength, MAX_GOAL)
  assert.equal(write.tasks.maxItems, MAX_NEW_TASKS_PER_CALL)
  assert.equal(write.tasks.items.properties.title.maxLength, MAX_TASK_TITLE)
  assert.equal(write.tasks.items.properties.note.maxLength, MAX_TASK_NOTE)
  // `null` is how a note is cleared on both sides: `task.update` said so while
  // `plan.write` published `string` only and stored the null anyway.
  assert.deepEqual(write.tasks.items.properties.note.type, ['string', 'null'])
  assert.equal(write.tasks.items.properties.owner.pattern, OWNER_PATTERN.source)
  assert.equal(write.tasks.items.properties.dependsOn.maxItems, MAX_DEPENDS_ON)
  assert.equal(write.tasks.items.properties.id.pattern, TASK_ID_PATTERN.source)
  assert.deepEqual(write.tasks.items.properties.status.enum, ['pending', 'in_progress'])
  assert.equal(write.revision.minimum, 1)

  const remove = properties('task.remove')
  assert.equal(remove.id.pattern, TASK_ID_PATTERN.source)
  assert.equal(remove.revision.minimum, 1)

  const readSchema = schemaFor('plan.read')
  assert.deepEqual(readSchema.parameters.properties, {})
  assert.deepEqual(readSchema.parameters.required, [])

  // The file-level cap and the document version are part of what the model is
  // told, so they are asserted where a model reads them.
  assert.equal(MAX_TASKS, 200)
  assert.equal(PLAN_SCHEMA_VERSION, 1)
  assert.match(schemaFor('plan.write').description, /\b200 tasks in the file\b/u)
  assert.match(schemaFor('plan.write').description, /\bE_CYCLE\b|\bnever accepts the whole document\b/u)
  assert.match(schemaFor('plan.read').description, /no plan \(\.z1\/plan\.json\)/u)
  assert.match(schemaFor('task.update').description, /no change/u)
  assert.match(schemaFor('task.remove').description, /E_HAS_DEPENDENTS/u)
})
