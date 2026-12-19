// Request schemas, shared by the REST routes and the assistant's tools, so both
// accept exactly the same input.
export const id = { type: 'string', pattern: '^[A-Za-z0-9-]{1,40}$' } as const;

export const motorData = {
  motorPowerKw: { type: 'number', exclusiveMinimum: 0, maximum: 5000, description: 'Motor power in kW' },
  voltage: { type: 'integer', minimum: 200, maximum: 1000, description: 'Supply voltage in V' },
  loadPercent: { type: 'number', minimum: 10, maximum: 300, description: 'Load as a percentage of the motor rating' },
} as const;

export const projectParams = {
  type: 'object',
  required: ['projectId'],
  additionalProperties: false,
  properties: { projectId: id },
} as const;

export const itemParams = {
  type: 'object',
  required: ['projectId', 'itemId'],
  additionalProperties: false,
  properties: { projectId: id, itemId: id },
} as const;

export const proposalParams = {
  type: 'object',
  required: ['proposalId'],
  properties: { proposalId: { type: 'string', format: 'uuid' } },
} as const;

export const resizeBody = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: { ...motorData, itemRev: { type: 'integer', minimum: 1 } },
} as const;

// The assistant names the item in the arguments; at least one motor value must change.
export const resizeToolArgs = {
  type: 'object',
  required: ['projectId', 'itemId'],
  additionalProperties: false,
  properties: { projectId: id, itemId: id, ...motorData },
  anyOf: [{ required: ['motorPowerKw'] }, { required: ['voltage'] }, { required: ['loadPercent'] }],
} as const;
